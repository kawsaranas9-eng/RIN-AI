export type PerfKind = 'chat' | 'screen' | 'voice';

export type PerfRoute =
  | 'fast_text'
  | 'vision_fast'
  | 'vision_followup'
  | 'reasoning'
  | 'search'
  | 'tool'
  | 'screen_analyze'
  | 'live_voice';

export interface PerfMetrics {
  id: string;
  timestamp: string;
  kind: PerfKind;
  route: PerfRoute;
  modelLabel: string;
  streaming: boolean;
  frameReused?: boolean;
  imageBytes?: number;
  imageWidth?: number;
  imageHeight?: number;
  promptPreview?: string;

  // Screen pipeline stages (ms)
  screenCaptureMs?: number;
  frameExtractMs?: number;
  preprocessMs?: number;
  uploadMs?: number;
  visionModelMs?: number;

  // General & voice pipeline stages (ms)
  sttMs?: number;
  intentMs?: number;
  memoryMs?: number;
  firstTokenMs?: number;
  responseGenMs?: number;
  ttsStartMs?: number;
  firstAudioMs?: number;
  totalMs: number;

  fallbackUsed?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface ScreenFrameInfo {
  data: string;
  mimeType: 'image/jpeg' | 'image/webp' | 'image/png';
  width: number;
  height: number;
  byteLength: number;
  hash: string;
  changed: boolean;
  extractMs: number;
  preprocessMs: number;
}
