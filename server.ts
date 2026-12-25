import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import express, { type Request, type Response, type NextFunction } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { EndSensitivity, Modality, StartSensitivity, Type, type LiveServerMessage } from '@google/genai';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';

import { adminAuth } from './src/lib/firebase-admin.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  activateRollbackReleaseRecord,
  addBookmark,
  clearAllConversations,
  clearBrowserHistory,
  completePcActionByAgent,
  createConversation,
  createMemory,
  createPcAction,
  createPcDevice,
  decidePcAction,
  deleteBookmark,
  deleteConversation,
  deleteMemory,
  deletePcDevice,
  deleteSavedTheme,
  getActiveAppRelease,
  getAppReleaseByVersion,
  getLatestBetaAppRelease,
  getConversationForUser,
  getLatestConversationContext,
  getOrCreateUser,
  hasOnlinePcDeviceCached,
  insertMessage,
  listAppReleases,
  listBookmarks,
  listBrowserHistory,
  listConversations,
  listMemories,
  listMessages,
  listPcActions,
  listPcDevices,
  listRecentMessages,
  listSavedThemes,
  listUpdateEventsForUser,
  pollQueuedPcActionsForDevice,
  publishAppReleaseRecord,
  recordBrowserVisit,
  recordUpdateEvent,
  renameConversation,
  restorePreviousTheme,
  saveAndApplyTheme,
  updateDeviceHeartbeat,
  updateMemory,
  updateUserProfile,
  verifyDeviceToken,
} from './src/db/repository.ts';
import {
  analyzeScreenFrame,
  browserWebSearch,
  buildRinSystemInstruction,
  classifyPcActionRisk,
  clearScreenContextCache,
  extractMemoriesFromTurn,
  formatAiError,
  generateEmbedding,
  generateProactiveTurn,
  liveAi,
  runRinChat,
  runWebResearch,
  semanticSearchMemories,
  streamRinChat,
  streamScreenAnalysis,
  streamSpeechPcm,
  summarizeWebPage,
  synthesizeSpeechWav,
  transcribeAudioBase64,
  validateImageBase64,
} from './src/server/ai.ts';
import { fetchWebPage, validateSafePublicUrl } from './src/server/browser.ts';
import { buildPythonDesktopAgentScript } from './src/server/pc-agent-script.ts';
import {
  deduplicateResponseText,
  formatMemoryAge,
  isLowConfidenceTranscript,
  mergeStreamingTranscript,
} from './src/shared/textCleanup.ts';
import {
  DEFAULT_THEME,
  THEME_PRESETS,
  sanitizeHex,
  type AnimationStyle,
  type RinThemeConfig,
  type ThemeMode,
  type VisualizerStyle,
} from './src/shared/theme.ts';
import type {
  BrowserActionDirective,
  MemoryCategory,
  PcActionType,
  PersonalityPreset,
  RinExpression,
  ScreenActionDirective,
  UserProfile,
} from './src/shared/types.ts';
import {
  isValidSemver,
  compareSemver,
  type ReleaseChannel,
  type UpdateEventType,
} from './src/shared/ota.ts';
import {
  buildReleaseArchive,
  canExportLocalOtaKeys,
  ensureOtaKeyPair,
  getPublicOtaKeyInfo,
  isNewerOrRollbackAllowed,
  isValidPublishToken,
  isVersionAdminEmail,
  readCurrentAppVersion,
  resolveExistingLocalKeyPath,
  resolveSafeReleaseBundlePath,
  signManifestPayload,
  toReleaseSummary,
  toSignedManifest,
  verifyManifestSignature,
  writeCentralManifestFile,
} from './src/server/ota.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '12mb' }));

// Always advertise server app version and keep Service Worker script fresh
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-RIN-Version', readCurrentAppVersion());
  if (req.path === '/sw.js' || req.path === '/manifest.webmanifest') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
  next();
});

// Ensure baseline signed release exists in DB on first boot (never overwrites newer releases)
async function ensureBaselineReleaseSeeded(): Promise<void> {
  try {
    ensureOtaKeyPair();
    const existing = await getActiveAppRelease();
    if (existing) return;

    const version = readCurrentAppVersion();
    const archived = buildReleaseArchive(version);
    const releasedAt = new Date().toISOString();
    const payload = {
      version,
      channel: 'stable' as ReleaseChannel,
      releasedAt,
      summary: `Initial signed RIN v${version} production baseline with live voice, semantic memory, screen vision, and OTA update infrastructure.`,
      features: [
        'Signed Over-The-Air update verification (Ed25519 + SHA-256)',
        'Installable PWA support with versioned cache invalidation',
        'Streaming voice responses and knee-up transparent animation stage',
      ],
      fixes: ['Baseline stable release for rollback safety'],
      minSupportedVersion: '1.0.0',
      isCritical: false,
      isRollback: false,
      bundleSha256: archived.bundleSha256,
      bundleSize: archived.bundleSize,
      files: archived.files,
    };
    const signed = signManifestPayload(payload);
    const row = await publishAppReleaseRecord({
      ...payload,
      bundlePath: archived.bundlePath,
      signature: signed.signature,
      publicKeySpki: signed.publicKeySpki,
      keyFingerprint: signed.keyFingerprint,
      publishedBy: 'system-bootstrap',
      releasedAt,
      activate: true,
    });
    const all = await listAppReleases(20);
    writeCentralManifestFile(toSignedManifest(row), all.map(toReleaseSummary));
    console.log(`[OTA] Seeded signed baseline release v${version} (key ${signed.keyFingerprint}).`);
  } catch (err) {
    console.warn('[OTA] Baseline release seed skipped:', err instanceof Error ? err.message : err);
  }
}

// Helper to resolve current authenticated user row
async function ensureUser(req: AuthRequest) {
  const token = req.user!;
  return getOrCreateUser(
    token.uid,
    token.email ?? `${token.uid}@user.local`,
    token.name ?? null,
    token.picture ?? null
  );
}

// Public downloadable Python desktop agent script (contains zero secrets)
app.get('/api/pc/agent-script', (req: Request, res: Response) => {
  const host = req.get('x-forwarded-host') || req.get('host') || 'localhost:3000';
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const baseUrl = process.env.APP_URL?.trim() || `${proto}://${host}`;
  const script = buildPythonDesktopAgentScript(baseUrl);
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="rin_agent.py"');
  res.send(script);
});

// ---- Authenticated User Profile ----
app.get('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    res.json({ profile: user });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load profile' });
  }
});

const profileUpdateSchema = z.object({
  displayName: z.string().max(80).nullable().optional(),
  preferredLanguage: z.string().min(2).max(20).optional(),
  communicationStyle: z.enum(['concise', 'balanced', 'detailed', 'friendly']).optional(),
  voiceName: z.enum(['Kore', 'Zephyr', 'Puck', 'Charon', 'Fenrir']).optional(),
  speakingSpeed: z.number().min(0.6).max(1.8).optional(),
  autoSpeak: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  captionsEnabled: z.boolean().optional(),
  conversationMode: z.enum(['text', 'voice', 'combined']).optional(),
  activeProject: z.string().max(160).nullable().optional(),
  customInstructions: z.string().max(1500).nullable().optional(),
  frequentlyUsedApps: z.array(z.string().max(60)).max(30).optional(),
  personalityPreset: z.enum(['warm', 'curious', 'playful', 'calm', 'analytical']).optional(),
  proactiveEnabled: z.boolean().optional(),
  quietMode: z.boolean().optional(),
  dndEnabled: z.boolean().optional(),
  proactiveIntervalSec: z.number().int().min(60).max(1800).optional(),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  voiceMuted: z.boolean().optional(),
});

app.patch('/api/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = profileUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid profile fields.' });
      return;
    }
    const user = await ensureUser(req);
    const updated = await updateUserProfile(user.id, parsed.data);
    res.json({ profile: updated });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update profile' });
  }
});

// ---- Conversations & Chat ----
app.get('/api/conversations', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const list = await listConversations(user.id);
    res.json({ conversations: list });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load conversations' });
  }
});

app.post('/api/conversations', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : 'New conversation';
    const language = typeof req.body?.language === 'string' ? req.body.language.trim() : user.preferredLanguage;
    const conv = await createConversation(user.id, title || 'New conversation', language || 'auto');
    res.status(201).json({ conversation: conv });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to create conversation' });
  }
});

app.get('/api/conversations/:id/messages', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid conversation ID.' });
      return;
    }
    const conv = await getConversationForUser(user.id, id);
    if (!conv) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    const rows = await listMessages(user.id, id);
    res.json({ conversation: conv, messages: rows });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load messages' });
  }
});

app.patch('/api/conversations/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!Number.isInteger(id) || !title) {
      res.status(400).json({ error: 'Valid conversation ID and title are required.' });
      return;
    }
    const updated = await renameConversation(user.id, id, title);
    if (!updated) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json({ conversation: updated });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to rename conversation' });
  }
});

app.delete('/api/conversations/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid conversation ID.' });
      return;
    }
    const deleted = await deleteConversation(user.id, id);
    if (!deleted) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to delete conversation' });
  }
});

app.delete('/api/conversations', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    await clearAllConversations(user.id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to clear history' });
  }
});

const chatSchema = z.object({
  conversationId: z.number().int().positive().nullable().optional(),
  message: z.string().min(1).max(8000),
  enableSearch: z.boolean().optional().default(true),
  thinkingLevel: z.enum(['low', 'medium', 'high']).optional().default('low'),
  language: z.string().max(20).optional(),
  mode: z.enum(['text', 'voice']).optional().default('text'),
  screenFrame: z
    .object({
      data: z.string().min(100).max(8_000_000),
      mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
      hash: z.string().max(32).optional(),
    })
    .nullable()
    .optional(),
  reuseFrameHash: z.string().max(32).nullable().optional(),
});

app.post('/api/chat', requireAuth, async (req: AuthRequest, res: Response) => {
  const tStart = performance.now();
  try {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please enter a valid message.' });
      return;
    }

    const user = await ensureUser(req);
    const { message, enableSearch, thinkingLevel, language, mode, screenFrame, reuseFrameHash } =
      parsed.data;
    const trimmed = message.trim();
    const convId = parsed.data.conversationId ?? null;

    const [existingConv, hasOnlineDevice] = await Promise.all([
      convId ? getConversationForUser(user.id, convId) : Promise.resolve(null),
      hasOnlinePcDeviceCached(user.id),
    ]);

    let conv = existingConv;
    if (!conv) {
      const title = trimmed.slice(0, 64) + (trimmed.length > 64 ? '…' : '');
      conv = await createConversation(user.id, title, language || user.preferredLanguage || 'auto');
    }

    const priorMessages = existingConv ? await listRecentMessages(user.id, conv.id, 10) : [];

    // Overlap the user message DB write with AI generation so it never delays time-to-first-token
    const userMsgPromise = insertMessage({
      userId: user.id,
      conversationId: conv.id,
      role: 'user',
      content: trimmed,
      language: language || null,
      mode,
    });

    const [result, userMsg] = await Promise.all([
      runRinChat({
        profile: user as UserProfile,
        conversationId: conv.id,
        history: priorMessages.map((m) => ({ role: m.role, content: m.content })),
        userText: trimmed,
        enableSearch,
        thinkingLevel,
        requestedLanguage: language,
        hasOnlineDevice,
        mode,
        screenFrame: screenFrame ?? null,
        reuseFrameHash: reuseFrameHash ?? null,
      }),
      userMsgPromise,
    ]);

    const assistantMsg = await insertMessage({
      userId: user.id,
      conversationId: conv.id,
      role: 'assistant',
      content: result.reply,
      language: result.detectedLanguage,
      sources: result.sources,
      memoriesUsed: result.memoriesUsed,
      pcActions: result.pcActionsCreated,
      mode,
    });

    // Extract durable memories asynchronously only if the main turn did not already save one
    if (user.memoryEnabled && result.savedMemoriesCount === 0) {
      void extractMemoriesFromTurn(user.id, conv.id, trimmed, result.reply);
    }

    const totalMs = Math.round(performance.now() - tStart);
    res.setHeader(
      'Server-Timing',
      `intent;dur=${result.perf.intentMs}, mem;dur=${result.perf.memoryMs}, gen;dur=${result.perf.responseGenMs}, total;dur=${totalMs}`
    );

    res.json({
      conversation: conv,
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      savedMemoriesCount: result.savedMemoriesCount,
      appliedTheme: result.appliedTheme,
      browserActions: result.browserActions,
      screenActions: result.screenActions,
      expression: result.expression,
      perf: { ...result.perf, totalMs },
    });
  } catch (error) {
    console.error('[API /api/chat] Error:', error instanceof Error ? error.message : error);
    const formatted = formatAiError(error, 'Failed to generate response.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// Low-latency Server-Sent Events streaming chat endpoint
app.post('/api/chat/stream', requireAuth, async (req: AuthRequest, res: Response) => {
  const tStart = performance.now();
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please enter a valid message.' });
    return;
  }

  const abortController = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: Record<string, unknown>) => {
    if (clientClosed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const user = await ensureUser(req);
    const { message, enableSearch, thinkingLevel, language, mode, screenFrame, reuseFrameHash } =
      parsed.data;
    const trimmed = message.trim();
    const convId = parsed.data.conversationId ?? null;

    const [existingConv, hasOnlineDevice] = await Promise.all([
      convId ? getConversationForUser(user.id, convId) : Promise.resolve(null),
      hasOnlinePcDeviceCached(user.id),
    ]);

    let conv = existingConv;
    if (!conv) {
      const title = trimmed.slice(0, 64) + (trimmed.length > 64 ? '…' : '');
      conv = await createConversation(user.id, title, language || user.preferredLanguage || 'auto');
    }

    const priorMessages = existingConv ? await listRecentMessages(user.id, conv.id, 10) : [];

    // Overlap the user message DB write with AI streaming so tokens begin immediately
    const userMsgPromise = insertMessage({
      userId: user.id,
      conversationId: conv.id,
      role: 'user',
      content: trimmed,
      language: language || null,
      mode,
    });

    const [result, userMsg] = await Promise.all([
      streamRinChat({
        profile: user as UserProfile,
        conversationId: conv.id,
        history: priorMessages.map((m) => ({ role: m.role, content: m.content })),
        userText: trimmed,
        enableSearch,
        thinkingLevel,
        requestedLanguage: language,
        hasOnlineDevice,
        mode,
        screenFrame: screenFrame ?? null,
        reuseFrameHash: reuseFrameHash ?? null,
        signal: abortController.signal,
        onRoute: (meta) => {
          sendEvent('meta', {
            conversation: conv,
            route: meta.route,
            modelLabel: meta.modelLabel,
            frameReused: meta.frameReused,
          });
        },
        onTextDelta: (delta) => {
          sendEvent('delta', { text: delta });
        },
      }),
      userMsgPromise,
    ]);

    if (clientClosed) return;

    const assistantMsg = await insertMessage({
      userId: user.id,
      conversationId: conv.id,
      role: 'assistant',
      content: result.reply,
      language: result.detectedLanguage,
      sources: result.sources,
      memoriesUsed: result.memoriesUsed,
      pcActions: result.pcActionsCreated,
      mode,
    });

    if (user.memoryEnabled && result.savedMemoriesCount === 0) {
      void extractMemoriesFromTurn(user.id, conv.id, trimmed, result.reply);
    }

    const totalMs = Math.round(performance.now() - tStart);
    sendEvent('done', {
      conversation: conv,
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      savedMemoriesCount: result.savedMemoriesCount,
      appliedTheme: result.appliedTheme,
      browserActions: result.browserActions,
      screenActions: result.screenActions,
      expression: result.expression,
      sources: result.sources,
      perf: { ...result.perf, totalMs },
    });
  } catch (error) {
    if (clientClosed || (error instanceof Error && error.name === 'AbortError')) {
      return;
    }
    console.error('[API /api/chat/stream] Error:', error instanceof Error ? error.message : error);
    const formatted = formatAiError(error, 'Failed to stream response.');
    sendEvent('error', { status: formatted.status, error: formatted.message });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// ---- Web Research ----
const researchSchema = z.object({
  query: z.string().min(3).max(2000),
  urls: z.array(z.string().max(1000)).max(10).optional().default([]),
  language: z.string().max(20).optional(),
  saveToHistory: z.boolean().optional().default(true),
});

app.post('/api/research', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = researchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please provide a valid research topic.' });
      return;
    }
    const user = await ensureUser(req);
    const { query, urls, language, saveToHistory } = parsed.data;
    const { report, sources } = await runWebResearch({
      query,
      urls,
      language: language || user.preferredLanguage,
    });

    let conversationId: number | null = null;
    if (saveToHistory) {
      const conv = await createConversation(
        user.id,
        `Research: ${query.slice(0, 52)}`,
        language || user.preferredLanguage || 'auto'
      );
      conversationId = conv.id;
      await insertMessage({
        userId: user.id,
        conversationId: conv.id,
        role: 'user',
        content: urls.length ? `${query}\n\nURLs:\n${urls.join('\n')}` : query,
        mode: 'research',
      });
      await insertMessage({
        userId: user.id,
        conversationId: conv.id,
        role: 'assistant',
        content: report,
        sources,
        mode: 'research',
      });
    }

    res.json({ report, sources, conversationId });
  } catch (error) {
    console.error('[API /api/research] Error:', error instanceof Error ? error.message : error);
    const formatted = formatAiError(error, 'Research request failed.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// ---- Long-Term Semantic Memory ----
app.get('/api/memories', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const rows = await listMemories(user.id, category);
    res.json({ memories: rows });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load memories' });
  }
});

app.post('/api/memories/search', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) {
      const rows = await listMemories(user.id);
      res.json({ memories: rows });
      return;
    }
    const found = await semanticSearchMemories(user.id, query, 20, 0.15);
    res.json({ memories: found });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Semantic search failed' });
  }
});

const memoryCreateSchema = z.object({
  content: z.string().min(2).max(1200),
  category: z.enum(['preference', 'project', 'fact', 'instruction', 'conversation', 'app']).default('fact'),
  importance: z.number().int().min(1).max(5).default(3),
  pinned: z.boolean().default(false),
});

app.post('/api/memories', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = memoryCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Please provide valid memory text and category.' });
      return;
    }
    const user = await ensureUser(req);
    const embedding = await generateEmbedding(parsed.data.content);
    const created = await createMemory({
      userId: user.id,
      content: parsed.data.content,
      category: parsed.data.category as MemoryCategory,
      importance: parsed.data.importance,
      pinned: parsed.data.pinned,
      embedding,
      embeddingModel: embedding ? 'gemini-embedding-2' : null,
    });
    res.status(201).json({ memory: created });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to save memory' });
  }
});

const memoryUpdateSchema = z.object({
  content: z.string().min(2).max(1200).optional(),
  category: z.enum(['preference', 'project', 'fact', 'instruction', 'conversation', 'app']).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  pinned: z.boolean().optional(),
});

app.patch('/api/memories/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    const parsed = memoryUpdateSchema.safeParse(req.body);
    if (!Number.isInteger(id) || !parsed.success) {
      res.status(400).json({ error: 'Invalid memory update payload.' });
      return;
    }
    const patch: Record<string, unknown> = { ...parsed.data };
    if (parsed.data.content) {
      const embedding = await generateEmbedding(parsed.data.content);
      patch.embedding = embedding;
      patch.embeddingModel = embedding ? 'gemini-embedding-2' : null;
    }
    const updated = await updateMemory(user.id, id, patch as never);
    if (!updated) {
      res.status(404).json({ error: 'Memory not found.' });
      return;
    }
    res.json({ memory: updated });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update memory' });
  }
});

app.delete('/api/memories/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid memory ID.' });
      return;
    }
    const deleted = await deleteMemory(user.id, id);
    if (!deleted) {
      res.status(404).json({ error: 'Memory not found.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to delete memory' });
  }
});

// ---- Export User Data ----
app.get('/api/export', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const [convs, mems, devices, actions] = await Promise.all([
      listConversations(user.id),
      listMemories(user.id),
      listPcDevices(user.id),
      listPcActions(user.id),
    ]);
    res.json({
      exportedAt: new Date().toISOString(),
      profile: user,
      conversations: convs,
      memories: mems,
      pcDevices: devices,
      pcActions: actions,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Export failed' });
  }
});

// ---- Voice TTS & STT ----
app.post('/api/voice/tts', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const voiceName = typeof req.body?.voiceName === 'string' ? req.body.voiceName : user.voiceName;
    const expression = typeof req.body?.expression === 'string' ? (req.body.expression as RinExpression) : undefined;
    if (!text.trim()) {
      res.status(400).json({ error: 'Text is required for speech synthesis.' });
      return;
    }
    const rawSpeed = Number(req.body?.speakingSpeed);
    const speakingSpeed = Number.isFinite(rawSpeed)
      ? Math.max(0.7, Math.min(1.4, rawSpeed))
      : user.speakingSpeed;
    const audio = await synthesizeSpeechWav({
      text,
      voiceName,
      expression,
      personality: (user.personalityPreset as PersonalityPreset) || 'warm',
      speakingSpeed,
    });
    res.json(audio);
  } catch (error) {
    console.error('[API /api/voice/tts] Error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Voice generation failed' });
  }
});

// Low-latency NDJSON streaming 24kHz PCM TTS endpoint (~0.5s first audio chunk)
app.post('/api/voice/tts/stream', requireAuth, async (req: AuthRequest, res: Response) => {
  const abortController = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });

  try {
    const user = await ensureUser(req);
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const voiceName = typeof req.body?.voiceName === 'string' ? req.body.voiceName : user.voiceName;
    const expression =
      typeof req.body?.expression === 'string' ? (req.body.expression as RinExpression) : undefined;
    const rawSpeed = Number(req.body?.speakingSpeed);
    const speakingSpeed = Number.isFinite(rawSpeed)
      ? Math.max(0.7, Math.min(1.4, rawSpeed))
      : user.speakingSpeed;
    if (!text.trim()) {
      res.status(400).json({ error: 'Text is required for speech synthesis.' });
      return;
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const stats = await streamSpeechPcm({
      text,
      voiceName,
      expression,
      personality: (user.personalityPreset as PersonalityPreset) || 'warm',
      speakingSpeed,
      signal: abortController.signal,
      onAudioChunk: (data) => {
        if (!clientClosed && !res.writableEnded) {
          res.write(`${JSON.stringify({ type: 'audio', data })}\n`);
        }
      },
    });

    if (!clientClosed && !res.writableEnded) {
      res.write(`${JSON.stringify({ type: 'done', ...stats })}\n`);
    }
  } catch (error) {
    if (!clientClosed) {
      console.error('[API /api/voice/tts/stream] Error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Voice stream failed' });
      } else if (!res.writableEnded) {
        res.write(
          `${JSON.stringify({ type: 'error', error: error instanceof Error ? error.message : 'Voice stream failed' })}\n`
        );
      }
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/voice/transcribe', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const audioBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64 : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/webm';
    if (!audioBase64) {
      res.status(400).json({ error: 'Audio data is required.' });
      return;
    }
    const transcript = await transcribeAudioBase64(audioBase64, mimeType);
    res.json({ transcript });
  } catch (error) {
    console.error('[API /api/voice/transcribe] Error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Audio transcription failed' });
  }
});

// ---- PC Control (User Dashboard Routes) ----
app.get('/api/pc/devices', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const devices = await listPcDevices(user.id);
    res.json({ devices });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load devices' });
  }
});

app.post('/api/pc/devices/pair', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : 'My Workstation';
    const platform = typeof req.body?.platform === 'string' ? req.body.platform : 'desktop';
    const created = await createPcDevice(user.id, deviceName, platform);
    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to pair device' });
  }
});

app.delete('/api/pc/devices/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid device ID.' });
      return;
    }
    await deletePcDevice(user.id, id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to remove device' });
  }
});

app.get('/api/pc/actions', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const actions = await listPcActions(user.id);
    res.json({ actions });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load PC actions' });
  }
});

const createActionSchema = z.object({
  deviceId: z.number().int().positive().nullable().optional(),
  actionType: z.enum([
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
  ]),
  target: z.string().min(1).max(300),
  summary: z.string().max(300).optional(),
});

app.post('/api/pc/actions', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = createActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid PC action request.' });
      return;
    }
    const user = await ensureUser(req);
    const { actionType, target, summary, deviceId } = parsed.data;
    const { riskLevel, requiresConfirmation } = classifyPcActionRisk(
      actionType as PcActionType,
      target
    );
    const created = await createPcAction({
      userId: user.id,
      deviceId: deviceId ?? null,
      actionType: actionType as PcActionType,
      target,
      payload: { summary: summary || `${actionType}: ${target}` },
      riskLevel,
      requiresConfirmation,
      status: 'pending_approval',
    });
    res.status(201).json({ action: created });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to queue PC action' });
  }
});

app.post('/api/pc/actions/:id/approve', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid action ID.' });
      return;
    }
    const updated = await decidePcAction(user.id, id, 'approve');
    if (!updated) {
      res.status(404).json({ error: 'Pending action not found.' });
      return;
    }
    res.json({ action: updated });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to approve action' });
  }
});

app.post('/api/pc/actions/:id/reject', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid action ID.' });
      return;
    }
    const updated = await decidePcAction(user.id, id, 'reject');
    if (!updated) {
      res.status(404).json({ error: 'Pending action not found.' });
      return;
    }
    res.json({ action: updated });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to reject action' });
  }
});

// ---- PC Agent Device-Token Routes ----
interface AgentRequest extends Request {
  agentDevice?: { id: number; userId: number; deviceName: string };
}

async function requireAgentToken(req: AgentRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing device agent token.' });
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Empty device agent token.' });
    return;
  }
  try {
    const device = await verifyDeviceToken(token);
    if (!device) {
      res.status(401).json({ error: 'Invalid device agent token.' });
      return;
    }
    req.agentDevice = { id: device.id, userId: device.userId, deviceName: device.deviceName };
    next();
  } catch (error) {
    res.status(500).json({ error: 'Device authentication failed.' });
  }
}

app.post('/api/pc/agent/heartbeat', requireAgentToken, async (req: AgentRequest, res: Response) => {
  try {
    const specs = req.body?.specs && typeof req.body.specs === 'object' ? req.body.specs : null;
    await updateDeviceHeartbeat(req.agentDevice!.id, specs);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Heartbeat failed.' });
  }
});

app.get('/api/pc/agent/poll', requireAgentToken, async (req: AgentRequest, res: Response) => {
  try {
    const actions = await pollQueuedPcActionsForDevice(
      req.agentDevice!.userId,
      req.agentDevice!.id
    );
    res.json({ actions });
  } catch {
    res.status(500).json({ error: 'Poll failed.' });
  }
});

app.post('/api/pc/agent/result', requireAgentToken, async (req: AgentRequest, res: Response) => {
  try {
    const actionId = Number(req.body?.actionId);
    const status = req.body?.status === 'executed' ? 'executed' : 'failed';
    const result = typeof req.body?.result === 'string' ? req.body.result : '';
    if (!Number.isInteger(actionId)) {
      res.status(400).json({ error: 'Invalid actionId.' });
      return;
    }
    await completePcActionByAgent(
      req.agentDevice!.userId,
      req.agentDevice!.id,
      actionId,
      status,
      result
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to record action result.' });
  }
});

// Approved in-memory desktop agent screenshot analysis (zero disk/DB persistence)
app.post('/api/pc/agent/screen', requireAgentToken, async (req: AgentRequest, res: Response) => {
  try {
    const imageBase64 = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64 : '';
    const mimeType = req.body?.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    if (!imageBase64 || imageBase64.length > 8_000_000) {
      res.status(400).json({ error: 'Invalid screen frame.' });
      return;
    }
    const analysis = await analyzeScreenFrame({
      imageBase64,
      mimeType,
      monitorOnly: false,
    });
    res.json({ analysis });
  } catch {
    res.status(500).json({ error: 'Failed to analyze desktop screen frame.' });
  }
});

// ---- Self Theme Management API ----
const themeConfigSchema = z.object({
  name: z.string().min(1).max(60),
  mode: z.enum(['dark', 'light']),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  surface: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  corePrimary: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  coreSecondary: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  coreAccent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  glowIntensity: z.number().min(0.2).max(1.6),
  animationStyle: z.enum(['harmonic', 'pulse', 'orbital', 'calm']),
  visualizerStyle: z.enum(['sphere', 'rings', 'helix']),
});

app.get('/api/themes', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const savedThemes = await listSavedThemes(user.id);
    res.json({
      activeTheme: user.activeTheme ?? DEFAULT_THEME,
      previousTheme: user.previousTheme ?? null,
      savedThemes,
      presets: THEME_PRESETS,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load themes.' });
  }
});

app.post('/api/themes/apply', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = themeConfigSchema.safeParse(req.body?.theme ?? req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid theme configuration.' });
      return;
    }
    const saveCustom = req.body?.saveCustom !== false;
    const user = await ensureUser(req);
    const result = await saveAndApplyTheme(user.id, parsed.data, saveCustom);
    const savedThemes = await listSavedThemes(user.id);
    res.json({ ...result, savedThemes });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to apply theme.' });
  }
});

app.post('/api/themes/restore', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const restored = await restorePreviousTheme(user.id);
    if (!restored) {
      res.status(404).json({ error: 'No previous theme is saved yet.' });
      return;
    }
    res.json({ activeTheme: restored });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to restore theme.' });
  }
});

app.delete('/api/themes/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid theme ID.' });
      return;
    }
    const deleted = await deleteSavedTheme(user.id, id);
    if (!deleted) {
      res.status(404).json({ error: 'Saved theme not found.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to delete theme.' });
  }
});

// ---- Built-in RIN Web Browser API ----
app.post('/api/browser/fetch', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl || rawUrl.length > 1500) {
      res.status(400).json({ error: 'Please enter a valid web address.' });
      return;
    }
    const user = await ensureUser(req);
    const page = await fetchWebPage(rawUrl);
    await recordBrowserVisit(user.id, page.title, page.finalUrl);
    res.json({ page });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Unable to load website.';
    const status = msg.includes('blocked') || msg.includes('private') || msg.includes('Only HTTP') ? 400 : 502;
    res.status(status).json({ error: msg });
  }
});

app.post('/api/browser/search', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query || query.length > 500) {
      res.status(400).json({ error: 'Please enter a search query.' });
      return;
    }
    const user = await ensureUser(req);
    const data = await browserWebSearch({
      query,
      language: typeof req.body?.language === 'string' ? req.body.language : user.preferredLanguage,
    });
    res.json(data);
  } catch (error) {
    const formatted = formatAiError(error, 'Search failed.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.post('/api/browser/summarize', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : url;
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!content) {
      res.status(400).json({ error: 'No webpage content available to summarize.' });
      return;
    }
    const user = await ensureUser(req);
    const summary = await summarizeWebPage({
      url,
      title,
      content,
      language: typeof req.body?.language === 'string' ? req.body.language : user.preferredLanguage,
    });
    res.json({ summary });
  } catch (error) {
    const formatted = formatAiError(error, 'Failed to summarize webpage.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

app.get('/api/browser/bookmarks', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const bookmarks = await listBookmarks(user.id);
    res.json({ bookmarks });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load bookmarks.' });
  }
});

app.post('/api/browser/bookmarks', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : rawUrl;
    const safeUrl = await validateSafePublicUrl(rawUrl);
    const user = await ensureUser(req);
    const bookmark = await addBookmark(user.id, title || safeUrl.hostname, safeUrl.toString());
    res.status(201).json({ bookmark });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid bookmark URL.' });
  }
});

app.delete('/api/browser/bookmarks/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid bookmark ID.' });
      return;
    }
    await deleteBookmark(user.id, id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to delete bookmark.' });
  }
});

app.get('/api/browser/history', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const history = await listBrowserHistory(user.id);
    res.json({ history });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load history.' });
  }
});

app.delete('/api/browser/history', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    await clearBrowserHistory(user.id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to clear history.' });
  }
});

// ---- AI Screen Understanding & Continuous Monitoring (zero frame persistence) ----
const screenFrameSchema = z.object({
  imageBase64: z.string().min(100).max(8_000_000),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).optional().default('image/jpeg'),
  question: z.string().max(1500).optional(),
  language: z.string().max(20).optional(),
  frameHash: z.string().max(32).optional(),
});

app.post('/api/screen/analyze', requireAuth, async (req: AuthRequest, res: Response) => {
  const t0 = performance.now();
  try {
    const parsed = screenFrameSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid screen capture payload.' });
      return;
    }
    const check = validateImageBase64(parsed.data.imageBase64);
    if (!check.valid) {
      console.warn(`[Vision] /api/screen/analyze rejected invalid frame bytes=${check.byteLength}`);
      res.status(400).json({
        error: 'Captured screen frame was empty or too small. Please ensure a visible screen or window is shared.',
      });
      return;
    }
    const user = await ensureUser(req);
    const analysis = await analyzeScreenFrame({
      imageBase64: check.cleanBase64,
      mimeType: parsed.data.mimeType,
      question: parsed.data.question,
      language: parsed.data.language || user.preferredLanguage,
      monitorOnly: false,
      userId: user.id,
      frameHash: parsed.data.frameHash,
    });
    const totalMs = Math.round(performance.now() - t0);
    res.setHeader(
      'Server-Timing',
      `vision;dur=${analysis.visionModelMs ?? totalMs}, total;dur=${totalMs}`
    );
    res.json({
      analysis,
      frameBytes: check.byteLength,
      perf: {
        visionModelMs: analysis.visionModelMs ?? totalMs,
        modelLabel: analysis.modelLabel ?? 'Vision Fast',
        imageBytes: check.byteLength,
        totalMs,
      },
    });
  } catch (error) {
    const formatted = formatAiError(error, 'Failed to analyze shared screen.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// Low-latency Server-Sent Events streaming screen analysis endpoint
app.post('/api/screen/analyze/stream', requireAuth, async (req: AuthRequest, res: Response) => {
  const t0 = performance.now();
  const parsed = screenFrameSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid screen capture payload.' });
    return;
  }
  const check = validateImageBase64(parsed.data.imageBase64);
  if (!check.valid) {
    console.warn(`[Vision] /api/screen/analyze/stream rejected invalid frame bytes=${check.byteLength}`);
    res.status(400).json({
      error: 'Captured screen frame was empty or too small. Please ensure a visible screen or window is shared.',
    });
    return;
  }

  const abortController = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: Record<string, unknown>) => {
    if (clientClosed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const user = await ensureUser(req);
    const analysis = await streamScreenAnalysis({
      imageBase64: check.cleanBase64,
      mimeType: parsed.data.mimeType,
      question: parsed.data.question,
      language: parsed.data.language || user.preferredLanguage,
      userId: user.id,
      frameHash: parsed.data.frameHash,
      signal: abortController.signal,
      onTextDelta: (delta) => {
        sendEvent('delta', { text: delta });
      },
    });
    if (clientClosed) return;
    const totalMs = Math.round(performance.now() - t0);
    sendEvent('done', {
      analysis,
      frameBytes: check.byteLength,
      perf: {
        visionModelMs: analysis.visionModelMs,
        firstTokenMs: analysis.firstTokenMs,
        modelLabel: analysis.modelLabel,
        imageBytes: check.byteLength,
        totalMs,
      },
    });
  } catch (error) {
    if (clientClosed || (error instanceof Error && error.name === 'AbortError')) {
      return;
    }
    const formatted = formatAiError(error, 'Failed to analyze shared screen.');
    sendEvent('error', { status: formatted.status, error: formatted.message });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/screen/monitor', requireAuth, async (req: AuthRequest, res: Response) => {
  const t0 = performance.now();
  try {
    const parsed = screenFrameSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid screen capture payload.' });
      return;
    }
    const check = validateImageBase64(parsed.data.imageBase64);
    if (!check.valid) {
      res.status(400).json({ error: 'Captured screen frame was empty or too small.' });
      return;
    }
    const user = await ensureUser(req);
    const analysis = await analyzeScreenFrame({
      imageBase64: check.cleanBase64,
      mimeType: parsed.data.mimeType,
      language: parsed.data.language || user.preferredLanguage,
      monitorOnly: true,
      userId: user.id,
      frameHash: parsed.data.frameHash,
    });
    const totalMs = Math.round(performance.now() - t0);
    res.setHeader(
      'Server-Timing',
      `vision;dur=${analysis.visionModelMs ?? totalMs}, total;dur=${totalMs}`
    );
    res.json({
      analysis,
      frameBytes: check.byteLength,
      perf: {
        visionModelMs: analysis.visionModelMs ?? totalMs,
        modelLabel: analysis.modelLabel ?? 'Vision Fast',
        imageBytes: check.byteLength,
        totalMs,
      },
    });
  } catch (error) {
    const formatted = formatAiError(error, 'Screen monitoring check failed.');
    res.status(formatted.status).json({ error: formatted.message });
  }
});

// Clear ephemeral in-memory text-only screen summary cache when sharing stops
app.post('/api/screen/cache/clear', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    clearScreenContextCache(user.id);
    res.json({ ok: true });
  } catch {
    res.json({ ok: true });
  }
});

// ---- Context-Aware Proactive Conversation ----
const proactiveCheckSchema = z.object({
  recentProactiveTexts: z.array(z.string().max(300)).max(10).optional().default([]),
  localHour: z.number().int().min(0).max(23).optional(),
});

app.post('/api/proactive/check', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = proactiveCheckSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid proactive check payload.' });
      return;
    }
    const user = await ensureUser(req);
    if (!user.proactiveEnabled || user.dndEnabled || user.quietMode) {
      res.json({ shouldSpeak: false, message: '', expression: 'calm', reason: 'disabled' });
      return;
    }
    const ctx = await getLatestConversationContext(user.id, 8);
    const result = await generateProactiveTurn({
      profile: user as UserProfile,
      conversationTitle: ctx.conversation?.title ?? null,
      recentMessages: ctx.messages.map((m) => ({ role: m.role, content: m.content })),
      recentProactiveTexts: parsed.data.recentProactiveTexts,
      localHour: parsed.data.localHour,
    });
    res.json(result);
  } catch (error) {
    console.error('[API /api/proactive/check] Error:', error instanceof Error ? error.message : error);
    res.json({ shouldSpeak: false, message: '', expression: 'calm', reason: 'error' });
  }
});

// ---- Over-The-Air (OTA) Update System ----
// Public key metadata (safe to expose; private key never leaves server/dev env)
app.get('/api/updates/public-key', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  const info = getPublicOtaKeyInfo();
  res.json(info);
});

// Central signed update manifest
app.get('/api/updates/manifest', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await ensureBaselineReleaseSeeded();
    const active = await getActiveAppRelease();
    if (!active) {
      res.status(404).json({ error: 'No published release available yet.' });
      return;
    }
    const manifest = toSignedManifest(active);
    const releases = await listAppReleases(20);
    const previousStable = releases
      .filter((r) => !r.isActive && r.status === 'stable')
      .sort((a, b) => compareSemver(b.version, a.version))[0];
    res.json({
      latest: manifest,
      previousStable: previousStable ? toReleaseSummary(previousStable) : null,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load update manifest.' });
  }
});

// Version check endpoint (supports optional auth to reflect admin status & persist last check time)
app.get('/api/updates/check', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await ensureBaselineReleaseSeeded();
    const rawCurrent = typeof req.query.currentVersion === 'string' ? req.query.currentVersion.trim() : '';
    const currentVersion = isValidSemver(rawCurrent) ? rawCurrent : readCurrentAppVersion();

    const rawChannel = typeof req.query.channel === 'string' ? req.query.channel.trim().toLowerCase() : 'stable';
    const isBetaRequested = rawChannel === 'beta';

    let isAdmin = false;
    let isVerifiedAdmin = false;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = await adminAuth.verifyIdToken(authHeader.slice('Bearer '.length).trim());
        isAdmin = isVersionAdminEmail(decoded.email);
        isVerifiedAdmin = isAdmin && decoded.email_verified === true;
        const user = await getOrCreateUser(
          decoded.uid,
          decoded.email ?? `${decoded.uid}@user.local`,
          decoded.name ?? null,
          decoded.picture ?? null
        );
        await updateUserProfile(user.id, { lastUpdateCheckAt: new Date() });
      } catch {
        // Optional auth failed; still return safe public manifest check
      }
    }

    if (isBetaRequested && !isVerifiedAdmin) {
      res.status(403).json({ error: 'Beta test channel is restricted to verified administrators.' });
      return;
    }

    const activeStable = await getActiveAppRelease();
    const targetRelease = isBetaRequested ? (await getLatestBetaAppRelease()) ?? activeStable : activeStable;
    if (!targetRelease) {
      res.json({
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        compatible: true,
        isRollbackAvailable: false,
        rollbackTarget: null,
        isDowngradeBlocked: false,
        isAdmin,
        manifest: null,
        previousStable: null,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    const manifest = toSignedManifest(targetRelease);
    const decision = isNewerOrRollbackAllowed(currentVersion, manifest);
    const releases = await listAppReleases(20);
    const previousStableRow = isBetaRequested && activeStable && activeStable.version !== targetRelease.version
      ? activeStable
      : releases
          .filter((r) => !r.isActive && r.status === 'stable' && r.channel === 'stable')
          .sort((a, b) => compareSemver(b.version, a.version))[0];

    res.json({
      currentVersion,
      latestVersion: manifest.version,
      updateAvailable: decision.updateAvailable,
      compatible: decision.compatible,
      isRollbackAvailable: Boolean(previousStableRow),
      rollbackTarget: previousStableRow ? previousStableRow.version : null,
      isDowngradeBlocked: decision.isDowngradeBlocked,
      isAdmin,
      manifest,
      previousStable: previousStableRow ? toReleaseSummary(previousStableRow) : null,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Update check failed.' });
  }
});

// Download verified gzipped release bundle with strict semver + path-confinement check
app.get('/api/updates/packages/:version/bundle', async (req: Request, res: Response) => {
  try {
    const version = String(req.params.version || '').trim();
    if (!isValidSemver(version)) {
      res.status(400).json({ error: 'Invalid version format.' });
      return;
    }
    const release = await getAppReleaseByVersion(version);
    if (!release) {
      res.status(404).json({ error: 'Release package not found.' });
      return;
    }
    const safePath = resolveSafeReleaseBundlePath(version);
    if (!safePath || !fs.existsSync(safePath)) {
      res.status(404).json({ error: 'Signed release bundle file is not available on this server.' });
      return;
    }

    const stat = fs.statSync(safePath);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('X-RIN-Bundle-SHA256', release.bundleSha256);
    res.setHeader('X-RIN-Release-Version', release.version);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(safePath).pipe(res);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to serve release package.' });
  }
});

// Authenticated update history + release notes + preferences
app.get('/api/updates/history', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    const [releases, events] = await Promise.all([
      listAppReleases(25),
      listUpdateEventsForUser(user.id, 30),
    ]);
    res.json({
      releases: releases.map(toReleaseSummary),
      events: events.map((e) => ({
        id: e.id,
        fromVersion: e.fromVersion,
        toVersion: e.toVersion,
        eventType: e.eventType,
        status: e.status,
        details: e.details,
        createdAt: e.createdAt.toISOString(),
      })),
      preferences: {
        installedVersion: user.installedVersion,
        autoUpdateCheck: user.autoUpdateCheck,
        remindLaterVersion: user.remindLaterVersion,
        remindLaterUntil: user.remindLaterUntil ? user.remindLaterUntil.toISOString() : null,
        lastUpdateCheckAt: user.lastUpdateCheckAt ? user.lastUpdateCheckAt.toISOString() : null,
      },
      isAdmin: isVersionAdminEmail(user.email),
      canExportLocalKeys:
        isVersionAdminEmail(user.email) &&
        req.user?.email_verified === true &&
        canExportLocalOtaKeys(),
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load update history.' });
  }
});

const updatePrefsSchema = z.object({
  autoUpdateCheck: z.boolean().optional(),
  remindLaterVersion: z.string().max(40).nullable().optional(),
  remindLaterHours: z.number().min(0).max(720).optional(),
  installedVersion: z.string().max(40).optional(),
});

app.post('/api/updates/preferences', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = updatePrefsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update preference payload.' });
      return;
    }
    const user = await ensureUser(req);
    const patch: Record<string, unknown> = {};
    if (typeof parsed.data.autoUpdateCheck === 'boolean') {
      patch.autoUpdateCheck = parsed.data.autoUpdateCheck;
    }
    if (parsed.data.remindLaterVersion !== undefined) {
      patch.remindLaterVersion = parsed.data.remindLaterVersion;
      if (parsed.data.remindLaterVersion && parsed.data.remindLaterHours) {
        patch.remindLaterUntil = new Date(Date.now() + parsed.data.remindLaterHours * 3600_000);
      } else {
        patch.remindLaterUntil = null;
      }
    }
    if (parsed.data.installedVersion && isValidSemver(parsed.data.installedVersion)) {
      patch.installedVersion = parsed.data.installedVersion;
    }
    const updated = await updateUserProfile(user.id, patch);
    res.json({
      preferences: {
        installedVersion: updated?.installedVersion ?? user.installedVersion,
        autoUpdateCheck: updated?.autoUpdateCheck ?? user.autoUpdateCheck,
        remindLaterVersion: updated?.remindLaterVersion ?? null,
        remindLaterUntil: updated?.remindLaterUntil ? updated.remindLaterUntil.toISOString() : null,
        lastUpdateCheckAt: updated?.lastUpdateCheckAt ? updated.lastUpdateCheckAt.toISOString() : null,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to save update preferences.' });
  }
});

const updateEventSchema = z.object({
  fromVersion: z.string().min(1).max(40),
  toVersion: z.string().min(1).max(40),
  eventType: z.enum([
    'checked',
    'downloaded',
    'verified',
    'verification_failed',
    'installed',
    'rollback',
    'failed',
    'deferred',
  ]),
  status: z.enum(['ok', 'error']).default('ok'),
  details: z.string().max(500).nullable().optional(),
});

app.post('/api/updates/events', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const parsed = updateEventSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid update event payload.' });
      return;
    }
    const user = await ensureUser(req);
    const ev = await recordUpdateEvent({
      userId: user.id,
      fromVersion: parsed.data.fromVersion,
      toVersion: parsed.data.toVersion,
      eventType: parsed.data.eventType as UpdateEventType,
      status: parsed.data.status,
      details: parsed.data.details ?? null,
    });
    if (
      (parsed.data.eventType === 'installed' || parsed.data.eventType === 'rollback') &&
      parsed.data.status === 'ok' &&
      isValidSemver(parsed.data.toVersion)
    ) {
      await updateUserProfile(user.id, {
        installedVersion: parsed.data.toVersion,
        remindLaterVersion: null,
        remindLaterUntil: null,
      });
    }
    res.json({ event: ev });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to record update event.' });
  }
});

// Developer-side remote publish endpoint (strictly requires RIN_PUBLISH_TOKEN OR Admin Firebase token)
const publishSchema = z.object({
  version: z.string().refine(isValidSemver, 'Invalid semantic version'),
  channel: z.enum(['stable', 'beta']).default('stable'),
  summary: z.string().min(3).max(400),
  features: z.array(z.string().max(240)).max(20).default([]),
  fixes: z.array(z.string().max(240)).max(20).default([]),
  minSupportedVersion: z.string().refine(isValidSemver, 'Invalid minSupportedVersion').default('1.0.0'),
  isCritical: z.boolean().default(false),
  releasedAt: z.string().optional(),
  bundleSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  bundleSize: z.number().int().nonnegative().optional(),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(260),
        sha256: z.string().regex(/^[a-f0-9]{64}$/i),
        size: z.number().int().nonnegative(),
      })
    )
    .optional(),
  signature: z.string().optional(),
  publicKeySpki: z.string().optional(),
});

app.post('/api/updates/publish', async (req: Request, res: Response) => {
  try {
    let publisherLabel = '';
    if (isValidPublishToken(req.headers.authorization)) {
      publisherLabel = 'ci-publish-token';
    } else if (req.headers.authorization?.startsWith('Bearer ')) {
      try {
        const decoded = await adminAuth.verifyIdToken(req.headers.authorization.slice('Bearer '.length).trim());
        if (!isVersionAdminEmail(decoded.email)) {
          res.status(403).json({ error: 'Only authorized administrators can publish releases.' });
          return;
        }
        publisherLabel = decoded.email || decoded.uid;
      } catch {
        res.status(401).json({ error: 'Invalid publish authorization token.' });
        return;
      }
    } else {
      res.status(401).json({ error: 'Publish authorization required.' });
      return;
    }

    const parsed = publishSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid release manifest payload.', issues: parsed.error.issues });
      return;
    }

    const data = parsed.data;
    const archived = buildReleaseArchive(data.version);
    const releasedAt = data.releasedAt || new Date().toISOString();
    const payload = {
      version: data.version,
      channel: data.channel as ReleaseChannel,
      releasedAt,
      summary: data.summary.trim(),
      features: data.features,
      fixes: data.fixes,
      minSupportedVersion: data.minSupportedVersion,
      isCritical: data.isCritical,
      isRollback: false,
      bundleSha256: data.bundleSha256 || archived.bundleSha256,
      bundleSize: data.bundleSize ?? archived.bundleSize,
      files: data.files ?? archived.files,
    };

    let sig: string;
    let pubSpki: string;
    let fingerprint: string;
    if (data.signature && data.publicKeySpki) {
      const ok = verifyManifestSignature(payload, data.signature, data.publicKeySpki);
      if (!ok) {
        res.status(400).json({ error: 'Ed25519 signature verification failed for published manifest.' });
        return;
      }
      const keyInfo = getPublicOtaKeyInfo();
      if (data.publicKeySpki !== keyInfo.publicKeySpki) {
        res.status(403).json({ error: 'Signing key does not match trusted server OTA public key.' });
        return;
      }
      sig = data.signature;
      pubSpki = data.publicKeySpki;
      fingerprint = keyInfo.keyFingerprint;
    } else {
      const signed = signManifestPayload(payload);
      sig = signed.signature;
      pubSpki = signed.publicKeySpki;
      fingerprint = signed.keyFingerprint;
    }

    const row = await publishAppReleaseRecord({
      ...payload,
      bundlePath: archived.bundlePath,
      signature: sig,
      publicKeySpki: pubSpki,
      keyFingerprint: fingerprint,
      publishedBy: publisherLabel,
      releasedAt,
      activate: true,
    });
    const all = await listAppReleases(25);
    const manifest = toSignedManifest(row);
    writeCentralManifestFile(manifest, all.map(toReleaseSummary));

    res.status(201).json({ release: manifest });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Release publish failed.' });
  }
});

// Admin rollback endpoint: re-signs and promotes a preserved previous stable version
const rollbackSchema = z.object({
  targetVersion: z.string().refine(isValidSemver, 'Invalid semantic version'),
});

app.post('/api/updates/rollback', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = await ensureUser(req);
    if (!isVersionAdminEmail(user.email)) {
      res.status(403).json({ error: 'Only authorized administrators can roll back global releases.' });
      return;
    }
    const parsed = rollbackSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid targetVersion is required.' });
      return;
    }
    const target = await getAppReleaseByVersion(parsed.data.targetVersion);
    if (!target) {
      res.status(404).json({ error: `Release v${parsed.data.targetVersion} was not found.` });
      return;
    }

    const releasedAt = new Date().toISOString();
    const payload = {
      version: target.version,
      channel: target.channel,
      releasedAt,
      summary: target.summary,
      features: Array.isArray(target.features) ? target.features : [],
      fixes: Array.isArray(target.fixes) ? target.fixes : [],
      minSupportedVersion: target.minSupportedVersion,
      isCritical: Boolean(target.isCritical),
      isRollback: true,
      bundleSha256: target.bundleSha256,
      bundleSize: target.bundleSize,
      files: Array.isArray(target.files) ? target.files : [],
    };
    const signed = signManifestPayload(payload);
    const rolled = await activateRollbackReleaseRecord({
      targetVersion: target.version,
      signature: signed.signature,
      publicKeySpki: signed.publicKeySpki,
      keyFingerprint: signed.keyFingerprint,
      publishedBy: user.email,
      releasedAt,
    });
    if (!rolled) {
      res.status(404).json({ error: 'Rollback target unavailable.' });
      return;
    }

    await recordUpdateEvent({
      userId: user.id,
      fromVersion: user.installedVersion,
      toVersion: rolled.version,
      eventType: 'rollback',
      status: 'ok',
      details: `Admin rollback to stable v${rolled.version}`,
    });

    const all = await listAppReleases(25);
    const manifest = toSignedManifest(rolled);
    writeCentralManifestFile(manifest, all.map(toReleaseSummary));

    res.json({ release: manifest });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Rollback failed.' });
  }
});

// Admin-only one-time transfer endpoint for existing local .rin-keys/*.pem files.
// Automatically locks itself (403) once RIN_UPDATE_PRIVATE_KEY and RIN_UPDATE_PUBLIC_KEY are set in Secrets.
app.get('/api/updates/admin/export-key/:kind', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    if (req.user?.email_verified !== true || !isVersionAdminEmail(req.user?.email)) {
      res.status(403).json({ error: 'Only verified administrators can export signing keys.' });
      return;
    }
    if (!canExportLocalOtaKeys()) {
      res.status(403).json({
        error: 'Local key export is disabled once signing keys are configured in environment secrets.',
      });
      return;
    }
    const rawKind = String(req.params.kind || '').trim().toLowerCase();
    if (rawKind !== 'private' && rawKind !== 'public') {
      res.status(400).json({ error: 'Invalid key type.' });
      return;
    }
    const keyPath = resolveExistingLocalKeyPath(rawKind);
    if (!keyPath) {
      res.status(404).json({ error: 'Requested local key file was not found.' });
      return;
    }
    const filename = rawKind === 'private' ? 'ota-private.pem' : 'ota-public.pem';
    const rawBytes = fs.readFileSync(keyPath);
    res.setHeader('Content-Type', 'application/x-pem-file');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(rawBytes.length));
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(rawBytes);
  } catch {
    res.status(500).json({ error: 'Could not read requested key file.' });
  }
});

// ---- Global API fallback ----
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API route not found.' });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  // Seed baseline signed release asynchronously after server boot starts
  void ensureBaselineReleaseSeeded();

  if (isProd) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);

  // Real-time bidirectional voice bridge using Gemini Live API (gemini-4-live)
  const wss = new WebSocketServer({ server, path: '/api/live' });

  wss.on('connection', (clientWs: WebSocket) => {
    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    let authedUser: Awaited<ReturnType<typeof getOrCreateUser>> | null = null;
    let activeConversationId: number | null = null;
    let pendingUserText = '';
    let pendingAssistantText = '';
    let closed = false;
    let liveVideoFrameCount = 0;
    let liveThinkingTimer: ReturnType<typeof setTimeout> | null = null;
    let liveTurnThinkingSent = false;

    const clearLiveThinkingTimer = () => {
      if (liveThinkingTimer) {
        clearTimeout(liveThinkingTimer);
        liveThinkingTimer = null;
      }
    };

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const flushTurnToDb = async () => {
      if (!authedUser || !activeConversationId) return;
      clearLiveThinkingTimer();
      liveTurnThinkingSent = false;
      const rawUser = pendingUserText.trim();
      const rawAssistant = pendingAssistantText.trim();
      pendingUserText = '';
      pendingAssistantText = '';
      const u = isLowConfidenceTranscript(rawUser) ? '' : deduplicateResponseText(rawUser);
      const a = deduplicateResponseText(rawAssistant);
      if (u) {
        await insertMessage({
          userId: authedUser.id,
          conversationId: activeConversationId,
          role: 'user',
          content: u,
          mode: 'voice',
        });
      }
      if (a) {
        await insertMessage({
          userId: authedUser.id,
          conversationId: activeConversationId,
          role: 'assistant',
          content: a,
          mode: 'voice',
        });
        if (authedUser.memoryEnabled && u) {
          void extractMemoriesFromTurn(authedUser.id, activeConversationId, u, a);
        }
      }
    };

    clientWs.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;

        if (msg.type === 'auth') {
          const token = typeof msg.token === 'string' ? msg.token : '';
          if (!token) {
            sendJson({ type: 'error', error: 'Authentication required for live voice.' });
            clientWs.close();
            return;
          }
          const decoded = await adminAuth.verifyIdToken(token);
          authedUser = await getOrCreateUser(
            decoded.uid,
            decoded.email ?? `${decoded.uid}@user.local`,
            decoded.name ?? null,
            decoded.picture ?? null
          );

          const requestedConvId =
            typeof msg.conversationId === 'number' ? msg.conversationId : null;
          if (requestedConvId) {
            const existing = await getConversationForUser(authedUser.id, requestedConvId);
            activeConversationId = existing ? existing.id : null;
          }
          if (!activeConversationId) {
            const created = await createConversation(
              authedUser.id,
              'Voice conversation',
              typeof msg.language === 'string' ? msg.language : authedUser.preferredLanguage
            );
            activeConversationId = created.id;
          }

          const voiceName =
            typeof msg.voiceName === 'string' ? msg.voiceName : authedUser.voiceName || 'Kore';
          const requestedLang =
            typeof msg.language === 'string' ? msg.language : authedUser.preferredLanguage;

          const [recalled, hasOnlineDevice] = await Promise.all([
            semanticSearchMemories(
              authedUser.id,
              authedUser.activeProject || 'preferences language ongoing projects',
              5,
              0.38,
              { allowEmbedding: true, timeoutMs: 1000 }
            ),
            hasOnlinePcDeviceCached(authedUser.id),
          ]);
          const memoryContextLines = recalled.map((m) => {
            const age = formatMemoryAge(m.updatedAt || m.createdAt);
            return `- [${m.category}${age ? ` · ${age}` : ''}] ${m.content}`;
          });

          const systemInstruction = buildRinSystemInstruction({
            profile: authedUser as UserProfile,
            recalledMemories: recalled.map((m) => ({
              id: m.id,
              content: m.content,
              category: m.category,
              score: m.similarity,
            })),
            memoryContextLines,
            hasOnlineDevice,
            requestedLanguage: requestedLang,
            voiceMode: true,
          });

          liveSession = await liveAi.live.connect({
            model: 'gemini-4-live',
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              realtimeInputConfig: {
                automaticActivityDetection: {
                  startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
                  endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
                  prefixPaddingMs: 180,
                  silenceDurationMs: 600,
                },
              },
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: 'update_theme',
                      description:
                        'Dynamically change RIN own application theme (background, holographic core colors, glow intensity, accent, dark/light mode, animation style, visualizer style).',
                      parameters: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          mode: { type: Type.STRING, enum: ['dark', 'light'] },
                          background: { type: Type.STRING },
                          surface: { type: Type.STRING },
                          corePrimary: { type: Type.STRING },
                          coreSecondary: { type: Type.STRING },
                          coreAccent: { type: Type.STRING },
                          accentColor: { type: Type.STRING },
                          glowIntensity: { type: Type.NUMBER },
                          animationStyle: {
                            type: Type.STRING,
                            enum: ['harmonic', 'pulse', 'orbital', 'calm'],
                          },
                          visualizerStyle: {
                            type: Type.STRING,
                            enum: ['sphere', 'rings', 'helix'],
                          },
                        },
                        required: [
                          'name',
                          'mode',
                          'background',
                          'corePrimary',
                          'coreSecondary',
                          'accentColor',
                        ],
                      },
                    },
                    {
                      name: 'restore_previous_theme',
                      description: 'Restore RIN previous saved theme.',
                      parameters: { type: Type.OBJECT, properties: {} },
                    },
                    {
                      name: 'control_browser',
                      description:
                        'Open and control RIN built-in tabbed web browser to open URLs, search the web, manage tabs, scroll, bookmark, or summarize the active webpage.',
                      parameters: {
                        type: Type.OBJECT,
                        properties: {
                          action: {
                            type: Type.STRING,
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
                          url: { type: Type.STRING },
                          query: { type: Type.STRING },
                          direction: {
                            type: Type.STRING,
                            enum: ['up', 'down', 'top', 'bottom'],
                          },
                          title: { type: Type.STRING },
                        },
                        required: ['action'],
                      },
                    },
                    {
                      name: 'control_screen',
                      description:
                        'Trigger direct native screen sharing permission popup or pause/resume/stop/analyze the shared screen when the user asks RIN to look at their screen, start sharing, check their PC, or inspect an error.',
                      parameters: {
                        type: Type.OBJECT,
                        properties: {
                          action: {
                            type: Type.STRING,
                            enum: [
                              'start_share',
                              'stop_share',
                              'pause_share',
                              'resume_share',
                              'analyze_screen',
                            ],
                          },
                          reason: { type: Type.STRING },
                        },
                        required: ['action'],
                      },
                    },
                  ],
                },
              ],
              systemInstruction,
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (closed) return;

                if (message.toolCall?.functionCalls?.length && authedUser) {
                  const userRow = authedUser;
                  void (async () => {
                    const functionResponses: Array<{
                      id?: string;
                      name?: string;
                      response: Record<string, unknown>;
                    }> = [];

                    for (const fc of message.toolCall?.functionCalls ?? []) {
                      const args = (fc.args ?? {}) as Record<string, unknown>;
                      if (fc.name === 'update_theme') {
                        const modeVal: ThemeMode = args.mode === 'light' ? 'light' : 'dark';
                        const animRaw = String(args.animationStyle ?? 'harmonic');
                        const animationStyle: AnimationStyle = [
                          'harmonic',
                          'pulse',
                          'orbital',
                          'calm',
                        ].includes(animRaw)
                          ? (animRaw as AnimationStyle)
                          : 'harmonic';
                        const visRaw = String(args.visualizerStyle ?? 'sphere');
                        const visualizerStyle: VisualizerStyle = [
                          'sphere',
                          'rings',
                          'helix',
                        ].includes(visRaw)
                          ? (visRaw as VisualizerStyle)
                          : 'sphere';
                        const glowRaw = Number(args.glowIntensity ?? 1.0);
                        const nextTheme: RinThemeConfig = {
                          name: String(args.name ?? 'Custom Theme').slice(0, 60),
                          mode: modeVal,
                          background: sanitizeHex(
                            args.background,
                            modeVal === 'light' ? '#F4F7FB' : DEFAULT_THEME.background
                          ),
                          surface: sanitizeHex(
                            args.surface,
                            modeVal === 'light' ? '#FFFFFF' : '#0E1422'
                          ),
                          corePrimary: sanitizeHex(args.corePrimary, DEFAULT_THEME.corePrimary),
                          coreSecondary: sanitizeHex(
                            args.coreSecondary,
                            DEFAULT_THEME.coreSecondary
                          ),
                          coreAccent: sanitizeHex(
                            args.coreAccent,
                            modeVal === 'light' ? '#1E3A8A' : '#FFFFFF'
                          ),
                          accentColor: sanitizeHex(
                            args.accentColor,
                            sanitizeHex(args.corePrimary, DEFAULT_THEME.accentColor)
                          ),
                          glowIntensity: Number.isFinite(glowRaw)
                            ? Math.max(0.3, Math.min(1.6, glowRaw))
                            : 1.0,
                          animationStyle,
                          visualizerStyle,
                        };
                        await saveAndApplyTheme(userRow.id, nextTheme, true);
                        sendJson({ type: 'theme_updated', theme: nextTheme });
                        functionResponses.push({
                          id: fc.id,
                          name: fc.name,
                          response: { ok: true, applied: nextTheme.name },
                        });
                      } else if (fc.name === 'restore_previous_theme') {
                        const restored = await restorePreviousTheme(userRow.id);
                        if (restored) {
                          sendJson({ type: 'theme_updated', theme: restored });
                          functionResponses.push({
                            id: fc.id,
                            name: fc.name,
                            response: { ok: true, restored: restored.name },
                          });
                        } else {
                          functionResponses.push({
                            id: fc.id,
                            name: fc.name,
                            response: { ok: false, reason: 'No previous theme saved.' },
                          });
                        }
                      } else if (fc.name === 'control_browser') {
                        const directive: BrowserActionDirective = {
                          action: String(
                            args.action ?? 'open_url'
                          ) as BrowserActionDirective['action'],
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
                        sendJson({ type: 'browser_action', action: directive });
                        functionResponses.push({
                          id: fc.id,
                          name: fc.name,
                          response: { ok: true, queued: directive },
                        });
                      } else if (fc.name === 'control_screen') {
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
                          reason:
                            typeof args.reason === 'string'
                              ? args.reason.trim().slice(0, 140)
                              : undefined,
                        };
                        sendJson({ type: 'screen_action', action: directive });
                        functionResponses.push({
                          id: fc.id,
                          name: fc.name,
                          response: {
                            ok: true,
                            queued: directive,
                            note: 'Native screen sharing action dispatched to client.',
                          },
                        });
                      }
                    }

                    if (functionResponses.length && liveSession && !closed) {
                      try {
                        liveSession.sendToolResponse({ functionResponses });
                      } catch (err) {
                        console.error('[Live] sendToolResponse error:', err);
                      }
                    }
                  })();
                }

                const content = message.serverContent;
                if (content?.inputTranscription?.text) {
                  const nextUser = mergeStreamingTranscript(
                    pendingUserText,
                    content.inputTranscription.text
                  );
                  if (nextUser !== pendingUserText) {
                    pendingUserText = nextUser;
                    if (!isLowConfidenceTranscript(nextUser)) {
                      sendJson({
                        type: 'input_transcript',
                        text: nextUser,
                        replace: true,
                      });
                      // Schedule a brief thinking transition once user speech settles before audio starts
                      if (!liveTurnThinkingSent && !pendingAssistantText) {
                        clearLiveThinkingTimer();
                        liveThinkingTimer = setTimeout(() => {
                          liveThinkingTimer = null;
                          if (!closed && !pendingAssistantText && !liveTurnThinkingSent) {
                            liveTurnThinkingSent = true;
                            sendJson({ type: 'turn_thinking' });
                          }
                        }, 520);
                      }
                    }
                  }
                }
                if (content?.outputTranscription?.text) {
                  clearLiveThinkingTimer();
                  const nextAssistant = mergeStreamingTranscript(
                    pendingAssistantText,
                    content.outputTranscription.text
                  );
                  if (nextAssistant !== pendingAssistantText) {
                    pendingAssistantText = nextAssistant;
                    sendJson({
                      type: 'output_transcript',
                      text: deduplicateResponseText(nextAssistant),
                      replace: true,
                    });
                  }
                }
                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    clearLiveThinkingTimer();
                    liveTurnThinkingSent = false;
                    sendJson({ type: 'audio', data: part.inlineData.data });
                  }
                }
                if (content?.interrupted) {
                  clearLiveThinkingTimer();
                  liveTurnThinkingSent = false;
                  sendJson({ type: 'interrupted' });
                }
                if (content?.turnComplete) {
                  clearLiveThinkingTimer();
                  liveTurnThinkingSent = false;
                  sendJson({ type: 'turn_complete' });
                  void flushTurnToDb();
                }
              },
              onerror: (err) => {
                clearLiveThinkingTimer();
                console.error('[Live] Session error:', err);
                sendJson({ type: 'error', error: 'Live voice session encountered an error.' });
              },
              onclose: () => {
                clearLiveThinkingTimer();
                if (!closed) {
                  sendJson({ type: 'closed' });
                }
              },
            },
          });

          sendJson({ type: 'ready', conversationId: activeConversationId });
          return;
        }

        if (!liveSession) return;

        if (msg.type === 'audio' && typeof msg.data === 'string') {
          liveSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (msg.type === 'video' && typeof msg.data === 'string' && msg.data.length < 2_500_000) {
          const check = validateImageBase64(msg.data);
          if (!check.valid) {
            console.warn(`[Vision] live video frame skipped (bytes=${check.byteLength})`);
            return;
          }
          const mimeType =
            msg.mimeType === 'image/png'
              ? 'image/png'
              : msg.mimeType === 'image/webp'
                ? 'image/webp'
                : 'image/jpeg';
          liveVideoFrameCount += 1;
          if (liveVideoFrameCount === 1 || liveVideoFrameCount % 10 === 0) {
            console.log(
              `[Vision] live video frame #${liveVideoFrameCount} bytes=${check.byteLength} mime=${mimeType}`
            );
          }
          liveSession.sendRealtimeInput({
            video: {
              data: check.cleanBase64,
              mimeType,
            },
          });
        } else if (msg.type === 'text' && typeof msg.text === 'string') {
          pendingUserText += msg.text;
          liveSession.sendRealtimeInput({ text: msg.text });
        }
      } catch (error) {
        console.error('[Live WS] Message error:', error);
        sendJson({
          type: 'error',
          error: error instanceof Error ? error.message : 'Live voice connection failed.',
        });
      }
    });

    clientWs.on('close', () => {
      closed = true;
      void flushTurnToDb();
      try {
        liveSession?.close();
      } catch {
        // ignore close errors
      }
    });
  });

  const PORT = 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`RIN server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
