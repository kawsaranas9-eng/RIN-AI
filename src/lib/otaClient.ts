import { authFetch } from './firebase.ts';
import {
  canonicalizeManifestPayload,
  compareSemver,
  isSecureUpdateUrl,
  isValidSemver,
  type OtaProgressState,
  type SignedReleaseManifest,
  type UpdateCheckResponse,
  type UpdateEventType,
} from '../shared/ota.ts';

const ACTIVE_VERSION_KEY = 'rin_ota_active_version';
const PREV_VERSION_KEY = 'rin_ota_previous_version';
const ROLLBACK_LOCK_KEY = 'rin_ota_rollback_version';
const LAST_CHECK_KEY = 'rin_ota_last_check_ms';
const MIN_AUTO_CHECK_INTERVAL_MS = 30_000;
export const AUTO_CHECK_PERIOD_MS = 15 * 60_000;

let inFlightCheck: Promise<UpdateCheckResponse | null> | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) {
    view[i] = bin.charCodeAt(i);
  }
  return view;
}

function bytesToHex(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function getBuiltInAppVersion(): string {
  try {
    if (typeof __RIN_APP_VERSION__ === 'string' && isValidSemver(__RIN_APP_VERSION__)) {
      return __RIN_APP_VERSION__;
    }
  } catch {
    // ignore outside Vite define
  }
  return '1.0.0';
}

export function getPinnedPublicKeySpki(): string {
  try {
    if (typeof __RIN_OTA_PUBLIC_KEY_SPKI__ === 'string' && __RIN_OTA_PUBLIC_KEY_SPKI__.trim()) {
      return __RIN_OTA_PUBLIC_KEY_SPKI__.trim();
    }
  } catch {
    // ignore
  }
  return '';
}

export function getInstalledAppVersion(): string {
  const builtIn = getBuiltInAppVersion();
  try {
    const rollbackTarget = localStorage.getItem(ROLLBACK_LOCK_KEY);
    if (rollbackTarget && isValidSemver(rollbackTarget)) {
      return rollbackTarget;
    }
    const stored = localStorage.getItem(ACTIVE_VERSION_KEY);
    if (stored && isValidSemver(stored)) {
      return compareSemver(stored, builtIn) >= 0 ? stored : builtIn;
    }
  } catch {
    // ignore storage failures
  }
  return builtIn;
}

export function getPreviousStableClientVersion(): string | null {
  try {
    const prev = localStorage.getItem(PREV_VERSION_KEY);
    return prev && isValidSemver(prev) ? prev : null;
  } catch {
    return null;
  }
}

export async function registerRinServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    swRegistration = reg;
    return reg;
  } catch {
    return null;
  }
}

function sendSwMessage(msg: Record<string, unknown>, timeoutMs = 4000): Promise<unknown> {
  return new Promise((resolve) => {
    const controller =
      navigator.serviceWorker?.controller ||
      swRegistration?.active ||
      swRegistration?.waiting ||
      swRegistration?.installing;
    if (!controller || typeof MessageChannel === 'undefined') {
      resolve(null);
      return;
    }
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), timeoutMs);
    channel.port1.onmessage = (event) => {
      window.clearTimeout(timer);
      resolve(event.data);
    };
    try {
      controller.postMessage(msg, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(null);
    }
  });
}

async function reportUpdateEvent(params: {
  fromVersion: string;
  toVersion: string;
  eventType: UpdateEventType;
  status: 'ok' | 'error';
  details?: string;
}): Promise<void> {
  try {
    await authFetch('/api/updates/events', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  } catch {
    // Event logging must never break update safety
  }
}

export async function checkForUpdates(opts?: {
  manual?: boolean;
  authenticated?: boolean;
  channel?: 'stable' | 'beta';
}): Promise<UpdateCheckResponse | null> {
  const manual = Boolean(opts?.manual);
  const channel = opts?.channel === 'beta' ? 'beta' : 'stable';
  if (inFlightCheck && channel === 'stable') return inFlightCheck;

  if (!manual && channel === 'stable') {
    try {
      const last = Number(localStorage.getItem(LAST_CHECK_KEY) || '0');
      if (Date.now() - last < MIN_AUTO_CHECK_INTERVAL_MS) {
        return null;
      }
    } catch {
      // continue check
    }
  }

  const run = async (): Promise<UpdateCheckResponse | null> => {
    const currentVersion = getInstalledAppVersion();
    const channelParam = channel === 'beta' ? '&channel=beta' : '';
    const url = `/api/updates/check?currentVersion=${encodeURIComponent(currentVersion)}${channelParam}`;
    try {
      const res = opts?.authenticated || channel === 'beta'
        ? await authFetch(url, { method: 'GET' })
        : await fetch(url, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as UpdateCheckResponse;
      try {
        localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
      } catch {
        // ignore
      }
      if (swRegistration) {
        void swRegistration.update().catch(() => {});
      }
      return data;
    } catch {
      return null;
    } finally {
      inFlightCheck = null;
    }
  };

  inFlightCheck = run();
  return inFlightCheck;
}

/**
 * Verifies Ed25519 digital signature of the canonical release manifest using Web Crypto API.
 * Rejects tampered manifests and untrusted keys.
 */
export async function verifyManifestEd25519(
  manifest: SignedReleaseManifest,
  expectedPublicKeySpki?: string
): Promise<{ valid: boolean; reason?: string }> {
  if (!manifest.signature || !manifest.publicKeySpki) {
    return { valid: false, reason: 'Release manifest is missing its digital signature.' };
  }

  const pinned = expectedPublicKeySpki || getPinnedPublicKeySpki();
  if (pinned && manifest.publicKeySpki !== pinned) {
    return {
      valid: false,
      reason: 'Update signing key does not match the trusted RIN key pinned in this build.',
    };
  }

  if (!crypto?.subtle) {
    return { valid: false, reason: 'Browser cryptographic verification is unavailable.' };
  }

  try {
    const spkiBytes = base64ToBytes(manifest.publicKeySpki);
    const sigBytes = base64ToBytes(manifest.signature);
    const canonicalBytes = new TextEncoder().encode(canonicalizeManifestPayload(manifest));
    const key = await crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sigBytes, canonicalBytes);
    if (!ok) {
      return { valid: false, reason: 'Ed25519 signature verification failed.' };
    }
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: `Signature verification error: ${err instanceof Error ? err.message : 'Unsupported browser crypto.'}`,
    };
  }
}

async function decompressGzipToJson(bytes: Uint8Array<ArrayBuffer>): Promise<{
  version: string;
  assets: Record<string, { contentType: string; base64: string; sha256: string; size: number }>;
}> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support gzip stream verification (DecompressionStream).');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(stream).text();
  return JSON.parse(text) as {
    version: string;
    assets: Record<string, { contentType: string; base64: string; sha256: string; size: number }>;
  };
}

/**
 * Full end-to-end client OTA update flow:
 *  1. HTTPS + anti-downgrade validation
 *  2. Streaming download with live byte progress
 *  3. SHA-256 bundle integrity verification
 *  4. Ed25519 digital signature verification against trusted public key
 *  5. Per-file SHA-256 check inside decompressed bundle
 *  6. Atomic Cache Storage staging + Service Worker activation (user data untouched!)
 *  7. Record update history & cleanly reload into new version
 */
export async function downloadVerifyAndInstallUpdate(
  manifest: SignedReleaseManifest,
  onProgress: (state: OtaProgressState) => void,
  testOptions?: { simulateCorruption?: 'bundle-sha256' | 'bad-signature' }
): Promise<{ ok: boolean; error?: string }> {
  const fromVersion = getInstalledAppVersion();
  const toVersion = manifest.version;
  const stageCacheName = `rin-ota-release-${toVersion}`;
  const simulate = testOptions?.simulateCorruption;

  try {
    // 1. Validate HTTPS and anti-downgrade policy
    if (!isSecureUpdateUrl(manifest.bundleUrl)) {
      throw new Error('Blocked insecure update URL. Updates require HTTPS.');
    }
    if (!isValidSemver(toVersion)) {
      throw new Error('Release manifest contains an invalid version number.');
    }
    const cmp = compareSemver(toVersion, fromVersion);
    if (cmp < 0 && !manifest.isRollback) {
      throw new Error(`Downgrade blocked: v${toVersion} is older than installed v${fromVersion}.`);
    }

    // Verify server public key matches manifest before downloading payload
    const keyRes = await fetch('/api/updates/public-key', { cache: 'no-store' });
    if (!keyRes.ok) {
      throw new Error('Could not reach update signing key endpoint.');
    }
    const keyInfo = (await keyRes.json()) as { publicKeySpki: string; keyFingerprint: string };
    const pinned = getPinnedPublicKeySpki();
    const trustedKey = pinned || keyInfo.publicKeySpki;

    // 2. Stream download with real progress
    onProgress({
      phase: 'downloading',
      percent: 4,
      bytesDownloaded: 0,
      totalBytes: manifest.bundleSize,
      message: `Downloading RIN v${toVersion}…`,
      error: null,
    });

    const bundleRes = await fetch(manifest.bundleUrl, { cache: 'no-store' });
    if (!bundleRes.ok || !bundleRes.body) {
      throw new Error(`Download failed (${bundleRes.status}). Previous version kept intact.`);
    }

    const totalBytes = Number(bundleRes.headers.get('content-length') || manifest.bundleSize || 0);
    const reader = bundleRes.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.length;
        const ratio = totalBytes > 0 ? Math.min(1, received / totalBytes) : 0.5;
        onProgress({
          phase: 'downloading',
          percent: Math.round(5 + ratio * 68),
          bytesDownloaded: received,
          totalBytes: totalBytes || received,
          message: `Downloading RIN v${toVersion}…`,
          error: null,
        });
      }
    }

    const combined = new Uint8Array(new ArrayBuffer(received));
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    void reportUpdateEvent({
      fromVersion,
      toVersion,
      eventType: 'downloaded',
      status: 'ok',
      details: `Downloaded ${received} bytes`,
    });

    // 3. Verify SHA-256 hash of downloaded bundle
    onProgress({
      phase: 'verifying',
      percent: 76,
      bytesDownloaded: received,
      totalBytes: totalBytes || received,
      message: 'Verifying SHA-256 integrity hash…',
      error: null,
    });

    const bytesToHash = simulate === 'bundle-sha256' && combined.length > 0
      ? (() => {
          const copy = new Uint8Array(combined);
          copy[Math.floor(copy.length / 2)] ^= 0xff;
          return copy;
        })()
      : combined;

    const digest = await crypto.subtle.digest('SHA-256', bytesToHash);
    const actualSha = bytesToHex(digest);
    if (actualSha.toLowerCase() !== manifest.bundleSha256.toLowerCase()) {
      await reportUpdateEvent({
        fromVersion,
        toVersion,
        eventType: 'verification_failed',
        status: 'error',
        details: simulate === 'bundle-sha256'
          ? 'Failure recovery test: corrupted bundle rejected by SHA-256 check.'
          : 'Bundle SHA-256 mismatch — package rejected.',
      });
      throw new Error('Integrity check failed: downloaded package is corrupted or modified.');
    }

    // 4. Verify Ed25519 digital signature
    onProgress({
      phase: 'verifying',
      percent: 82,
      bytesDownloaded: received,
      totalBytes: totalBytes || received,
      message: 'Verifying Ed25519 digital signature…',
      error: null,
    });

    const manifestToVerify = simulate === 'bad-signature'
      ? {
          ...manifest,
          signature: `${manifest.signature.slice(0, -1)}${manifest.signature.endsWith('A') ? 'B' : 'A'}`,
        }
      : manifest;

    const sigCheck = await verifyManifestEd25519(manifestToVerify, trustedKey);
    if (!sigCheck.valid) {
      await reportUpdateEvent({
        fromVersion,
        toVersion,
        eventType: 'verification_failed',
        status: 'error',
        details: simulate === 'bad-signature'
          ? 'Failure recovery test: tampered signature rejected by Ed25519 check.'
          : (sigCheck.reason || 'Signature verification failed.'),
      });
      throw new Error(sigCheck.reason || 'Untrusted update signature — installation blocked.');
    }

    // 5. Decompress and verify every individual file inside bundle
    onProgress({
      phase: 'staging',
      percent: 88,
      bytesDownloaded: received,
      totalBytes: totalBytes || received,
      message: 'Checking file checksums & staging release…',
      error: null,
    });

    const archive = await decompressGzipToJson(combined);
    const expectedMap = new Map(manifest.files.map((f) => [f.path, f.sha256.toLowerCase()]));

    const cache = 'caches' in window ? await caches.open(stageCacheName) : null;
    for (const [assetPath, entry] of Object.entries(archive.assets || {})) {
      if (!assetPath.startsWith('/') || assetPath.includes('..')) {
        throw new Error(`Rejected unsafe asset path in bundle: ${assetPath}`);
      }
      const rawBytes = base64ToBytes(entry.base64);
      const fileHash = bytesToHex(await crypto.subtle.digest('SHA-256', rawBytes));
      const expectedHash = expectedMap.get(assetPath);
      if (expectedHash && fileHash.toLowerCase() !== expectedHash) {
        throw new Error(`File checksum mismatch for ${assetPath}.`);
      }
      if (cache) {
        const response = new Response(rawBytes, {
          status: 200,
          headers: {
            'Content-Type': entry.contentType || 'application/octet-stream',
            'X-RIN-Release-Version': toVersion,
          },
        });
        await cache.put(assetPath, response);
      }
    }

    await reportUpdateEvent({
      fromVersion,
      toVersion,
      eventType: 'verified',
      status: 'ok',
      details: `Verified ${Object.keys(archive.assets || {}).length} files & Ed25519 key ${manifest.keyFingerprint}`,
    });

    // 6. Activate release via Service Worker while preserving all user data & auth
    onProgress({
      phase: 'installing',
      percent: 94,
      bytesDownloaded: received,
      totalBytes: totalBytes || received,
      message: `Activating RIN v${toVersion}…`,
      error: null,
    });

    try {
      if (fromVersion !== toVersion) {
        localStorage.setItem(PREV_VERSION_KEY, fromVersion);
      }
      if (manifest.isRollback) {
        localStorage.setItem(ROLLBACK_LOCK_KEY, toVersion);
      } else {
        localStorage.removeItem(ROLLBACK_LOCK_KEY);
      }
      localStorage.setItem(ACTIVE_VERSION_KEY, toVersion);
    } catch {
      // ignore storage errors
    }

    await sendSwMessage({ type: 'ACTIVATE_RELEASE', version: toVersion });
    if (swRegistration) {
      await swRegistration.update().catch(() => {});
      if (swRegistration.waiting) {
        swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
    }

    await reportUpdateEvent({
      fromVersion,
      toVersion,
      eventType: manifest.isRollback ? 'rollback' : 'installed',
      status: 'ok',
      details: manifest.isRollback
        ? `Rolled back cleanly from v${fromVersion} to v${toVersion}`
        : `Updated cleanly from v${fromVersion} to v${toVersion}`,
    });

    onProgress({
      phase: 'restarting',
      percent: 100,
      bytesDownloaded: received,
      totalBytes: totalBytes || received,
      message: `Update complete. Restarting into v${toVersion}…`,
      error: null,
    });

    window.setTimeout(() => {
      window.location.reload();
    }, 650);

    return { ok: true };
  } catch (err) {
    // Clean up failed partial staging cache; leave active working version untouched
    if ('caches' in window) {
      void caches.delete(stageCacheName).catch(() => {});
    }
    const message = err instanceof Error ? err.message : 'Update failed. Previous version preserved.';
    void reportUpdateEvent({
      fromVersion,
      toVersion,
      eventType: 'failed',
      status: 'error',
      details: message,
    });
    onProgress({
      phase: 'error',
      percent: 0,
      bytesDownloaded: 0,
      totalBytes: manifest.bundleSize,
      message: 'Update could not be completed. Your current version is safe.',
      error: message,
    });
    return { ok: false, error: message };
  }
}

export async function rollbackClientToPreviousVersion(): Promise<{ ok: boolean; version?: string }> {
  const prev = getPreviousStableClientVersion();
  const current = getInstalledAppVersion();
  const target = prev || getBuiltInAppVersion();
  try {
    localStorage.setItem(ROLLBACK_LOCK_KEY, target);
    localStorage.setItem(ACTIVE_VERSION_KEY, target);
  } catch {
    // ignore
  }
  await sendSwMessage({ type: 'ROLLBACK_CACHE', targetVersion: target });
  await reportUpdateEvent({
    fromVersion: current,
    toVersion: target,
    eventType: 'rollback',
    status: 'ok',
    details: `Restored previous client version v${target}`,
  });
  window.setTimeout(() => {
    window.location.reload();
  }, 300);
  return { ok: true, version: target };
}
