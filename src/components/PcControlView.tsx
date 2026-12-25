import { useEffect, useState } from 'react';
import {
  Download,
  Monitor,
  ShieldCheck,
  Trash2,
  Copy,
  Check,
  RefreshCw,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { PcActionItem, PcActionType, PcDeviceItem } from '../shared/types.ts';

const ACTION_TYPES: Array<{ value: PcActionType; label: string }> = [
  { value: 'system_monitor', label: 'Monitor system specs' },
  { value: 'open_app', label: 'Open application' },
  { value: 'open_folder', label: 'Open folder' },
  { value: 'search_files', label: 'Search files' },
  { value: 'read_document', label: 'Read document' },
  { value: 'troubleshoot', label: 'Run diagnostics' },
  { value: 'close_app', label: 'Close application' },
  { value: 'window_control', label: 'Control window' },
  { value: 'manage_file', label: 'Manage file' },
  { value: 'system_command', label: 'System command' },
  { value: 'install_software', label: 'Install software' },
];

export function PcControlView() {
  const [devices, setDevices] = useState<PcDeviceItem[]>([]);
  const [actions, setActions] = useState<PcActionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [deviceName, setDeviceName] = useState('');
  const [platform, setPlatform] = useState('Windows');
  const [pairing, setPairing] = useState(false);
  const [newToken, setNewToken] = useState<{ deviceName: string; token: string } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const [actionType, setActionType] = useState<PcActionType>('open_app');
  const [target, setTarget] = useState('');
  const [summary, setSummary] = useState('');
  const [queuing, setQueuing] = useState(false);

  const loadData = async () => {
    setError(null);
    try {
      const [dRes, aRes] = await Promise.all([
        authFetch('/api/pc/devices'),
        authFetch('/api/pc/actions'),
      ]);
      const dData = await dRes.json();
      const aData = await aRes.json();
      if (!dRes.ok) throw new Error(dData.error || 'Failed to load devices.');
      if (!aRes.ok) throw new Error(aData.error || 'Failed to load actions.');
      setDevices(dData.devices || []);
      setActions(aData.actions || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load PC Control.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
    const timer = window.setInterval(() => {
      void loadData();
    }, 10000);
    return () => window.clearInterval(timer);
  }, []);

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deviceName.trim()) return;
    setPairing(true);
    setError(null);
    try {
      const res = await authFetch('/api/pc/devices/pair', {
        method: 'POST',
        body: JSON.stringify({ deviceName: deviceName.trim(), platform }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to pair device.');
      setDevices((prev) => [data.device, ...prev]);
      setNewToken({ deviceName: data.device.deviceName, token: data.agentToken });
      setDeviceName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing failed.');
    } finally {
      setPairing(false);
    }
  };

  const handleDeleteDevice = async (id: number) => {
    try {
      await authFetch(`/api/pc/devices/${id}`, { method: 'DELETE' });
      setDevices((prev) => prev.filter((d) => d.id !== id));
    } catch {
      setError('Failed to disconnect device.');
    }
  };

  const handleQueueAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target.trim()) return;
    setQueuing(true);
    setError(null);
    try {
      const res = await authFetch('/api/pc/actions', {
        method: 'POST',
        body: JSON.stringify({
          actionType,
          target: target.trim(),
          summary: summary.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to queue action.');
      setActions((prev) => [data.action, ...prev]);
      setTarget('');
      setSummary('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not queue action.');
    } finally {
      setQueuing(false);
    }
  };

  const handleDecision = async (id: number, decision: 'approve' | 'reject') => {
    try {
      const res = await authFetch(`/api/pc/actions/${id}/${decision}`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Action update failed.');
      setActions((prev) => prev.map((a) => (a.id === id ? data.action : a)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update action.');
    }
  };

  const copyCommand = async (token: string) => {
    await navigator.clipboard.writeText(`RIN_AGENT_TOKEN="${token}" python rin_agent.py`);
    setCopiedToken(true);
    setTimeout(() => setCopiedToken(false), 2000);
  };

  const onlineDevice = devices.find((d) => d.status === 'online');

  return (
    <div className="mx-auto max-w-5xl px-5 py-7 sm:px-8 space-y-8">
      {/* Header Banner */}
      <div className="relative overflow-hidden rounded-xl border border-[#232E3D] bg-[#10161F]">
        <img
          src="/src/assets/images/rin_desktop_agent_1798086847117.jpg"
          alt="Authorized desktop hardware bridge"
          referrerPolicy="no-referrer"
          className="h-44 w-full object-cover opacity-55"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-[#090D12] via-[#090D12]/70 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 flex flex-col gap-3 p-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="font-display text-2xl font-semibold text-[#F3F7FC]">
              PC control center
            </h1>
            <p className="mt-1 max-w-xl text-sm text-[#C6D4E5]">
              Connect your authorized desktop agent to monitor system health and run explicitly approved tasks.
            </p>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <a
              href="/api/pc/agent-script"
              download="rin_agent.py"
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#5B9BD5] px-4 py-2 text-xs font-medium text-[#090D12] transition-colors hover:bg-[#73AEE4] whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Download agent
            </a>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-[#324257] bg-[#090D12]/80 px-3.5 py-2 text-xs font-medium text-[#E6ECF4] hover:bg-[#1C2635] whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* One-time pairing command modal/banner */}
      {newToken && (
        <div className="rounded-xl border border-[#5B9BD5]/40 bg-[#5B9BD5]/10 p-5 space-y-3">
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-sm font-semibold text-[#F3F7FC]">
              Device token created for {newToken.deviceName}
            </h2>
            <button
              type="button"
              onClick={() => setNewToken(null)}
              className="text-xs text-[#93A4BA] hover:text-[#F3F7FC]"
            >
              Dismiss
            </button>
          </div>
          <p className="text-xs text-[#C6D4E5]">
            Save this token now — it is shown once and stored hashed on the server. Install Python dependencies with <code className="font-mono">pip install requests psutil</code>, download <code className="font-mono">rin_agent.py</code>, and run:
          </p>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-[#232E3D] bg-[#090D12] px-3.5 py-2.5">
            <code className="truncate font-mono text-xs text-[#E6ECF4]">
              RIN_AGENT_TOKEN="{newToken.token}" python rin_agent.py
            </code>
            <button
              type="button"
              onClick={() => void copyCommand(newToken.token)}
              className="inline-flex items-center gap-1 rounded-md bg-[#1C2635] px-2.5 py-1 text-xs text-[#E6ECF4] hover:bg-[#263447] shrink-0"
            >
              {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedToken ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}

      {/* Live System Specs */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-lg font-semibold text-[#F3F7FC]">
            Live system telemetry
          </h2>
          <span className="text-xs text-[#93A4BA]">
            {onlineDevice ? `${onlineDevice.deviceName} · Online` : 'No desktop agent online'}
          </span>
        </div>

        {onlineDevice?.specs ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricTile
              label="CPU"
              value={`${onlineDevice.specs.cpuPercent ?? 0}%`}
              detail={`${onlineDevice.specs.cpuCores ?? '—'} threads`}
              percent={onlineDevice.specs.cpuPercent ?? 0}
            />
            <MetricTile
              label="Memory"
              value={`${onlineDevice.specs.ramPercent ?? 0}%`}
              detail={`${onlineDevice.specs.ramUsedGb ?? 0} / ${onlineDevice.specs.ramTotalGb ?? 0} GB`}
              percent={onlineDevice.specs.ramPercent ?? 0}
            />
            <MetricTile
              label="Storage"
              value={`${onlineDevice.specs.storagePercent ?? 0}%`}
              detail={`${onlineDevice.specs.storageUsedGb ?? 0} / ${onlineDevice.specs.storageTotalGb ?? 0} GB`}
              percent={onlineDevice.specs.storagePercent ?? 0}
            />
            <MetricTile
              label="System"
              value={onlineDevice.specs.os || onlineDevice.platform}
              detail={onlineDevice.specs.hostname || onlineDevice.deviceName}
              percent={null}
            />
          </div>
        ) : (
          <div className="rounded-xl border border-[#232E3D] bg-[#10161F] px-6 py-8 text-center">
            <Monitor className="mx-auto h-6 w-6 text-[#64758B]" />
            <p className="mt-2.5 text-sm text-[#E6ECF4]">
              Connect your PC agent to view real CPU, RAM, and storage metrics
            </p>
            <p className="mt-1 text-xs text-[#64758B]">
              RIN never displays simulated hardware stats. Pair a workstation below and run rin_agent.py locally.
            </p>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Pair & Manage Devices */}
        <section className="rounded-xl border border-[#232E3D] bg-[#10161F] p-5 space-y-5">
          <div>
            <h2 className="font-display text-base font-semibold text-[#F3F7FC]">
              Paired computers
            </h2>
            <p className="mt-1 text-xs text-[#93A4BA]">
              Each paired device gets its own revocable token.
            </p>
          </div>

          <form onSubmit={handlePair} className="flex flex-col gap-2.5 sm:flex-row">
            <input
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="Workstation name (e.g. Home PC)"
              className="flex-1 rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
            />
            <select
              value={platform}
              onChange={(e) => setPlatform(e.target.value)}
              className="rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-xs text-[#E6ECF4]"
            >
              <option value="Windows">Windows</option>
              <option value="macOS">macOS</option>
              <option value="Linux">Linux</option>
            </select>
            <button
              type="submit"
              disabled={pairing || !deviceName.trim()}
              className="rounded-lg bg-[#5B9BD5] px-4 py-2 text-xs font-medium text-[#090D12] hover:bg-[#73AEE4] disabled:opacity-50 whitespace-nowrap"
            >
              {pairing ? 'Pairing…' : 'Pair PC'}
            </button>
          </form>

          <div className="divide-y divide-[#232E3D] border-t border-[#232E3D]">
            {loading ? (
              <div className="py-4 text-xs text-[#64758B]">Loading devices…</div>
            ) : devices.length === 0 ? (
              <div className="py-4 text-xs text-[#64758B]">No computers paired yet.</div>
            ) : (
              devices.map((d) => (
                <div key={d.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-[#E6ECF4]">
                      {d.deviceName}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-[#64758B]">
                      <span>{d.platform}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{d.pairingCode}</span>
                      <span aria-hidden="true">·</span>
                      <span className={d.status === 'online' ? 'text-emerald-400' : 'text-[#93A4BA]'}>
                        {d.status === 'online' ? 'Online' : d.status === 'offline' ? 'Offline' : 'Awaiting agent'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteDevice(d.id)}
                    title="Revoke device"
                    className="rounded-md p-2 text-[#64758B] hover:bg-rose-500/15 hover:text-rose-300"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Queue PC Action */}
        <section className="rounded-xl border border-[#232E3D] bg-[#10161F] p-5 space-y-4">
          <div>
            <h2 className="font-display text-base font-semibold text-[#F3F7FC]">
              Request a desktop action
            </h2>
            <p className="mt-1 text-xs text-[#93A4BA]">
              Every task is held for your explicit approval before execution.
            </p>
          </div>
          <form onSubmit={handleQueueAction} className="space-y-3">
            <select
              value={actionType}
              onChange={(e) => setActionType(e.target.value as PcActionType)}
              className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-sm text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
            >
              {ACTION_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="Target (e.g. vscode, ~/Documents, report.md)"
              className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
            />
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="Optional note explaining why"
              className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
            />
            <button
              type="submit"
              disabled={queuing || !target.trim()}
              className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-[#324257] bg-[#161E29] px-4 py-2 text-xs font-medium text-[#E6ECF4] transition-colors hover:bg-[#1C2635] disabled:opacity-50"
            >
              {queuing ? 'Queuing…' : 'Create approval request'}
            </button>
          </form>

          <div className="flex items-start gap-2.5 border-t border-[#232E3D] pt-4 text-xs leading-relaxed text-[#93A4BA]">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#5B9BD5]" />
            <span>
              Credential folders (.ssh, .env, keychains) are blocked locally. High-risk actions ask for confirmation both here and inside your PC terminal.
            </span>
          </div>
        </section>
      </div>

      {/* Action Queue */}
      <section className="space-y-3">
        <h2 className="font-display text-lg font-semibold text-[#F3F7FC]">
          Action approval queue
        </h2>
        <div className="divide-y divide-[#232E3D] rounded-xl border border-[#232E3D] bg-[#10161F]">
          {actions.length === 0 ? (
            <div className="px-6 py-8 text-center text-xs text-[#64758B]">
              No desktop actions requested yet. Ask RIN in chat to open an app, search files, or inspect system health.
            </div>
          ) : (
            actions.map((a) => (
              <div key={a.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-medium text-[#E6ECF4]">
                    {typeof a.payload?.summary === 'string'
                      ? a.payload.summary
                      : `${a.actionType}: ${a.target}`}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#64758B]">
                    <span className="font-mono">{a.actionType}</span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate max-w-xs">{a.target}</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        a.riskLevel === 'high'
                          ? 'text-rose-300'
                          : a.riskLevel === 'medium'
                            ? 'text-amber-300'
                            : 'text-[#93A4BA]'
                      }
                    >
                      {a.riskLevel} risk
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="capitalize text-[#93A4BA]">
                      {a.status.replace('_', ' ')}
                    </span>
                  </div>
                  {a.result && (
                    <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-[#232E3D] bg-[#090D12] p-2.5 font-mono text-xs text-[#C6D4E5] whitespace-pre-wrap">
                      {a.result}
                    </pre>
                  )}
                </div>

                {a.status === 'pending_approval' && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleDecision(a.id, 'approve')}
                      className="rounded-lg bg-[#5B9BD5] px-3.5 py-1.5 text-xs font-medium text-[#090D12] hover:bg-[#73AEE4]"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDecision(a.id, 'reject')}
                      className="rounded-lg border border-[#232E3D] bg-[#161E29] px-3.5 py-1.5 text-xs font-medium text-[#E6ECF4] hover:bg-[#1C2635]"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function MetricTile({
  label,
  value,
  detail,
  percent,
}: {
  label: string;
  value: string;
  detail: string;
  percent: number | null;
}) {
  return (
    <div className="rounded-xl border border-[#232E3D] bg-[#10161F] p-4 space-y-2">
      <div className="text-xs text-[#93A4BA]">{label}</div>
      <div className="font-mono text-xl font-semibold tabular-nums text-[#F3F7FC] truncate">
        {value}
      </div>
      {percent !== null && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1C2635]">
          <div
            className="h-full rounded-full bg-[#5B9BD5]"
            style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
          />
        </div>
      )}
      <div className="text-xs text-[#64758B] truncate">{detail}</div>
    </div>
  );
}
