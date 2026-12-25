export type ReleaseChannel = 'stable' | 'beta';
export type ReleaseStatus = 'stable' | 'rolled_back' | 'yanked';
export type UpdateEventType =
  | 'checked'
  | 'downloaded'
  | 'verified'
  | 'verification_failed'
  | 'installed'
  | 'rollback'
  | 'failed'
  | 'deferred';

export interface ReleaseFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface ReleaseManifestPayload {
  version: string;
  channel: ReleaseChannel;
  releasedAt: string;
  summary: string;
  features: string[];
  fixes: string[];
  minSupportedVersion: string;
  isCritical: boolean;
  isRollback: boolean;
  bundleSha256: string;
  bundleSize: number;
  files: ReleaseFileEntry[];
}

export interface SignedReleaseManifest extends ReleaseManifestPayload {
  id?: number;
  status: ReleaseStatus;
  isActive: boolean;
  signature: string;
  publicKeySpki: string;
  keyFingerprint: string;
  publishedBy?: string | null;
  bundleUrl: string;
}

export interface ReleaseSummary {
  id: number;
  version: string;
  channel: ReleaseChannel;
  summary: string;
  features: string[];
  fixes: string[];
  minSupportedVersion: string;
  isCritical: boolean;
  isRollback: boolean;
  status: ReleaseStatus;
  isActive: boolean;
  bundleSize: number;
  bundleSha256: string;
  keyFingerprint: string;
  publishedBy: string | null;
  publishedAt: string;
}

export interface UpdateCheckResponse {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  compatible: boolean;
  isRollbackAvailable: boolean;
  rollbackTarget: string | null;
  isDowngradeBlocked: boolean;
  isAdmin: boolean;
  manifest: SignedReleaseManifest | null;
  previousStable: ReleaseSummary | null;
  checkedAt: string;
}

export interface UpdateEventRecord {
  id: number;
  fromVersion: string;
  toVersion: string;
  eventType: UpdateEventType;
  status: 'ok' | 'error';
  details: string | null;
  createdAt: string;
}

export interface UpdatePreferences {
  installedVersion: string;
  autoUpdateCheck: boolean;
  remindLaterVersion: string | null;
  remindLaterUntil: string | null;
  lastUpdateCheckAt: string | null;
}

export type OtaInstallPhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'staging'
  | 'installing'
  | 'restarting'
  | 'error';

export interface OtaProgressState {
  phase: OtaInstallPhase;
  percent: number;
  bytesDownloaded: number;
  totalBytes: number;
  message: string;
  error: string | null;
}

export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

export function isValidSemver(value: string): boolean {
  return SEMVER_RE.test(value.trim());
}

/**
 * Compares two semantic version strings (major.minor.patch[-prerelease]).
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) {
    return a.trim().localeCompare(b.trim());
  }
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  const pa = ma[4] || '';
  const pb = mb[4] || '';
  if (!pa && pb) return 1;
  if (pa && !pb) return -1;
  if (pa === pb) return 0;
  return pa.localeCompare(pb);
}

/**
 * Deterministic canonical JSON payload string used for both Node Ed25519 signing
 * and Web Crypto Ed25519 signature verification. Field order is strictly fixed.
 */
export function canonicalizeManifestPayload(payload: ReleaseManifestPayload): string {
  const normalizedFiles = [...payload.files]
    .map((f) => ({ path: String(f.path), sha256: String(f.sha256), size: Number(f.size) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return JSON.stringify({
    version: String(payload.version),
    channel: String(payload.channel),
    releasedAt: String(payload.releasedAt),
    summary: String(payload.summary),
    features: payload.features.map(String),
    fixes: payload.fixes.map(String),
    minSupportedVersion: String(payload.minSupportedVersion),
    isCritical: Boolean(payload.isCritical),
    isRollback: Boolean(payload.isRollback),
    bundleSha256: String(payload.bundleSha256),
    bundleSize: Number(payload.bundleSize),
    files: normalizedFiles,
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isSecureUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'https://localhost');
    if (parsed.protocol === 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}
