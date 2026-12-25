import { Activity, Trash2, X } from 'lucide-react';
import type { PerfMetrics } from '../shared/perf.ts';

interface PerformancePanelProps {
  open: boolean;
  metrics: PerfMetrics[];
  onClear: () => void;
  onClose: () => void;
}

function fmtMs(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

function StageRow({ label, ms, total }: { label: string; ms?: number; total: number }) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const pct = total > 0 ? Math.max(2, Math.min(100, (ms / total) * 100)) : 0;
  return (
    <div className="grid grid-cols-[120px_1fr_54px] items-center gap-2 text-[10px]">
      <span className="truncate text-[var(--rin-ink-muted)]">{label}</span>
      <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
        <div
          className="h-full rounded-full bg-[rgb(var(--rin-accent-rgb))]"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-right font-mono tabular-nums text-[var(--rin-ink)]">{fmtMs(ms)}</span>
    </div>
  );
}

export function PerformancePanel({ open, metrics, onClear, onClose }: PerformancePanelProps) {
  if (!open) return null;

  const latest = metrics[0] ?? null;
  const chatSamples = metrics.filter((m) => m.kind === 'chat' && !m.cancelled);
  const screenSamples = metrics.filter((m) => m.kind === 'screen' && !m.cancelled);

  const avg = (items: PerfMetrics[], pick: (m: PerfMetrics) => number | undefined) => {
    const vals = items.map(pick).filter((v): v is number => typeof v === 'number' && v > 0);
    if (!vals.length) return undefined;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  };

  return (
    <aside
      aria-label="Developer performance diagnostics"
      className="rin-glass rin-fade-enter fixed left-4 top-16 z-40 flex max-h-[calc(100dvh-5.5rem)] w-[calc(100vw-2rem)] max-w-md flex-col overflow-hidden rounded-2xl border border-[var(--rin-border)] shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-[var(--rin-border)] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Activity className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--rin-ink)]">
            Developer Diagnostics
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onClear}
            title="Clear metrics"
            aria-label="Clear performance metrics"
            className="rounded-full p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close diagnostics"
            className="rounded-full p-1 text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
        {/* Summary Averages */}
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-xl border border-[var(--rin-border)] bg-black/15 p-2.5">
            <div className="text-[9px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
              Avg Chat First Token
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-[var(--rin-ink)]">
              {fmtMs(avg(chatSamples, (m) => m.firstTokenMs))}
            </div>
            <div className="text-[9px] text-[var(--rin-ink-subtle)]">
              Total avg: {fmtMs(avg(chatSamples, (m) => m.totalMs))} ({chatSamples.length})
            </div>
          </div>
          <div className="rounded-xl border border-[var(--rin-border)] bg-black/15 p-2.5">
            <div className="text-[9px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
              Avg Screen Vision
            </div>
            <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-[var(--rin-ink)]">
              {fmtMs(avg(screenSamples, (m) => m.totalMs))}
            </div>
            <div className="text-[9px] text-[var(--rin-ink-subtle)]">
              TTFT avg: {fmtMs(avg(screenSamples, (m) => m.firstTokenMs))} ({screenSamples.length})
            </div>
          </div>
        </div>

        {/* Latest Request Breakdown */}
        {latest ? (
          <div className="space-y-2 rounded-xl border border-[var(--rin-border)] bg-black/15 p-3">
            <div className="flex items-center justify-between gap-2 text-[10px]">
              <span className="font-semibold text-[var(--rin-ink)]">
                Latest · {latest.kind.toUpperCase()} ({latest.route})
              </span>
              <span className="font-mono text-[var(--rin-ink-subtle)]">{latest.modelLabel}</span>
            </div>
            {latest.promptPreview && (
              <p className="truncate text-[10px] text-[var(--rin-ink-subtle)]">
                &ldquo;{latest.promptPreview}&rdquo;
              </p>
            )}
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[9px] text-[var(--rin-ink-muted)]">
              <span>total={fmtMs(latest.totalMs)}</span>
              {latest.streaming && <span>stream=on</span>}
              {latest.frameReused && <span>frame=reused</span>}
              {latest.fallbackUsed && <span className="text-amber-400">fallback=yes</span>}
              {latest.imageBytes ? (
                <span>
                  img={Math.round(latest.imageBytes / 1024)}KB
                  {latest.imageWidth ? ` (${latest.imageWidth}×${latest.imageHeight})` : ''}
                </span>
              ) : null}
            </div>
            <div className="space-y-1.5 pt-1">
              <StageRow label="Screen capture" ms={latest.screenCaptureMs} total={latest.totalMs} />
              <StageRow label="Frame extract" ms={latest.frameExtractMs} total={latest.totalMs} />
              <StageRow label="Preprocess" ms={latest.preprocessMs} total={latest.totalMs} />
              <StageRow label="STT" ms={latest.sttMs} total={latest.totalMs} />
              <StageRow label="Intent routing" ms={latest.intentMs} total={latest.totalMs} />
              <StageRow label="Memory retrieval" ms={latest.memoryMs} total={latest.totalMs} />
              <StageRow label="Upload / queue" ms={latest.uploadMs} total={latest.totalMs} />
              <StageRow label="Vision model" ms={latest.visionModelMs} total={latest.totalMs} />
              <StageRow label="First text token" ms={latest.firstTokenMs} total={latest.totalMs} />
              <StageRow label="Response gen" ms={latest.responseGenMs} total={latest.totalMs} />
              <StageRow label="TTS startup" ms={latest.ttsStartMs} total={latest.totalMs} />
              <StageRow label="First audio play" ms={latest.firstAudioMs} total={latest.totalMs} />
            </div>
            {latest.error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-300">
                {latest.error}
              </div>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-[var(--rin-border)] bg-black/10 p-4 text-center text-[11px] text-[var(--rin-ink-subtle)]">
            Send a message or analyze a shared screen to inspect real stage-by-stage timings.
          </div>
        )}

        {/* Recent History Table */}
        {metrics.length > 1 && (
          <div className="space-y-1">
            <div className="text-[9px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
              Recent turns
            </div>
            <div className="divide-y divide-[var(--rin-border)] rounded-xl border border-[var(--rin-border)] bg-black/10">
              {metrics.slice(0, 12).map((m) => (
                <div
                  key={m.id}
                  className="grid grid-cols-[54px_1fr_54px_54px] items-center gap-1.5 px-2.5 py-1.5 font-mono text-[10px]"
                >
                  <span className="uppercase text-[var(--rin-ink-subtle)]">{m.kind}</span>
                  <span className="truncate text-[var(--rin-ink-muted)]">
                    {m.route}
                    {m.frameReused ? ' · cached' : ''}
                    {m.cancelled ? ' · abort' : ''}
                  </span>
                  <span className="text-right tabular-nums text-[var(--rin-ink-muted)]">
                    {fmtMs(m.firstTokenMs)}
                  </span>
                  <span className="text-right tabular-nums text-[var(--rin-ink)]">
                    {fmtMs(m.totalMs)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="border-t border-[var(--rin-border)] px-3.5 py-2 text-[9px] text-[var(--rin-ink-subtle)]">
        Hidden from normal conversations · Toggle anytime with Ctrl+Shift+D
      </div>
    </aside>
  );
}
