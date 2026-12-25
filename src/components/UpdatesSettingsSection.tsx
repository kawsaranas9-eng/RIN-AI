import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  Download,
  History,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import {
  checkForUpdates,
  downloadVerifyAndInstallUpdate,
  getInstalledAppVersion,
  getPreviousStableClientVersion,
  rollbackClientToPreviousVersion,
} from '../lib/otaClient.ts';
import { usePWAInstall } from '../hooks/usePWAInstall.ts';
import {
  formatBytes,
  type OtaProgressState,
  type ReleaseSummary,
  type UpdateCheckResponse,
  type UpdateEventRecord,
  type UpdatePreferences,
} from '../shared/ota.ts';

interface DataSnapshot {
  version: string;
  conversations: number;
  memories: number;
  voiceName: string;
  themeLabel: string;
  capturedAt: string;
}

const SNAPSHOT_STORAGE_KEY = 'rin_ota_test_snapshot';

interface UpdatesSettingsSectionProps {
  updateCheck: UpdateCheckResponse | null;
  progress: OtaProgressState;
  profileVoice?: string;
  themeLabel?: string;
  onCheckNow: () => Promise<UpdateCheckResponse | null>;
  onCheckBetaTest?: () => Promise<UpdateCheckResponse | null>;
  onUpdateNow: () => void;
  onRollbackComplete?: () => void;
}

export function UpdatesSettingsSection({
  updateCheck,
  progress,
  profileVoice = 'Kore',
  themeLabel = 'default',
  onCheckNow,
  onCheckBetaTest,
  onUpdateNow,
  onRollbackComplete,
}: UpdatesSettingsSectionProps) {
  const currentVersion = getInstalledAppVersion();
  const prevClientVersion = getPreviousStableClientVersion();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  const [showIOSGuide, setShowIOSGuide] = useState(false);
  const [releases, setReleases] = useState<ReleaseSummary[]>([]);
  const [events, setEvents] = useState<UpdateEventRecord[]>([]);
  const [prefs, setPrefs] = useState<UpdatePreferences | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [canExportLocalKeys, setCanExportLocalKeys] = useState(false);
  const [exportingKind, setExportingKind] = useState<'private' | 'public' | null>(null);
  const [betaTesting, setBetaTesting] = useState<string | null>(null);
  const [betaResult, setBetaResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [snapshot, setSnapshot] = useState<DataSnapshot | null>(() => {
    try {
      const raw = localStorage.getItem(SNAPSHOT_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as DataSnapshot) : null;
    } catch {
      return null;
    }
  });
  const [liveCounts, setLiveCounts] = useState<{ conversations: number; memories: number } | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [checking, setChecking] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await authFetch('/api/updates/history');
      if (!res.ok) return;
      const data = await res.json();
      setReleases(Array.isArray(data.releases) ? data.releases : []);
      setEvents(Array.isArray(data.events) ? data.events : []);
      setPrefs(data.preferences || null);
      setIsAdmin(Boolean(data.isAdmin));
      setCanExportLocalKeys(Boolean(data.canExportLocalKeys));
    } catch {
      // keep existing
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory, updateCheck?.checkedAt]);

  const handleManualCheck = async () => {
    setChecking(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const result = await onCheckNow();
      await loadHistory();
      if (!result) {
        setErrorMsg('Could not reach the update server right now.');
      } else if (result.updateAvailable) {
        setStatusMsg(`Update v${result.latestVersion} is ready to install.`);
      } else {
        setStatusMsg(`RIN v${currentVersion} is up to date.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Update check failed.');
    } finally {
      setChecking(false);
    }
  };

  const handleToggleAutoCheck = async (next: boolean) => {
    setSavingAuto(true);
    setErrorMsg(null);
    try {
      const res = await authFetch('/api/updates/preferences', {
        method: 'POST',
        body: JSON.stringify({ autoUpdateCheck: next }),
      });
      if (!res.ok) throw new Error('Could not save auto-update setting.');
      const data = await res.json();
      setPrefs(data.preferences);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update preference.');
    } finally {
      setSavingAuto(false);
    }
  };

  const handleGlobalRollback = async (targetVersion: string) => {
    setRollingBack(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await authFetch('/api/updates/rollback', {
        method: 'POST',
        body: JSON.stringify({ targetVersion }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Rollback failed.');
      setStatusMsg(`Active stable release rolled back to v${targetVersion}.`);
      await loadHistory();
      await onCheckNow();
      onRollbackComplete?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Rollback failed.');
    } finally {
      setRollingBack(false);
    }
  };

  const handleExportLocalKey = async (kind: 'private' | 'public') => {
    setExportingKind(kind);
    setErrorMsg(null);
    setStatusMsg(null);
    const filename = kind === 'private' ? 'ota-private.pem' : 'ota-public.pem';
    try {
      const res = await authFetch(`/api/updates/admin/export-key/${kind}`, {
        method: 'GET',
        cache: 'no-store',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Failed to download ${filename}.`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatusMsg(`Downloaded ${filename} to your device. Never share or commit private keys.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Could not download ${filename}.`);
    } finally {
      setExportingKind(null);
    }
  };

  const captureLiveCounts = useCallback(async (): Promise<{ conversations: number; memories: number } | null> => {
    try {
      const [convRes, memRes] = await Promise.all([
        authFetch('/api/conversations'),
        authFetch('/api/memories'),
      ]);
      if (!convRes.ok || !memRes.ok) return null;
      const convJson = await convRes.json();
      const memJson = await memRes.json();
      const counts = {
        conversations: Array.isArray(convJson.conversations) ? convJson.conversations.length : (Array.isArray(convJson) ? convJson.length : 0),
        memories: Array.isArray(memJson.memories) ? memJson.memories.length : (Array.isArray(memJson) ? memJson.length : 0),
      };
      setLiveCounts(counts);
      return counts;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (isAdmin && snapshot) {
      void captureLiveCounts();
    }
  }, [isAdmin, snapshot, captureLiveCounts]);

  const handleCheckBetaUpdate = async () => {
    setBetaTesting('check');
    setBetaResult(null);
    setErrorMsg(null);
    try {
      const counts = await captureLiveCounts();
      if (counts) {
        const snap: DataSnapshot = {
          version: currentVersion,
          conversations: counts.conversations,
          memories: counts.memories,
          voiceName: profileVoice,
          themeLabel,
          capturedAt: new Date().toISOString(),
        };
        try {
          localStorage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(snap));
        } catch {
          // ignore storage errors
        }
        setSnapshot(snap);
      }
      const res = onCheckBetaTest
        ? await onCheckBetaTest()
        : await checkForUpdates({ manual: true, authenticated: true, channel: 'beta' });
      await loadHistory();
      if (!res || !res.manifest) {
        setBetaResult({ ok: false, text: 'No isolated beta test release is available right now.' });
      } else if (res.updateAvailable) {
        setBetaResult({
          ok: true,
          text: `Detected beta test release v${res.latestVersion}. Use the update notification or UPDATE NOW button to test installation.`,
        });
      } else {
        setBetaResult({
          ok: true,
          text: `Already on v${currentVersion} (beta target v${res.latestVersion}). Use Restore v1.0.0 to verify rollback.`,
        });
      }
    } catch (err) {
      setBetaResult({ ok: false, text: err instanceof Error ? err.message : 'Beta check failed.' });
    } finally {
      setBetaTesting(null);
    }
  };

  const handleRunFailureTest = async (mode: 'bundle-sha256' | 'bad-signature') => {
    setBetaTesting(mode);
    setBetaResult(null);
    setErrorMsg(null);
    try {
      const res = await checkForUpdates({ manual: true, authenticated: true, channel: 'beta' });
      if (!res?.manifest) {
        setBetaResult({ ok: false, text: 'Beta test release manifest not found.' });
        return;
      }
      const outcome = await downloadVerifyAndInstallUpdate(
        res.manifest,
        () => {},
        { simulateCorruption: mode }
      );
      await loadHistory();
      if (!outcome.ok) {
        setBetaResult({
          ok: true,
          text: `PASS: ${mode === 'bundle-sha256' ? 'Corrupted package' : 'Tampered signature'} was rejected safely (${outcome.error}). Installed v${getInstalledAppVersion()} stayed intact.`,
        });
      } else {
        setBetaResult({ ok: false, text: 'FAIL: Verification unexpectedly accepted tampered test input.' });
      }
    } catch (err) {
      setBetaResult({ ok: false, text: err instanceof Error ? err.message : 'Failure recovery test errored.' });
    } finally {
      setBetaTesting(null);
    }
  };

  const latestRelease =
    releases.find((r) => r.isActive) ||
    releases[0] ||
    (updateCheck?.manifest
      ? {
          id: updateCheck.manifest.id || 0,
          version: updateCheck.manifest.version,
          channel: updateCheck.manifest.channel,
          summary: updateCheck.manifest.summary,
          features: updateCheck.manifest.features,
          fixes: updateCheck.manifest.fixes,
          minSupportedVersion: updateCheck.manifest.minSupportedVersion,
          isCritical: updateCheck.manifest.isCritical,
          isRollback: updateCheck.manifest.isRollback,
          status: updateCheck.manifest.status,
          isActive: updateCheck.manifest.isActive,
          bundleSize: updateCheck.manifest.bundleSize,
          bundleSha256: updateCheck.manifest.bundleSha256,
          keyFingerprint: updateCheck.manifest.keyFingerprint,
          publishedBy: updateCheck.manifest.publishedBy || null,
          publishedAt: updateCheck.manifest.releasedAt,
        }
      : null);

  const lastChecked = updateCheck?.checkedAt || prefs?.lastUpdateCheckAt || null;
  const isInstalling =
    progress.phase === 'downloading' ||
    progress.phase === 'verifying' ||
    progress.phase === 'staging' ||
    progress.phase === 'installing' ||
    progress.phase === 'restarting';

  return (
    <section className="rounded-xl border border-[var(--rin-border)] bg-black/[0.03] p-5 space-y-4 dark:bg-[#10161F]/80">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <ArrowDownToLine className="h-4 w-4 text-[rgb(var(--rin-accent-rgb))]" />
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
              Software updates
            </h2>
            <p className="text-[11px] text-[var(--rin-ink-subtle)]">
              Signed Over-The-Air web &amp; PWA updates preserve all memories, chats, and settings.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={checking || isInstalling}
          onClick={() => void handleManualCheck()}
          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-xs font-medium text-[var(--rin-ink)] transition-colors hover:border-[rgba(var(--rin-accent-rgb),0.55)] disabled:opacity-50"
        >
          {checking ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          Check for updates
        </button>
      </div>

      {/* Version summary grid */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg border border-[var(--rin-border)] bg-black/10 p-3 dark:bg-[#090D12]/70">
          <div className="text-[10px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
            Current version
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-[var(--rin-ink)]">
            v{currentVersion}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--rin-border)] bg-black/10 p-3 dark:bg-[#090D12]/70">
          <div className="text-[10px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
            Latest available
          </div>
          <div className="mt-1 flex items-center gap-1.5 font-mono text-sm font-semibold text-[var(--rin-ink)]">
            <span>v{updateCheck?.latestVersion || latestRelease?.version || currentVersion}</span>
            {updateCheck?.updateAvailable && (
              <span className="h-2 w-2 rounded-full bg-[rgb(var(--rin-accent-rgb))]" />
            )}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--rin-border)] bg-black/10 p-3 dark:bg-[#090D12]/70">
          <div className="text-[10px] uppercase tracking-wider text-[var(--rin-ink-subtle)]">
            Last checked
          </div>
          <div className="mt-1 text-xs font-medium text-[var(--rin-ink-muted)]">
            {lastChecked
              ? new Date(lastChecked).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : 'Not checked yet'}
          </div>
        </div>
      </div>

      {/* Status / Error Feedback */}
      {statusMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-teal-500/30 bg-teal-500/10 px-3 py-2 text-xs text-teal-600 dark:text-teal-200">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{statusMsg}</span>
        </div>
      )}
      {errorMsg && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-200">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Action bar when update is available */}
      {updateCheck?.updateAvailable && updateCheck.manifest && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.1)] px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[var(--rin-ink)]">
              RIN v{updateCheck.latestVersion} is ready ({formatBytes(updateCheck.manifest.bundleSize)})
            </div>
            <div className="mt-0.5 truncate text-[11px] text-[var(--rin-ink-muted)]">
              {updateCheck.manifest.summary}
            </div>
          </div>
          <button
            type="button"
            disabled={isInstalling}
            onClick={onUpdateNow}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:text-[#03060C]"
          >
            {isInstalling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {isInstalling ? `${progress.percent}%` : 'UPDATE NOW'}
          </button>
        </div>
      )}

      {/* Auto-check toggle */}
      <label className="flex items-center justify-between gap-4 pt-1 cursor-pointer">
        <div>
          <div className="text-sm text-[var(--rin-ink)]">Automatic update checking</div>
          <div className="text-xs text-[var(--rin-ink-subtle)]">
            Checks for signed new versions on startup and every 15 minutes while idle.
          </div>
        </div>
        <input
          type="checkbox"
          disabled={savingAuto}
          checked={prefs?.autoUpdateCheck !== false}
          onChange={(e) => void handleToggleAutoCheck(e.target.checked)}
          className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
        />
      </label>

      {/* Installable PWA app prompt (mandatory in-app install UI) */}
      {!isInstalled && (isInstallable || isIOS) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--rin-border)] px-3.5 py-2.5">
          <div>
            <div className="text-xs font-semibold text-[var(--rin-ink)]">Install RIN as an app</div>
            <div className="text-[11px] text-[var(--rin-ink-subtle)]">
              Launch RIN in a standalone window with offline shell caching and instant OTA updates.
            </div>
          </div>
          {isInstallable ? (
            <button
              type="button"
              onClick={() => void install()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[rgba(var(--rin-accent-rgb),0.55)] bg-[rgba(var(--rin-accent-rgb),0.12)] px-3 py-1.5 text-xs font-medium text-[var(--rin-ink)] hover:bg-[rgba(var(--rin-accent-rgb),0.2)]"
            >
              <Download className="h-3.5 w-3.5" />
              Install App
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setShowIOSGuide((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-xs font-medium text-[var(--rin-ink)]"
            >
              Install on iOS
            </button>
          )}
        </div>
      )}

      {showIOSGuide && (
        <div className="rounded-lg border border-[var(--rin-border)] bg-black/10 px-3.5 py-2.5 text-xs text-[var(--rin-ink-muted)] dark:bg-[#090D12]">
          Tap <strong className="text-[var(--rin-ink)]">Share</strong> in Safari, then choose{' '}
          <strong className="text-[var(--rin-ink)]">Add to Home Screen</strong> to install RIN.
        </div>
      )}

      {/* Release Notes */}
      {latestRelease && (
        <div className="border-t border-[var(--rin-border)] pt-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--rin-ink)]">
              Release notes — v{latestRelease.version}
            </span>
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-teal-500 dark:text-teal-300">
              <ShieldCheck className="h-3 w-3" />
              Key {latestRelease.keyFingerprint.slice(0, 8)}
            </span>
          </div>
          <p className="text-xs text-[var(--rin-ink-muted)]">{latestRelease.summary}</p>
          {latestRelease.features.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--rin-accent-rgb))]">
                <Sparkles className="h-3 w-3" /> Features
              </div>
              <ul className="space-y-0.5 text-xs text-[var(--rin-ink)]">
                {latestRelease.features.map((item, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[rgb(var(--rin-accent-rgb))]" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {latestRelease.fixes.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-teal-400">
                <Wrench className="h-3 w-3" /> Fixes
              </div>
              <ul className="space-y-0.5 text-xs text-[var(--rin-ink-muted)]">
                {latestRelease.fixes.map((item, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-teal-400" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Rollback controls */}
      {(prevClientVersion || (isAdmin && updateCheck?.previousStable)) && (
        <div className="border-t border-[var(--rin-border)] pt-3.5 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-[var(--rin-ink-muted)]">
            Previous stable version preserved for safe recovery.
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {prevClientVersion && prevClientVersion !== currentVersion && (
              <button
                type="button"
                onClick={() => void rollbackClientToPreviousVersion()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:border-amber-400/50"
              >
                <RotateCcw className="h-3 w-3" />
                Restore v{prevClientVersion}
              </button>
            )}
            {isAdmin && updateCheck?.previousStable && (
              <button
                type="button"
                disabled={rollingBack}
                onClick={() => void handleGlobalRollback(updateCheck.previousStable!.version)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
              >
                {rollingBack ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
                Roll back server to v{updateCheck.previousStable.version}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Admin-only local keypair transfer (auto-hides once configured in Secrets) */}
      {isAdmin && canExportLocalKeys && (
        <div className="border-t border-[var(--rin-border)] pt-3.5 space-y-2.5">
          <div className="flex items-start gap-2">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[rgb(var(--rin-accent-rgb))]" />
            <div>
              <div className="text-xs font-semibold text-[var(--rin-ink)]">
                Admin key transfer (existing Ed25519 pair)
              </div>
              <div className="text-[11px] text-[var(--rin-ink-subtle)]">
                Download your existing local key files separately to copy them into Secrets. This option automatically locks once Secrets are configured.
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={exportingKind !== null}
              onClick={() => void handleExportLocalKey('private')}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-200"
            >
              {exportingKind === 'private' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Download ota-private.pem
            </button>
            <button
              type="button"
              disabled={exportingKind !== null}
              onClick={() => void handleExportLocalKey('public')}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:border-[rgba(var(--rin-accent-rgb),0.55)] disabled:opacity-50"
            >
              {exportingKind === 'public' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Download ota-public.pem
            </button>
          </div>
        </div>
      )}

      {/* Admin-only isolated beta OTA installation & recovery test (production v1.0.0 untouched) */}
      {isAdmin && (
        <div className="border-t border-[var(--rin-border)] pt-3.5 space-y-2.5">
          <div>
            <div className="text-xs font-semibold text-[var(--rin-ink)]">
              Isolated test update (beta channel)
            </div>
            <div className="text-[11px] text-[var(--rin-ink-subtle)]">
              Tests real PWA OTA download, SHA-256 + Ed25519 verification, Service Worker reload, corruption rejection, and rollback without modifying production v1.0.0.
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={betaTesting !== null || isInstalling}
              onClick={() => void handleCheckBetaUpdate()}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[rgba(var(--rin-accent-rgb),0.55)] bg-[rgba(var(--rin-accent-rgb),0.12)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:bg-[rgba(var(--rin-accent-rgb),0.2)] disabled:opacity-50"
            >
              {betaTesting === 'check' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowDownToLine className="h-3.5 w-3.5" />}
              Check Beta Test Release
            </button>
            <button
              type="button"
              disabled={betaTesting !== null || isInstalling}
              onClick={() => void handleRunFailureTest('bundle-sha256')}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:border-amber-400/50 disabled:opacity-50"
            >
              {betaTesting === 'bundle-sha256' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              Test Corrupt Bundle
            </button>
            <button
              type="button"
              disabled={betaTesting !== null || isInstalling}
              onClick={() => void handleRunFailureTest('bad-signature')}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px] font-medium text-[var(--rin-ink)] hover:border-amber-400/50 disabled:opacity-50"
            >
              {betaTesting === 'bad-signature' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
              Test Bad Signature
            </button>
          </div>

          {betaResult && (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] ${
                betaResult.ok
                  ? 'border-teal-500/30 bg-teal-500/10 text-teal-700 dark:text-teal-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-200'
              }`}
            >
              {betaResult.text}
            </div>
          )}

          {snapshot && liveCounts && (
            <div className="rounded-lg border border-[var(--rin-border)] bg-black/10 px-3 py-2 text-[11px] text-[var(--rin-ink-muted)] dark:bg-[#090D12]/70 space-y-1">
              <div className="font-semibold text-[var(--rin-ink)]">
                Data preservation check (captured at v{snapshot.version} → now v{currentVersion})
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px]">
                <span className={liveCounts.conversations >= snapshot.conversations ? 'text-teal-500 dark:text-teal-300' : 'text-rose-400'}>
                  Conversations: {snapshot.conversations} → {liveCounts.conversations}
                </span>
                <span className={liveCounts.memories >= snapshot.memories ? 'text-teal-500 dark:text-teal-300' : 'text-rose-400'}>
                  Memories: {snapshot.memories} → {liveCounts.memories}
                </span>
                <span className={profileVoice === snapshot.voiceName ? 'text-teal-500 dark:text-teal-300' : 'text-amber-400'}>
                  Voice: {snapshot.voiceName} → {profileVoice}
                </span>
                <span className={themeLabel === snapshot.themeLabel ? 'text-teal-500 dark:text-teal-300' : 'text-amber-400'}>
                  Theme: {snapshot.themeLabel} → {themeLabel}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Update History */}
      <div className="border-t border-[var(--rin-border)] pt-3.5 space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--rin-ink)]">
          <History className="h-3.5 w-3.5 text-[var(--rin-ink-muted)]" />
          Update history
        </div>

        {loadingHistory ? (
          <div className="text-xs text-[var(--rin-ink-subtle)]">Loading history…</div>
        ) : events.length === 0 && releases.length === 0 ? (
          <div className="text-xs text-[var(--rin-ink-subtle)]">No update events recorded yet.</div>
        ) : (
          <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
            {events.slice(0, 12).map((ev) => (
              <div
                key={ev.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px]"
              >
                <div className="min-w-0">
                  <span className="font-mono text-[var(--rin-ink)]">
                    v{ev.fromVersion} → v{ev.toVersion}
                  </span>
                  <span
                    className={`ml-2 capitalize ${
                      ev.status === 'error' ? 'text-rose-400' : 'text-teal-400'
                    }`}
                  >
                    {ev.eventType.replace(/_/g, ' ')}
                  </span>
                  {ev.details && (
                    <span className="ml-2 text-[var(--rin-ink-subtle)]">{ev.details}</span>
                  )}
                </div>
                <span className="shrink-0 font-mono text-[10px] text-[var(--rin-ink-subtle)]">
                  {new Date(ev.createdAt).toLocaleDateString()}
                </span>
              </div>
            ))}
            {events.length === 0 &&
              releases.slice(0, 6).map((rel) => (
                <div
                  key={rel.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-[11px]"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-mono font-semibold text-[var(--rin-ink)]">
                      v{rel.version}
                    </span>
                    <span className="ml-2 text-[var(--rin-ink-muted)]">{rel.summary}</span>
                  </div>
                  <span className="shrink-0 text-[10px] capitalize text-[var(--rin-ink-subtle)]">
                    {rel.isActive ? 'active' : rel.status.replace('_', ' ')}
                  </span>
                </div>
              ))}
          </div>
        )}
      </div>
    </section>
  );
}
