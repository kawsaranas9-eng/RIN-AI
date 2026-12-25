import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface FloatingDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  wide?: boolean;
  onClose: () => void;
  headerExtra?: ReactNode;
  children: ReactNode;
}

export function FloatingDrawer({
  open,
  title,
  subtitle,
  wide = false,
  onClose,
  headerExtra,
  children,
}: FloatingDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="rin-fade-enter fixed inset-0 bg-[#020408]/60 backdrop-blur-[3px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`rin-glass rin-drawer-enter relative z-10 flex h-full w-full flex-col border-l border-[var(--rin-border)] shadow-2xl ${
          wide ? 'sm:max-w-3xl' : 'sm:max-w-xl'
        }`}
      >
        <div className="flex items-center justify-between gap-4 border-b border-[var(--rin-border)] px-5 py-4 shrink-0">
          <div className="min-w-0">
            <h2 className="font-display text-base font-semibold tracking-wide text-[var(--rin-ink)] truncate">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs text-[var(--rin-ink-muted)]">{subtitle}</p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {headerExtra}
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${title}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-[var(--rin-border)] text-[var(--rin-ink-muted)] transition-colors hover:border-[rgba(var(--rin-accent-rgb),0.5)] hover:text-[var(--rin-ink)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>
  );
}
