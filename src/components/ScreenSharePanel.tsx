import { useEffect, useRef, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  AppWindow,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MoveDiagonal2,
  Pause,
  Play,
  ShieldAlert,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type {
  ScreenAnalysisResult,
  ScreenErrorInfo,
  ScreenShareMode,
  VisionStatus,
} from '../shared/types.ts';

interface ScreenSharePickerProps {
  open: boolean;
  onClose: () => void;
  onSelect: (mode: ScreenShareMode) => void;
}

export function ScreenSharePicker({ open, onClose, onSelect }: ScreenSharePickerProps) {
  if (!open) return null;

  const options: Array<{ id: ScreenShareMode; title: string; desc: string; icon: typeof Monitor }> = [
    {
      id: 'monitor',
      title: 'Share Entire Screen',
      desc: 'Full desktop view for apps and OS settings',
      icon: Monitor,
    },
    {
      id: 'window',
      title: 'Share Application Window',
      desc: 'Focus on one app or error dialog',
      icon: AppWindow,
    },
    {
      id: 'browser',
      title: 'Share Browser Tab',
      desc: 'Share only a specific browser tab',
      icon: Globe,
    },
  ];

  return (
    <div
      role="dialog"
      aria-label="Screen sharing options"
      className="rin-glass rin-fade-enter absolute bottom-full left-1/2 z-40 mb-3 w-[276px] -translate-x-1/2 rounded-2xl border border-[var(--rin-border)] p-3 shadow-2xl"
    >
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-xs font-semibold text-[var(--rin-ink)]">Share your screen</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close screen share menu"
          className="rounded-full p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-1">
        {options.map(({ id, title, desc, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelect(id)}
            className="flex w-full items-start gap-2.5 rounded-xl border border-transparent px-2.5 py-2 text-left transition-colors hover:border-[rgba(var(--rin-accent-rgb),0.4)] hover:bg-[rgba(var(--rin-accent-rgb),0.1)]"
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--rin-accent-rgb))]" />
            <div className="min-w-0">
              <div className="text-xs font-medium text-[var(--rin-ink)]">{title}</div>
              <div className="text-[10px] leading-snug text-[var(--rin-ink-subtle)]">{desc}</div>
            </div>
          </button>
        ))}
      </div>

      <p className="mt-2.5 border-t border-[var(--rin-border)] px-1 pt-2 text-[10px] leading-snug text-[var(--rin-ink-subtle)]">
        Frames are analyzed only when sharing is active and are never recorded or stored.
      </p>
    </div>
  );
}

interface ScreenPermissionPromptProps {
  open: boolean;
  reason?: string;
  onAllow: () => void;
  onCancel: () => void;
}

export function ScreenPermissionPrompt({
  open,
  reason,
  onAllow,
  onCancel,
}: ScreenPermissionPromptProps) {
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-label="Allow screen sharing"
      className="rin-glass rin-fade-enter flex flex-wrap items-center justify-center gap-2.5 rounded-full border border-[rgba(var(--rin-accent-rgb),0.55)] px-3.5 py-1.5 text-xs shadow-xl"
    >
      <Monitor className="h-3.5 w-3.5 shrink-0 text-[rgb(var(--rin-accent-rgb))]" />
      <span className="text-[var(--rin-ink)]">
        {reason || 'RIN requested to view your screen.'}
      </span>
      <button
        type="button"
        onClick={onAllow}
        className="rounded-full bg-[rgb(var(--rin-accent-rgb))] px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 dark:text-[#03060C]"
      >
        Allow screen access
      </button>
      <button
        type="button"
        onClick={onCancel}
        aria-label="Dismiss screen permission request"
        className="rounded-full p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

interface ScreenErrorBannerProps {
  error: ScreenErrorInfo;
  onRetry: () => void;
  onDismiss: () => void;
}

export function ScreenErrorBanner({ error, onRetry, onDismiss }: ScreenErrorBannerProps) {
  const canRetry =
    error.kind !== 'unsupported_browser' &&
    error.kind !== 'insecure_context' &&
    error.kind !== 'iframe_policy_blocked';

  return (
    <div
      role="alert"
      className="rin-glass rin-fade-enter max-w-md rounded-2xl border border-amber-400/45 px-3.5 py-2.5 text-left shadow-xl"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-semibold text-[var(--rin-ink)]">{error.title}</div>
            <p className="text-[11px] leading-snug text-[var(--rin-ink-muted)]">{error.message}</p>
            {error.hint && (
              <p className="text-[10px] leading-snug text-amber-600 dark:text-amber-200/90">
                {error.hint}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss screen error"
          className="rounded-full p-0.5 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {canRetry && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            onClick={onRetry}
            className="rounded-full border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] px-3 py-1 text-[10px] font-medium text-[var(--rin-ink)] hover:bg-[rgba(var(--rin-accent-rgb),0.24)]"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

interface ScreenShareControlBarProps {
  shareState: 'active' | 'paused';
  shareMode: ScreenShareMode;
  visionStatus: VisionStatus;
  continuousMonitor: boolean;
  analyzing: boolean;
  previewOpen: boolean;
  onTogglePause: () => void;
  onToggleMonitor: () => void;
  onAnalyzeNow: () => void;
  onTogglePreview: () => void;
  onStop: () => void;
}

export function ScreenShareControlBar({
  shareState,
  shareMode,
  visionStatus,
  continuousMonitor,
  analyzing,
  previewOpen,
  onTogglePause,
  onToggleMonitor,
  onAnalyzeNow,
  onTogglePreview,
  onStop,
}: ScreenShareControlBarProps) {
  const modeLabel =
    shareMode === 'monitor' ? 'Screen' : shareMode === 'window' ? 'Window' : 'Tab';

  const statusDotClass =
    shareState === 'paused' || visionStatus === 'paused'
      ? 'bg-amber-400'
      : visionStatus === 'analyzing' || analyzing
        ? 'bg-sky-400 animate-pulse'
        : visionStatus === 'error'
          ? 'bg-rose-400'
          : 'bg-emerald-400';

  const statusLabel =
    shareState === 'paused' || visionStatus === 'paused'
      ? `Vision Paused · ${modeLabel}`
      : visionStatus === 'analyzing' || analyzing
        ? `Analyzing · ${modeLabel}`
        : `Live Vision · ${modeLabel}`;

  return (
    <div className="rin-fade-enter flex flex-wrap items-center justify-center gap-1.5 rounded-full border border-[var(--rin-border)] bg-[var(--rin-glass-bg)] px-2.5 py-1 text-[11px] backdrop-blur-xl shadow-md">
      <span className="inline-flex items-center gap-1.5 px-1.5 font-medium text-[var(--rin-ink)]">
        <span className={`h-2 w-2 rounded-full ${statusDotClass}`} />
        {statusLabel}
      </span>

      <button
        type="button"
        onClick={onTogglePause}
        title={shareState === 'paused' ? 'Resume vision' : 'Pause vision'}
        className="inline-flex items-center gap-1 rounded-full border border-[var(--rin-border)] px-2 py-0.5 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
      >
        {shareState === 'paused' ? (
          <>
            <Play className="h-3 w-3" /> Resume Vision
          </>
        ) : (
          <>
            <Pause className="h-3 w-3" /> Pause Vision
          </>
        )}
      </button>

      <button
        type="button"
        onClick={onAnalyzeNow}
        disabled={analyzing || shareState === 'paused'}
        className="inline-flex items-center gap-1 rounded-full border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] px-2.5 py-0.5 font-medium text-[var(--rin-ink)] disabled:opacity-40"
      >
        {analyzing ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : (
          <Sparkles className="h-3 w-3 text-[rgb(var(--rin-accent-rgb))]" />
        )}
        Analyze
      </button>

      <button
        type="button"
        onClick={onToggleMonitor}
        title="Toggle continuous screen monitoring"
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors ${
          continuousMonitor
            ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-500 dark:text-emerald-300'
            : 'border-[var(--rin-border)] text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]'
        }`}
      >
        <Eye className="h-3 w-3" />
        {continuousMonitor ? 'Monitor On' : 'Monitor'}
      </button>

      <button
        type="button"
        onClick={onTogglePreview}
        title={previewOpen ? 'Minimize live preview' : 'Show live preview'}
        className="inline-flex items-center justify-center rounded-full border border-[var(--rin-border)] p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
      >
        {previewOpen ? <EyeOff className="h-3 w-3" /> : <Monitor className="h-3 w-3" />}
      </button>

      <button
        type="button"
        onClick={onStop}
        title="Stop screen sharing"
        className="inline-flex items-center gap-1 rounded-full border border-rose-400/40 bg-rose-500/15 px-2 py-0.5 font-medium text-rose-500 hover:bg-rose-500/25 dark:text-rose-200"
      >
        <Square className="h-2.5 w-2.5 fill-current" /> Stop
      </button>
    </div>
  );
}

interface LiveVisionPreviewProps {
  visible: boolean;
  minimized: boolean;
  shareState: 'active' | 'paused';
  shareMode: ScreenShareMode;
  sourceLabel: string;
  visionStatus: VisionStatus;
  frameSizeLabel: string;
  lastVisionSummary: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  onToggleMinimize: () => void;
  onTogglePause: () => void;
  onAnalyzeNow: () => void;
  onStop: () => void;
}

export function LiveVisionPreview({
  visible,
  minimized,
  shareState,
  shareMode,
  sourceLabel,
  visionStatus,
  frameSizeLabel,
  lastVisionSummary,
  videoRef,
  onToggleMinimize,
  onTogglePause,
  onAnalyzeNow,
  onStop,
}: LiveVisionPreviewProps) {
  const [width, setWidth] = useState(296);
  const draggingRef = useRef<{ startX: number; startY: number; startWidth: number } | null>(null);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const dx = draggingRef.current.startX - e.clientX;
      const dy = draggingRef.current.startY - e.clientY;
      const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy * 1.4;
      const maxW = Math.min(540, Math.max(240, window.innerWidth - 32));
      setWidth(Math.max(220, Math.min(maxW, draggingRef.current.startWidth + delta)));
    };
    const onUp = () => {
      draggingRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  if (!visible) return null;

  const isPaused = shareState === 'paused' || visionStatus === 'paused';
  const isAnalyzing = visionStatus === 'analyzing';

  const modeName =
    shareMode === 'monitor'
      ? 'Entire Screen'
      : shareMode === 'window'
        ? 'Application Window'
        : 'Browser Tab';

  const statusText = isPaused
    ? 'Vision Paused'
    : isAnalyzing
      ? 'Analyzing Screen...'
      : visionStatus === 'starting'
        ? 'Starting Stream...'
        : visionStatus === 'error'
          ? 'Vision Error'
          : 'Vision Active';

  const borderGlowClass = isPaused
    ? 'border-amber-400/50 shadow-[0_0_24px_rgba(251,191,36,0.16)]'
    : isAnalyzing
      ? 'border-sky-400/60 shadow-[0_0_28px_rgba(56,189,248,0.22)]'
      : visionStatus === 'error'
        ? 'border-rose-400/55 shadow-[0_0_24px_rgba(251,113,133,0.18)]'
        : 'border-emerald-400/50 shadow-[0_0_24px_rgba(52,211,153,0.16)]';

  const dotClass = isPaused
    ? 'bg-amber-400'
    : isAnalyzing
      ? 'bg-sky-400 animate-pulse'
      : visionStatus === 'error'
        ? 'bg-rose-400'
        : 'bg-emerald-400 animate-pulse';

  return (
    <>
      {/*
        Keep the real live <video> element mounted in the DOM at all times while sharing is active.
        Chromium stalls decoding and yields blank/black frames on detached or display:none video elements.
        When minimized, we move it to a 1x1 opacity-0 container so live vision keeps working uninterrupted.
      */}
      <aside
        aria-label="Live Vision Preview"
        style={minimized ? undefined : { width }}
        className={`rin-glass rin-fade-enter fixed bottom-4 right-4 z-30 overflow-hidden border transition-[border-color,box-shadow,border-radius] duration-300 ${borderGlowClass} ${
          minimized ? 'rounded-full px-3 py-1.5' : 'max-w-[calc(100vw-2rem)] rounded-2xl'
        }`}
      >
        {/* Header / Minimized bar */}
        {minimized ? (
          <div className="flex items-center gap-2 text-[11px]">
            <span className={`h-2 w-2 rounded-full ${dotClass}`} />
            <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--rin-ink)]">
              LIVE VISION
            </span>
            <span className="text-[10px] text-[var(--rin-ink-muted)]">{statusText}</span>
            <button
              type="button"
              onClick={onToggleMinimize}
              title="Expand preview"
              aria-label="Expand preview"
              className="rounded-full p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onStop}
              title="Stop screen sharing"
              aria-label="Stop screen sharing"
              className="rounded-full p-1 text-rose-400 hover:bg-rose-500/20"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 border-b border-[var(--rin-border)] px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  draggingRef.current = {
                    startX: e.clientX,
                    startY: e.clientY,
                    startWidth: width,
                  };
                }}
                title="Drag to resize preview"
                aria-label="Resize live vision preview"
                className="cursor-nwse-resize touch-none rounded p-0.5 text-[var(--rin-ink-subtle)] hover:text-[var(--rin-ink)]"
              >
                <MoveDiagonal2 className="h-3 w-3" />
              </button>
              <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--rin-ink)]">
                LIVE VISION
              </span>
              <span className="truncate text-[10px] text-[var(--rin-ink-subtle)]">
                {isPaused ? 'Paused' : 'Screen Sharing Active'}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={onTogglePause}
                title={isPaused ? 'Resume Vision' : 'Pause Vision'}
                aria-label={isPaused ? 'Resume Vision' : 'Pause Vision'}
                className="rounded-full p-1 text-[var(--rin-ink-muted)] transition-colors hover:bg-white/10 hover:text-[var(--rin-ink)]"
              >
                {isPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
              </button>
              <button
                type="button"
                onClick={onToggleMinimize}
                title="Minimize preview"
                aria-label="Minimize preview"
                className="rounded-full p-1 text-[var(--rin-ink-muted)] transition-colors hover:bg-white/10 hover:text-[var(--rin-ink)]"
              >
                <Minimize2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={onStop}
                title="Stop screen sharing"
                aria-label="Stop screen sharing"
                className="rounded-full p-1 text-rose-400 transition-colors hover:bg-rose-500/20"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Single persistent live <video> decoder viewport (never unmounted or display:none) */}
        <div
          className={
            minimized
              ? 'pointer-events-none fixed bottom-0 right-0 h-px w-px overflow-hidden opacity-0'
              : 'relative aspect-video w-full bg-[#04070D]'
          }
        >
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className={`h-full w-full object-contain transition-opacity duration-300 ${
              isPaused ? 'opacity-40' : 'opacity-100'
            }`}
          />
          {!minimized && isPaused && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 text-amber-200 backdrop-blur-[2px]">
              <Pause className="h-5 w-5" />
              <span className="font-mono text-[10px] uppercase tracking-widest">
                Vision Paused
              </span>
            </div>
          )}
          {!minimized && isAnalyzing && !isPaused && (
            <div className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] text-sky-300 backdrop-blur-md">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Analyzing Screen...
            </div>
          )}
        </div>

        {/* Footer status bar (when expanded) */}
        {!minimized && (
          <div className="flex flex-col gap-1 border-t border-[var(--rin-border)] px-2.5 py-1.5 text-[10px]">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-[var(--rin-ink)]" title={sourceLabel || modeName}>
                {modeName}
                {sourceLabel ? ` · ${sourceLabel}` : ''}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {frameSizeLabel && (
                  <span className="font-mono text-[9px] text-[var(--rin-ink-subtle)]">
                    {frameSizeLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={onAnalyzeNow}
                  disabled={isPaused || isAnalyzing}
                  title="Analyze current screen frame"
                  className="inline-flex items-center gap-0.5 rounded-full border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] px-1.5 py-0.5 text-[9px] font-medium text-[var(--rin-ink)] disabled:opacity-40"
                >
                  <Sparkles className="h-2.5 w-2.5 text-[rgb(var(--rin-accent-rgb))]" />
                  Inspect
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-[var(--rin-ink-subtle)]">
              <span className="truncate">{statusText}</span>
              {lastVisionSummary && (
                <span className="truncate text-[var(--rin-ink-muted)]" title={lastVisionSummary}>
                  {lastVisionSummary}
                </span>
              )}
            </div>
          </div>
        )}
      </aside>
    </>
  );
}

interface ScreenAlertCardProps {
  analysis: ScreenAnalysisResult;
  onDismiss: () => void;
  onAskFix: (prompt: string) => void;
}

export function ScreenAlertCard({ analysis, onDismiss, onAskFix }: ScreenAlertCardProps) {
  const isCritical = analysis.severity === 'critical' || analysis.severity === 'warning';
  return (
    <div className="rin-glass rin-fade-enter fixed left-4 top-16 z-30 w-[calc(100vw-2rem)] max-w-xs space-y-2 rounded-2xl border border-[var(--rin-border)] p-3.5 shadow-2xl">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          {analysis.sensitiveDetected ? (
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          ) : (
            <AlertTriangle
              className={`mt-0.5 h-4 w-4 shrink-0 ${
                isCritical ? 'text-amber-400' : 'text-[rgb(var(--rin-accent-rgb))]'
              }`}
            />
          )}
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-[var(--rin-ink)]">
              {analysis.title}
            </div>
            <div className="truncate text-[10px] text-[var(--rin-ink-subtle)]">
              {analysis.detectedApp}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss screen analysis"
          className="rounded-full p-0.5 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {analysis.sensitiveDetected && (
        <p className="rounded-lg border border-amber-400/35 bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-600 dark:text-amber-200">
          Sensitive information may be visible. Consider pausing sharing or hiding it.
        </p>
      )}

      <p className="text-[11px] leading-relaxed text-[var(--rin-ink-muted)]">
        {analysis.explanation}
      </p>

      {analysis.steps.length > 0 && (
        <ol className="list-decimal space-y-0.5 pl-4 text-[10px] leading-snug text-[var(--rin-ink)]">
          {analysis.steps.slice(0, 4).map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      )}

      {analysis.hasIssue && (
        <button
          type="button"
          onClick={() =>
            onAskFix(
              `Please walk me through fixing "${analysis.title}" that you detected on my shared screen (${analysis.detectedApp}). Ask before any sensitive PC action.`
            )
          }
          className="w-full rounded-lg border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:bg-[rgba(var(--rin-accent-rgb),0.22)]"
        >
          Help me fix this step by step
        </button>
      )}
    </div>
  );
}
