import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  ArrowUp,
  Database,
  History,
  Loader2,
  Mic,
  MicOff,
  MonitorUp,
  Settings,
  Square,
  VolumeX,
} from 'lucide-react';
import { auth, authFetch, getFreshIdToken, logOut, signInWithGoogle } from './lib/firebase.ts';
import type { CoreState } from './components/RinCoreVisualizer.tsx';
import { RinCharacterStage } from './components/RinCharacterStage.tsx';
import { FloatingDrawer } from './components/FloatingDrawer.tsx';
import { HistoryDrawer } from './components/HistoryDrawer.tsx';
import { MemoryView } from './components/MemoryView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { PcControlView } from './components/PcControlView.tsx';
import { ResearchView } from './components/ResearchView.tsx';
import { BrowserDrawer } from './components/BrowserDrawer.tsx';
import {
  LiveVisionPreview,
  ScreenAlertCard,
  ScreenErrorBanner,
  ScreenPermissionPrompt,
  ScreenShareControlBar,
} from './components/ScreenSharePanel.tsx';
import {
  DEFAULT_THEME,
  applyThemeToDocument,
  hexToRgbTuple,
  type RinThemeConfig,
} from './shared/theme.ts';
import {
  RIN_EXPRESSIONS,
  type BrowserActionDirective,
  type ChatMessage,
  type ConversationItem,
  type ConversationMode,
  type RinExpression,
  type ScreenActionDirective,
  type ScreenAnalysisResult,
  type ScreenErrorInfo,
  type ScreenShareMode,
  type UserProfile,
  type VisionStatus,
} from './shared/types.ts';
import {
  deduplicateResponseText,
  mergeStreamingTranscript,
} from './shared/textCleanup.ts';
import { PerformancePanel } from './components/PerformancePanel.tsx';
import { UpdateNotification } from './components/UpdateNotification.tsx';
import { useOnlineStatus } from './hooks/usePWAInstall.ts';
import {
  AUTO_CHECK_PERIOD_MS,
  checkForUpdates,
  downloadVerifyAndInstallUpdate,
  getInstalledAppVersion,
  registerRinServiceWorker,
  rollbackClientToPreviousVersion,
} from './lib/otaClient.ts';
import type { OtaProgressState, UpdateCheckResponse } from './shared/ota.ts';
import { ScreenFramePipeline } from './lib/screenPipeline.ts';
import { StreamingTtsPlayer, extractSpeakableSentences } from './lib/audioStream.ts';
import type { PerfMetrics, PerfRoute, ScreenFrameInfo } from './shared/perf.ts';

function isDirectScreenShareIntent(raw: string): boolean {
  const text = raw.trim().toLowerCase();
  if (!text) return false;
  return (
    /(start|open|begin|turn on|enable)\s+(screen\s*shar|sharing my screen)/i.test(text) ||
    /(look at|see|view|watch|check|inspect|analyze)\s+(my\s+)?(screen|pc|computer|desktop|monitor|window|this error)/i.test(text) ||
    /share\s+my\s+screen/i.test(text) ||
    /what(?:'s| is)\s+(wrong|happening|on)\s+(with\s+)?my\s+(pc|computer|screen|desktop)/i.test(text) ||
    /what\s+(can|do)\s+you\s+see(\s+on\s+my\s+screen)?/i.test(text) ||
    /(আমার\s*স্ক্রিন\s*দেখ|স্ক্রিন\s*শেয়ার|কম্পিউটার\s*দেখ|পিসি\s*চেক)/i.test(raw)
  );
}

function isInsideEmbeddedFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function isDisplayCapturePolicyBlocked(): boolean {
  try {
    const doc = document as Document & {
      permissionsPolicy?: { allowsFeature?: (name: string) => boolean };
      featurePolicy?: { allowsFeature?: (name: string) => boolean };
    };
    const policy = doc.permissionsPolicy || doc.featurePolicy;
    if (policy?.allowsFeature) {
      return policy.allowsFeature('display-capture') === false;
    }
  } catch {
    // ignore policy inspection failure
  }
  return false;
}

function classifyScreenShareError(err: unknown): ScreenErrorInfo {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return {
      kind: 'insecure_context',
      title: 'Secure HTTPS connection required',
      message: 'Screen sharing is only available on HTTPS or localhost.',
      hint: 'Open this app over HTTPS to allow browser screen capture.',
    };
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return {
      kind: 'unsupported_browser',
      title: 'Screen sharing not supported',
      message: 'This browser does not support the Screen Capture API (getDisplayMedia).',
      hint: 'Use a recent desktop version of Chrome, Edge, Firefox, or Safari.',
    };
  }

  const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  const lower = msg.toLowerCase();

  if (
    lower.includes('permissions policy') ||
    lower.includes('feature policy') ||
    lower.includes('disallowed by') ||
    isDisplayCapturePolicyBlocked()
  ) {
    return {
      kind: 'iframe_policy_blocked',
      title: 'Embedded preview blocked screen sharing',
      message:
        'This embedded preview frame restricts the browser display-capture permission policy.',
      hint: 'Open the app directly in its own browser tab (not inside an iframe) to share your screen.',
    };
  }

  if (name === 'SecurityError') {
    return {
      kind: 'insecure_context',
      title: 'Browser security blocked screen sharing',
      message: msg || 'The browser denied access to screen capture for security reasons.',
      hint: isInsideEmbeddedFrame()
        ? 'Try opening this app in a standalone browser tab over HTTPS.'
        : 'Confirm the site is loaded over HTTPS and try again.',
    };
  }

  if (name === 'NotFoundError') {
    return {
      kind: 'capture_unavailable',
      title: 'No screen source available',
      message: 'Your browser could not find a screen, window, or tab to capture.',
    };
  }

  if (name === 'NotReadableError') {
    return {
      kind: 'capture_unavailable',
      title: 'Screen source could not be read',
      message: 'The operating system or another app prevented reading the selected screen source.',
      hint: 'Check OS screen recording permissions and try choosing another window or tab.',
    };
  }

  if (name === 'OverconstrainedError') {
    return {
      kind: 'capture_unavailable',
      title: 'Display settings unsupported',
      message: 'The browser could not capture video with the requested constraints.',
    };
  }

  if (name === 'AbortError' || name === 'InvalidStateError') {
    return {
      kind: 'aborted',
      title: 'Screen sharing interrupted',
      message: msg || 'Screen selection was interrupted before a video stream started.',
    };
  }

  if (name === 'NotAllowedError') {
    if (lower.includes('system')) {
      return {
        kind: 'permission_denied',
        title: 'Operating system permission denied',
        message: 'Your computer blocked screen recording access for this browser.',
        hint: 'Enable Screen Recording permission for your browser in System Settings and retry.',
      };
    }
    if (lower.includes('user gesture') || lower.includes('activation')) {
      return {
        kind: 'permission_denied',
        title: 'Tap required to share screen',
        message: 'The browser requires a direct button click before opening the screen picker.',
      };
    }
    return {
      kind: 'user_cancelled',
      title: 'Screen sharing cancelled',
      message: 'No screen, window, or tab was selected.',
      hint: 'Click the screen share button whenever you are ready to grant access.',
    };
  }

  return {
    kind: 'backend_error',
    title: 'Unable to start screen sharing',
    message: msg || 'An unexpected error occurred while initializing screen capture.',
  };
}



async function waitForDecodedVideoFrame(
  video: HTMLVideoElement,
  timeoutMs = 2500
): Promise<boolean> {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    return true;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('playing', onReady);
      resolve(ok);
    };
    const onReady = () => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        finish(true);
      }
    };
    const timer = window.setTimeout(() => {
      finish(video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0);
    }, timeoutMs);

    video.addEventListener('loadeddata', onReady);
    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('playing', onReady);

    const rvfcVideo = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (typeof rvfcVideo.requestVideoFrameCallback === 'function') {
      try {
        rvfcVideo.requestVideoFrameCallback(() => {
          if (video.videoWidth > 0 && video.videoHeight > 0) {
            finish(true);
          }
        });
      } catch {
        // ignore if unsupported for stream
      }
    }
  });
}

type DrawerKind = 'history' | 'memory' | 'settings' | null;
type SettingsTab = 'preferences' | 'pc' | 'research';

interface CaptionEntry {
  id: string;
  speaker: 'user' | 'rin';
  text: string;
}

function pcmFloat32ToBase64(input: Float32Array): string {
  const int16 = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64PcmToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(new ArrayBuffer(int16.length * 4));
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 0x8000;
  }
  return float32;
}

function sanitizeCaptionText(text: string): string {
  return text.replace(/[#*_`>~]/g, '').replace(/\s+/g, ' ').trim();
}

function isInsideQuietHours(
  startStr?: string | null,
  endStr?: string | null,
  now = new Date()
): boolean {
  if (!startStr || !endStr) return false;
  const sMatch = /^(\d{2}):(\d{2})$/.exec(startStr);
  const eMatch = /^(\d{2}):(\d{2})$/.exec(endStr);
  if (!sMatch || !eMatch) return false;
  const startMin = Number(sMatch[1]) * 60 + Number(sMatch[2]);
  const endMin = Number(eMatch[1]) * 60 + Number(eMatch[2]);
  if (startMin === endMin) return false;
  const curMin = now.getHours() * 60 + now.getMinutes();
  return startMin < endMin
    ? curMin >= startMin && curMin < endMin
    : curMin >= startMin || curMin < endMin;
}

export default function App() {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [theme, setTheme] = useState<RinThemeConfig>(DEFAULT_THEME);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const [activeDrawer, setActiveDrawer] = useState<DrawerKind>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('preferences');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserDirective, setBrowserDirective] = useState<{
    seq: number;
    directive: BrowserActionDirective;
  } | null>(null);
  const directiveSeqRef = useRef(0);

  const [quickInput, setQuickInput] = useState('');
  const [sending, setSending] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [micPermission, setMicPermission] = useState<'unknown' | 'granted' | 'denied'>('unknown');

  // Voice Core & Emotional Expression state
  const [coreState, setCoreState] = useState<CoreState>('idle');
  const [expression, setExpression] = useState<RinExpression>('calm');
  const [muted, setMuted] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<number | null>(null);
  const expressionResetRef = useRef<number | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const lastProactiveCheckRef = useRef<number>(0);
  const recentProactiveTextsRef = useRef<string[]>([]);
  const proactiveBusyRef = useRef<boolean>(false);

  // Compact bottom conversation captions
  const [captions, setCaptions] = useState<CaptionEntry[]>([]);
  const captionsEndRef = useRef<HTMLDivElement | null>(null);

  // Developer-only performance diagnostics (hidden by default; toggle with Ctrl+Shift+D or Settings)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [perfMetrics, setPerfMetrics] = useState<PerfMetrics[]>([]);

  // Over-The-Air (OTA) Update state
  const isOnline = useOnlineStatus();
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResponse | null>(null);
  const [updateBannerDismissedFor, setUpdateBannerDismissedFor] = useState<string | null>(null);
  const [otaProgress, setOtaProgress] = useState<OtaProgressState>({
    phase: 'idle',
    percent: 0,
    bytesDownloaded: 0,
    totalBytes: 0,
    message: '',
    error: null,
  });

  // Live Screen Sharing & Vision state
  const [shareState, setShareState] = useState<'off' | 'active' | 'paused'>('off');
  const [shareMode, setShareMode] = useState<ScreenShareMode>('monitor');
  const [visionStatus, setVisionStatus] = useState<VisionStatus>('off');
  const [sourceLabel, setSourceLabel] = useState('');
  const [frameSizeLabel, setFrameSizeLabel] = useState('');
  const [lastVisionSummary, setLastVisionSummary] = useState('');
  const [screenError, setScreenError] = useState<ScreenErrorInfo | null>(null);
  const [continuousMonitor, setContinuousMonitor] = useState(false);
  const [analyzingScreen, setAnalyzingScreen] = useState(false);
  const [screenPreviewOpen, setScreenPreviewOpen] = useState(true);
  const [screenAlert, setScreenAlert] = useState<ScreenAnalysisResult | null>(null);
  const [permissionPrompt, setPermissionPrompt] = useState<{
    open: boolean;
    reason?: string;
    autoAnalyze?: boolean;
  }>({ open: false });
  const speakTextRef = useRef<
    ((messageId: number, text: string, exprOverride?: RinExpression) => Promise<void>) | null
  >(null);
  const stopOutputPlaybackRef = useRef<(() => void) | null>(null);

  // Refs for audio, WS, and screen capture
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const mutedRef = useRef(false);
  const profileRef = useRef<UserProfile | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsCtxRef = useRef<AudioContext | null>(null);
  const activeConvRef = useRef<number | null>(null);

  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenPipelineRef = useRef<ScreenFramePipeline>(new ScreenFramePipeline());
  const streamingTtsRef = useRef<StreamingTtsPlayer>(new StreamingTtsPlayer());
  const chatAbortRef = useRef<AbortController | null>(null);
  const screenAnalyzeAbortRef = useRef<AbortController | null>(null);
  const shareStateRef = useRef<'off' | 'active' | 'paused'>('off');
  const lastMonitorTitleRef = useRef<string>('');
  const monitorBusyRef = useRef(false);
  const liveUserTurnIdRef = useRef<string | null>(null);
  const liveRinTurnIdRef = useRef<string | null>(null);
  const liveInitialFrameSentRef = useRef(false);
  const ttsRequestIdRef = useRef(0);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const lastSpokenRef = useRef<{ key: string; at: number } | null>(null);
  const sendingRef = useRef(false);
  const lastSubmittedRef = useRef<{ text: string; at: number } | null>(null);
  const lastSpeechAtRef = useRef(0);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  useEffect(() => {
    activeConvRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    shareStateRef.current = shareState;
  }, [shareState]);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  useEffect(() => {
    captionsEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [captions]);

  // Over-The-Air (OTA) update registration & automatic checks (startup + every 15 min)
  const handleCheckForUpdates = useCallback(async (manual = true) => {
    const result = await checkForUpdates({
      manual,
      authenticated: Boolean(firebaseUser),
    });
    if (result) {
      setUpdateCheck(result);
      if (manual && result.updateAvailable) {
        setUpdateBannerDismissedFor(null);
      }
    }
    return result;
  }, [firebaseUser]);

  const handleCheckBetaTest = useCallback(async () => {
    const result = await checkForUpdates({
      manual: true,
      authenticated: Boolean(firebaseUser),
      channel: 'beta',
    });
    if (result) {
      setUpdateCheck(result);
      if (result.updateAvailable) {
        setUpdateBannerDismissedFor(null);
      }
    }
    return result;
  }, [firebaseUser]);

  const handleStartOtaUpdate = useCallback(async () => {
    const manifest = updateCheck?.manifest;
    if (!manifest) return;
    setUpdateBannerDismissedFor(null);
    await downloadVerifyAndInstallUpdate(manifest, (next) => {
      setOtaProgress(next);
    });
  }, [updateCheck]);

  const handleRemindLaterUpdate = useCallback(() => {
    const targetVer = updateCheck?.manifest?.version || null;
    if (!targetVer) return;
    setUpdateBannerDismissedFor(targetVer);
    if (firebaseUser) {
      void authFetch('/api/updates/preferences', {
        method: 'POST',
        body: JSON.stringify({
          remindLaterVersion: targetVer,
          remindLaterHours: 24,
        }),
      }).catch(() => {});
    }
  }, [firebaseUser, updateCheck]);

  useEffect(() => {
    void registerRinServiceWorker();
    const autoEnabled = profile?.autoUpdateCheck !== false;
    if (!autoEnabled) return;

    const initialTimer = window.setTimeout(() => {
      void handleCheckForUpdates(false);
    }, 2500);
    const interval = window.setInterval(() => {
      void handleCheckForUpdates(false);
    }, AUTO_CHECK_PERIOD_MS);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [handleCheckForUpdates, profile?.autoUpdateCheck]);

  // Bind the active MediaStream directly onto the single mounted DOM <video> inside LiveVisionPreview.
  useEffect(() => {
    const video = screenVideoRef.current;
    const stream = screenStreamRef.current;
    if (shareState !== 'off' && video && stream) {
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      void video.play().catch(() => {
        // ignore transient autoplay rejection
      });
    }
  }, [shareState, screenPreviewOpen]);

  const showNotice = useCallback((text: string) => {
    setStatusNotice(text);
  }, []);

  const recordPerf = useCallback((entry: PerfMetrics) => {
    setPerfMetrics((prev) => [entry, ...prev].slice(0, 40));
  }, []);

  // Developer shortcut: Ctrl+Shift+D / Cmd+Shift+D toggles hidden diagnostics drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
        e.preventDefault();
        setDiagnosticsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const triggerExpression = useCallback((next: RinExpression, resetAfterMs = 28000) => {
    setExpression(next);
    if (expressionResetRef.current) {
      window.clearTimeout(expressionResetRef.current);
      expressionResetRef.current = null;
    }
    if (next !== 'calm' && resetAfterMs > 0) {
      expressionResetRef.current = window.setTimeout(() => {
        setExpression('calm');
        expressionResetRef.current = null;
      }, resetAfterMs);
    }
  }, []);

  const recordUserActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
  }, []);

  useEffect(() => {
    return () => {
      if (expressionResetRef.current) {
        window.clearTimeout(expressionResetRef.current);
      }
    };
  }, []);

  const pushCaption = useCallback((speaker: 'user' | 'rin', text: string) => {
    const cleaned = deduplicateResponseText(sanitizeCaptionText(text));
    if (!cleaned) return;
    setCaptions((prev) => {
      const last = prev[prev.length - 1];
      // Prevent exact consecutive duplicate captions from the same speaker
      if (last && last.speaker === speaker && last.text.toLowerCase() === cleaned.toLowerCase()) {
        return prev;
      }
      return [
        ...prev.slice(-11),
        { id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, speaker, text: cleaned },
      ];
    });
  }, []);

  const appendLiveCaption = useCallback(
    (speaker: 'user' | 'rin', chunk: string, replace = false) => {
      const cleaned = sanitizeCaptionText(chunk);
      if (!cleaned) return;
      const ref = speaker === 'user' ? liveUserTurnIdRef : liveRinTurnIdRef;
      if (!ref.current) {
        const id = `live_${speaker}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        ref.current = id;
        setCaptions((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.speaker === speaker && last.text.toLowerCase() === cleaned.toLowerCase()) {
            return prev;
          }
          return [...prev.slice(-11), { id, speaker, text: cleaned }];
        });
      } else {
        const targetId = ref.current;
        setCaptions((prev) =>
          prev.map((c) => {
            if (c.id !== targetId) return c;
            const merged = replace
              ? deduplicateResponseText(cleaned)
              : mergeStreamingTranscript(c.text, cleaned);
            return merged === c.text ? c : { ...c, text: merged };
          })
        );
      }
    },
    []
  );

  const dispatchBrowserActions = useCallback((actions?: BrowserActionDirective[] | null) => {
    if (!Array.isArray(actions) || !actions.length) return;
    setBrowserOpen(true);
    actions.forEach((directive, index) => {
      window.setTimeout(() => {
        directiveSeqRef.current += 1;
        setBrowserDirective({ seq: directiveSeqRef.current, directive });
      }, index * 80);
    });
  }, []);

  // Detect questions that benefit from higher resolution to read small text, code, or stack traces
  const needsHighDetailFrame = useCallback((question?: string) => {
    if (!question) return false;
    return /(error|exception|stack|trace|code|line\s*\d|small text|read|font|typo|syntax|diff|terminal|console|log)/i.test(
      question
    );
  }, []);

  // Capture a verified, compressed, deduplicated frame using reusable offscreen canvases
  const captureScreenFrame = useCallback(
    (
      maxWidth = 960,
      quality = 0.68,
      preferWebp = true,
      changeThreshold = 4.5,
      skipEncodeIfUnchanged = false,
      maxBytes = 140_000
    ): ScreenFrameInfo | null => {
      const video = screenVideoRef.current;
      if (!video || shareStateRef.current !== 'active') return null;
      const frame = screenPipelineRef.current.captureLatest(video, {
        maxWidth,
        quality,
        preferWebp,
        changeThreshold,
        skipEncodeIfUnchanged,
        maxBytes,
      });
      if (frame) {
        setFrameSizeLabel(`${frame.width}×${frame.height}`);
      }
      return frame;
    },
    []
  );

  // Async capture that waits for a decoded live frame & retries past Chromium's initial black frame
  const captureScreenFrameAsync = useCallback(
    async (
      maxWidth = 960,
      quality = 0.68,
      retries = 3,
      preferWebp = true,
      skipEncodeIfUnchanged = false,
      maxBytes = 140_000
    ): Promise<ScreenFrameInfo | null> => {
      if (shareStateRef.current !== 'active') return null;
      for (let attempt = 0; attempt < retries; attempt++) {
        const video = screenVideoRef.current;
        if (video && screenStreamRef.current && video.srcObject !== screenStreamRef.current) {
          video.srcObject = screenStreamRef.current;
          void video.play().catch(() => {
            // ignore autoplay warning
          });
        }
        if (video) {
          await waitForDecodedVideoFrame(video, 1200);
        }
        const frame = captureScreenFrame(
          maxWidth,
          quality,
          preferWebp,
          4.5,
          skipEncodeIfUnchanged,
          maxBytes
        );
        if (frame) return frame;
        await new Promise<void>((r) => window.setTimeout(r, 120 + attempt * 100));
      }
      return null;
    },
    [captureScreenFrame]
  );

  const stopScreenShare = useCallback(() => {
    if (screenAnalyzeAbortRef.current) {
      screenAnalyzeAbortRef.current.abort();
      screenAnalyzeAbortRef.current = null;
    }
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      screenStreamRef.current = null;
    }
    if (screenVideoRef.current) {
      screenVideoRef.current.srcObject = null;
    }
    screenPipelineRef.current.reset();
    liveInitialFrameSentRef.current = false;
    lastMonitorTitleRef.current = '';
    monitorBusyRef.current = false;
    shareStateRef.current = 'off';
    setShareState('off');
    setVisionStatus('off');
    setAnalyzingScreen(false);
    setContinuousMonitor(false);
    setScreenPreviewOpen(true);
    setSourceLabel('');
    setFrameSizeLabel('');
    setLastVisionSummary('');
    setScreenAlert(null);
    setPermissionPrompt({ open: false });
    // Clear ephemeral server-side text-only screen summary cache immediately
    void authFetch('/api/screen/cache/clear', { method: 'POST' }).catch(() => {});
  }, []);

  const toggleVisionPause = useCallback(() => {
    if (shareStateRef.current === 'active') {
      shareStateRef.current = 'paused';
      setShareState('paused');
      setVisionStatus('paused');
      showNotice('Vision paused — frame analysis stopped.');
    } else if (shareStateRef.current === 'paused' && screenStreamRef.current) {
      shareStateRef.current = 'active';
      setShareState('active');
      setVisionStatus('active');
      showNotice('Vision resumed.');
    }
  }, [showNotice]);

  const handleAnalyzeScreenNow = useCallback(
    async (
      speakResult = false,
      questionOverride?: string,
      preCapturedFrame?: ScreenFrameInfo | null
    ) => {
      if (shareStateRef.current === 'paused') {
        showNotice('Resume vision first to analyze your screen.');
        return;
      }
      if (shareStateRef.current !== 'active') {
        showNotice('Start screen sharing first so RIN can see your screen.');
        return;
      }
      if (screenAnalyzeAbortRef.current) {
        screenAnalyzeAbortRef.current.abort();
      }
      const controller = new AbortController();
      screenAnalyzeAbortRef.current = controller;
      const tStart = performance.now();

      setAnalyzingScreen(true);
      setVisionStatus('analyzing');
      setStatusNotice(null);
      if (!wsRef.current) {
        stopOutputPlaybackRef.current?.();
        setCoreState('thinking');
      }

      const shouldStreamTts =
        speakResult && !wsRef.current && !profileRef.current?.voiceMuted;
      let ttsGen: number | null = null;
      let enqueuedTtsCount = 0;
      let ttsFirstAudioMs: number | undefined;
      let ttsStartMs: number | undefined;
      let sentenceBuf = '';
      const liveCaptionId = `stream_scr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let captionInserted = false;

      const ensureStreamingTts = () => {
        if (!shouldStreamTts || ttsGen !== null) return ttsGen;
        stopOutputPlaybackRef.current?.();
        const reqId = ttsRequestIdRef.current;
        ttsGen = streamingTtsRef.current.startSession({
          analyserRef: outputAnalyserRef,
          onStart: () => {
            if (ttsRequestIdRef.current === reqId) setCoreState('speaking');
          },
          onFirstAudio: (ttfaMs, startupMs) => {
            ttsFirstAudioMs = ttfaMs;
            ttsStartMs = startupMs;
          },
          onIdle: () => {
            if (ttsRequestIdRef.current === reqId) {
              setSpeakingMessageId(null);
              if (!wsRef.current) setCoreState('idle');
            }
          },
        });
        return ttsGen;
      };

      const upsertStreamCaption = (text: string) => {
        const cleaned = sanitizeCaptionText(text);
        if (!cleaned) return;
        if (!captionInserted) {
          captionInserted = true;
          setCaptions((prev) => [...prev.slice(-11), { id: liveCaptionId, speaker: 'rin', text: cleaned }]);
        } else {
          setCaptions((prev) =>
            prev.map((c) => (c.id === liveCaptionId ? { ...c, text: cleaned } : c))
          );
        }
      };

      try {
        const highDetail = needsHighDetailFrame(questionOverride);
        const frame =
          preCapturedFrame && preCapturedFrame.data
            ? preCapturedFrame
            : await captureScreenFrameAsync(
                highDetail ? 1152 : 960,
                highDetail ? 0.72 : 0.68,
                4,
                true,
                false,
                highDetail ? 200_000 : 140_000
              );
        if (!frame || !frame.data) {
          throw new Error(
            'Could not read a valid frame from the shared screen yet. Ensure the window is visible and not minimized.'
          );
        }

        const tReq0 = performance.now();
        const res = await authFetch('/api/screen/analyze/stream', {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({
            imageBase64: frame.data,
            mimeType: frame.mimeType,
            question: questionOverride,
            language: profileRef.current?.preferredLanguage || 'auto',
            frameHash: frame.hash,
          }),
        });

        if (!res.ok || !res.body) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not analyze screen.');
        }

        screenPipelineRef.current.markFrameSent(frame.hash);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        let accumulatedText = '';
        let firstTokenClientMs: number | undefined;
        let donePayload: Record<string, unknown> | null = null;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const blocks = sseBuf.split('\n\n');
          sseBuf = blocks.pop() ?? '';

          for (const block of blocks) {
            let evtName = 'message';
            let dataRaw = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) evtName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
            }
            if (!dataRaw) continue;
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(dataRaw);
            } catch {
              continue;
            }

            if (evtName === 'delta' && typeof payload.text === 'string') {
              if (firstTokenClientMs === undefined) {
                firstTokenClientMs = Math.round(performance.now() - tStart);
              }
              accumulatedText += payload.text;
              sentenceBuf += payload.text;
              upsertStreamCaption(accumulatedText);

              if (shouldStreamTts) {
                const extracted = extractSpeakableSentences(sentenceBuf, false);
                sentenceBuf = extracted.remainder;
                if (extracted.ready.length > 0) {
                  const g = ensureStreamingTts();
                  if (g !== null) {
                    for (const s of extracted.ready) {
                      enqueuedTtsCount += 1;
                      streamingTtsRef.current.enqueueSentence(g, s, {
                        voiceName: profileRef.current?.voiceName || 'Kore',
                        expression: 'calm',
                        speed: profileRef.current?.speakingSpeed || 1.0,
                        tRef: tStart,
                      });
                    }
                  }
                }
              }
            } else if (evtName === 'done') {
              donePayload = payload;
            } else if (evtName === 'error') {
              throw new Error(String(payload.error || 'Could not analyze screen.'));
            }
          }
        }

        const totalReqMs = Math.round(performance.now() - tReq0);
        if (!donePayload) {
          throw new Error('Screen analysis stream ended unexpectedly.');
        }

        const getLiveShareState = (): 'off' | 'active' | 'paused' => shareStateRef.current;
        const stateAfter = getLiveShareState();
        if (stateAfter === 'off') {
          if (ttsGen !== null) {
            stopOutputPlaybackRef.current?.();
            enqueuedTtsCount = 0;
          }
          return;
        }

        const analysis = donePayload.analysis as ScreenAnalysisResult;
        setScreenAlert(analysis);
        setLastVisionSummary(analysis.detectedApp || analysis.title || 'Screen inspected');
        setVisionStatus(stateAfter === 'paused' ? 'paused' : 'active');
        const finalExpr: RinExpression = analysis.hasIssue ? 'focused' : 'calm';
        triggerExpression(finalExpr, 30000);

        const spokenSummary =
          accumulatedText.trim() ||
          `${analysis.title}. ${analysis.explanation}${
            analysis.steps.length ? ` ${analysis.steps[0]}` : ''
          }`;
        if (!captionInserted) {
          upsertStreamCaption(spokenSummary);
        }

        if (shouldStreamTts) {
          const g = ensureStreamingTts();
          if (g !== null) {
            if (sentenceBuf.trim()) {
              const tail = extractSpeakableSentences(sentenceBuf, true);
              for (const s of tail.ready) {
                enqueuedTtsCount += 1;
                streamingTtsRef.current.enqueueSentence(g, s, {
                  voiceName: profileRef.current?.voiceName || 'Kore',
                  expression: finalExpr,
                  speed: profileRef.current?.speakingSpeed || 1.0,
                  tRef: tStart,
                });
              }
            } else if (!accumulatedText && spokenSummary) {
              const all = extractSpeakableSentences(spokenSummary, true);
              for (const s of all.ready) {
                enqueuedTtsCount += 1;
                streamingTtsRef.current.enqueueSentence(g, s, {
                  voiceName: profileRef.current?.voiceName || 'Kore',
                  expression: finalExpr,
                  speed: profileRef.current?.speakingSpeed || 1.0,
                  tRef: tStart,
                });
              }
            }
          }
        }

        const serverPerf = donePayload.perf as
          | { visionModelMs?: number; firstTokenMs?: number; modelLabel?: string; imageBytes?: number }
          | undefined;
        const visionModelMs = serverPerf?.visionModelMs ?? totalReqMs;
        recordPerf({
          id: `scr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: new Date().toISOString(),
          kind: 'screen',
          route: 'screen_analyze',
          modelLabel: serverPerf?.modelLabel || 'Vision Fast',
          streaming: true,
          imageBytes: frame.byteLength,
          imageWidth: frame.width,
          imageHeight: frame.height,
          promptPreview: questionOverride?.slice(0, 64) || 'Analyze current screen',
          frameExtractMs: frame.extractMs,
          preprocessMs: frame.preprocessMs,
          uploadMs: Math.max(0, totalReqMs - visionModelMs),
          visionModelMs,
          firstTokenMs: firstTokenClientMs ?? serverPerf?.firstTokenMs ?? visionModelMs,
          ttsStartMs,
          firstAudioMs: ttsFirstAudioMs,
          totalMs: Math.round(performance.now() - tStart),
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          recordPerf({
            id: `scr_abort_${Date.now()}`,
            timestamp: new Date().toISOString(),
            kind: 'screen',
            route: 'screen_analyze',
            modelLabel: 'Vision Fast',
            streaming: true,
            cancelled: true,
            totalMs: Math.round(performance.now() - tStart),
          });
          return;
        }
        const getLiveShareState = (): 'off' | 'active' | 'paused' => shareStateRef.current;
        const stateAfter = getLiveShareState();
        setVisionStatus(stateAfter === 'active' ? 'error' : stateAfter === 'paused' ? 'paused' : 'off');
        showNotice(err instanceof Error ? err.message : 'Screen analysis failed.');
      } finally {
        if (screenAnalyzeAbortRef.current === controller) {
          screenAnalyzeAbortRef.current = null;
          setAnalyzingScreen(false);
          if (!wsRef.current && enqueuedTtsCount === 0) setCoreState('idle');
        }
      }
    },
    [captureScreenFrameAsync, needsHighDetailFrame, recordPerf, showNotice, triggerExpression]
  );

  const startScreenShare = useCallback(
    async (options?: {
      autoAnalyze?: boolean;
      question?: string;
      fromUserGesture?: boolean;
      reason?: string;
    }) => {
      setPermissionPrompt({ open: false });
      setScreenError(null);
      setStatusNotice(null);

      // Fail loudly & accurately BEFORE calling getDisplayMedia if context/API/policy is unavailable
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        setScreenError(classifyScreenShareError(new DOMException('Insecure context', 'SecurityError')));
        return;
      }
      if (!navigator.mediaDevices?.getDisplayMedia) {
        setScreenError({
          kind: 'unsupported_browser',
          title: 'Screen sharing not supported',
          message: 'This browser does not support getDisplayMedia screen sharing.',
          hint: 'Use a recent desktop version of Chrome, Edge, Firefox, or Safari.',
        });
        return;
      }
      if (isDisplayCapturePolicyBlocked()) {
        setScreenError({
          kind: 'iframe_policy_blocked',
          title: 'Embedded preview blocked screen sharing',
          message:
            'This embedded preview frame restricts the browser display-capture permission policy.',
          hint: 'Open this app directly in its own browser tab (outside the preview iframe) to share your screen.',
        });
        return;
      }

      // Stop any previous stream before requesting a new one (no await before getDisplayMedia!).
      if (screenStreamRef.current) {
        screenStreamRef.current.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
        screenStreamRef.current = null;
      }

      try {
        // Call getDisplayMedia synchronously inside the user gesture to preserve transient activation.
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            width: { ideal: 1920, max: 2560 },
            height: { ideal: 1080, max: 1440 },
            frameRate: { ideal: 10, max: 15 },
          },
          audio: false,
        });

        const [track] = stream.getVideoTracks();
        if (!track || track.readyState !== 'live') {
          stream.getTracks().forEach((t) => t.stop());
          setScreenError({
            kind: 'invalid_stream',
            title: 'Invalid screen stream',
            message: 'The browser did not return a live video track.',
          });
          return;
        }

        screenStreamRef.current = stream;

        let detectedMode: ScreenShareMode = 'monitor';
        const settings = track.getSettings?.() as MediaTrackSettings & { displaySurface?: string };
        if (settings?.displaySurface === 'window') detectedMode = 'window';
        else if (settings?.displaySurface === 'browser') detectedMode = 'browser';

        const cleanLabel = (track.label || '')
          .replace(/^screen:\d+:\d+$/i, '')
          .replace(/^window:\d+:\d+$/i, '')
          .trim();

        track.onended = () => {
          stopScreenShare();
          showNotice('Screen sharing ended.');
        };

        shareStateRef.current = 'active';
        setShareMode(detectedMode);
        setSourceLabel(cleanLabel);
        setShareState('active');
        setVisionStatus('starting');
        setScreenPreviewOpen(true); // Open bottom-right Live Vision Preview immediately
        setContinuousMonitor(true);
        setLastVisionSummary('');
        showNotice('Screen sharing active — initializing Live Vision…');

        // Wait a tick for React to mount LiveVisionPreview + <video ref={screenVideoRef} />
        await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
        if (screenVideoRef.current && screenStreamRef.current) {
          screenVideoRef.current.srcObject = screenStreamRef.current;
          await screenVideoRef.current.play().catch(() => {
            // ignore transient autoplay notice
          });
        }

        // Verify a real non-black frame actually decodes before marking Vision Active
        const highDetail = needsHighDetailFrame(options?.question);
        const firstFrame = await captureScreenFrameAsync(
          highDetail ? 1152 : 960,
          highDetail ? 0.72 : 0.68,
          6,
          true,
          false,
          highDetail ? 200_000 : 140_000
        );
        if (shareStateRef.current !== 'active') return;

        if (!firstFrame) {
          setVisionStatus('error');
          showNotice('Stream started, waiting for visible screen pixels…');
        } else {
          setVisionStatus('active');
          showNotice('Live Vision active — RIN can now see your shared screen.');
        }

        // Immediately forward the verified frame into active Gemini Live voice session
        if (firstFrame && wsRef.current?.readyState === WebSocket.OPEN) {
          screenPipelineRef.current.markFrameSent(firstFrame.hash);
          liveInitialFrameSentRef.current = true;
          wsRef.current.send(
            JSON.stringify({
              type: 'video',
              data: firstFrame.data,
              mimeType: firstFrame.mimeType,
            })
          );
        } else if (options?.autoAnalyze && firstFrame) {
          // Pass firstFrame directly to avoid a redundant second capture + compression pass
          void handleAnalyzeScreenNow(true, options.question, firstFrame);
        }
      } catch (err) {
        const info = classifyScreenShareError(err);
        if (
          info.kind === 'user_cancelled' &&
          !options?.fromUserGesture
        ) {
          // Async AI/voice call lost user gesture activation — show one-tap native picker button
          setPermissionPrompt({
            open: true,
            reason: options?.reason || 'RIN wants to view your screen. Tap to open the selector.',
            autoAnalyze: Boolean(options?.autoAnalyze),
          });
          return;
        }
        setScreenError(info);
        setVisionStatus('off');
      }
    },
    [captureScreenFrameAsync, handleAnalyzeScreenNow, needsHighDetailFrame, showNotice, stopScreenShare]
  );

  const dispatchScreenActions = useCallback(
    (actions?: ScreenActionDirective[] | null) => {
      if (!Array.isArray(actions) || !actions.length) return;
      const first = actions[0];
      if (first.action === 'stop_share') {
        stopScreenShare();
        showNotice('Screen sharing stopped.');
      } else if (first.action === 'pause_share') {
        if (shareStateRef.current === 'active') {
          shareStateRef.current = 'paused';
          setShareState('paused');
          setVisionStatus('paused');
          showNotice('Vision paused.');
        }
      } else if (first.action === 'resume_share') {
        if (screenStreamRef.current) {
          shareStateRef.current = 'active';
          setShareState('active');
          setVisionStatus('active');
          showNotice('Vision resumed.');
        } else {
          void startScreenShare({ autoAnalyze: true, reason: first.reason });
        }
      } else if (first.action === 'analyze_screen') {
        if (shareStateRef.current === 'active') {
          void handleAnalyzeScreenNow(true, first.reason);
        } else {
          void startScreenShare({ autoAnalyze: true, reason: first.reason });
        }
      } else if (first.action === 'start_share') {
        if (shareStateRef.current === 'off') {
          void startScreenShare({ autoAnalyze: true, reason: first.reason });
        } else if (shareStateRef.current === 'paused') {
          shareStateRef.current = 'active';
          setShareState('active');
          setVisionStatus('active');
          void handleAnalyzeScreenNow(true, first.reason);
        } else {
          void handleAnalyzeScreenNow(true, first.reason);
        }
      }
    },
    [handleAnalyzeScreenNow, showNotice, startScreenShare, stopScreenShare]
  );

  // Periodic continuous screen monitoring (strictly gated on active + unpaused + toggle ON + real visual diff)
  useEffect(() => {
    if (shareState !== 'active' || !continuousMonitor) return;
    const interval = window.setInterval(async () => {
      if (
        shareStateRef.current !== 'active' ||
        monitorBusyRef.current ||
        screenAnalyzeAbortRef.current !== null ||
        sendingRef.current
      ) {
        return;
      }
      const frame = captureScreenFrame(800, 0.58, true, 6.0, true, 100_000);
      if (!frame || !frame.changed || !frame.data) return;
      monitorBusyRef.current = true;
      setVisionStatus('analyzing');
      try {
        const res = await authFetch('/api/screen/monitor', {
          method: 'POST',
          body: JSON.stringify({
            imageBase64: frame.data,
            mimeType: frame.mimeType,
            language: profileRef.current?.preferredLanguage || 'auto',
            frameHash: frame.hash,
          }),
        });
        if (!res.ok) return;
        screenPipelineRef.current.markFrameSent(frame.hash);
        const data = await res.json();
        const analysis = data.analysis as ScreenAnalysisResult;
        if (analysis?.detectedApp) {
          setLastVisionSummary(analysis.detectedApp);
        }
        if (analysis?.hasIssue || analysis?.sensitiveDetected) {
          setScreenAlert(analysis);
          if (analysis.title !== lastMonitorTitleRef.current) {
            lastMonitorTitleRef.current = analysis.title;
            pushCaption('rin', `Notice: ${analysis.title} — ${analysis.explanation}`);
          }
        }
      } catch {
        // fail softly on transient background checks
      } finally {
        monitorBusyRef.current = false;
        if (shareStateRef.current === 'active') {
          setVisionStatus('active');
        }
      }
    }, 9000);
    return () => window.clearInterval(interval);
  }, [captureScreenFrame, continuousMonitor, pushCaption, shareState]);

  // Stream live screen frames into active Gemini Live voice session only when content meaningfully changes
  useEffect(() => {
    if (shareState !== 'active' || coreState === 'idle') return;
    const timer = window.setInterval(() => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN || shareStateRef.current !== 'active') return;
      const frame = captureScreenFrame(
        960,
        0.62,
        false,
        4.5,
        liveInitialFrameSentRef.current,
        130_000
      );
      if (frame && frame.data && (frame.changed || !liveInitialFrameSentRef.current)) {
        screenPipelineRef.current.markFrameSent(frame.hash);
        liveInitialFrameSentRef.current = true;
        ws.send(JSON.stringify({ type: 'video', data: frame.data, mimeType: frame.mimeType }));
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [captureScreenFrame, coreState, shareState]);

  const loadBootstrap = useCallback(async () => {
    try {
      const [meRes, convRes] = await Promise.all([
        authFetch('/api/me'),
        authFetch('/api/conversations'),
      ]);
      const meData = await meRes.json();
      const convData = await convRes.json();
      if (!meRes.ok) throw new Error(meData.error || 'Could not load profile.');
      if (!convRes.ok) throw new Error(convData.error || 'Could not load history.');
      const nextProfile: UserProfile = meData.profile;
      setProfile(nextProfile);
      if (nextProfile.activeTheme) {
        setTheme(nextProfile.activeTheme);
      }
      setConversations(convData.conversations || []);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Connection error.');
    }
  }, [showNotice]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      if (user) {
        void loadBootstrap();
      } else {
        stopScreenShare();
        setProfile(null);
        setTheme(DEFAULT_THEME);
        setConversations([]);
        setMessages([]);
        setCaptions([]);
        setActiveConversationId(null);
      }
    });
    return () => unsub();
  }, [loadBootstrap, stopScreenShare]);

  useEffect(() => {
    if (!navigator.permissions?.query) return;
    let active = true;
    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((res) => {
        if (!active) return;
        setMicPermission(
          res.state === 'granted' ? 'granted' : res.state === 'denied' ? 'denied' : 'unknown'
        );
        res.onchange = () => {
          if (!active) return;
          setMicPermission(
            res.state === 'granted' ? 'granted' : res.state === 'denied' ? 'denied' : 'unknown'
          );
        };
      })
      .catch(() => {
        // ignore unsupported browser
      });
    return () => {
      active = false;
    };
  }, []);

  const stopOutputPlayback = useCallback(() => {
    // Invalidate any in-flight /api/voice/tts or stream so stale audio can never play afterward
    ttsRequestIdRef.current += 1;
    streamingTtsRef.current.stop();
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    for (const node of activeSourcesRef.current) {
      try {
        node.stop();
      } catch {
        // ignore
      }
    }
    activeSourcesRef.current = [];
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    }
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current.onended = null;
      ttsAudioRef.current.onerror = null;
      ttsAudioRef.current = null;
    }
    if (ttsCtxRef.current) {
      void ttsCtxRef.current.close().catch(() => {
        // ignore
      });
      ttsCtxRef.current = null;
    }
    outputAnalyserRef.current = null;
    setSpeakingMessageId(null);
  }, []);

  useEffect(() => {
    stopOutputPlaybackRef.current = stopOutputPlayback;
  }, [stopOutputPlayback]);

  const stopVoiceSession = useCallback(() => {
    stopOutputPlayback();
    liveUserTurnIdRef.current = null;
    liveRinTurnIdRef.current = null;
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (inputCtxRef.current) {
      void inputCtxRef.current.close();
      inputCtxRef.current = null;
    }
    if (outputCtxRef.current) {
      void outputCtxRef.current.close();
      outputCtxRef.current = null;
    }
    inputAnalyserRef.current = null;
    outputAnalyserRef.current = null;
    setMuted(false);
    setCoreState('idle');
  }, [stopOutputPlayback]);

  useEffect(() => {
    return () => {
      stopVoiceSession();
      stopScreenShare();
      if (ttsCtxRef.current) {
        void ttsCtxRef.current.close();
        ttsCtxRef.current = null;
      }
    };
  }, [stopScreenShare, stopVoiceSession]);

  const refreshConversations = useCallback(async () => {
    try {
      const res = await authFetch('/api/conversations');
      const data = await res.json();
      if (res.ok) setConversations(data.conversations || []);
    } catch {
      // keep existing
    }
  }, []);

  const schedulePcmOutputChunk = useCallback((base64: string) => {
    if (profileRef.current?.voiceMuted) return;
    if (!outputCtxRef.current || outputCtxRef.current.state === 'closed') {
      const ctx = new AudioContext({ sampleRate: 24000 });
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      analyser.connect(ctx.destination);
      outputCtxRef.current = ctx;
      outputAnalyserRef.current = analyser;
      nextStartTimeRef.current = ctx.currentTime;
    }
    const ctx = outputCtxRef.current;
    const analyser = outputAnalyserRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume().then(() => {
        if (activeSourcesRef.current.length > 0 && wsRef.current) {
          setCoreState('speaking');
        }
      }).catch(() => {});
    }

    const rawSpeed = profileRef.current?.speakingSpeed || 1.0;
    const playbackRate =
      rawSpeed >= 0.94 && rawSpeed <= 1.06 ? 1.0 : Math.max(0.75, Math.min(1.35, rawSpeed));
    const float32 = decodeBase64PcmToFloat32(base64);
    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = playbackRate;
    if (analyser) source.connect(analyser);
    else source.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.02, nextStartTimeRef.current);
    source.start(startAt);
    nextStartTimeRef.current = startAt + buffer.duration / playbackRate;
    activeSourcesRef.current.push(source);
    if (ctx.state === 'running') {
      setCoreState('speaking');
    }

    source.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
      if (activeSourcesRef.current.length === 0 && wsRef.current) {
        setCoreState('listening');
      }
    };
  }, []);

  const startVoiceSession = useCallback(async () => {
    setStatusNotice(null);
    stopOutputPlayback();
    setCoreState('connecting');

    try {
      const token = await getFreshIdToken();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      setMicPermission('granted');
      micStreamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      const inputAnalyser = inputCtx.createAnalyser();
      inputAnalyser.fftSize = 256;
      inputAnalyser.smoothingTimeConstant = 0.72;
      inputCtxRef.current = inputCtx;
      inputAnalyserRef.current = inputAnalyser;

      const outputCtx = new AudioContext({ sampleRate: 24000 });
      const outputAnalyser = outputCtx.createAnalyser();
      outputAnalyser.fftSize = 256;
      outputAnalyser.smoothingTimeConstant = 0.72;
      outputAnalyser.connect(outputCtx.destination);
      outputCtxRef.current = outputCtx;
      outputAnalyserRef.current = outputAnalyser;
      nextStartTimeRef.current = outputCtx.currentTime;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/api/live`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            token,
            conversationId: activeConvRef.current,
            voiceName: profileRef.current?.voiceName || 'Kore',
            language: profileRef.current?.preferredLanguage || 'auto',
          })
        );
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data) as Record<string, unknown>;
        if (msg.type === 'ready') {
          if (typeof msg.conversationId === 'number') {
            setActiveConversationId(msg.conversationId);
            void refreshConversations();
          }
          setCoreState('listening');
          triggerExpression('curious', 0);
          recordUserActivity();
          const source = inputCtx.createMediaStreamSource(stream);
          source.connect(inputAnalyser);
          const processor = inputCtx.createScriptProcessor(2048, 1, 1);
          processorRef.current = processor;
          source.connect(processor);
          processor.connect(inputCtx.destination);

          processor.onaudioprocess = (e) => {
            if (mutedRef.current || ws.readyState !== WebSocket.OPEN) return;
            const samples = e.inputBuffer.getChannelData(0);
            // Compute RMS energy to gate steady background fan/room noise while preserving
            // quiet Bangla word endings via a 700ms hang-time tail.
            let sumSq = 0;
            for (let i = 0; i < samples.length; i += 4) {
              sumSq += samples[i] * samples[i];
            }
            const rms = Math.sqrt(sumSq / Math.max(1, samples.length / 4));
            const now = Date.now();
            if (rms >= 0.008) {
              lastSpeechAtRef.current = now;
            }
            if (now - lastSpeechAtRef.current > 700) {
              return;
            }
            ws.send(
              JSON.stringify({
                type: 'audio',
                data: pcmFloat32ToBase64(samples),
              })
            );
          };

          // Send initial screen frame immediately if already sharing
          if (shareStateRef.current === 'active') {
            const initialFrame = captureScreenFrame(960, 0.62, false, 4.5, false, 130_000);
            if (initialFrame && initialFrame.data) {
              screenPipelineRef.current.markFrameSent(initialFrame.hash);
              liveInitialFrameSentRef.current = true;
              ws.send(
                JSON.stringify({
                  type: 'video',
                  data: initialFrame.data,
                  mimeType: initialFrame.mimeType,
                })
              );
            }
          }
        } else if (msg.type === 'audio' && typeof msg.data === 'string') {
          schedulePcmOutputChunk(msg.data);
        } else if (msg.type === 'turn_thinking') {
          if (activeSourcesRef.current.length === 0) {
            setCoreState('thinking');
          }
        } else if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
          liveRinTurnIdRef.current = null;
          appendLiveCaption('user', msg.text, Boolean(msg.replace));
        } else if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
          liveUserTurnIdRef.current = null;
          appendLiveCaption('rin', msg.text, Boolean(msg.replace));
        } else if (msg.type === 'theme_updated' && msg.theme) {
          setTheme(msg.theme as RinThemeConfig);
          showNotice(`Theme changed to ${(msg.theme as RinThemeConfig).name}`);
        } else if (msg.type === 'browser_action' && msg.action) {
          dispatchBrowserActions([msg.action as BrowserActionDirective]);
        } else if (msg.type === 'screen_action' && msg.action) {
          dispatchScreenActions([msg.action as ScreenActionDirective]);
        } else if (msg.type === 'interrupted') {
          stopOutputPlayback();
          liveRinTurnIdRef.current = null;
          setCoreState('listening');
        } else if (msg.type === 'turn_complete') {
          liveUserTurnIdRef.current = null;
          liveRinTurnIdRef.current = null;
          if (activeSourcesRef.current.length === 0) {
            setCoreState('listening');
          }
          void refreshConversations();
        } else if (msg.type === 'error') {
          showNotice(typeof msg.error === 'string' ? msg.error : 'Voice session error.');
          stopVoiceSession();
        } else if (msg.type === 'closed') {
          stopVoiceSession();
        }
      };

      ws.onerror = () => {
        showNotice('Unable to connect voice session. Please retry.');
        stopVoiceSession();
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          stopVoiceSession();
        }
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setMicPermission('denied');
        showNotice('Microphone permission is blocked in your browser.');
      } else {
        showNotice(err instanceof Error ? err.message : 'Unable to start voice mode.');
      }
      stopVoiceSession();
    }
  }, [
    appendLiveCaption,
    captureScreenFrame,
    dispatchBrowserActions,
    dispatchScreenActions,
    refreshConversations,
    schedulePcmOutputChunk,
    showNotice,
    stopOutputPlayback,
    stopVoiceSession,
  ]);

  const toggleVoice = () => {
    if (coreState === 'idle') {
      void startVoiceSession();
    } else {
      stopVoiceSession();
    }
  };

  const openConversation = useCallback(
    async (id: number) => {
      setActiveConversationId(id);
      setActiveDrawer('history');
      try {
        const res = await authFetch(`/api/conversations/${id}/messages`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load conversation.');
        setMessages(data.messages || []);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : 'Failed to open chat.');
      }
    },
    [showNotice]
  );

  const handleDeleteConversation = async (id: number) => {
    const res = await authFetch(`/api/conversations/${id}`, { method: 'DELETE' });
    if (res.ok) {
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConversationId === id) {
        setActiveConversationId(null);
        setMessages([]);
      }
    }
  };

  const handleSpeakText = useCallback(
    async (messageId: number, text: string, exprOverride?: RinExpression) => {
      if (profileRef.current?.voiceMuted) return;
      const cleaned = deduplicateResponseText(text);
      if (!cleaned) return;
      if (speakingMessageId === messageId) {
        stopOutputPlayback();
        if (!wsRef.current) setCoreState('idle');
        return;
      }

      // Guard against accidental duplicate TTS playback of the exact same text within 4 seconds
      const spokenKey = `${messageId}:${cleaned.slice(0, 120).toLowerCase()}`;
      const now = Date.now();
      if (lastSpokenRef.current && lastSpokenRef.current.key === spokenKey && now - lastSpokenRef.current.at < 4000) {
        return;
      }
      lastSpokenRef.current = { key: spokenKey, at: now };

      stopOutputPlayback();
      const requestId = ttsRequestIdRef.current;
      setSpeakingMessageId(messageId);
      setCoreState('thinking');

      const voiceName = profileRef.current?.voiceName || 'Kore';
      const speed = profileRef.current?.speakingSpeed || 1.0;
      const expr = exprOverride || expression;
      const tRef = performance.now();

      const sessionGen = streamingTtsRef.current.startSession({
        analyserRef: outputAnalyserRef,
        onStart: () => {
          if (ttsRequestIdRef.current === requestId) {
            setCoreState('speaking');
          }
        },
        onIdle: () => {
          if (ttsRequestIdRef.current === requestId) {
            setSpeakingMessageId(null);
            if (!wsRef.current) setCoreState('idle');
          }
        },
        onError: (msg) => {
          if (ttsRequestIdRef.current === requestId) {
            setSpeakingMessageId(null);
            if (!wsRef.current) setCoreState('idle');
            showNotice(msg || 'Speech failed.');
          }
        },
      });

      const { ready } = extractSpeakableSentences(cleaned, true);
      if (!ready.length) {
        setSpeakingMessageId(null);
        if (!wsRef.current) setCoreState('idle');
        return;
      }
      for (const sentence of ready) {
        streamingTtsRef.current.enqueueSentence(sessionGen, sentence, {
          voiceName,
          expression: expr,
          speed,
          tRef,
        });
      }
    },
    [expression, showNotice, speakingMessageId, stopOutputPlayback]
  );

  useEffect(() => {
    speakTextRef.current = handleSpeakText;
  }, [handleSpeakText]);

  const handleSendMessage = async (options: {
    text: string;
    enableSearch: boolean;
    thinkingLevel: 'low' | 'medium' | 'high';
    language: string;
    fromMainScreen?: boolean;
  }) => {
    const trimmedText = options.text.trim();
    if (!trimmedText) return;
    // Synchronous guard against double-Enter/click duplicate message submissions
    if (sendingRef.current) return;
    const now = Date.now();
    if (
      lastSubmittedRef.current &&
      lastSubmittedRef.current.text === trimmedText &&
      now - lastSubmittedRef.current.at < 900
    ) {
      return;
    }
    sendingRef.current = true;
    lastSubmittedRef.current = { text: trimmedText, at: now };

    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
    }
    const controller = new AbortController();
    chatAbortRef.current = controller;

    const tStart = performance.now();
    recordUserActivity();
    setSending(true);
    setStatusNotice(null);
    pushCaption('user', trimmedText);
    triggerExpression('thoughtful', 0);
    if (!wsRef.current) {
      stopOutputPlaybackRef.current?.();
      setCoreState('thinking');
    }

    // Smart frame capture: skip re-uploading identical static screen frames when cached summary exists
    let uploadFrame: { data: string; mimeType: 'image/jpeg' | 'image/webp' | 'image/png'; hash: string } | null =
      null;
    let reuseFrameHash: string | null = null;
    let frameMeta: ScreenFrameInfo | null = null;

    if (shareStateRef.current === 'active') {
      const highDetail = needsHighDetailFrame(trimmedText);
      const targetWidth = highDetail ? 1152 : 960;
      const targetQuality = highDetail ? 0.72 : 0.68;
      const targetMaxBytes = highDetail ? 200_000 : 140_000;
      let captured = await captureScreenFrameAsync(
        targetWidth,
        targetQuality,
        3,
        true,
        true,
        targetMaxBytes
      );
      if (captured) {
        const lastSent = screenPipelineRef.current.getLastSentInfo();
        const canReuse =
          !captured.changed &&
          lastSent.hash &&
          lastSent.hash === captured.hash &&
          lastSent.ageMs < 120_000;
        if (canReuse) {
          frameMeta = captured;
          reuseFrameHash = lastSent.hash;
        } else {
          if (!captured.data) {
            captured = await captureScreenFrameAsync(
              targetWidth,
              targetQuality,
              2,
              true,
              false,
              targetMaxBytes
            );
          }
          if (captured && captured.data) {
            frameMeta = captured;
            uploadFrame = { data: captured.data, mimeType: captured.mimeType, hash: captured.hash };
            setVisionStatus('analyzing');
          }
        }
      }
    }

    const optimisticId = -Date.now();
    const optimisticUser: ChatMessage = {
      id: optimisticId,
      conversationId: activeConversationId ?? -1,
      role: 'user',
      content: options.text,
      language: options.language === 'auto' ? null : options.language,
      sources: [],
      memoriesUsed: [],
      pcActions: [],
      mode: 'text',
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);

    // Pipeline completed sentences straight into streaming PCM TTS when autoSpeak is enabled
    const shouldStreamTts =
      Boolean(profileRef.current?.autoSpeak) &&
      !profileRef.current?.voiceMuted &&
      !wsRef.current;
    let ttsGen: number | null = null;
    let enqueuedTtsCount = 0;
    let ttsFirstAudioMs: number | undefined;
    let ttsStartMs: number | undefined;
    let sentenceBuf = '';
    const liveCaptionId = `stream_rin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let captionInserted = false;

    const ensureStreamingTts = () => {
      if (!shouldStreamTts || ttsGen !== null) return ttsGen;
      stopOutputPlayback();
      const reqId = ttsRequestIdRef.current;
      ttsGen = streamingTtsRef.current.startSession({
        analyserRef: outputAnalyserRef,
        onStart: () => {
          if (ttsRequestIdRef.current === reqId) setCoreState('speaking');
        },
        onFirstAudio: (ttfaMs, startupMs) => {
          ttsFirstAudioMs = ttfaMs;
          ttsStartMs = startupMs;
        },
        onIdle: () => {
          if (ttsRequestIdRef.current === reqId) {
            setSpeakingMessageId(null);
            if (!wsRef.current) setCoreState('idle');
          }
        },
      });
      return ttsGen;
    };

    const upsertStreamCaption = (text: string) => {
      const cleaned = sanitizeCaptionText(text);
      if (!cleaned) return;
      if (!captionInserted) {
        captionInserted = true;
        setCaptions((prev) => [...prev.slice(-11), { id: liveCaptionId, speaker: 'rin', text: cleaned }]);
      } else {
        setCaptions((prev) =>
          prev.map((c) => (c.id === liveCaptionId ? { ...c, text: cleaned } : c))
        );
      }
    };

    let accumulatedText = '';
    let firstTokenClientMs: number | undefined;
    let serverRoute: PerfRoute = uploadFrame ? 'vision_fast' : reuseFrameHash ? 'vision_followup' : 'fast_text';
    let serverModelLabel = 'Fast Core';
    let perfRecorded = false;

    try {
      const res = await authFetch('/api/chat/stream', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: activeConversationId,
          message: options.text,
          enableSearch: options.enableSearch,
          thinkingLevel: options.thinkingLevel,
          language: options.language,
          mode: 'text',
          screenFrame: uploadFrame,
          reuseFrameHash,
        }),
      });

      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not reach RIN.');
      }

      if (uploadFrame) {
        screenPipelineRef.current.markFrameSent(uploadFrame.hash);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = '';
      let donePayload: Record<string, unknown> | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const blocks = sseBuf.split('\n\n');
        sseBuf = blocks.pop() ?? '';

        for (const block of blocks) {
          let evtName = 'message';
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evtName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (!dataRaw) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataRaw);
          } catch {
            continue;
          }

          if (evtName === 'meta') {
            if ((payload.conversation as { id?: number })?.id) {
              setActiveConversationId((payload.conversation as { id: number }).id);
            }
            if (typeof payload.route === 'string') serverRoute = payload.route as PerfRoute;
            if (typeof payload.modelLabel === 'string') serverModelLabel = payload.modelLabel;
          } else if (evtName === 'delta' && typeof payload.text === 'string') {
            if (firstTokenClientMs === undefined) {
              firstTokenClientMs = Math.round(performance.now() - tStart);
            }
            accumulatedText += payload.text;
            sentenceBuf += payload.text;
            upsertStreamCaption(accumulatedText);

            if (shouldStreamTts) {
              const extracted = extractSpeakableSentences(sentenceBuf, false);
              sentenceBuf = extracted.remainder;
              if (extracted.ready.length > 0) {
                const g = ensureStreamingTts();
                if (g !== null) {
                  for (const s of extracted.ready) {
                    enqueuedTtsCount += 1;
                    streamingTtsRef.current.enqueueSentence(g, s, {
                      voiceName: profileRef.current?.voiceName || 'Kore',
                      expression: 'calm',
                      speed: profileRef.current?.speakingSpeed || 1.0,
                      tRef: tStart,
                    });
                  }
                }
              }
            }
          } else if (evtName === 'done') {
            donePayload = payload;
          } else if (evtName === 'error') {
            throw new Error(String(payload.error || 'Could not reach RIN.'));
          }
        }
      }

      if (!donePayload) {
        throw new Error('Response stream ended unexpectedly.');
      }

      const convObj = donePayload.conversation as { id?: number } | undefined;
      const userMsgObj = donePayload.userMessage as ChatMessage;
      const assistantMsgObj = donePayload.assistantMessage as ChatMessage;
      if (convObj?.id) {
        setActiveConversationId(convObj.id);
      }
      setMessages((prev) => [
        ...prev.filter((m) => m.id !== optimisticId),
        userMsgObj,
        assistantMsgObj,
      ]);

      const replyText = String(assistantMsgObj?.content || accumulatedText || '');
      const replyExpr = (donePayload.expression as RinExpression) || 'calm';
      triggerExpression(replyExpr, 36000);
      if (replyText) {
        upsertStreamCaption(deduplicateResponseText(replyText));
      }
      if (donePayload.appliedTheme) {
        setTheme(donePayload.appliedTheme as RinThemeConfig);
      }
      if (Array.isArray(donePayload.browserActions) && donePayload.browserActions.length > 0) {
        dispatchBrowserActions(donePayload.browserActions as BrowserActionDirective[]);
      }
      if (Array.isArray(donePayload.screenActions) && donePayload.screenActions.length > 0) {
        dispatchScreenActions(donePayload.screenActions as ScreenActionDirective[]);
      }

      // Flush remaining sentence tail to streaming TTS (or enqueue full reply if non-delta tool reply)
      if (shouldStreamTts) {
        const g = ensureStreamingTts();
        if (g !== null) {
          if (sentenceBuf.trim()) {
            const tail = extractSpeakableSentences(sentenceBuf, true);
            for (const s of tail.ready) {
              enqueuedTtsCount += 1;
              streamingTtsRef.current.enqueueSentence(g, s, {
                voiceName: profileRef.current?.voiceName || 'Kore',
                expression: replyExpr,
                speed: profileRef.current?.speakingSpeed || 1.0,
                tRef: tStart,
              });
            }
          } else if (!accumulatedText && replyText) {
            const all = extractSpeakableSentences(replyText, true);
            for (const s of all.ready) {
              enqueuedTtsCount += 1;
              streamingTtsRef.current.enqueueSentence(g, s, {
                voiceName: profileRef.current?.voiceName || 'Kore',
                expression: replyExpr,
                speed: profileRef.current?.speakingSpeed || 1.0,
                tRef: tStart,
              });
            }
          }
          if (enqueuedTtsCount > 0 && assistantMsgObj?.id) {
            setSpeakingMessageId(assistantMsgObj.id);
          } else if (enqueuedTtsCount === 0 && !wsRef.current) {
            setCoreState('idle');
          }
        } else if (!wsRef.current) {
          setCoreState('idle');
        }
      } else if (!wsRef.current) {
        setCoreState('idle');
      }

      const sp = donePayload.perf as
        | {
            route?: PerfRoute;
            modelLabel?: string;
            intentMs?: number;
            memoryMs?: number;
            visionModelMs?: number;
            firstTokenMs?: number;
            responseGenMs?: number;
            fallbackUsed?: boolean;
            frameReused?: boolean;
            imageBytes?: number;
          }
        | undefined;
      const totalMs = Math.round(performance.now() - tStart);
      recordPerf({
        id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        kind: uploadFrame ? 'screen' : 'chat',
        route: sp?.route || serverRoute,
        modelLabel: sp?.modelLabel || serverModelLabel,
        streaming: true,
        frameReused: Boolean(sp?.frameReused || reuseFrameHash),
        imageBytes: uploadFrame?.data ? frameMeta?.byteLength : undefined,
        imageWidth: uploadFrame ? frameMeta?.width : undefined,
        imageHeight: uploadFrame ? frameMeta?.height : undefined,
        promptPreview: trimmedText.slice(0, 64),
        frameExtractMs: uploadFrame ? frameMeta?.extractMs : undefined,
        preprocessMs: uploadFrame ? frameMeta?.preprocessMs : undefined,
        intentMs: sp?.intentMs,
        memoryMs: sp?.memoryMs,
        visionModelMs: sp?.visionModelMs,
        firstTokenMs: firstTokenClientMs ?? sp?.firstTokenMs,
        responseGenMs: sp?.responseGenMs,
        ttsStartMs,
        firstAudioMs: ttsFirstAudioMs,
        totalMs,
        fallbackUsed: sp?.fallbackUsed,
      });
      perfRecorded = true;

      void refreshConversations();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (!perfRecorded) {
          recordPerf({
            id: `chat_abort_${Date.now()}`,
            timestamp: new Date().toISOString(),
            kind: uploadFrame ? 'screen' : 'chat',
            route: serverRoute,
            modelLabel: serverModelLabel,
            streaming: true,
            cancelled: true,
            totalMs: Math.round(performance.now() - tStart),
          });
        }
        return;
      }
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      if (!wsRef.current) setCoreState('idle');
      showNotice(err instanceof Error ? err.message : 'Message failed.');
    } finally {
      if (chatAbortRef.current === controller) {
        chatAbortRef.current = null;
        if (shareStateRef.current === 'active') {
          setVisionStatus('active');
        }
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const handleMainTextSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    recordUserActivity();
    const text = quickInput.trim();
    if (!text || sending) return;
    setQuickInput('');

    // Trigger native OS screen-sharing permission immediately inside the user gesture!
    if (shareStateRef.current === 'off' && isDirectScreenShareIntent(text)) {
      pushCaption('user', text);
      void startScreenShare({
        fromUserGesture: true,
        autoAnalyze: true,
        question: text,
      });
      return;
    }

    void handleSendMessage({
      text,
      enableSearch: true,
      thinkingLevel: 'low',
      language: profile?.preferredLanguage || 'auto',
      fromMainScreen: true,
    });
  };

  const handleApproveAction = async (actionId: number, decision: 'approve' | 'reject') => {
    try {
      const res = await authFetch(`/api/pc/actions/${actionId}/${decision}`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update action.');
      setMessages((prev) =>
        prev.map((m) => ({
          ...m,
          pcActions: m.pcActions.map((a) =>
            a.id === actionId ? { ...a, status: data.action.status } : a
          ),
        }))
      );
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Action update failed.');
    }
  };

  const handleUpdateProfile = async (patch: Partial<UserProfile>) => {
    const res = await authFetch('/api/me', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save settings.');
    setProfile(data.profile);
  };

  const handleSwitchMode = (nextMode: ConversationMode) => {
    if (profile?.conversationMode === nextMode) return;
    if (nextMode === 'text' && coreState !== 'idle') {
      stopVoiceSession();
    }
    setProfile((prev) => (prev ? { ...prev, conversationMode: nextMode } : prev));
    void handleUpdateProfile({ conversationMode: nextMode }).catch(() => {
      // ignore transient error
    });
  };

  const handleApplyTheme = async (nextTheme: RinThemeConfig, saveCustom = true) => {
    setTheme(nextTheme);
    const res = await authFetch('/api/themes/apply', {
      method: 'POST',
      body: JSON.stringify({ theme: nextTheme, saveCustom }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save theme.');
    if (data.activeTheme) setTheme(data.activeTheme);
    setProfile((prev) =>
      prev
        ? {
            ...prev,
            activeTheme: data.activeTheme,
            previousTheme: data.previousTheme ?? prev.previousTheme,
          }
        : prev
    );
  };

  const handleRestoreTheme = async () => {
    const res = await authFetch('/api/themes/restore', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      showNotice(data.error || 'No previous theme available.');
      return;
    }
    if (data.activeTheme) {
      setTheme(data.activeTheme);
      showNotice(`Restored ${data.activeTheme.name}`);
    }
  };

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in was cancelled.');
    } finally {
      setSigningIn(false);
    }
  };

  // Context-aware proactive conversation scheduler (respects Quiet Mode, DND, Quiet Hours & user activity)
  useEffect(() => {
    if (!firebaseUser || !profile) return;
    const timer = window.setInterval(async () => {
      const p = profileRef.current;
      if (!p || !p.proactiveEnabled || p.dndEnabled || p.quietMode) return;
      if (document.hidden || sending || coreState !== 'idle') return;
      if (activeDrawer !== null || browserOpen || screenAlert !== null) return;
      if (isInsideQuietHours(p.quietHoursStart, p.quietHoursEnd)) return;
      if (proactiveBusyRef.current) return;

      const intervalMs = Math.max(60, p.proactiveIntervalSec || 180) * 1000;
      const now = Date.now();
      if (now - lastActivityRef.current < intervalMs) return;
      if (now - lastProactiveCheckRef.current < intervalMs) return;

      proactiveBusyRef.current = true;
      lastProactiveCheckRef.current = now;
      try {
        const res = await authFetch('/api/proactive/check', {
          method: 'POST',
          body: JSON.stringify({
            recentProactiveTexts: recentProactiveTextsRef.current.slice(-6),
            localHour: new Date().getHours(),
          }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          shouldSpeak?: boolean;
          message?: string;
          expression?: RinExpression;
        };
        if (data.shouldSpeak && data.message && !document.hidden) {
          recentProactiveTextsRef.current = [
            ...recentProactiveTextsRef.current.slice(-5),
            data.message,
          ];
          const expr = data.expression || 'curious';
          triggerExpression(expr, 40000);
          pushCaption('rin', data.message);
          if (p.autoSpeak && !p.voiceMuted) {
            void handleSpeakText(-Date.now(), data.message, expr);
          }
        }
      } catch {
        // fail silently
      } finally {
        proactiveBusyRef.current = false;
      }
    }, 15000);
    return () => window.clearInterval(timer);
  }, [
    activeDrawer,
    browserOpen,
    coreState,
    firebaseUser,
    handleSpeakText,
    profile,
    pushCaption,
    screenAlert,
    sending,
    triggerExpression,
  ]);

  const [pr, pg, pb] = hexToRgbTuple(theme.corePrimary, [92, 184, 255]);
  const [sr, sg, sb] = hexToRgbTuple(theme.coreSecondary, [56, 132, 232]);
  const gScale = Math.max(0.3, Math.min(1.6, theme.glowIntensity || 1));
  const bgAlpha = theme.mode === 'light' ? 0.14 : 0.18;

  const ambientGradient =
    coreState === 'listening'
      ? `radial-gradient(circle at 50% 45%, rgba(45, 212, 191, ${0.18 * gScale}) 0%, rgba(${pr}, ${pg}, ${pb}, ${0.08 * gScale}) 34%, transparent 68%)`
      : coreState === 'speaking'
        ? `radial-gradient(circle at 50% 45%, rgba(${pr}, ${pg}, ${pb}, ${0.24 * gScale}) 0%, rgba(${sr}, ${sg}, ${sb}, ${0.1 * gScale}) 38%, transparent 72%)`
        : coreState === 'thinking' || coreState === 'connecting'
          ? `radial-gradient(circle at 50% 45%, rgba(${sr}, ${sg}, ${sb}, ${0.2 * gScale}) 0%, rgba(${pr}, ${pg}, ${pb}, ${0.08 * gScale}) 38%, transparent 70%)`
          : `radial-gradient(circle at 50% 45%, rgba(${pr}, ${pg}, ${pb}, ${bgAlpha * gScale}) 0%, rgba(${sr}, ${sg}, ${sb}, ${0.06 * gScale}) 38%, transparent 70%)`;

  const convMode: ConversationMode = profile?.conversationMode || 'combined';
  const showMic = convMode === 'voice' || convMode === 'combined';
  const showTextInput = convMode === 'text' || convMode === 'combined';
  const showCaptions = profile?.captionsEnabled !== false && captions.length > 0;

  const statusText =
    statusNotice ||
    (coreState === 'connecting'
      ? 'Connecting…'
      : coreState === 'listening'
        ? muted
          ? 'Muted'
          : 'Listening'
        : coreState === 'thinking'
          ? 'Thinking…'
          : coreState === 'speaking'
            ? 'Speaking'
            : micPermission === 'denied'
              ? 'Microphone permission denied'
              : '');

  if (!authReady) {
    return (
      <div
        className="flex h-dvh w-full items-center justify-center"
        style={{ backgroundColor: theme.background }}
      >
        <div className="rin-title-glow font-display text-2xl font-medium tracking-[0.42em]">
          RIN
        </div>
      </div>
    );
  }

  if (!firebaseUser) {
    return (
      <main
        className="relative flex h-dvh w-full flex-col items-center justify-between overflow-hidden px-4 py-3 sm:px-6 sm:py-4 select-none transition-colors duration-500"
        style={{
          backgroundColor: theme.background,
          backgroundImage: ambientGradient,
        }}
      >
        {/* Full-height borderless knee-up character layer */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 top-12 z-0 flex items-start justify-center sm:top-16">
          <RinCharacterStage
            state="idle"
            expression="calm"
            theme={theme}
            inputAnalyserRef={inputAnalyserRef}
            outputAnalyserRef={outputAnalyserRef}
          />
        </div>

        <h1 className="rin-brand-hero relative z-10 shrink-0 text-3xl font-semibold leading-none sm:text-5xl select-none">
          RIN
        </h1>

        <div className="relative z-10 flex flex-col items-center pb-4 sm:pb-6">
          <button
            type="button"
            disabled={signingIn}
            onClick={() => void handleGoogleSignIn()}
            className="rin-glass-button inline-flex min-h-[48px] items-center justify-center rounded-full px-8 text-sm font-medium tracking-wide transition-all duration-200 disabled:opacity-50"
          >
            {signingIn ? 'Connecting…' : 'Continue with Google'}
          </button>
          {authError && (
            <p className="mt-4 max-w-xs text-center text-xs text-rose-400">{authError}</p>
          )}
        </div>
      </main>
    );
  }

  return (
    <main
      onPointerDown={recordUserActivity}
      className="relative flex h-dvh w-full flex-col overflow-hidden transition-all duration-700"
      style={{
        backgroundColor: theme.background,
        backgroundImage: ambientGradient,
      }}
    >
      {/* Minimal Corner Navigation: Exactly Three Icons */}
      <nav
        aria-label="RIN menu"
        className="fixed right-4 top-4 z-30 flex items-center gap-2 sm:right-7 sm:top-6 sm:gap-2.5"
      >
        <button
          type="button"
          onClick={() => setActiveDrawer(activeDrawer === 'history' ? null : 'history')}
          aria-label="Conversation history"
          title="Conversation history"
          className={`rin-icon-btn inline-flex h-9 w-9 items-center justify-center rounded-full border transition-all duration-200 sm:h-10 sm:w-10 ${
            activeDrawer === 'history' ? 'rin-icon-btn-active' : ''
          }`}
        >
          <History className="h-[17px] w-[17px]" />
        </button>

        <button
          type="button"
          onClick={() => setActiveDrawer(activeDrawer === 'memory' ? null : 'memory')}
          aria-label="Memory management"
          title="Memory management"
          className={`rin-icon-btn inline-flex h-9 w-9 items-center justify-center rounded-full border transition-all duration-200 sm:h-10 sm:w-10 ${
            activeDrawer === 'memory' ? 'rin-icon-btn-active' : ''
          }`}
        >
          <Database className="h-[17px] w-[17px]" />
        </button>

        <button
          type="button"
          onClick={() => setActiveDrawer(activeDrawer === 'settings' ? null : 'settings')}
          aria-label="Settings"
          title="Settings"
          className={`rin-icon-btn inline-flex h-9 w-9 items-center justify-center rounded-full border transition-all duration-200 sm:h-10 sm:w-10 ${
            activeDrawer === 'settings' ? 'rin-icon-btn-active' : ''
          }`}
        >
          <Settings className="h-[17px] w-[17px]" />
        </button>
      </nav>

      {/* AI Visual Troubleshooting Alert Card (shown only when analysis detects/reports something) */}
      {screenAlert && (
        <ScreenAlertCard
          analysis={screenAlert}
          onDismiss={() => setScreenAlert(null)}
          onAskFix={(prompt) => {
            setScreenAlert(null);
            void handleSendMessage({
              text: prompt,
              enableSearch: false,
              thinkingLevel: 'low',
              language: profile?.preferredLanguage || 'auto',
              fromMainScreen: true,
            });
          }}
        />
      )}

      {/* Floating Bottom-Right Live Vision Preview Window (hosts the real active <video> decoder) */}
      <LiveVisionPreview
        visible={shareState !== 'off'}
        minimized={!screenPreviewOpen}
        shareState={shareState === 'paused' ? 'paused' : 'active'}
        shareMode={shareMode}
        sourceLabel={sourceLabel}
        visionStatus={visionStatus}
        frameSizeLabel={frameSizeLabel}
        lastVisionSummary={lastVisionSummary}
        videoRef={screenVideoRef}
        onToggleMinimize={() => setScreenPreviewOpen((v) => !v)}
        onTogglePause={toggleVisionPause}
        onAnalyzeNow={() => void handleAnalyzeScreenNow(Boolean(profileRef.current?.autoSpeak))}
        onStop={stopScreenShare}
      />

      {/* Full-height borderless knee-up character layer (head near top, cropped cleanly below knees) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 top-10 z-0 flex items-start justify-center sm:top-12">
        <RinCharacterStage
          state={coreState}
          expression={expression}
          theme={theme}
          inputAnalyserRef={inputAnalyserRef}
          outputAnalyserRef={outputAnalyserRef}
        />
      </div>

      {/* Top compact branding kept cleanly above RIN's head */}
      <header className="pointer-events-none relative z-10 flex shrink-0 flex-col items-center pt-2.5 sm:pt-3">
        <h1 className="rin-brand-hero text-[1.65rem] font-semibold leading-none sm:text-[2.15rem] md:text-[2.4rem] select-none">
          RIN
        </h1>
        {expression !== 'calm' && (
          <span className="mt-1 font-mono text-[10px] uppercase tracking-[0.26em] text-[var(--rin-ink-subtle)] rin-fade-enter">
            {RIN_EXPRESSIONS[expression]?.label}
          </span>
        )}
      </header>

      {/* Spacer pushing floating controls cleanly to the lower edge over RIN's knee area */}
      <div className="min-h-0 flex-1" aria-hidden="true" />

      {/* 4. BELOW CORE: Microphone + Screen Sharing Buttons & Active Controls */}
      <section className="relative z-20 flex shrink-0 flex-col items-center gap-2.5 px-4 pb-2">
        <div className="flex items-center justify-center gap-3.5">
          {showMic && coreState !== 'idle' && wsRef.current && (
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
              title={muted ? 'Unmute' : 'Mute'}
              className={`inline-flex h-10 w-10 items-center justify-center rounded-full border transition-all duration-200 ${
                muted
                  ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                  : 'rin-icon-btn'
              }`}
            >
              {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
            </button>
          )}

          {showMic && (
            <button
              type="button"
              onClick={toggleVoice}
              aria-label={
                coreState === 'idle' ? 'Start voice conversation' : 'Stop voice conversation'
              }
              title={
                coreState === 'idle' ? 'Start voice conversation' : 'Stop voice conversation'
              }
              className={`inline-flex h-[60px] w-[60px] items-center justify-center rounded-full transition-all duration-200 sm:h-[64px] sm:w-[64px] ${
                coreState === 'idle' ? 'rin-glass-button' : 'rin-glass-button-active'
              }`}
            >
              {coreState === 'idle' ? (
                <Mic className="h-6 w-6" style={{ color: theme.accentColor }} />
              ) : (
                <Square className="h-4 w-4 fill-[#5EEAD4] text-[#5EEAD4]" />
              )}
            </button>
          )}

          {/* Dedicated Direct Screen Sharing Button (immediately opens OS/browser selector) */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                recordUserActivity();
                if (shareState === 'off') {
                  void startScreenShare({ fromUserGesture: true, autoAnalyze: false });
                } else {
                  toggleVisionPause();
                }
              }}
              aria-label={
                shareState === 'off'
                  ? 'Start screen sharing'
                  : shareState === 'active'
                    ? 'Pause screen sharing'
                    : 'Resume screen sharing'
              }
              title={
                shareState === 'off'
                  ? 'Share screen with RIN'
                  : shareState === 'active'
                    ? 'Pause screen sharing'
                    : 'Resume screen sharing'
              }
              className={`inline-flex h-[52px] w-[52px] items-center justify-center rounded-full border transition-all duration-200 sm:h-[56px] sm:w-[56px] ${
                shareState === 'active'
                  ? 'border-emerald-400/60 bg-emerald-500/15 text-emerald-400'
                  : shareState === 'paused'
                    ? 'border-amber-400/60 bg-amber-500/15 text-amber-400'
                    : 'rin-glass-button text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]'
              }`}
            >
              <MonitorUp className="h-5 w-5" />
            </button>
          </div>

          {showMic && coreState === 'speaking' && (
            <button
              type="button"
              onClick={() => {
                stopOutputPlayback();
                setCoreState(wsRef.current ? 'listening' : 'idle');
              }}
              aria-label="Interrupt RIN"
              title="Interrupt"
              className="rin-icon-btn inline-flex h-10 w-10 items-center justify-center rounded-full border transition-all duration-200"
            >
              <VolumeX className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* One-tap native screen permission fallback if browser blocked async voice/AI request */}
        <ScreenPermissionPrompt
          open={permissionPrompt.open && shareState === 'off'}
          reason={permissionPrompt.reason}
          onAllow={() =>
            void startScreenShare({
              fromUserGesture: true,
              autoAnalyze: permissionPrompt.autoAnalyze,
            })
          }
          onCancel={() => setPermissionPrompt({ open: false })}
        />

        {/* Detailed honest error banner for permission/policy/capture failures */}
        {screenError && shareState === 'off' && (
          <ScreenErrorBanner
            error={screenError}
            onRetry={() => void startScreenShare({ fromUserGesture: true, autoAnalyze: false })}
            onDismiss={() => setScreenError(null)}
          />
        )}

        {/* Active Screen Sharing Controls Strip */}
        {shareState !== 'off' && (
          <ScreenShareControlBar
            shareState={shareState}
            shareMode={shareMode}
            visionStatus={visionStatus}
            continuousMonitor={continuousMonitor}
            analyzing={analyzingScreen}
            previewOpen={screenPreviewOpen}
            onTogglePause={toggleVisionPause}
            onToggleMonitor={() => setContinuousMonitor((v) => !v)}
            onAnalyzeNow={() => void handleAnalyzeScreenNow(Boolean(profileRef.current?.autoSpeak))}
            onTogglePreview={() => setScreenPreviewOpen((v) => !v)}
            onStop={stopScreenShare}
          />
        )}

        {statusText && (
          <p
            className={`max-w-md text-center text-[11px] tracking-wide transition-colors ${
              statusNotice
                ? 'text-amber-500 dark:text-amber-200'
                : coreState === 'listening'
                  ? 'text-teal-500 dark:text-[#5EEAD4]'
                  : coreState === 'speaking'
                    ? 'text-[rgb(var(--rin-accent-rgb))]'
                    : 'text-[var(--rin-ink-subtle)]'
            }`}
          >
            {statusText}
          </p>
        )}
      </section>

      {/* 5 & 6. BOTTOM: Compact Text Chat Input + Small Scrollable Conversation Captions */}
      <footer className="relative z-20 flex w-full shrink-0 flex-col items-center gap-2 px-4 pb-3.5 sm:pb-4">
        {showTextInput && (
          <div className="flex w-full max-w-lg items-center gap-2">
            <form
              onSubmit={handleMainTextSubmit}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-[var(--rin-border)] bg-[var(--rin-glass-bg)] p-1 pl-4 shadow-lg backdrop-blur-xl transition-colors focus-within:border-[rgba(var(--rin-accent-rgb),0.55)]"
            >
              <input
                type="text"
                value={quickInput}
                onChange={(e) => {
                  recordUserActivity();
                  setQuickInput(e.target.value);
                }}
                placeholder={
                  shareState === 'active'
                    ? 'Ask about your shared screen or anything else…'
                    : 'Message RIN…'
                }
                aria-label="Message RIN"
                className="min-w-0 flex-1 bg-transparent text-xs sm:text-sm text-[var(--rin-ink)] placeholder-[var(--rin-ink-subtle)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={!quickInput.trim() || sending}
                aria-label="Send message"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white transition-all hover:opacity-90 disabled:opacity-35 dark:text-[#03060C]"
                style={{ backgroundColor: theme.accentColor }}
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4" />
                )}
              </button>
            </form>

            <div
              className="hidden shrink-0 items-center gap-0.5 rounded-full border border-[var(--rin-border)] px-1 py-0.5 text-[10px] backdrop-blur-md sm:flex"
              role="group"
              aria-label="Conversation mode"
            >
              {([
                ['text', 'Text'],
                ['voice', 'Voice'],
                ['combined', 'Both'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSwitchMode(id)}
                  className={`rounded-full px-2 py-0.5 transition-colors ${
                    convMode === id
                      ? 'bg-[rgba(var(--rin-accent-rgb),0.2)] font-medium text-[var(--rin-ink)]'
                      : 'text-[var(--rin-ink-subtle)] hover:text-[var(--rin-ink)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {!showTextInput && (
          <div
            className="flex items-center gap-0.5 rounded-full border border-[var(--rin-border)] px-1 py-0.5 text-[10px] backdrop-blur-md"
            role="group"
            aria-label="Conversation mode"
          >
            {([
              ['text', 'Text'],
              ['voice', 'Voice'],
              ['combined', 'Both'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => handleSwitchMode(id)}
                className={`rounded-full px-2 py-0.5 transition-colors ${
                  convMode === id
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.2)] font-medium text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-subtle)] hover:text-[var(--rin-ink)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Small, Minimal, Auto-Scrolling Bottom Captions */}
        {showCaptions && (
          <div
            aria-live="polite"
            className="max-h-[82px] w-full max-w-lg overflow-y-auto px-1 space-y-1 sm:max-h-[94px]"
          >
            {captions.map((c) => (
              <div
                key={c.id}
                className={`rin-fade-enter rounded-lg px-2.5 py-1 text-[11px] leading-snug break-words ${
                  c.speaker === 'user' ? 'rin-caption-user' : 'rin-caption-rin'
                }`}
              >
                <span
                  className={`mr-1.5 font-mono text-[9px] font-semibold uppercase tracking-wider ${
                    c.speaker === 'rin' ? 'text-teal-500 dark:text-[#5EEAD4]' : ''
                  }`}
                  style={c.speaker === 'user' ? { color: theme.accentColor } : undefined}
                >
                  {c.speaker === 'user' ? 'USER' : 'RIN'}
                </span>
                <span>{c.text}</span>
              </div>
            ))}
            <div ref={captionsEndRef} />
          </div>
        )}
      </footer>

      {/* Floating Drawer 1: Conversation History (+ Text Chat) */}
      <FloatingDrawer
        open={activeDrawer === 'history'}
        title="Conversation history"
        subtitle="Voice and text threads synced across your devices"
        onClose={() => setActiveDrawer(null)}
      >
        {profile ? (
          <HistoryDrawer
            profile={profile}
            conversations={conversations}
            activeConversationId={activeConversationId}
            messages={messages}
            sending={sending}
            speakingMessageId={speakingMessageId}
            onSelectConversation={openConversation}
            onNewChat={() => {
              setActiveConversationId(null);
              setMessages([]);
            }}
            onDeleteConversation={handleDeleteConversation}
            onSendMessage={handleSendMessage}
            onApproveAction={handleApproveAction}
            onSpeakText={handleSpeakText}
            onOpenBrowser={() => {
              setActiveDrawer(null);
              setBrowserOpen(true);
            }}
          />
        ) : (
          <div className="p-8 text-center text-xs text-[var(--rin-ink-subtle)]">Loading…</div>
        )}
      </FloatingDrawer>

      {/* Floating Drawer 2: Memory Management */}
      <FloatingDrawer
        open={activeDrawer === 'memory'}
        title="Memory"
        subtitle="Persistent semantic memories stored in PostgreSQL"
        wide
        onClose={() => setActiveDrawer(null)}
      >
        {profile ? (
          <MemoryView profile={profile} onUpdateProfile={handleUpdateProfile} />
        ) : (
          <div className="p-8 text-center text-xs text-[var(--rin-ink-subtle)]">Loading…</div>
        )}
      </FloatingDrawer>

      {/* Floating Drawer 3: Settings (+ PC Control, Research & Browser) */}
      <FloatingDrawer
        open={activeDrawer === 'settings'}
        title="Settings"
        subtitle={profile?.email || firebaseUser.email || undefined}
        wide
        onClose={() => setActiveDrawer(null)}
        headerExtra={
          <div className="flex items-center gap-0.5 rounded-lg border border-[var(--rin-border)] bg-black/5 p-0.5 dark:bg-white/[0.03]">
            {([
              ['preferences', 'General'],
              ['pc', 'PC Control'],
              ['research', 'Research'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSettingsTab(id)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                  settingsTab === id
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.2)] text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]'
                }`}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setActiveDrawer(null);
                setBrowserOpen(true);
              }}
              className="rounded-md px-2.5 py-1 text-[11px] font-medium text-[rgb(var(--rin-accent-rgb))] hover:bg-[rgba(var(--rin-accent-rgb),0.12)] whitespace-nowrap"
            >
              Browser
            </button>
          </div>
        }
      >
        {!profile ? (
          <div className="p-8 text-center text-xs text-[var(--rin-ink-subtle)]">Loading…</div>
        ) : settingsTab === 'preferences' ? (
          <SettingsView
            profile={profile}
            theme={theme}
            onApplyTheme={handleApplyTheme}
            onRestoreTheme={handleRestoreTheme}
            onUpdateProfile={handleUpdateProfile}
            onHistoryCleared={() => {
              setConversations([]);
              setMessages([]);
              setActiveConversationId(null);
              setCaptions([]);
            }}
            onSignOut={logOut}
            onOpenDiagnostics={() => {
              setActiveDrawer(null);
              setDiagnosticsOpen((v) => !v);
            }}
            updateCheck={updateCheck}
            otaProgress={otaProgress}
            onCheckForUpdates={handleCheckForUpdates}
            onCheckBetaTest={handleCheckBetaTest}
            onStartUpdate={() => void handleStartOtaUpdate()}
            onRollbackComplete={() => {
              void handleCheckForUpdates();
            }}
          />
        ) : settingsTab === 'pc' ? (
          <PcControlView />
        ) : (
          <ResearchView
            profile={profile}
            onOpenConversation={(id) => void openConversation(id)}
          />
        )}
      </FloatingDrawer>

      {/* Built-in RIN Tabbed Web Browser */}
      <BrowserDrawer
        open={browserOpen}
        onClose={() => setBrowserOpen(false)}
        incomingDirective={browserDirective}
        preferredLanguage={profile?.preferredLanguage || 'auto'}
      />

      {/* Developer-only Performance Diagnostics (hidden by default; toggle via Ctrl+Shift+D or Settings) */}
      <PerformancePanel
        open={diagnosticsOpen}
        metrics={perfMetrics}
        onClear={() => setPerfMetrics([])}
        onClose={() => setDiagnosticsOpen(false)}
      />

      {/* Holographic OTA Update Notification (non-intrusive during active voice/chat/screen sessions) */}
      {updateCheck?.updateAvailable &&
        updateCheck.manifest &&
        (() => {
          const manifest = updateCheck.manifest;
          const snoozedInDb =
            profile?.remindLaterVersion === manifest.version &&
            profile?.remindLaterUntil &&
            new Date(profile.remindLaterUntil).getTime() > Date.now();
          const showBanner =
            otaProgress.phase !== 'idle' ||
            (updateBannerDismissedFor !== manifest.version && !snoozedInDb);
          if (!showBanner) return null;
          const isBusy = coreState !== 'idle' || sending || shareState === 'active';
          return (
            <UpdateNotification
              currentVersion={getInstalledAppVersion()}
              manifest={manifest}
              progress={otaProgress}
              isBusy={isBusy}
              onUpdateNow={() => void handleStartOtaUpdate()}
              onRemindLater={handleRemindLaterUpdate}
              onRollback={() => void rollbackClientToPreviousVersion()}
              onDismissError={() =>
                setOtaProgress({
                  phase: 'idle',
                  percent: 0,
                  bytesDownloaded: 0,
                  totalBytes: 0,
                  message: '',
                  error: null,
                })
              }
            />
          );
        })()}

      {/* Non-intrusive offline connectivity notice */}
      {!isOnline && (
        <div className="fixed bottom-4 left-4 z-50 inline-flex items-center gap-2 rounded-lg border border-amber-400/40 bg-amber-500/20 px-3 py-1.5 text-xs font-medium text-amber-100 backdrop-blur-md">
          <span className="h-2 w-2 animate-pulse rounded-full bg-amber-300" />
          Offline — cached shell active
        </div>
      )}
    </main>
  );
}
