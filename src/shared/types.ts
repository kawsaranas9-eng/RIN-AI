import type { RinThemeConfig } from './theme.ts';

export type MemoryCategory =
  | 'preference'
  | 'project'
  | 'fact'
  | 'instruction'
  | 'conversation'
  | 'app';

export type PcActionType =
  | 'open_app'
  | 'close_app'
  | 'open_folder'
  | 'search_files'
  | 'read_document'
  | 'manage_file'
  | 'window_control'
  | 'system_command'
  | 'install_software'
  | 'system_monitor'
  | 'troubleshoot';

export type PcRiskLevel = 'low' | 'medium' | 'high';

export type PcActionStatus =
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'queued'
  | 'executed'
  | 'failed';

export type VoiceOption = 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';
export type ConversationMode = 'text' | 'voice' | 'combined';
export type ScreenShareMode = 'monitor' | 'window' | 'browser';
export type VisionStatus = 'off' | 'starting' | 'active' | 'analyzing' | 'paused' | 'error';

export type ScreenErrorKind =
  | 'unsupported_browser'
  | 'insecure_context'
  | 'iframe_policy_blocked'
  | 'user_cancelled'
  | 'permission_denied'
  | 'capture_unavailable'
  | 'invalid_stream'
  | 'aborted'
  | 'backend_error';

export interface ScreenErrorInfo {
  kind: ScreenErrorKind;
  title: string;
  message: string;
  hint?: string;
}

export type RinExpression =
  | 'happy'
  | 'curious'
  | 'excited'
  | 'surprised'
  | 'calm'
  | 'thoughtful'
  | 'empathetic'
  | 'sympathetic'
  | 'confused'
  | 'playful'
  | 'serious'
  | 'encouraging'
  | 'focused';

export type PersonalityPreset =
  | 'warm'
  | 'curious'
  | 'playful'
  | 'calm'
  | 'analytical';

export interface RinExpressionMeta {
  id: RinExpression;
  label: string;
  voiceStyle: string;
  speedMult: number;
  glowMult: number;
  energy: number;
  latticeBoost: number;
  tiltAmp: number;
  tintRgb: [number, number, number];
  tintMix: number;
}

export const RIN_FEMALE_VOICE_BASE =
  'Consistent soft, clear, natural young-adult female voice, warm relaxed everyday conversational tone, smooth phrasing, gentle natural rhythm, clear pronunciation of Bangla and English technical terms; never robotic, monotonous, overly childish, excessively high-pitched, or exaggerated';

export const RIN_EXPRESSIONS: Record<RinExpression, RinExpressionMeta> = {
  calm: {
    id: 'calm',
    label: 'Calm',
    voiceStyle: 'Calm, soft, steady, reassuring, gently warm',
    speedMult: 0.82,
    glowMult: 0.96,
    energy: 0.25,
    latticeBoost: 0.85,
    tiltAmp: 0.16,
    tintRgb: [110, 195, 255],
    tintMix: 0.08,
  },
  happy: {
    id: 'happy',
    label: 'Warm & happy',
    voiceStyle: 'Warm, smiling, naturally pleasant and friendly',
    speedMult: 1.08,
    glowMult: 1.18,
    energy: 0.62,
    latticeBoost: 1.0,
    tiltAmp: 0.26,
    tintRgb: [255, 214, 130],
    tintMix: 0.28,
  },
  curious: {
    id: 'curious',
    label: 'Curious',
    voiceStyle: 'Gently curious, attentive, engaged, relaxed',
    speedMult: 1.02,
    glowMult: 1.08,
    energy: 0.55,
    latticeBoost: 1.22,
    tiltAmp: 0.34,
    tintRgb: [94, 234, 212],
    tintMix: 0.24,
  },
  excited: {
    id: 'excited',
    label: 'Excited',
    voiceStyle: 'Gently upbeat, bright, warmly enthusiastic without shouting',
    speedMult: 1.38,
    glowMult: 1.32,
    energy: 0.92,
    latticeBoost: 1.15,
    tiltAmp: 0.36,
    tintRgb: [255, 178, 102],
    tintMix: 0.32,
  },
  surprised: {
    id: 'surprised',
    label: 'Surprised',
    voiceStyle: 'Subtly surprised, attentive, lightly lifted intonation',
    speedMult: 1.26,
    glowMult: 1.26,
    energy: 0.82,
    latticeBoost: 1.3,
    tiltAmp: 0.4,
    tintRgb: [253, 224, 71],
    tintMix: 0.26,
  },
  thoughtful: {
    id: 'thoughtful',
    label: 'Thoughtful',
    voiceStyle: 'Reflective, measured, softly thoughtful with gentle natural pauses',
    speedMult: 0.72,
    glowMult: 0.92,
    energy: 0.3,
    latticeBoost: 1.48,
    tiltAmp: 0.14,
    tintRgb: [158, 148, 255],
    tintMix: 0.26,
  },
  empathetic: {
    id: 'empathetic',
    label: 'Empathetic',
    voiceStyle: 'Soft, gentle, caring, quietly supportive and calm',
    speedMult: 0.76,
    glowMult: 1.02,
    energy: 0.32,
    latticeBoost: 0.95,
    tiltAmp: 0.15,
    tintRgb: [244, 154, 194],
    tintMix: 0.24,
  },
  sympathetic: {
    id: 'sympathetic',
    label: 'Sympathetic',
    voiceStyle: 'Quietly compassionate, understanding, steady, comforting',
    speedMult: 0.72,
    glowMult: 0.92,
    energy: 0.24,
    latticeBoost: 0.9,
    tiltAmp: 0.1,
    tintRgb: [196, 181, 253],
    tintMix: 0.24,
  },
  confused: {
    id: 'confused',
    label: 'Uncertain',
    voiceStyle: 'Honest, gently puzzled, polite questioning tone',
    speedMult: 0.9,
    glowMult: 1.0,
    energy: 0.42,
    latticeBoost: 1.28,
    tiltAmp: 0.38,
    tintRgb: [251, 191, 120],
    tintMix: 0.22,
  },
  playful: {
    id: 'playful',
    label: 'Playful',
    voiceStyle: 'Subtly lighthearted, smiling, witty and relaxed',
    speedMult: 1.24,
    glowMult: 1.16,
    energy: 0.78,
    latticeBoost: 1.05,
    tiltAmp: 0.42,
    tintRgb: [168, 240, 198],
    tintMix: 0.25,
  },
  serious: {
    id: 'serious',
    label: 'Serious',
    voiceStyle: 'Steady, composed, clear, grounded, respectful',
    speedMult: 0.78,
    glowMult: 0.9,
    energy: 0.2,
    latticeBoost: 1.1,
    tiltAmp: 0.08,
    tintRgb: [148, 178, 218],
    tintMix: 0.22,
  },
  encouraging: {
    id: 'encouraging',
    label: 'Encouraging',
    voiceStyle: 'Supportive, confident, gently motivating and warm',
    speedMult: 1.08,
    glowMult: 1.2,
    energy: 0.64,
    latticeBoost: 1.14,
    tiltAmp: 0.22,
    tintRgb: [110, 231, 183],
    tintMix: 0.26,
  },
  focused: {
    id: 'focused',
    label: 'Focused',
    voiceStyle: 'Crisp, clear, attentive, calm and helpful',
    speedMult: 1.04,
    glowMult: 1.14,
    energy: 0.48,
    latticeBoost: 1.38,
    tiltAmp: 0.06,
    tintRgb: [106, 224, 255],
    tintMix: 0.22,
  },
};

export const RIN_EXPRESSION_LIST: RinExpression[] = [
  'calm',
  'happy',
  'curious',
  'excited',
  'surprised',
  'thoughtful',
  'empathetic',
  'sympathetic',
  'confused',
  'playful',
  'serious',
  'encouraging',
  'focused',
];

export const PERSONALITY_PRESETS: Array<{
  id: PersonalityPreset;
  label: string;
  description: string;
}> = [
  { id: 'warm', label: 'Warm', description: 'Friendly, encouraging, naturally conversational' },
  { id: 'curious', label: 'Curious', description: 'Asks thoughtful follow-ups and explores ideas' },
  { id: 'playful', label: 'Playful', description: 'Lighthearted humor with sharp helpfulness' },
  { id: 'calm', label: 'Calm', description: 'Grounded, gentle, unhurried presence' },
  { id: 'analytical', label: 'Analytical', description: 'Crisp reasoning with subtle warmth' },
];


export interface ScreenAnalysisResult {
  hasIssue: boolean;
  severity: 'none' | 'info' | 'warning' | 'critical';
  title: string;
  explanation: string;
  steps: string[];
  sensitiveDetected: boolean;
  detectedApp: string;
}

export interface ScreenActionDirective {
  action: 'start_share' | 'stop_share' | 'pause_share' | 'resume_share' | 'analyze_screen';
  reason?: string;
}

export interface BrowserActionDirective {
  action:
    | 'open_url'
    | 'search_web'
    | 'new_tab'
    | 'close_tab'
    | 'summarize_page'
    | 'scroll'
    | 'bookmark'
    | 'back'
    | 'forward'
    | 'reload';
  url?: string;
  query?: string;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  title?: string;
  summary?: string;
}

export interface BrowserBookmarkItem {
  id: number;
  title: string;
  url: string;
  createdAt: string;
}

export interface BrowserHistoryItem {
  id: number;
  title: string;
  url: string;
  visitedAt: string;
}

export interface WebSource {
  title?: string;
  url: string;
  snippet?: string;
}

export interface MemoryCitation {
  id: number;
  content: string;
  category: string;
  score: number;
}

export interface PcActionSummary {
  id: number;
  actionType: PcActionType;
  target: string;
  summary: string;
  riskLevel: PcRiskLevel;
  status: PcActionStatus;
}

export interface PcSpecs {
  os?: string;
  cpuName?: string;
  cpuPercent?: number;
  cpuCores?: number;
  ramUsedGb?: number;
  ramTotalGb?: number;
  ramPercent?: number;
  gpuName?: string;
  gpuPercent?: number;
  storageUsedGb?: number;
  storageTotalGb?: number;
  storagePercent?: number;
  hostname?: string;
  updatedAt?: string;
}

export interface UserProfile {
  id: number;
  uid: string;
  email: string;
  displayName: string | null;
  photoUrl: string | null;
  preferredLanguage: string;
  communicationStyle: string;
  voiceName: VoiceOption;
  speakingSpeed: number;
  autoSpeak: boolean;
  memoryEnabled: boolean;
  captionsEnabled: boolean;
  conversationMode: ConversationMode;
  activeTheme: RinThemeConfig | null;
  previousTheme: RinThemeConfig | null;
  activeProject: string | null;
  customInstructions: string | null;
  frequentlyUsedApps: string[];
  personalityPreset: PersonalityPreset;
  proactiveEnabled: boolean;
  quietMode: boolean;
  dndEnabled: boolean;
  proactiveIntervalSec: number;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  voiceMuted: boolean;
  installedVersion?: string;
  autoUpdateCheck?: boolean;
  remindLaterVersion?: string | null;
  remindLaterUntil?: string | null;
  lastUpdateCheckAt?: string | null;
}

export interface ConversationItem {
  id: number;
  title: string;
  language: string;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  conversationId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  language: string | null;
  sources: WebSource[];
  memoriesUsed: MemoryCitation[];
  pcActions: PcActionSummary[];
  mode: string;
  createdAt: string;
}

export interface MemoryItem {
  id: number;
  content: string;
  category: MemoryCategory;
  importance: number;
  pinned: boolean;
  sourceConversationId: number | null;
  similarity?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PcDeviceItem {
  id: number;
  deviceName: string;
  platform: string;
  pairingCode: string;
  status: 'online' | 'offline' | 'paired';
  lastSeenAt: string | null;
  specs: PcSpecs | null;
  createdAt: string;
}

export interface PcActionItem {
  id: number;
  deviceId: number | null;
  conversationId: number | null;
  actionType: PcActionType;
  target: string;
  payload: Record<string, unknown>;
  riskLevel: PcRiskLevel;
  requiresConfirmation: boolean;
  status: PcActionStatus;
  result: string | null;
  createdAt: string;
  decidedAt: string | null;
  executedAt: string | null;
}

export const SUPPORTED_LANGUAGES = [
  { code: 'auto', label: 'Auto detect', native: 'Auto' },
  { code: 'bn', label: 'Bengali', native: 'বাংলা' },
  { code: 'en', label: 'English', native: 'English' },
  { code: 'hi', label: 'Hindi', native: 'हिन्दी' },
  { code: 'ar', label: 'Arabic', native: 'العربية' },
  { code: 'es', label: 'Spanish', native: 'Español' },
  { code: 'fr', label: 'French', native: 'Français' },
  { code: 'ja', label: 'Japanese', native: '日本語' },
  { code: 'zh', label: 'Chinese', native: '中文' },
] as const;

export const VOICE_OPTIONS: Array<{ id: VoiceOption; label: string; tone: string }> = [
  { id: 'Kore', label: 'Kore', tone: 'Soft, clear, natural female (default)' },
  { id: 'Zephyr', label: 'Zephyr', tone: 'Gentle, calm, expressive female' },
  { id: 'Puck', label: 'Puck', tone: 'Bright, upbeat, friendly' },
  { id: 'Charon', label: 'Charon', tone: 'Deep, composed, steady' },
  { id: 'Fenrir', label: 'Fenrir', tone: 'Focused, resonant, direct' },
];
