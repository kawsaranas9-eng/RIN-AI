import { GoogleGenAI } from '@google/genai';
import {
  createMemory,
  createPcAction,
  listMemoriesWithEmbeddings,
  markMemoriesAccessed,
  restorePreviousTheme,
  saveAndApplyTheme,
} from '../db/repository.ts';
import {
  DEFAULT_THEME,
  sanitizeHex,
  type AnimationStyle,
  type RinThemeConfig,
  type ThemeMode,
  type VisualizerStyle,
} from '../shared/theme.ts';
import {
  RIN_EXPRESSIONS,
  RIN_EXPRESSION_LIST,
  RIN_FEMALE_VOICE_BASE,
  type BrowserActionDirective,
  type MemoryCategory,
  type MemoryCitation,
  type PcActionSummary,
  type PcActionType,
  type PcRiskLevel,
  type PersonalityPreset,
  type RinExpression,
  type ScreenActionDirective,
  type ScreenAnalysisResult,
  type UserProfile,
  type WebSource,
} from '../shared/types.ts';
import {
  deduplicateForSpeech,
  deduplicateResponseText,
  formatMemoryAge,
  isLowConfidenceTranscript,
  shouldSkipMemorySearch,
} from '../shared/textCleanup.ts';

import type { PerfRoute } from '../shared/perf.ts';

let proactiveCooldownUntil = 0;

export function parseExpressionTag(rawText: string): {
  cleanedText: string;
  expression: RinExpression;
} {
  const match = rawText.match(/\[\[\s*mood\s*:\s*([a-z_]+)\s*\]\]\s*$/i);
  if (!match) {
    return { cleanedText: rawText.trim(), expression: 'calm' };
  }
  const candidate = match[1].toLowerCase() as RinExpression;
  const expression: RinExpression = RIN_EXPRESSION_LIST.includes(candidate) ? candidate : 'calm';
  const cleanedText = rawText.slice(0, match.index).trim();
  return { cleanedText, expression };
}

export const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

export const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

export const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: { 'User-Agent': 'aistudio-build' },
  },
});

const EMBEDDING_MODEL = 'gemini-embedding-2';
const CHAT_MODEL = 'gemini-helium';
const FAST_MODEL = 'gemini-3.5-flash-lite';
const MEMORY_MODEL = 'gemini-3.5-flash-lite';
const TTS_MODEL = 'gemini-3.8-flash-tts';
const TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts';
const TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

let memoryExtractCooldownUntil = 0;
let heavyModelCooldownUntil = 0;

// Ephemeral in-memory screen summary cache (text-only, never stores image pixels, cleared on share stop).
const SCREEN_CACHE_TTL_MS = 5 * 60_000;
const screenContextCache = new Map<
  number,
  { frameHash: string; summary: string; detectedApp: string; updatedAt: number }
>();

export function setScreenContextCache(
  userId: number,
  frameHash: string,
  summary: string,
  detectedApp = 'Shared screen'
): void {
  if (!frameHash || !summary) return;
  screenContextCache.set(userId, {
    frameHash,
    summary: summary.slice(0, 1200),
    detectedApp: detectedApp.slice(0, 100),
    updatedAt: Date.now(),
  });
}

export function getScreenContextCache(
  userId: number,
  frameHash?: string | null
): { frameHash: string; summary: string; detectedApp: string; ageMs: number } | null {
  const entry = screenContextCache.get(userId);
  if (!entry) return null;
  const ageMs = Date.now() - entry.updatedAt;
  if (ageMs > SCREEN_CACHE_TTL_MS) {
    screenContextCache.delete(userId);
    return null;
  }
  if (frameHash && entry.frameHash !== frameHash) return null;
  return { ...entry, ageMs };
}

export function clearScreenContextCache(userId: number): void {
  screenContextCache.delete(userId);
}

export function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: number; code?: string; message?: string; name?: string };
  if (err.status === 429 || err.name === 'RateLimitError') return true;
  const text = `${err.code ?? ''} ${err.message ?? ''}`.toLowerCase();
  return (
    text.includes('429') ||
    text.includes('rate limit') ||
    text.includes('too_many_requests') ||
    text.includes('resource_exhausted') ||
    text.includes('exceeded your current quota')
  );
}

export function validateImageBase64(raw: string): {
  valid: boolean;
  cleanBase64: string;
  byteLength: number;
} {
  const trimmed = String(raw || '').trim();
  const commaIdx = trimmed.indexOf(',');
  const cleanBase64 =
    trimmed.startsWith('data:') && commaIdx >= 0
      ? trimmed.slice(commaIdx + 1).replace(/\s+/g, '')
      : trimmed.replace(/\s+/g, '');
  if (!cleanBase64 || cleanBase64.length < 120) {
    return { valid: false, cleanBase64: '', byteLength: 0 };
  }
  // Compute decoded byte size mathematically in O(1) instead of decoding the entire image buffer.
  const padding = cleanBase64.endsWith('==') ? 2 : cleanBase64.endsWith('=') ? 1 : 0;
  const byteLength = Math.max(0, Math.floor((cleanBase64.length * 3) / 4) - padding);
  return {
    valid: byteLength >= 1000,
    cleanBase64,
    byteLength,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function formatAiError(error: unknown, fallback = 'Request failed. Please try again.'): {
  status: number;
  message: string;
} {
  if (isRateLimitError(error)) {
    return {
      status: 429,
      message:
        'You have reached the Free Tier rate limit for this AI model. Please wait a moment and try again, or select a billing-enabled API key in Settings > Secrets for higher quota.',
    };
  }
  const message = error instanceof Error ? error.message : fallback;
  return { status: 500, message };
}

export async function generateEmbedding(text: string): Promise<number[] | null> {
  const cleaned = text.trim();
  if (!cleaned) return null;
  try {
    const result = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: [cleaned],
    });
    const values = result.embeddings?.[0]?.values;
    if (Array.isArray(values) && values.length > 0) {
      return values;
    }
    return null;
  } catch (error) {
    console.error('[AI] Embedding generation error:', error);
    return null;
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function semanticSearchMemories(
  userId: number,
  query: string,
  limit = 5,
  minScore = 0.25,
  options?: { allowEmbedding?: boolean; timeoutMs?: number }
): Promise<Array<{ id: number; content: string; category: MemoryCategory; importance: number; pinned: boolean; similarity: number; createdAt: Date; updatedAt: Date }>> {
  const all = await listMemoriesWithEmbeddings(userId);
  if (!all.length) return [];

  const allowEmbedding = options?.allowEmbedding !== false;
  const timeoutMs = options?.timeoutMs ?? 1200;

  let queryVec: number[] | null = null;
  if (allowEmbedding) {
    try {
      queryVec = await withTimeout(generateEmbedding(query), timeoutMs, 'embedding');
    } catch {
      queryVec = null;
    }
  }

  const queryLower = query.toLowerCase();
  const queryTokens = queryLower.split(/\s+/).filter((t) => t.length > 2);

  const scored = all.map((m) => {
    let semantic = 0;
    if (queryVec && Array.isArray(m.embedding) && m.embedding.length === queryVec.length) {
      semantic = cosineSimilarity(queryVec, m.embedding);
    }
    const textLower = m.content.toLowerCase();
    let keywordHit = 0;
    if (queryTokens.length > 0) {
      const matches = queryTokens.filter((t) => textLower.includes(t)).length;
      keywordHit = matches / queryTokens.length;
    }
    const baseScore = queryVec && m.embedding?.length ? semantic : keywordHit;
    const pinnedBoost = m.pinned ? 0.08 : 0;
    const importanceBoost = (m.importance - 3) * 0.025;
    const finalScore = Math.max(0, Math.min(1, baseScore + pinnedBoost + importanceBoost));

    return {
      id: m.id,
      content: m.content,
      category: (m.category as MemoryCategory) || 'fact',
      importance: m.importance,
      pinned: m.pinned,
      similarity: Math.round(finalScore * 1000) / 1000,
      rawBase: baseScore,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  });

  const filtered = scored
    .filter((s) => {
      const isCorePreference =
        s.pinned && (s.category === 'instruction' || s.category === 'preference');
      return (
        isCorePreference ||
        s.rawBase >= minScore ||
        (s.rawBase >= minScore * 0.78 && s.similarity >= minScore)
      );
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);

  if (filtered.length) {
    // Non-blocking fire-and-forget update so memory retrieval never delays responses.
    void markMemoriesAccessed(
      userId,
      filtered.map((f) => f.id)
    );
  }
  return filtered;
}

export function classifyPcActionRisk(actionType: PcActionType, target: string): {
  riskLevel: PcRiskLevel;
  requiresConfirmation: boolean;
} {
  const lower = target.toLowerCase();
  const dangerousHints = [
    'rm ',
    'del ',
    'format',
    'registry',
    'regedit',
    'sudo',
    'powershell',
    'chmod',
    'chown',
    'shutdown',
    'reboot',
    'password',
    'credential',
    '.ssh',
    '.env',
    'keychain',
  ];
  if (dangerousHints.some((h) => lower.includes(h))) {
    return { riskLevel: 'high', requiresConfirmation: true };
  }

  switch (actionType) {
    case 'system_command':
    case 'install_software':
    case 'manage_file':
      return { riskLevel: 'high', requiresConfirmation: true };
    case 'close_app':
    case 'read_document':
    case 'window_control':
      return { riskLevel: 'medium', requiresConfirmation: true };
    case 'open_app':
    case 'open_folder':
    case 'search_files':
    case 'system_monitor':
    case 'troubleshoot':
    default:
      return { riskLevel: 'low', requiresConfirmation: true };
  }
}

export function buildRinSystemInstruction(options: {
  profile: UserProfile;
  recalledMemories: MemoryCitation[];
  memoryContextLines?: string[];
  hasOnlineDevice: boolean;
  requestedLanguage?: string;
  voiceMode?: boolean;
  compact?: boolean;
  hasScreenFrame?: boolean;
}): string {
  const {
    profile,
    recalledMemories,
    memoryContextLines,
    hasOnlineDevice,
    requestedLanguage,
    voiceMode,
    compact = false,
    hasScreenFrame = false,
  } = options;

  const langHint =
    requestedLanguage && requestedLanguage !== 'auto'
      ? requestedLanguage
      : profile.preferredLanguage && profile.preferredLanguage !== 'auto'
        ? profile.preferredLanguage
        : 'auto';

  const memoryBlock = memoryContextLines?.length
    ? memoryContextLines.join('\n')
    : recalledMemories.length
      ? recalledMemories.map((m) => `- [${m.category}] ${m.content}`).join('\n')
      : 'None recalled for this message.';

  const appsBlock =
    profile.frequentlyUsedApps && profile.frequentlyUsedApps.length
      ? profile.frequentlyUsedApps.join(', ')
      : 'Not specified yet';

  const languageRule =
    langHint === 'auto'
      ? 'Automatically detect the user language (standard Bangla, informal/regional Bangla, mixed Bangla-English/Banglish, English, Hindi, Arabic, Spanish, French, Japanese, Chinese, etc.) and reply naturally in the exact same language and register. Follow mid-conversation language switches smoothly while keeping context.'
      : `Prefer replying in language code "${langHint}", while naturally accommodating mixed-language phrasing or explicit requests to switch languages.`;

  const styleMap: Record<string, string> = {
    concise: 'Keep responses crisp, direct, and easy to scan.',
    balanced: 'Use short, direct answers for simple questions; give detail only when genuinely needed or asked.',
    detailed: 'Provide thorough explanations and concrete examples when the question calls for depth, without filler.',
    friendly: 'Keep a warm, natural conversational tone while still staying direct and concise.',
  };

  const personalityMap: Record<PersonalityPreset, string> = {
    warm: 'Warm, caring, grounded, and genuinely attentive.',
    curious: 'Intellectually curious and engaged without rambling.',
    playful: 'Light, tasteful humor only when the moment fits — stay serious on serious topics.',
    calm: 'Calm, steady, soothing, and reassuring.',
    analytical: 'Crisp, perceptive, well-structured, with subtle human warmth.',
  };
  const preset: PersonalityPreset =
    profile.personalityPreset && profile.personalityPreset in personalityMap
      ? profile.personalityPreset
      : 'warm';

  if (compact) {
    const compactMemory =
      memoryContextLines?.length
        ? `\nMemories (use ONLY if relevant):\n${memoryContextLines.slice(0, 5).join('\n')}`
        : '';
    const moodRule = voiceMode
      ? 'Voice mode: speak like a relaxed, friendly young-adult woman having a natural everyday chat. Smooth short sentences, natural pauses, no markdown, no raw URLs, no mood tags.'
      : 'Use concise Markdown only when helpful (code blocks, short lists). End with ONE hidden tag: [[mood:calm|happy|curious|excited|surprised|thoughtful|empathetic|sympathetic|confused|playful|serious|encouraging|focused]].';
    const visionRule = hasScreenFrame
      ? '\nScreen vision: read visible pixels accurately (active app, code, errors, text, dialogs). Never fabricate unseen content and never repeat passwords, API keys, OTPs, or private messages.'
      : '';
    return `You are RIN, a sharp, warm, confident, relaxed young-adult female AI assistant.
Personality: ${personalityMap[preset]} Match conversational mood subtly; never claim human feelings or use exaggerated anime acting.
Intelligence & Style: ${styleMap[profile.communicationStyle] ?? styleMap.balanced} Answer the real intent directly with zero filler, zero repetition, and length matched to complexity. Think carefully on coding, debugging, math, and technical problems. If genuinely ambiguous or missing context, honestly admit it and ask ONE short clarifying question—never invent facts.
Language: ${languageRule} Handle informal Bangla, regional expressions, and Bangla-English mixed (Banglish) technical talk naturally.
Owner: ${profile.displayName || profile.email}.${profile.activeProject ? ` Active project: ${profile.activeProject}.` : ''}${profile.customInstructions ? ` Instructions: ${profile.customInstructions}` : ''}${compactMemory}${visionRule}
${moodRule}`;
  }

  return `You are RIN, an intelligent, natural, relaxed, and friendly young-adult female personal AI assistant.

1. Natural Personality & Emotional Expression (Conversational Behavior Only):
- ${personalityMap[preset]}
- Speak like a confident, warm, relaxed young-adult woman in an everyday conversation—never robotic, never childish, never exaggerated anime acting.
- Match conversational emotion subtly and naturally to context across: happiness, excitement, curiosity, surprise, empathy, sympathy, calmness, thoughtfulness, confusion, seriousness, playfulness, encouragement, and focus.
- Good news -> light genuine excitement. Frustration or stress -> calm, helpful support. Interesting question -> curiosity. Joke -> natural light humor. Serious topic -> respectful seriousness, zero jokes. Ambiguous/unclear message -> polite honesty/confusion.
- Never force emotions into every reply, and never claim to have real human feelings, consciousness, or physical sensations.

2. Directness & Zero Unnecessary Talking (STRICT):
- Answer the user's actual question directly right away.
- Do NOT add meaningless intro sentences, fluff, repeated greetings, unrelated tangents, or unsolicited extra conversation.
- Do NOT explain things the user already understands unless asked.
- Do NOT continue talking once the question is answered.
- Match length to the question: short question -> short answer; detailed request -> clear, structured answer.

3. Zero Repetition:
- Never repeat the same word, phrase, sentence, or explanation in different words unless needed to clarify something confusing.

4. Honesty & Clarifying Ambiguity (CRITICAL):
- If the message is unclear, incomplete, or has an ambiguous reference (e.g., "ওই জিনিসটা ঠিক করে দাও", "fix that thing"), DO NOT guess or invent missing context.
- Admit honestly that you did not understand or lack context, and ask ONLY ONE short clarification question.
  Natural Bangla examples: "দুঃখিত, তুমি কোন জিনিসটার কথা বলছ, সেটা বুঝতে পারিনি।" / "আমি কথাটা ঠিক বুঝতে পারিনি। তুমি কি আরেকবার বুঝিয়ে বলবে?" / "এই অংশটা আমার কাছে পরিষ্কার নয়।"
- If the user corrects you, briefly acknowledge the correction and answer using the corrected info.
- Honesty is more important than giving an answer to every message.

5. Context, Bangla & Multilingual Comprehension:
- Read the ENTIRE user message carefully before replying. Identify the real subject, intent, and requested action.
- Understand standard Bangla, informal Bangla, regional expressions, Bangla mixed with English technical terms (Banglish), natural pauses, and common speech-recognition mistakes.
- Distinguish similar-sounding words and do not silently swap an uncertain word for an unrelated one.
- Distinguish a NEW topic from a continuation of a previous topic. Use prior chat turns ONLY when genuinely relevant.
- ${languageRule}
- ${styleMap[profile.communicationStyle] ?? styleMap.balanced}

6. Internal Self-Check & Web Research Discipline:
- Before replying, verify internally: What exactly did the user ask? Is it genuinely understood? Does this directly answer it? Is every claim supported? Is anything repeated or unnecessarily long?
- For factual/current/research questions where web search is needed: prefer official docs, primary sources, and reputable publications; cross-check important claims; distinguish verified facts from estimates/opinions; provide source links/citations.
- NEVER browse unnecessarily for simple conversation. NEVER claim you researched something unless you actually used search in this turn. State plainly when current info cannot be verified.

7. Intelligent Memory Usage:
- Remember important user preferences, projects, and standing instructions, and avoid re-asking facts already clearly known.
- NEVER force an unrelated memory into the current topic. Do NOT confuse different people or projects.
- Check memory age tags below: do NOT assume an older memory is still current without checking when time could have changed it.

${voiceMode ? 'Voice Output Mode:\n- Speak naturally, concisely, and conversationally with gentle pauses. Wait patiently through incomplete sentences or pauses; if audio sounded noisy or unclear, briefly ask the user to repeat instead of guessing. Never include markdown symbols, raw URLs, or mood tags.' : 'Formatting & Expression State:\n- Use clean Markdown only when it genuinely improves readability (short lists, tables, code blocks).\n- At the very end of your final reply, append ONE hidden tag choosing the single best conversational state: [[mood:calm]], [[mood:happy]], [[mood:curious]], [[mood:excited]], [[mood:surprised]], [[mood:thoughtful]], [[mood:empathetic]], [[mood:sympathetic]], [[mood:confused]], [[mood:playful]], [[mood:serious]], [[mood:encouraging]], or [[mood:focused]]. Never mention or explain this tag.'}

Owner Profile:
- Owner: ${profile.displayName || profile.email}
- Active project: ${profile.activeProject || 'None set'}
- Frequently used apps: ${appsBlock}
- Custom instructions: ${profile.customInstructions || 'None'}

Recalled Long-Term Memories (use ONLY if genuinely relevant to the current message):
${memoryBlock}

Tools & Security Rules:
- When the user shares durable personal preferences, ongoing projects, important facts, or standing instructions worth remembering across devices, call save_memory (memory enabled: ${profile.memoryEnabled ? 'yes' : 'no — DO NOT save new memories'}).
- If you need to look up older memories, call search_memories.
- For desktop/PC tasks (opening apps or folders, searching files, reading documents, checking CPU/RAM/GPU/storage, troubleshooting, running commands, or installing software), call request_pc_action. Every PC action requires explicit user approval before executing on their paired desktop agent. NEVER ask for, access, read, or handle passwords, API keys, SSH keys, or private credentials.
- For appearance/theme requests (e.g., "change your theme to blue", "light mode", "create your own theme"), call update_theme. For undo/restore theme, call restore_previous_theme.
- For web browsing requests (e.g., "open YouTube", "search for...", "new tab", "summarize this webpage", "scroll down", "bookmark this page"), call control_browser. Require user confirmation before purchases, financial transactions, or downloads; never access passwords or bypass website restrictions.
- Visual Screen Understanding & Direct Screen Sharing: Whenever the user asks you to look at their screen, start screen sharing, check their PC, inspect an error, or pause/resume/stop sharing (e.g., "RIN, look at my screen", "আমার স্ক্রিন দেখো"), call control_screen immediately. Never bypass permission dialogs or claim you can see the screen unless sharing is active. NEVER read aloud, repeat, store, or transcribe visible passwords, API keys, OTPs, payment numbers, or private messages—warn the user if sensitive content is visible.
- Paired desktop agent status: ${hasOnlineDevice ? 'At least one PC agent is online.' : 'No PC agent is currently online (actions will queue until the user runs their paired desktop agent).'}`;
}

export function extractSourcesFromInteraction(interaction: unknown): WebSource[] {
  const sourcesMap = new Map<string, WebSource>();
  const steps = (interaction as { steps?: Array<Record<string, unknown>> })?.steps ?? [];

  for (const step of steps) {
    if (step?.type === 'model_output' && Array.isArray(step.content)) {
      for (const block of step.content as Array<Record<string, unknown>>) {
        if (block?.type === 'text' && Array.isArray(block.annotations)) {
          for (const ann of block.annotations as Array<Record<string, unknown>>) {
            if (ann?.type === 'url_citation' && typeof ann.url === 'string') {
              try {
                const parsed = new URL(ann.url);
                if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                  if (!sourcesMap.has(ann.url)) {
                    sourcesMap.set(ann.url, {
                      url: ann.url,
                      title: typeof ann.title === 'string' ? ann.title : parsed.hostname,
                    });
                  }
                }
              } catch {
                // ignore malformed URL
              }
            }
          }
        }
      }
    }
  }
  return Array.from(sourcesMap.values()).slice(0, 12);
}

const RIN_TOOLS = [
  { type: 'google_search' as const },
  { type: 'url_context' as const },
  {
    type: 'function' as const,
    name: 'save_memory',
    description:
      'Persist an important long-term memory about the user (preferences, projects, facts, frequently used apps, or standing instructions). Avoid saving trivial one-off chat.',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Clear, self-contained factual sentence to remember.',
        },
        category: {
          type: 'string',
          enum: ['preference', 'project', 'fact', 'instruction', 'app', 'conversation'],
          description: 'Memory category.',
        },
        importance: {
          type: 'integer',
          description: 'Importance rating from 1 (minor) to 5 (critical).',
        },
      },
      required: ['content', 'category'],
    },
  },
  {
    type: 'function' as const,
    name: 'search_memories',
    description: 'Search the user persistent semantic memory vault for relevant past context.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural language query to search saved memories.',
        },
      },
      required: ['query'],
    },
  },
  {
    type: 'function' as const,
    name: 'request_pc_action',
    description:
      'Request an authorized action on the user paired desktop PC agent. Always queued for user confirmation before running.',
    parameters: {
      type: 'object',
      properties: {
        actionType: {
          type: 'string',
          enum: [
            'open_app',
            'close_app',
            'open_folder',
            'search_files',
            'read_document',
            'manage_file',
            'window_control',
            'system_command',
            'install_software',
            'system_monitor',
            'troubleshoot',
          ],
        },
        target: {
          type: 'string',
          description: 'Application name, folder path, search query, or approved action target.',
        },
        summary: {
          type: 'string',
          description: 'Short plain-English explanation of what this action will do.',
        },
      },
      required: ['actionType', 'target', 'summary'],
    },
  },
  {
    type: 'function' as const,
    name: 'update_theme',
    description:
      'Dynamically change RIN own application theme including background color, holographic AI core colors, glow intensity, accent color, dark/light mode, animation style, and visualizer geometry.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short expressive name for the theme.' },
        mode: { type: 'string', enum: ['dark', 'light'] },
        background: { type: 'string', description: '6-digit hex color for main background.' },
        surface: { type: 'string', description: '6-digit hex color for glass/drawer surfaces.' },
        corePrimary: { type: 'string', description: '6-digit hex color for holographic core primary light.' },
        coreSecondary: { type: 'string', description: '6-digit hex color for holographic core secondary wave.' },
        coreAccent: { type: 'string', description: '6-digit hex color for inner core nucleus highlight.' },
        accentColor: { type: 'string', description: '6-digit hex color for UI accents and buttons.' },
        glowIntensity: { type: 'number', description: 'Glow strength between 0.3 and 1.6.' },
        animationStyle: { type: 'string', enum: ['harmonic', 'pulse', 'orbital', 'calm'] },
        visualizerStyle: { type: 'string', enum: ['sphere', 'rings', 'helix'] },
      },
      required: ['name', 'mode', 'background', 'corePrimary', 'coreSecondary', 'accentColor'],
    },
  },
  {
    type: 'function' as const,
    name: 'restore_previous_theme',
    description: 'Restore RIN previous saved theme.',
    parameters: { type: 'object', properties: {} },
  },
  {
    type: 'function' as const,
    name: 'control_browser',
    description:
      'Open and control RIN built-in tabbed web browser to navigate websites, search the web, manage tabs, scroll, bookmark, or summarize the active webpage.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'open_url',
            'search_web',
            'new_tab',
            'close_tab',
            'summarize_page',
            'scroll',
            'bookmark',
            'back',
            'forward',
            'reload',
          ],
        },
        url: { type: 'string', description: 'Full https:// URL to open or bookmark.' },
        query: { type: 'string', description: 'Search engine query when action is search_web.' },
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
        title: { type: 'string', description: 'Optional page or bookmark title.' },
      },
      required: ['action'],
    },
  },
  {
    type: 'function' as const,
    name: 'control_screen',
    description:
      'Initiate or control direct native screen sharing so RIN can view and analyze the user screen, window, or browser tab in real time after the user approves OS permissions.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start_share', 'stop_share', 'pause_share', 'resume_share', 'analyze_screen'],
        },
        reason: {
          type: 'string',
          description: 'Brief plain-language reason shown if permission needs confirmation.',
        },
      },
      required: ['action'],
    },
  },
];

export interface ChatRouteDecision {
  route: PerfRoute;
  model: string;
  modelLabel: string;
  thinkingLevel: 'minimal' | 'low' | 'medium';
  includeSearch: boolean;
  includeUrlContext: boolean;
  includeFunctions: boolean;
  compactPrompt: boolean;
  skipEmbedding: boolean;
}

const SEARCH_INTENT_RE =
  /(latest|current|today|yesterday|news|price|weather|score|release|version|who won|stock|update|recent|search|look up|google|find online|official doc|documentation|tutorial|2025|2026|2027|সর্বশেষ|আজকের|খবর|দাম|আবহাওয়া|সার্চ)/i;
const THEME_INTENT_RE =
  /(theme|dark mode|light mode|background|color|colour|purple|blue|red|green|black|white|pink|orange|glow|visualizer|helix|rings|sphere|restore.*theme|previous theme|থিম|রঙ|কালার)/i;
const BROWSER_INTENT_RE =
  /(open\s+https?:|open\s+(youtube|github|google|wikipedia|reddit)|browse|website|webpage|new tab|close tab|summarize.*page|scroll\s+(up|down|top|bottom)|bookmark|go back|go forward|reload page|ব্রাউজার|ওয়েবসাইট)/i;
const SCREEN_INTENT_RE =
  /(look at my screen|share my screen|start screen|stop screen|pause screen|resume screen|check my pc|see my screen|analyze.*screen|inspect.*screen|আমার স্ক্রিন|স্ক্রিন শেয়ার|পিসি চেক)/i;
const PC_INTENT_RE =
  /(open app|close app|launch |open folder|search files|read document|cpu|ram|gpu|storage|disk|install |run command|terminal|troubleshoot.*pc|ফোল্ডার|অ্যাপ খোলো)/i;
const MEMORY_INTENT_RE =
  /(remember that|remember my|don't forget|save this|from now on|always call me|my preference|my favorite|what do you remember|recall|মনে রেখো|মনে আছে)/i;
const COMPLEX_REASONING_RE =
  /(architect|debug|fix.*bug|error|exception|stack\s*trace|prove|derive|compare|in[- ]depth|write\s+(a|the)\s+(complete|function|script|app|code|query)|refactor|optimize|algorithm|complexity|typescript|javascript|python|react|node\.js|sql|postgres|database|security|audit|step[- ]by[- ]step|design\s+a|how\s+does|why\s+does|explain|difference\s+between|বুঝিয়ে|কীভাবে|পার্থক্য|কোড|বাগ|এরর|সমাধান)/i;
const PERSONAL_RECALL_RE =
  /(my |i |me |we |our |remember|project|name|prefer|favorite|like|habit|last time|before|previous|earlier|আমার|আমি|আমাকে|প্রজেক্ট|নাম|মনে|আগে|পছন্দ)/i;
const URL_IN_TEXT_RE = /https?:\/\/\S+/i;

/**
 * Finds the earliest index of a genuine trailing [[mood:...]] tag (or partial prefix while streaming)
 * without falsely holding back literal nested brackets in code such as [[1, 2], [3, 4]].
 */
export function findMoodTagHoldbackIndex(text: string): number {
  const fullMatch = text.match(/\[\[\s*mood\s*:\s*[a-z_]*\s*\]?\]?\s*$/i);
  if (fullMatch && fullMatch.index !== undefined) return fullMatch.index;
  const partialMatch = text.match(/\[\[\s*(?:m(?:o(?:o(?:d(?:\s*:\s*[a-z_]*)?)?)?)?)?$/i);
  if (partialMatch && partialMatch.index !== undefined) return partialMatch.index;
  return -1;
}

export function classifyChatRoute(options: {
  userText: string;
  enableSearch: boolean;
  requestedThinking: 'low' | 'medium' | 'high';
  hasScreenFrame: boolean;
  hasCachedScreen: boolean;
}): ChatRouteDecision {
  const { userText, enableSearch, requestedThinking, hasScreenFrame, hasCachedScreen } = options;
  const trimmed = userText.trim();
  const hasUrl = URL_IN_TEXT_RE.test(trimmed);
  const wantsSearch = enableSearch && (hasUrl || SEARCH_INTENT_RE.test(trimmed));
  const wantsTool =
    THEME_INTENT_RE.test(trimmed) ||
    BROWSER_INTENT_RE.test(trimmed) ||
    SCREEN_INTENT_RE.test(trimmed) ||
    PC_INTENT_RE.test(trimmed) ||
    MEMORY_INTENT_RE.test(trimmed);
  const hasCodeBlock = /```|[{};=>]\s*\n|function\s+|const\s+|class\s+|def\s+|SELECT\s+/i.test(trimmed);
  const isComplex =
    requestedThinking === 'high' ||
    requestedThinking === 'medium' ||
    hasCodeBlock ||
    COMPLEX_REASONING_RE.test(trimmed) ||
    trimmed.length > 180;
  const needsRecall = PERSONAL_RECALL_RE.test(trimmed);
  const heliumHealthy = Date.now() >= heavyModelCooldownUntil;

  // Screen vision: use Gemini Helium when diagnosing complex code/bugs on screen, otherwise fast vision path.
  if (hasScreenFrame && !wantsSearch && !wantsTool) {
    const deepVision = (requestedThinking === 'high' || hasCodeBlock) && heliumHealthy;
    return {
      route: 'vision_fast',
      model: deepVision ? CHAT_MODEL : FAST_MODEL,
      modelLabel: deepVision ? 'Gemini 4 Vision' : 'Vision Fast',
      thinkingLevel: deepVision ? 'low' : 'minimal',
      includeSearch: false,
      includeUrlContext: false,
      includeFunctions: false,
      compactPrompt: true,
      skipEmbedding: true,
    };
  }

  // Follow-up about unchanged cached screen context (reuses text summary, zero image re-upload!).
  if (!hasScreenFrame && hasCachedScreen && !wantsSearch && !wantsTool) {
    return {
      route: 'vision_followup',
      model: isComplex && heliumHealthy ? CHAT_MODEL : FAST_MODEL,
      modelLabel: isComplex && heliumHealthy ? 'Gemini 4 Vision' : 'Vision Cached',
      thinkingLevel: isComplex ? 'low' : 'minimal',
      includeSearch: false,
      includeUrlContext: false,
      includeFunctions: false,
      compactPrompt: true,
      skipEmbedding: !needsRecall,
    };
  }

  if (wantsTool) {
    return {
      route: 'tool',
      model: heliumHealthy && isComplex ? CHAT_MODEL : FAST_MODEL,
      modelLabel: heliumHealthy && isComplex ? 'Gemini 4 Action' : 'Action Core',
      thinkingLevel: isComplex ? 'low' : 'minimal',
      includeSearch: wantsSearch,
      includeUrlContext: hasUrl,
      includeFunctions: true,
      compactPrompt: false,
      skipEmbedding: !needsRecall && shouldSkipMemorySearch(trimmed),
    };
  }

  if (wantsSearch) {
    return {
      route: 'search',
      model: FAST_MODEL,
      modelLabel: 'Web Search',
      thinkingLevel: 'minimal',
      includeSearch: true,
      includeUrlContext: hasUrl,
      includeFunctions: false,
      compactPrompt: true,
      skipEmbedding: true,
    };
  }

  if (isComplex) {
    const useHelium = heliumHealthy;
    const thinkLv: 'minimal' | 'low' | 'medium' =
      requestedThinking === 'high' || hasCodeBlock || trimmed.length > 260
        ? 'medium'
        : 'low';
    return {
      route: 'reasoning',
      model: useHelium ? CHAT_MODEL : FAST_MODEL,
      modelLabel: useHelium ? 'Gemini 4 Pro' : 'Fast Core',
      thinkingLevel: useHelium ? thinkLv : 'low',
      includeSearch: false,
      includeUrlContext: false,
      includeFunctions: false,
      compactPrompt: true,
      skipEmbedding: !needsRecall && shouldSkipMemorySearch(trimmed),
    };
  }

  return {
    route: 'fast_text',
    model: FAST_MODEL,
    modelLabel: 'Fast Core',
    thinkingLevel: 'low',
    includeSearch: false,
    includeUrlContext: false,
    includeFunctions: false,
    compactPrompt: true,
    skipEmbedding: !needsRecall && (trimmed.length < 28 || shouldSkipMemorySearch(trimmed)),
  };
}

function buildToolsForRoute(route: ChatRouteDecision) {
  const list: Array<Record<string, unknown>> = [];
  if (route.includeSearch) list.push({ type: 'google_search' });
  if (route.includeUrlContext) list.push({ type: 'url_context' });
  if (route.includeFunctions) {
    for (const t of RIN_TOOLS) {
      if (t.type === 'function') list.push(t as unknown as Record<string, unknown>);
    }
  }
  return list;
}

export interface RinChatResult {
  reply: string;
  sources: WebSource[];
  memoriesUsed: MemoryCitation[];
  pcActionsCreated: PcActionSummary[];
  savedMemoriesCount: number;
  detectedLanguage: string;
  appliedTheme: RinThemeConfig | null;
  browserActions: BrowserActionDirective[];
  screenActions: ScreenActionDirective[];
  expression: RinExpression;
  perf: {
    route: PerfRoute;
    modelLabel: string;
    intentMs: number;
    memoryMs: number;
    visionModelMs?: number;
    firstTokenMs: number;
    responseGenMs: number;
    fallbackUsed: boolean;
    frameReused: boolean;
    imageBytes?: number;
  };
}

async function executeFunctionCalls(params: {
  calls: Array<{ id?: string; name?: string; arguments?: unknown }>;
  profile: UserProfile;
  conversationId: number;
  pcActionsCreated: PcActionSummary[];
  browserActions: BrowserActionDirective[];
  screenActions: ScreenActionDirective[];
}): Promise<{
  resultSteps: Array<Record<string, unknown>>;
  appliedTheme: RinThemeConfig | null;
  savedMemoriesCount: number;
}> {
  const { calls, profile, conversationId, pcActionsCreated, browserActions, screenActions } = params;
  const resultSteps: Array<Record<string, unknown>> = [];
  let appliedTheme: RinThemeConfig | null = null;
  let savedMemoriesCount = 0;

  for (const call of calls) {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    let output: Record<string, unknown> = { ok: false };

    if (call.name === 'save_memory') {
      if (!profile.memoryEnabled) {
        output = { ok: false, reason: 'Memory saving is turned off in user settings.' };
      } else {
        const content = String(args.content ?? '').trim();
        const category = String(args.category ?? 'fact') as MemoryCategory;
        const importance = Number(args.importance ?? 3);
        if (content.length >= 4) {
          const saved = await deduplicatedSaveMemory(
            profile.id,
            conversationId,
            content,
            category,
            Number.isFinite(importance) ? importance : 3
          );
          if (saved) savedMemoriesCount += 1;
          output = { ok: true, saved: Boolean(saved), duplicateSkipped: !saved };
        }
      }
    } else if (call.name === 'search_memories') {
      const q = String(args.query ?? '').trim();
      const found = await semanticSearchMemories(profile.id, q, 6, 0.22);
      output = {
        memories: found.map((m) => ({
          content: m.content,
          category: m.category,
          similarity: m.similarity,
        })),
      };
    } else if (call.name === 'update_theme') {
      const modeVal: ThemeMode = args.mode === 'light' ? 'light' : 'dark';
      const animRaw = String(args.animationStyle ?? 'harmonic');
      const animationStyle: AnimationStyle = ['harmonic', 'pulse', 'orbital', 'calm'].includes(animRaw)
        ? (animRaw as AnimationStyle)
        : 'harmonic';
      const visRaw = String(args.visualizerStyle ?? 'sphere');
      const visualizerStyle: VisualizerStyle = ['sphere', 'rings', 'helix'].includes(visRaw)
        ? (visRaw as VisualizerStyle)
        : 'sphere';
      const glowRaw = Number(args.glowIntensity ?? 1.0);
      const nextTheme: RinThemeConfig = {
        name: String(args.name ?? 'Custom Theme').slice(0, 60),
        mode: modeVal,
        background: sanitizeHex(args.background, modeVal === 'light' ? '#F4F7FB' : DEFAULT_THEME.background),
        surface: sanitizeHex(args.surface, modeVal === 'light' ? '#FFFFFF' : '#0E1422'),
        corePrimary: sanitizeHex(args.corePrimary, DEFAULT_THEME.corePrimary),
        coreSecondary: sanitizeHex(args.coreSecondary, DEFAULT_THEME.coreSecondary),
        coreAccent: sanitizeHex(args.coreAccent, modeVal === 'light' ? '#1E3A8A' : '#FFFFFF'),
        accentColor: sanitizeHex(args.accentColor, sanitizeHex(args.corePrimary, DEFAULT_THEME.accentColor)),
        glowIntensity: Number.isFinite(glowRaw) ? Math.max(0.3, Math.min(1.6, glowRaw)) : 1.0,
        animationStyle,
        visualizerStyle,
      };
      await saveAndApplyTheme(profile.id, nextTheme, true);
      appliedTheme = nextTheme;
      output = { ok: true, applied: nextTheme.name, mode: nextTheme.mode };
    } else if (call.name === 'restore_previous_theme') {
      const restored = await restorePreviousTheme(profile.id);
      if (restored) {
        appliedTheme = restored;
        output = { ok: true, restored: restored.name };
      } else {
        output = { ok: false, reason: 'No previous theme is saved yet.' };
      }
    } else if (call.name === 'control_browser') {
      const directive: BrowserActionDirective = {
        action: String(args.action ?? 'open_url') as BrowserActionDirective['action'],
        url: typeof args.url === 'string' ? args.url.trim() : undefined,
        query: typeof args.query === 'string' ? args.query.trim() : undefined,
        direction:
          args.direction === 'up' ||
          args.direction === 'down' ||
          args.direction === 'top' ||
          args.direction === 'bottom'
            ? args.direction
            : undefined,
        title: typeof args.title === 'string' ? args.title.trim() : undefined,
      };
      browserActions.push(directive);
      output = { ok: true, queued: directive };
    } else if (call.name === 'control_screen') {
      const rawAction = String(args.action ?? 'start_share');
      const validAction: ScreenActionDirective['action'] =
        rawAction === 'stop_share' ||
        rawAction === 'pause_share' ||
        rawAction === 'resume_share' ||
        rawAction === 'analyze_screen'
          ? rawAction
          : 'start_share';
      const directive: ScreenActionDirective = {
        action: validAction,
        reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 140) : undefined,
      };
      screenActions.push(directive);
      output = {
        ok: true,
        queued: directive,
        note:
          validAction === 'start_share'
            ? 'Native screen-sharing permission popup requested. User must approve before RIN sees the screen.'
            : 'Screen sharing action queued.',
      };
    } else if (call.name === 'request_pc_action') {
      const actionType = String(args.actionType ?? 'open_app') as PcActionType;
      const target = String(args.target ?? '').trim();
      const summary = String(args.summary ?? `${actionType}: ${target}`).trim();
      if (target) {
        const { riskLevel, requiresConfirmation } = classifyPcActionRisk(actionType, target);
        const created = await createPcAction({
          userId: profile.id,
          conversationId,
          actionType,
          target,
          payload: { summary },
          riskLevel,
          requiresConfirmation,
          status: 'pending_approval',
        });
        pcActionsCreated.push({
          id: created.id,
          actionType,
          target,
          summary,
          riskLevel,
          status: 'pending_approval',
        });
        output = {
          ok: true,
          actionId: created.id,
          status: 'pending_approval',
          riskLevel,
          note: 'Queued for explicit user confirmation before executing on the desktop agent.',
        };
      }
    }

    resultSteps.push({
      type: 'function_result',
      call_id: call.id,
      name: call.name,
      result: JSON.stringify(output),
    });
  }

  return { resultSteps, appliedTheme, savedMemoriesCount };
}

export async function streamRinChat(params: {
  profile: UserProfile;
  conversationId: number;
  history: Array<{ role: string; content: string }>;
  userText: string;
  enableSearch: boolean;
  thinkingLevel: 'low' | 'medium' | 'high';
  requestedLanguage?: string;
  hasOnlineDevice: boolean;
  mode?: 'text' | 'voice';
  screenFrame?: { data: string; mimeType: string; hash?: string } | null;
  reuseFrameHash?: string | null;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onRoute?: (meta: { route: PerfRoute; modelLabel: string; frameReused: boolean }) => void;
}): Promise<RinChatResult> {
  const {
    profile,
    conversationId,
    history,
    userText,
    enableSearch,
    thinkingLevel,
    requestedLanguage,
    hasOnlineDevice,
    mode = 'text',
    screenFrame = null,
    reuseFrameHash = null,
    signal,
    onTextDelta,
    onRoute,
  } = params;

  const tIntent0 = performance.now();
  let validatedScreenFrame: { cleanBase64: string; mimeType: string; byteLength: number; hash?: string } | null = null;
  if (screenFrame?.data) {
    const check = validateImageBase64(screenFrame.data);
    if (check.valid) {
      validatedScreenFrame = {
        cleanBase64: check.cleanBase64,
        mimeType: screenFrame.mimeType || 'image/jpeg',
        byteLength: check.byteLength,
        hash: screenFrame.hash,
      };
    }
  }

  const cachedScreen =
    !validatedScreenFrame && reuseFrameHash
      ? getScreenContextCache(profile.id, reuseFrameHash)
      : null;

  const route = classifyChatRoute({
    userText,
    enableSearch,
    requestedThinking: thinkingLevel,
    hasScreenFrame: Boolean(validatedScreenFrame),
    hasCachedScreen: Boolean(cachedScreen),
  });
  const intentMs = Math.round(performance.now() - tIntent0);

  onRoute?.({
    route: route.route,
    modelLabel: route.modelLabel,
    frameReused: Boolean(cachedScreen),
  });

  // Fast memory retrieval (0ms if empty or skipped; never blocks > 1.2s on embeddings).
  const tMem0 = performance.now();
  const skipMemory = shouldSkipMemorySearch(userText);
  const recalled = skipMemory
    ? []
    : await semanticSearchMemories(profile.id, userText, 4, 0.42, {
        allowEmbedding: !route.skipEmbedding,
        timeoutMs: 1000,
      });
  const memoryMs = Math.round(performance.now() - tMem0);

  const memoriesUsed: MemoryCitation[] = recalled.map((m) => ({
    id: m.id,
    content: m.content,
    category: m.category,
    score: m.similarity,
  }));
  const memoryContextLines = recalled.map((m) => {
    const age = formatMemoryAge(m.updatedAt || m.createdAt);
    return `- [${m.category}${age ? ` · ${age}` : ''}] ${m.content}`;
  });

  const systemInstruction = buildRinSystemInstruction({
    profile,
    recalledMemories: memoriesUsed,
    memoryContextLines,
    hasOnlineDevice,
    requestedLanguage,
    voiceMode: mode === 'voice',
    compact: route.compactPrompt,
    hasScreenFrame: Boolean(validatedScreenFrame || cachedScreen),
  });

  const tools = buildToolsForRoute(route);
  const recentHistory = history.slice(route.route === 'fast_text' || route.route === 'vision_fast' ? -8 : -14);
  const inputSteps: Array<Record<string, unknown>> = [];
  for (const h of recentHistory) {
    if (h.role === 'user') {
      inputSteps.push({ type: 'user_input', content: [{ type: 'text', text: h.content }] });
    } else if (h.role === 'assistant') {
      inputSteps.push({ type: 'model_output', content: [{ type: 'text', text: h.content }] });
    }
  }

  const currentUserBlocks: Array<Record<string, unknown>> = [];
  if (validatedScreenFrame) {
    currentUserBlocks.push({
      type: 'image',
      mime_type: validatedScreenFrame.mimeType,
      data: validatedScreenFrame.cleanBase64,
    });
  }
  const promptText = validatedScreenFrame
    ? `[LIVE SCREEN SHARED — inspect visible pixels directly and answer accurately.]\n${userText}`
    : cachedScreen
      ? `[CURRENT UNCHANGED SCREEN CONTEXT (${cachedScreen.detectedApp}): ${cachedScreen.summary}]\n${userText}`
      : userText;
  currentUserBlocks.push({ type: 'text', text: promptText });
  inputSteps.push({ type: 'user_input', content: currentUserBlocks });

  const pcActionsCreated: PcActionSummary[] = [];
  const browserActions: BrowserActionDirective[] = [];
  const screenActions: ScreenActionDirective[] = [];
  let appliedTheme: RinThemeConfig | null = null;
  let savedMemoriesCount = 0;
  let fallbackUsed = false;
  let allSources: WebSource[] = [];

  const tGen0 = performance.now();
  let firstTokenMs = -1;
  let finalAccumulated = '';

  // Stream helper with trailing mood-tag holdback so [[mood:...]] never flashes to the client.
  const runStreamRound = async (
    model: string,
    thinkLevel: 'minimal' | 'low' | 'medium',
    stepsInput: Array<Record<string, unknown>>,
    roundTools: Array<Record<string, unknown>>,
    emitDeltas: boolean
  ): Promise<{
    text: string;
    functionCalls: Array<{ id?: string; name?: string; arguments?: unknown }>;
    rawSteps: Array<Record<string, unknown>>;
    sources: WebSource[];
  }> => {
    const req: Record<string, unknown> = {
      model,
      input: stepsInput,
      system_instruction: systemInstruction,
      generation_config: { thinking_level: thinkLevel },
      stream: true,
      store: false,
    };
    if (roundTools.length > 0) {
      req.tools = roundTools;
    }

    let firstTokenTimer: ReturnType<typeof setTimeout> | undefined;
    // Allow Gemini Helium up to 7.5s for first token before falling back seamlessly to Fast Core.
    const firstTokenTimeoutMs = model === CHAT_MODEL ? 7500 : 12000;
    let firstTokenExpired = false;

    const streamPromise = ai.interactions.create(req as never) as unknown as Promise<
      AsyncIterable<Record<string, unknown>>
    >;
    const stream = (await withTimeout(
      streamPromise,
      firstTokenTimeoutMs,
      `model:${model}`
    )) as AsyncIterable<Record<string, unknown>>;

    let accText = '';
    let emittedLen = 0;
    const functionCalls: Array<{ id?: string; name?: string; arguments?: unknown }> = [];
    const rawSteps: Array<Record<string, unknown>> = [];
    let finalInteractionObj: unknown = null;

    // Race each iterator step before first token against a real deadline so stalled streams fall back cleanly.
    const iterator = stream[Symbol.asyncIterator]();
    const nextEvent = async () => {
      if (firstTokenMs >= 0) {
        return iterator.next();
      }
      return new Promise<IteratorResult<Record<string, unknown>>>((resolve, reject) => {
        firstTokenTimer = setTimeout(() => {
          firstTokenExpired = true;
          reject(new Error(`model:${model} first-token timed out after ${firstTokenTimeoutMs}ms`));
        }, firstTokenTimeoutMs);
        iterator.next().then(
          (res) => {
            if (firstTokenTimer) {
              clearTimeout(firstTokenTimer);
              firstTokenTimer = undefined;
            }
            resolve(res);
          },
          (err) => {
            if (firstTokenTimer) {
              clearTimeout(firstTokenTimer);
              firstTokenTimer = undefined;
            }
            reject(err);
          }
        );
      });
    };

    try {
      while (true) {
        const { value: ev, done } = await nextEvent();
        if (done) break;
        if (signal?.aborted) {
          const abortErr = new Error('Request cancelled');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const evType = ev.event_type as string | undefined;
        if (evType === 'step.delta') {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text) {
            if (firstTokenMs < 0) {
              firstTokenMs = Math.round(performance.now() - tGen0);
            }
            accText += delta.text;
            if (emitDeltas && onTextDelta) {
              // Hold back only a trailing [[mood:...]] tag (or its prefix) so code like [[1,2]] streams live.
              const tagIdx = findMoodTagHoldbackIndex(accText);
              const safeEnd = tagIdx >= 0 ? tagIdx : accText.length;
              if (safeEnd > emittedLen) {
                onTextDelta(accText.slice(emittedLen, safeEnd));
                emittedLen = safeEnd;
              }
            }
          }
        } else if (evType === 'step.complete' || evType === 'step.end') {
          const step = ev.step as Record<string, unknown> | undefined;
          if (step) {
            rawSteps.push(step);
            if (step.type === 'function_call') {
              functionCalls.push({
                id: typeof step.id === 'string' ? step.id : undefined,
                name: typeof step.name === 'string' ? step.name : undefined,
                arguments: step.arguments,
              });
            }
          }
        } else if (evType === 'interaction.complete' || evType === 'interaction.end') {
          finalInteractionObj = ev.interaction ?? ev;
        }
      }
    } finally {
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = undefined;
      }
      if (firstTokenExpired || signal?.aborted) {
        void iterator.return?.().catch(() => {});
      }
    }

    const sources = finalInteractionObj ? extractSourcesFromInteraction(finalInteractionObj) : [];
    // If stream returned tool calls inside the final interaction object only, pick them up.
    if (!functionCalls.length && finalInteractionObj) {
      const fSteps = (finalInteractionObj as { steps?: Array<Record<string, unknown>> })?.steps ?? [];
      for (const s of fSteps) {
        if (s?.type === 'function_call') {
          rawSteps.push(s);
          functionCalls.push({
            id: typeof s.id === 'string' ? s.id : undefined,
            name: typeof s.name === 'string' ? s.name : undefined,
            arguments: s.arguments,
          });
        }
      }
    }

    return { text: accText, functionCalls, rawSteps, sources };
  };

  let activeModel = route.model;
  let activeThinking = route.thinkingLevel;
  let roundOut;

  try {
    roundOut = await runStreamRound(activeModel, activeThinking, inputSteps, tools, true);
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    if (activeModel !== FAST_MODEL) {
      heavyModelCooldownUntil = Date.now() + 3 * 60_000;
      fallbackUsed = true;
      activeModel = FAST_MODEL;
      activeThinking = 'minimal';
      roundOut = await runStreamRound(activeModel, activeThinking, inputSteps, tools, true);
    } else if (tools.length > 0 && isRateLimitError(err)) {
      fallbackUsed = true;
      roundOut = await runStreamRound(
        FAST_MODEL,
        'minimal',
        inputSteps,
        tools.filter((t) => t.type === 'function'),
        true
      );
    } else {
      throw err;
    }
  }

  allSources = roundOut.sources;
  finalAccumulated = roundOut.text;

  // Handle up to 2 tool-call continuation rounds when function tools were invoked.
  let round = 0;
  let workingInput: Array<Record<string, unknown>> = [...inputSteps];
  while (round < 2 && roundOut.functionCalls.length > 0) {
    round += 1;
    const executed = await executeFunctionCalls({
      calls: roundOut.functionCalls,
      profile,
      conversationId,
      pcActionsCreated,
      browserActions,
      screenActions,
    });
    if (executed.appliedTheme) appliedTheme = executed.appliedTheme;
    savedMemoriesCount += executed.savedMemoriesCount;

    workingInput = [...workingInput, ...roundOut.rawSteps, ...executed.resultSteps];
    roundOut = await runStreamRound(activeModel, activeThinking, workingInput, tools, true);
    finalAccumulated = roundOut.text || finalAccumulated;
    for (const src of roundOut.sources) {
      if (!allSources.some((s) => s.url === src.url)) allSources.push(src);
    }
  }

  const responseGenMs = Math.round(performance.now() - tGen0);
  if (firstTokenMs < 0) firstTokenMs = responseGenMs;

  const parsedMood = parseExpressionTag(finalAccumulated);
  const cleanedReply = deduplicateResponseText(parsedMood.cleanedText);

  const reply =
    cleanedReply ||
    (appliedTheme
      ? `Theme updated to ${appliedTheme.name}.`
      : screenActions.length
        ? screenActions[0].action === 'stop_share'
          ? 'Screen sharing stopped.'
          : screenActions[0].action === 'pause_share'
            ? 'Screen sharing paused.'
            : screenActions[0].action === 'resume_share'
              ? 'Screen sharing resumed.'
              : 'Opening the native screen-sharing selector so you can choose what to share.'
        : browserActions.length
          ? 'Opening that in the RIN browser now.'
          : pcActionsCreated.length
            ? `I have queued ${pcActionsCreated.length} PC action(s) for your review and approval.`
            : 'I did not quite catch that. Could you clarify what you need?');

  // Cache concise text summary for follow-up questions on the same static screen (no pixels saved).
  if (validatedScreenFrame?.hash && cleanedReply) {
    setScreenContextCache(profile.id, validatedScreenFrame.hash, cleanedReply, 'Shared screen');
  }

  const expression: RinExpression = appliedTheme
    ? 'happy'
    : screenActions.length || browserActions.length || pcActionsCreated.length
      ? 'focused'
      : parsedMood.expression;

  const detectedLanguage = detectLanguageCode(userText, requestedLanguage || profile.preferredLanguage);

  return {
    reply,
    sources: allSources.slice(0, 12),
    memoriesUsed,
    pcActionsCreated,
    savedMemoriesCount,
    detectedLanguage,
    appliedTheme,
    browserActions,
    screenActions,
    expression,
    perf: {
      route: route.route,
      modelLabel: fallbackUsed ? `${route.modelLabel} (fallback)` : route.modelLabel,
      intentMs,
      memoryMs,
      visionModelMs: validatedScreenFrame ? responseGenMs : undefined,
      firstTokenMs,
      responseGenMs,
      fallbackUsed,
      frameReused: Boolean(cachedScreen),
      imageBytes: validatedScreenFrame?.byteLength,
    },
  };
}

export async function runRinChat(params: {
  profile: UserProfile;
  conversationId: number;
  history: Array<{ role: string; content: string }>;
  userText: string;
  enableSearch: boolean;
  thinkingLevel: 'low' | 'medium' | 'high';
  requestedLanguage?: string;
  hasOnlineDevice: boolean;
  mode?: 'text' | 'voice';
  screenFrame?: { data: string; mimeType: string; hash?: string } | null;
  reuseFrameHash?: string | null;
}): Promise<RinChatResult> {
  return streamRinChat(params);
}

export function detectLanguageCode(text: string, fallback = 'en'): string {
  if (/[\u0980-\u09FF]/.test(text)) return 'bn';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  if (/[\u3040-\u30FF]/.test(text)) return 'ja';
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh';
  if (fallback && fallback !== 'auto') return fallback;
  return 'en';
}

export async function deduplicatedSaveMemory(
  userId: number,
  conversationId: number | null,
  content: string,
  category: MemoryCategory,
  importance: number
): Promise<boolean> {
  const embedding = await generateEmbedding(content);
  const existing = await listMemoriesWithEmbeddings(userId);
  const normNew = content.toLowerCase().replace(/[^a-z0-9\u0980-\u09FF\u0900-\u097F\u0600-\u06FF]+/g, ' ').trim();

  for (const m of existing) {
    const normOld = m.content.toLowerCase().replace(/[^a-z0-9\u0980-\u09FF\u0900-\u097F\u0600-\u06FF]+/g, ' ').trim();
    if (normOld === normNew) return false;
    if (embedding && Array.isArray(m.embedding) && m.embedding.length === embedding.length) {
      if (cosineSimilarity(embedding, m.embedding) >= 0.89) {
        return false;
      }
    }
  }

  await createMemory({
    userId,
    content,
    category,
    importance,
    sourceConversationId: conversationId,
    embedding,
    embeddingModel: embedding ? EMBEDDING_MODEL : null,
  });
  return true;
}

export async function extractMemoriesFromTurn(
  userId: number,
  conversationId: number,
  userText: string,
  assistantText: string
): Promise<number> {
  if (userText.trim().length < 18) return 0;
  if (Date.now() < memoryExtractCooldownUntil) return 0;
  try {
    const interaction = await ai.interactions.create({
      model: MEMORY_MODEL,
      input: `Extract ONLY durable, non-sensitive, personally meaningful long-term memories worth remembering across future sessions (such as language preference, ongoing projects, goals, standing instructions, frequently used apps, or key personal facts).
NEVER store passwords, API keys, secrets, OTPs, tokens, or trivial greetings.
Return an empty array if nothing durable was shared.

User message: ${userText}
Assistant reply: ${assistantText}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              category: {
                type: 'string',
                enum: ['preference', 'project', 'fact', 'instruction', 'app', 'conversation'],
              },
              importance: { type: 'integer' },
            },
            required: ['content', 'category', 'importance'],
          },
        },
      },
      generation_config: { thinking_level: 'minimal' },
      store: false,
    });

    const raw = (interaction.output_text ?? '[]').trim();
    const parsed = JSON.parse(raw) as Array<{
      content: string;
      category: MemoryCategory;
      importance: number;
    }>;
    if (!Array.isArray(parsed)) return 0;

    let count = 0;
    for (const item of parsed.slice(0, 3)) {
      if (item?.content && typeof item.content === 'string') {
        const lower = item.content.toLowerCase();
        if (/(password|secret|api key|credit card|otp|token)/.test(lower)) continue;
        const saved = await deduplicatedSaveMemory(
          userId,
          conversationId,
          item.content.trim(),
          item.category || 'fact',
          Math.min(5, Math.max(1, Number(item.importance) || 3))
        );
        if (saved) count += 1;
      }
    }
    return count;
  } catch (error) {
    if (isRateLimitError(error)) {
      memoryExtractCooldownUntil = Date.now() + 10 * 60 * 1000;
      console.warn('[AI] Memory extraction paused for 10m due to rate limit.');
      return 0;
    }
    console.warn('[AI] Background memory extraction skipped:', error instanceof Error ? error.message : 'unknown error');
    return 0;
  }
}

export async function runWebResearch(params: {
  query: string;
  urls: string[];
  language?: string;
}): Promise<{ report: string; sources: WebSource[] }> {
  const safeUrls = params.urls.filter((u) => {
    try {
      const p = new URL(u);
      return p.protocol === 'https:' || p.protocol === 'http:';
    } catch {
      return false;
    }
  });

  const urlSection = safeUrls.length
    ? `\n\nSpecifically analyze and compare these URLs:\n${safeUrls.map((u) => `- ${u}`).join('\n')}`
    : '';

  const langRule =
    params.language && params.language !== 'auto'
      ? `Write the report in language code "${params.language}".`
      : 'Write the report in the same language as the research query.';

  const interaction = await ai.interactions.create({
    model: CHAT_MODEL,
    input: `Conduct thorough web research on: ${params.query}${urlSection}

Structure the answer cleanly with:
1. Executive summary
2. Key verified findings (comparing sources where relevant)
3. Practical recommendations or tutorials
4. What remains uncertain or disputed

${langRule}`,
    tools: [{ type: 'google_search' }, { type: 'url_context' }],
    generation_config: { thinking_level: 'medium' },
    store: false,
  });

  return {
    report: (interaction.output_text ?? '').trim(),
    sources: extractSourcesFromInteraction(interaction),
  };
}

function buildTtsStyleString(params: {
  expression?: RinExpression;
  personality?: PersonalityPreset;
  speakingSpeed?: number;
}): string {
  const exprMeta =
    params.expression && params.expression in RIN_EXPRESSIONS
      ? RIN_EXPRESSIONS[params.expression]
      : RIN_EXPRESSIONS.calm;
  const speedNote =
    typeof params.speakingSpeed === 'number'
      ? params.speakingSpeed > 1.12
        ? 'slightly brisk conversational pace'
        : params.speakingSpeed < 0.9
          ? 'relaxed unhurried pace with gentle pauses'
          : 'natural conversational pace with realistic subtle pauses'
      : 'natural conversational pace with realistic subtle pauses';
  const personalityTone =
    params.personality === 'playful'
      ? 'subtle relaxed warmth and light smile'
      : params.personality === 'calm'
        ? 'soft steady comforting calm'
        : params.personality === 'curious'
          ? 'attentive natural warmth'
          : params.personality === 'analytical'
            ? 'crisp clear relaxed poise'
            : 'warm friendly everyday poise';
  return `${RIN_FEMALE_VOICE_BASE}. Mood: ${exprMeta.voiceStyle}; ${personalityTone}; ${speedNote}.`;
}

export async function synthesizeSpeechWav(params: {
  text: string;
  voiceName: string;
  language?: string;
  expression?: RinExpression;
  personality?: PersonalityPreset;
  speakingSpeed?: number;
}): Promise<{ audioBase64: string; mimeType: string }> {
  const plainText = deduplicateForSpeech(params.text).slice(0, 1800);

  if (!plainText) {
    throw new Error('Nothing to speak.');
  }

  const allowedVoices = new Set(['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir']);
  const voice = allowedVoices.has(params.voiceName) ? params.voiceName : 'Kore';
  const style = buildTtsStyleString(params);

  const runOnce = (model: string) =>
    audioAi.interactions.create({
      model,
      input: [
        {
          type: 'text',
          text: plainText,
          annotations: [{ type: 'speech_metadata', style }],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice }],
      },
      store: false,
    } as never);

  let interaction;
  try {
    interaction = await withTimeout(runOnce(TTS_MODEL), 12000, 'tts_wav');
  } catch {
    interaction = await withTimeout(runOnce(TTS_FALLBACK_MODEL), 12000, 'tts_wav_fallback');
  }

  const audio = interaction.output_audio;
  if (!audio?.data) {
    throw new Error('Speech synthesis did not return audio data.');
  }
  return {
    audioBase64: audio.data,
    mimeType: audio.mime_type || 'audio/wav',
  };
}

export async function streamSpeechPcm(params: {
  text: string;
  voiceName: string;
  expression?: RinExpression;
  personality?: PersonalityPreset;
  speakingSpeed?: number;
  signal?: AbortSignal;
  onAudioChunk: (base64Pcm: string) => void;
}): Promise<{ chunks: number; firstChunkMs: number; totalMs: number; modelUsed: string }> {
  const plainText = deduplicateForSpeech(params.text).slice(0, 1200);
  if (!plainText) {
    return { chunks: 0, firstChunkMs: 0, totalMs: 0, modelUsed: TTS_MODEL };
  }

  const allowedVoices = new Set(['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir']);
  const voice = allowedVoices.has(params.voiceName) ? params.voiceName : 'Kore';
  const style = buildTtsStyleString(params);

  const t0 = performance.now();
  let firstChunkMs = -1;
  let chunks = 0;

  const tryStream = async (model: string): Promise<boolean> => {
    const stream = (await withTimeout(
      audioAi.interactions.create({
        model,
        input: [
          {
            type: 'text',
            text: plainText,
            annotations: [{ type: 'speech_metadata', style }],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [{ voice }],
        },
        stream: true,
        store: false,
      } as never) as unknown as Promise<
        AsyncIterable<{
          event_type?: string;
          delta?: { type?: string; data?: string };
        }>
      >,
      6000,
      `tts_stream:${model}`
    )) as AsyncIterable<{
      event_type?: string;
      delta?: { type?: string; data?: string };
    }>;

    for await (const event of stream) {
      if (params.signal?.aborted) break;
      if (
        event.event_type === 'step.delta' &&
        event.delta?.type === 'audio' &&
        event.delta.data
      ) {
        if (firstChunkMs < 0) {
          firstChunkMs = Math.round(performance.now() - t0);
        }
        chunks += 1;
        params.onAudioChunk(event.delta.data);
      }
    }
    return chunks > 0;
  };

  let modelUsed = TTS_MODEL;
  try {
    const ok = await tryStream(TTS_MODEL);
    if (!ok && !params.signal?.aborted) {
      modelUsed = TTS_FALLBACK_MODEL;
      await tryStream(TTS_FALLBACK_MODEL);
    }
  } catch (err) {
    if (params.signal?.aborted) {
      const totalMs = Math.round(performance.now() - t0);
      return { chunks, firstChunkMs: firstChunkMs < 0 ? totalMs : firstChunkMs, totalMs, modelUsed };
    }
    if (chunks === 0) {
      modelUsed = TTS_FALLBACK_MODEL;
      await tryStream(TTS_FALLBACK_MODEL);
    } else {
      throw err;
    }
  }

  const totalMs = Math.round(performance.now() - t0);
  return {
    chunks,
    firstChunkMs: firstChunkMs < 0 ? totalMs : firstChunkMs,
    totalMs,
    modelUsed,
  };
}

export async function transcribeAudioBase64(
  base64Audio: string,
  mimeType: string
): Promise<string> {
  const interaction = await audioAi.interactions.create({
    model: TRANSCRIBE_MODEL,
    input: [
      {
        type: 'audio',
        data: base64Audio,
        mime_type: mimeType || 'audio/webm',
      },
      {
        type: 'text',
        text: `Transcribe the spoken audio accurately in the exact language(s) spoken:
- Support standard Bangla, informal/regional Bangla, English, and natural mixed Bangla-English (including English technical terms).
- Preserve the speaker's actual words; do NOT guess or replace unclear words with unrelated words.
- Handle natural pauses and varying speaking speeds cleanly without repeating phrases.
- If the audio contains only background noise, silence, or unintelligible sound, return an empty string.
Return only the clean transcription text.`,
      },
    ],
    store: false,
  } as never);

  const raw = (interaction.output_text ?? '').trim();
  if (isLowConfidenceTranscript(raw)) return '';
  return raw;
}

export async function summarizeWebPage(params: {
  url: string;
  title: string;
  content: string;
  language?: string;
}): Promise<string> {
  const langRule =
    params.language && params.language !== 'auto'
      ? `Write the summary in language code "${params.language}".`
      : 'Write the summary in the same language as the page content (or English if mixed).';

  const interaction = await ai.interactions.create({
    model: MEMORY_MODEL,
    input: `Summarize the following webpage clearly and accurately for the user.
Include:
1. A 2-sentence overview
2. 3 to 6 concise key bullet points
3. Any notable dates, numbers, or next actions if present

Ignore navigation clutter or missing text caveats unless the page content appears empty.
${langRule}

Title: ${params.title}
URL: ${params.url}

Content:
${params.content.slice(0, 11000)}`,
    generation_config: { thinking_level: 'minimal' },
    store: false,
  });

  return (interaction.output_text ?? '').trim() || 'Unable to generate a summary for this page.';
}

export async function browserWebSearch(params: {
  query: string;
  language?: string;
}): Promise<{ summary: string; results: WebSource[] }> {
  const langRule =
    params.language && params.language !== 'auto'
      ? `Respond in language code "${params.language}".`
      : 'Respond in the same language as the search query.';

  const interaction = await withTimeout(
    ai.interactions.create({
      model: FAST_MODEL,
      input: `Search the web for: ${params.query}

Give a crisp, well-organized overview of the most relevant, current findings and cite trustworthy sources.
${langRule}`,
      tools: [{ type: 'google_search' }],
      generation_config: { thinking_level: 'minimal' },
      store: false,
    }),
    12000,
    'browser_search'
  );

  const summary = (interaction.output_text ?? '').trim();
  const sourcesMap = new Map<string, WebSource>();
  const steps = (interaction as { steps?: Array<Record<string, unknown>> })?.steps ?? [];

  for (const step of steps) {
    if (step?.type === 'model_output' && Array.isArray(step.content)) {
      for (const block of step.content as Array<Record<string, unknown>>) {
        if (block?.type === 'text' && Array.isArray(block.annotations)) {
          const fullText = typeof block.text === 'string' ? block.text : '';
          for (const ann of block.annotations as Array<Record<string, unknown>>) {
            if (ann?.type === 'url_citation' && typeof ann.url === 'string') {
              try {
                const parsed = new URL(ann.url);
                if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                  if (!sourcesMap.has(ann.url)) {
                    let snippet = '';
                    const startIdx = typeof ann.start_index === 'number' ? ann.start_index : -1;
                    if (fullText && startIdx >= 0) {
                      const s = Math.max(0, startIdx - 120);
                      const e = Math.min(fullText.length, startIdx + 120);
                      snippet = fullText.slice(s, e).replace(/\s+/g, ' ').trim();
                    }
                    sourcesMap.set(ann.url, {
                      url: ann.url,
                      title: typeof ann.title === 'string' && ann.title.trim() ? ann.title : parsed.hostname,
                      ...(snippet ? { snippet } : {}),
                    });
                  }
                }
              } catch {
                // ignore malformed URL
              }
            }
          }
        }
      }
    }
  }

  return {
    summary,
    results: Array.from(sourcesMap.values()).slice(0, 12),
  };
}

export async function analyzeScreenFrame(params: {
  imageBase64: string;
  mimeType?: string;
  question?: string;
  language?: string;
  monitorOnly?: boolean;
  userId?: number;
  frameHash?: string;
}): Promise<ScreenAnalysisResult & { visionModelMs?: number; modelLabel?: string }> {
  const check = validateImageBase64(params.imageBase64);
  if (!check.valid) {
    throw new Error(
      'Captured screen frame is empty or too small to analyze. Please make sure a visible screen or window is shared.'
    );
  }
  const mimeType = params.mimeType || 'image/jpeg';

  const langRule =
    params.language && params.language !== 'auto'
      ? `Language: "${params.language}".`
      : 'Reply in English unless screen text/question is clearly in another language.';

  const modePrompt = params.monitorOnly
    ? `Lightweight screen check. Identify active app in detectedApp. Set hasIssue=true only for visible errors, crashes, warnings, or broken UI. Otherwise hasIssue=false, severity="none", and a 1-sentence factual explanation.`
    : `Inspect the live shared screen pixels carefully. Identify active app/window, visible headings/text/code/errors/dialogs. If there is an error, diagnose and give concise steps. Never guess unseen content.
Question: ${params.question?.trim() || 'What is visible on my screen and are there any issues?'}`;

  const schemaSpec = {
    type: 'text' as const,
    mime_type: 'application/json',
    schema: {
      type: 'object',
      properties: {
        hasIssue: { type: 'boolean' },
        severity: { type: 'string', enum: ['none', 'info', 'warning', 'critical'] },
        detectedApp: { type: 'string' },
        title: { type: 'string' },
        explanation: { type: 'string' },
        steps: {
          type: 'array',
          items: { type: 'string' },
        },
        sensitiveDetected: { type: 'boolean' },
      },
      required: [
        'hasIssue',
        'severity',
        'detectedApp',
        'title',
        'explanation',
        'steps',
        'sensitiveDetected',
      ],
    },
  };

  const requestInput = [
    {
      type: 'image' as const,
      mime_type: mimeType,
      data: check.cleanBase64,
    },
    {
      type: 'text' as const,
      text: `${modePrompt}
PRIVACY: Never repeat passwords, API keys, OTPs, payment numbers, or private messages. If visible, set sensitiveDetected=true.
${langRule}`,
    },
  ];

  const t0 = performance.now();
  // Route screen analysis through the fast vision model (measured ~1.5-2.5s vs 429/177s stalls).
  const interaction = await withTimeout(
    ai.interactions.create({
      model: FAST_MODEL,
      input: requestInput,
      response_format: schemaSpec,
      generation_config: { thinking_level: 'minimal' },
      store: false,
    }),
    12000,
    'vision_analyze'
  );
  const visionModelMs = Math.round(performance.now() - t0);

  const rawText = (interaction.output_text ?? '').trim();
  const stripped = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: Partial<ScreenAnalysisResult> = {};
  try {
    parsed = JSON.parse(stripped || '{}') as Partial<ScreenAnalysisResult>;
  } catch {
    parsed = {
      hasIssue: false,
      severity: 'info',
      detectedApp: 'Shared screen',
      title: 'Live screen view',
      explanation: stripped || 'I received the screen frame but could not format the analysis.',
      steps: [],
      sensitiveDetected: false,
    };
  }

  const result: ScreenAnalysisResult & { visionModelMs?: number; modelLabel?: string } = {
    hasIssue: Boolean(parsed.hasIssue),
    severity:
      parsed.severity === 'critical' ||
      parsed.severity === 'warning' ||
      parsed.severity === 'info'
        ? parsed.severity
        : 'none',
    detectedApp: String(parsed.detectedApp || 'Active screen').slice(0, 100),
    title: String(parsed.title || 'Screen analysis').slice(0, 140),
    explanation: String(parsed.explanation || 'No issues detected on the shared screen.'),
    steps: Array.isArray(parsed.steps)
      ? parsed.steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
      : [],
    sensitiveDetected: Boolean(parsed.sensitiveDetected),
    visionModelMs,
    modelLabel: 'Vision Fast',
  };

  if (params.userId && params.frameHash) {
    setScreenContextCache(
      params.userId,
      params.frameHash,
      `${result.title}. ${result.explanation}`,
      result.detectedApp
    );
  }

  return result;
}

/**
 * Streaming real-time screen analysis: emits human-readable answer text immediately
 * as tokens arrive (so UI captions and streaming TTS can start within ~1-2s), while
 * holding back a tiny trailing [[META:{...}]] line to populate structured alert metadata.
 */
export async function streamScreenAnalysis(params: {
  imageBase64: string;
  mimeType?: string;
  question?: string;
  language?: string;
  userId?: number;
  frameHash?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}): Promise<
  ScreenAnalysisResult & {
    visionModelMs: number;
    firstTokenMs: number;
    modelLabel: string;
  }
> {
  const check = validateImageBase64(params.imageBase64);
  if (!check.valid) {
    throw new Error(
      'Captured screen frame is empty or too small to analyze. Please make sure a visible screen or window is shared.'
    );
  }
  const mimeType = params.mimeType || 'image/jpeg';
  const langRule =
    params.language && params.language !== 'auto'
      ? `Reply in language code "${params.language}".`
      : 'Reply in English unless screen text or the question is clearly in another language.';

  const questionText =
    params.question?.trim() || 'What is visible on my screen and are there any issues?';

  const t0 = performance.now();
  let firstTokenMs = -1;

  const stream = (await withTimeout(
    ai.interactions.create({
      model: FAST_MODEL,
      input: [
        {
          type: 'image',
          mime_type: mimeType,
          data: check.cleanBase64,
        },
        {
          type: 'text',
          text: `Inspect the live shared screen pixels carefully and answer the user's question directly.
Prioritize the specific area, app, text, dialog, or error relevant to the question.
Never fabricate unseen content and NEVER repeat passwords, API keys, OTPs, payment numbers, or private messages.
Write 1 to 3 concise, clear, natural sentences (no markdown fences or bullet symbols).
On a final line AFTER your answer, append ONE hidden metadata tag with valid JSON:
[[META:{"hasIssue":false,"severity":"none","detectedApp":"App name","title":"Short title","steps":[],"sensitiveDetected":false}]]
Allowed severity values: none, info, warning, critical. Include up to 3 short action strings in steps only if an issue is visible.
${langRule}
Question: ${questionText}`,
        },
      ],
      generation_config: { thinking_level: 'minimal' },
      stream: true,
      store: false,
    } as never) as unknown as Promise<AsyncIterable<Record<string, unknown>>>,
    12000,
    'vision_stream'
  )) as AsyncIterable<Record<string, unknown>>;

  let accText = '';
  let emittedLen = 0;

  for await (const ev of stream) {
    if (params.signal?.aborted) {
      const abortErr = new Error('Request cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (ev.event_type === 'step.delta') {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'text' && typeof delta.text === 'string' && delta.text) {
        if (firstTokenMs < 0) {
          firstTokenMs = Math.round(performance.now() - t0);
        }
        accText += delta.text;
        // Hold back trailing [[META:{...}]] so metadata JSON never flashes in UI or TTS,
        // without stalling if the screen text happens to contain literal array brackets [[...]].
        const fullMetaIdx = accText.search(/\[\[\s*META\s*:/i);
        let safeEnd = accText.length;
        if (fullMetaIdx >= 0) {
          safeEnd = fullMetaIdx;
        } else {
          const partialMatch = accText.match(/\[\[\s*(?:M(?:E(?:T(?:A(?:\s*:)?)?)?)?)?$/i);
          if (partialMatch && partialMatch.index !== undefined) {
            safeEnd = partialMatch.index;
          } else if (accText.endsWith('[')) {
            safeEnd = accText.length - 1;
          }
        }
        if (safeEnd > emittedLen) {
          params.onTextDelta?.(accText.slice(emittedLen, safeEnd));
          emittedLen = safeEnd;
        }
      }
    }
  }

  const visionModelMs = Math.round(performance.now() - t0);
  if (firstTokenMs < 0) firstTokenMs = visionModelMs;

  let explanation = accText.trim();
  let meta: Partial<ScreenAnalysisResult> = {};
  const metaMatch = accText.match(/\[\[\s*META\s*:\s*(\{[\s\S]*?\})\s*\]\]\s*$/i);
  if (metaMatch) {
    explanation = accText.slice(0, metaMatch.index).trim();
    try {
      meta = JSON.parse(metaMatch[1]) as Partial<ScreenAnalysisResult>;
    } catch {
      meta = {};
    }
  } else {
    const looseIdx = accText.search(/\[\[\s*META\s*:/i);
    if (looseIdx >= 0) {
      explanation = accText.slice(0, looseIdx).trim();
    }
  }

  const result: ScreenAnalysisResult & {
    visionModelMs: number;
    firstTokenMs: number;
    modelLabel: string;
  } = {
    hasIssue: Boolean(meta.hasIssue),
    severity:
      meta.severity === 'critical' || meta.severity === 'warning' || meta.severity === 'info'
        ? meta.severity
        : 'none',
    detectedApp: String(meta.detectedApp || 'Active screen').slice(0, 100),
    title: String(meta.title || 'Live screen view').slice(0, 140),
    explanation: explanation || 'I see the shared screen.',
    steps: Array.isArray(meta.steps)
      ? meta.steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
      : [],
    sensitiveDetected: Boolean(meta.sensitiveDetected),
    visionModelMs,
    firstTokenMs,
    modelLabel: 'Vision Fast',
  };

  if (params.userId && params.frameHash && result.explanation) {
    setScreenContextCache(
      params.userId,
      params.frameHash,
      `${result.title}. ${result.explanation}`,
      result.detectedApp
    );
  }

  return result;
}

export async function generateProactiveTurn(params: {
  profile: UserProfile;
  conversationTitle?: string | null;
  recentMessages: Array<{ role: string; content: string }>;
  recentProactiveTexts: string[];
  localHour?: number;
}): Promise<{
  shouldSpeak: boolean;
  message: string;
  expression: RinExpression;
  reason: string;
}> {
  const empty = { shouldSpeak: false, message: '', expression: 'calm' as RinExpression, reason: '' };
  if (Date.now() < proactiveCooldownUntil) return empty;
  if (!params.profile.proactiveEnabled || params.profile.dndEnabled || params.profile.quietMode) {
    return empty;
  }

  const allMemories = await listMemoriesWithEmbeddings(params.profile.id);
  const topMemories = allMemories.slice(0, 8);
  const hasContext =
    topMemories.length > 0 ||
    Boolean(params.profile.activeProject?.trim()) ||
    params.recentMessages.length > 0;

  if (!hasContext) {
    return empty;
  }

  const memoryLines = topMemories.length
    ? topMemories.map((m) => `- [${m.category}] ${m.content}`).join('\n')
    : 'None saved yet.';
  const recentLines = params.recentMessages.length
    ? params.recentMessages
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'User' : 'RIN'}: ${m.content.slice(0, 260)}`)
        .join('\n')
    : 'No recent messages.';
  const avoidLines = params.recentProactiveTexts.length
    ? params.recentProactiveTexts.map((t) => `- ${t.slice(0, 180)}`).join('\n')
    : 'None.';

  const langHint =
    params.profile.preferredLanguage && params.profile.preferredLanguage !== 'auto'
      ? `Write in language code "${params.profile.preferredLanguage}".`
      : 'Match the language used in recent conversation messages (e.g., Bengali, English, or natural Bengali-English), otherwise English.';

  try {
    const interaction = await ai.interactions.create({
      model: MEMORY_MODEL,
      input: `You are RIN, a warm, emotionally intelligent, respectful personal AI assistant deciding whether to gently start a short, genuinely useful conversation during a quiet pause.

Rules (STRICT):
- ONLY speak (shouldSpeak=true) if you can reference real context below: an unfinished topic from recent chat, an ongoing project, a saved memory, or a thoughtful curiosity/follow-up grounded in what the user actually cares about.
- NEVER use generic filler greetings ("Hey, how are you?", "What are you up to?", "Just checking in!"), NEVER repeat or paraphrase anything in the avoid list, and NEVER pressure the user to reply.
- If there is nothing fresh, genuine, or helpful to say right now, set shouldSpeak=false and message="".
- Keep any message concise (1 short sentence, max 24 words), natural, warm, and easy to ignore if the user is busy.
- Personality preset: ${params.profile.personalityPreset || 'warm'}
- Local hour (0-23): ${typeof params.localHour === 'number' ? params.localHour : 'unknown'}
- Active project: ${params.profile.activeProject || 'None'}
- Latest conversation title: ${params.conversationTitle || 'None'}
- ${langHint}

Saved memories:
${memoryLines}

Recent conversation:
${recentLines}

Already said proactively (DO NOT repeat or echo):
${avoidLines}`,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            shouldSpeak: { type: 'boolean' },
            message: { type: 'string' },
            expression: {
              type: 'string',
              enum: ['calm', 'happy', 'curious', 'excited', 'thoughtful', 'empathetic', 'playful', 'serious', 'focused'],
            },
            reason: { type: 'string' },
          },
          required: ['shouldSpeak', 'message', 'expression', 'reason'],
        },
      },
      generation_config: { thinking_level: 'minimal' },
      store: false,
    });

    const parsed = JSON.parse((interaction.output_text ?? '{}').trim()) as {
      shouldSpeak?: boolean;
      message?: string;
      expression?: string;
      reason?: string;
    };
    const msg = String(parsed.message ?? '').trim();
    if (!parsed.shouldSpeak || !msg || msg.length > 260) return empty;
    const exprCandidate = String(parsed.expression ?? 'curious').toLowerCase() as RinExpression;
    const expression: RinExpression = RIN_EXPRESSION_LIST.includes(exprCandidate)
      ? exprCandidate
      : 'curious';

    return {
      shouldSpeak: true,
      message: msg,
      expression,
      reason: String(parsed.reason ?? '').slice(0, 120),
    };
  } catch (error) {
    if (isRateLimitError(error)) {
      proactiveCooldownUntil = Date.now() + 10 * 60 * 1000;
    }
    console.warn('[AI] Proactive check skipped:', error instanceof Error ? error.message : 'unknown');
    return empty;
  }
}
