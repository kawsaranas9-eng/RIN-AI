import { useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  Clock,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import {
  formatBytes,
  type OtaProgressState,
  type SignedReleaseManifest,
} from '../shared/ota.ts';

interface UpdateNotificationProps {
  currentVersion: string;
  manifest: SignedReleaseManifest;
  progress: OtaProgressState;
  /** True during active voice sessions, sending messages, or screen sharing so RIN never interrupts. */
  isBusy: boolean;
  onUpdateNow: () => void;
  onRemindLater: () => void;
  onRollback?: () => void;
  onDismissError?: () => void;
}

export function UpdateNotification({
  currentVersion,
  manifest,
  progress,
  isBusy,
  onUpdateNow,
  onRemindLater,
  onRollback,
  onDismissError,
}: UpdateNotificationProps) {
  const [expandedWhileBusy, setExpandedWhileBusy] = useState(false);

  const isWorking =
    progress.phase === 'downloading' ||
    progress.phase === 'verifying' ||
    progress.phase === 'staging' ||
    progress.phase === 'installing' ||
    progress.phase === 'restarting';

  // Never interrupt an active voice session or conversation with a full popup.
  // Show a quiet, non-intrusive top-right trigger until the user finishes or opens it.
  if (isBusy && !expandedWhileBusy && !isWorking && progress.phase !== 'error') {
    return (
      <button
        type="button"
        onClick={() => setExpandedWhileBusy(true)}
        className="rin-glass rin-fade-enter fixed right-4 top-16 z-40 inline-flex items-center gap-2 rounded-full border border-[rgba(var(--rin-accent-rgb),0.55)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] shadow-lg transition-colors hover:bg-[rgba(var(--rin-accent-rgb),0.16)]"
      >
        <ArrowDownToLine className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
        <span>Update v{manifest.version} ready</span>
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-live="polite"
      aria-label="New RIN Update Available"
      className="rin-glass rin-fade-enter fixed right-4 top-16 z-40 w-[min(372px,calc(100vw-2rem))] rounded-2xl border border-[rgba(var(--rin-accent-rgb),0.45)] p-4 shadow-2xl"
      style={{
        boxShadow:
          '0 18px 48px rgba(0,0,0,0.45), 0 0 0 1px rgba(var(--rin-accent-rgb),0.18), 0 0 28px rgba(var(--rin-accent-rgb),0.14)',
      }}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] text-[rgb(var(--rin-accent-rgb))]">
            {manifest.isRollback ? (
              <RotateCcw className="h-4 w-4" />
            ) : (
              <ArrowDownToLine className="h-4 w-4" />
            )}
          </div>
          <div>
            <h3 className="font-display text-sm font-semibold text-[var(--rin-ink)]">
              {manifest.isRollback ? 'Stable Rollback Available' : 'New RIN Update Available'}
            </h3>
            <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-[var(--rin-ink-muted)]">
              <span>v{currentVersion}</span>
              <span className="text-[rgb(var(--rin-accent-rgb))]">→</span>
              <span className="font-semibold text-[var(--rin-ink)]">v{manifest.version}</span>
              <span className="text-[var(--rin-ink-subtle)]">· {formatBytes(manifest.bundleSize)}</span>
            </div>
          </div>
        </div>
        {!isWorking && (
          <button
            type="button"
            onClick={() => {
              setExpandedWhileBusy(false);
              onRemindLater();
            }}
            aria-label="Close update notification"
            className="rounded-lg p-1 text-[var(--rin-ink-subtle)] hover:text-[var(--rin-ink)]"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Description */}
      <p className="mt-3 text-xs leading-relaxed text-[var(--rin-ink-muted)]">
        {manifest.summary}
      </p>

      {/* Release Notes */}
      {!isWorking && progress.phase !== 'error' && (
        <div className="mt-3 max-h-40 space-y-2.5 overflow-y-auto pr-1">
          {manifest.features.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--rin-accent-rgb))]">
                <Sparkles className="h-3 w-3" />
                New Features
              </div>
              <ul className="space-y-0.5 text-[11px] leading-snug text-[var(--rin-ink)]">
                {manifest.features.map((f, idx) => (
                  <li key={idx} className="flex items-start gap-1.5">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[rgb(var(--rin-accent-rgb))]" />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {manifest.fixes.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-teal-400">
                <Wrench className="h-3 w-3" />
                Bug Fixes
              </div>
              <ul className="space-y-0.5 text-[11px] leading-snug text-[var(--rin-ink-muted)]">
                {manifest.fixes.map((fix, idx) => (
                  <li key={idx} className="flex items-start gap-1.5">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-teal-400" />
                    <span>{fix}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Progress State */}
      {isWorking && (
        <div className="mt-3.5 space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-[var(--rin-ink)]">
              {progress.phase === 'restarting' ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-teal-400" />
              ) : (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[rgb(var(--rin-accent-rgb))]" />
              )}
              {progress.message}
            </span>
            <span className="font-mono tabular-nums text-[var(--rin-ink-muted)]">
              {progress.percent}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                width: `${Math.max(4, Math.min(100, progress.percent))}%`,
                background:
                  'linear-gradient(90deg, rgb(var(--rin-accent-rgb)) 0%, #5eead4 100%)',
              }}
            />
          </div>
          {progress.phase === 'downloading' && progress.totalBytes > 0 && (
            <div className="flex justify-between font-mono text-[10px] text-[var(--rin-ink-subtle)]">
              <span>{formatBytes(progress.bytesDownloaded)} / {formatBytes(progress.totalBytes)}</span>
              <span>Key {manifest.keyFingerprint.slice(0, 8)}</span>
            </div>
          )}
        </div>
      )}

      {/* Error Recovery */}
      {progress.phase === 'error' && (
        <div className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
            <div className="space-y-1">
              <div className="font-medium text-rose-100">Update could not be installed</div>
              <p className="text-[11px] leading-snug text-rose-200/90">
                {progress.error || 'Your previous working version remains safe.'}
              </p>
            </div>
          </div>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onUpdateNow}
              className="rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-3 py-1.5 text-[11px] font-semibold text-[#03060C]"
            >
              Retry Update
            </button>
            {onRollback && (
              <button
                type="button"
                onClick={onRollback}
                className="rounded-lg border border-white/20 px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:bg-white/10"
              >
                Restore Previous
              </button>
            )}
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                className="rounded-lg px-2.5 py-1.5 text-[11px] text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}

      {/* Trust metadata + Actions */}
      {!isWorking && progress.phase !== 'error' && (
        <>
          <div className="mt-3 flex items-center gap-1.5 text-[10px] text-[var(--rin-ink-subtle)]">
            <ShieldCheck className="h-3.5 w-3.5 text-teal-400" />
            <span>Signed update · SHA-256 + Ed25519 verified · Your memories stay intact</span>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={onUpdateNow}
              className="flex-1 rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 dark:text-[#03060C]"
            >
              UPDATE NOW
            </button>
            <button
              type="button"
              onClick={() => {
                setExpandedWhileBusy(false);
                onRemindLater();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--rin-border)] px-3 py-2 text-xs font-medium text-[var(--rin-ink-muted)] transition-colors hover:text-[var(--rin-ink)]"
            >
              <Clock className="h-3.5 w-3.5" />
              REMIND ME LATER
            </button>
          </div>
        </>
      )}
    </div>
  );
}
