import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {
  canonicalizeManifestPayload,
  compareSemver,
  isValidSemver,
  type ReleaseChannel,
  type ReleaseFileEntry,
  type ReleaseManifestPayload,
  type ReleaseSummary,
  type SignedReleaseManifest,
} from '../shared/ota.ts';

const PROJECT_ROOT = path.resolve(process.cwd());
const KEYS_DIR = path.join(PROJECT_ROOT, '.rin-keys');
const PRIVATE_KEY_FILE = path.join(KEYS_DIR, 'ota-private.pem');
const PUBLIC_KEY_FILE = path.join(KEYS_DIR, 'ota-public.pem');
export const UPDATES_DIR = path.join(PROJECT_ROOT, 'updates');
export const UPDATES_RELEASES_DIR = path.join(UPDATES_DIR, 'releases');
export const UPDATES_MANIFEST_FILE = path.join(UPDATES_DIR, 'manifest.json');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');

export interface OtaKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
  publicKeySpkiBase64: string;
  keyFingerprint: string;
}

let cachedKeyPair: OtaKeyPair | null = null;
let cachedEnvKeyStatus: {
  source: 'env' | 'local-file' | 'generated';
  envConfigured: boolean;
  envIssue: string | null;
} | null = null;

function unescapeSecretsString(raw: string): string {
  let s = raw.replace(/^\uFEFF/, '').trim();
  // Strip matching surrounding quotes added by .env / Secrets UIs
  for (let i = 0; i < 2; i++) {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('`') && s.endsWith('`'))
    ) {
      s = s.slice(1, -1).trim();
    }
  }
  // Handle single- and double-escaped newlines and Windows CRLF
  s = s
    .replace(/\\\\r\\\\n/g, '\n')
    .replace(/\\\\n/g, '\n')
    .replace(/\\\\r/g, '\n')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  return s.trim();
}

function wrapBase64Lines(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += 64) {
    lines.push(clean.slice(i, i + 64));
  }
  return lines.join('\n');
}

/**
 * Normalizes a PEM key from env secrets (handles escaped \n, double-escaped \\n,
 * CRLF, surrounding quotes, collapsed spaces instead of newlines, or raw base64 DER).
 * Never logs or exposes key contents.
 */
function normalizePemKey(
  raw: string,
  expectedKind: 'private' | 'public'
): { pem: string; foundLabel: string | null; error?: string } {
  const s = unescapeSecretsString(raw);
  const expectedLabel = expectedKind === 'private' ? 'PRIVATE KEY' : 'PUBLIC KEY';
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END ([A-Z0-9 ]+)-----/.exec(s);
  if (match) {
    const foundLabel = match[1].trim();
    const body = match[2].replace(/[^A-Za-z0-9+/=]/g, '');
    if (!body) {
      return { pem: '', foundLabel, error: `empty body inside ${foundLabel} block` };
    }
    return {
      pem: `-----BEGIN ${foundLabel}-----\n${wrapBase64Lines(body)}\n-----END ${foundLabel}-----\n`,
      foundLabel,
    };
  }

  // Raw base64 DER fallback (e.g. if headers were stripped when pasting)
  const rawB64 = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=]+$/.test(rawB64) && rawB64.length >= 40) {
    return {
      pem: `-----BEGIN ${expectedLabel}-----\n${wrapBase64Lines(rawB64)}\n-----END ${expectedLabel}-----\n`,
      foundLabel: null,
    };
  }

  // Try extracting an inline PEM where BEGIN/END markers exist without standard separation
  const hasBegin = s.includes('-----BEGIN ');
  const hasEnd = s.includes('-----END ');
  if (hasBegin || hasEnd) {
    return { pem: s, foundLabel: null, error: 'incomplete PEM BEGIN/END markers' };
  }

  return { pem: s, foundLabel: null, error: 'unrecognized key format' };
}

function tryParseEnvKeyPair(rawPriv: string, rawPub: string):
  | { ok: true; keyPair: OtaKeyPair }
  | { ok: false; reason: string } {
  const normPriv = normalizePemKey(rawPriv, 'private');
  const normPub = normalizePemKey(rawPub, 'public');

  if (normPriv.error) {
    return { ok: false, reason: `RIN_UPDATE_PRIVATE_KEY has ${normPriv.error}.` };
  }
  if (normPub.error) {
    return { ok: false, reason: `RIN_UPDATE_PUBLIC_KEY has ${normPub.error}.` };
  }

  // Detect accidental swap before invoking OpenSSL decoder
  if (normPriv.foundLabel === 'PUBLIC KEY' && normPub.foundLabel === 'PRIVATE KEY') {
    return {
      ok: false,
      reason: 'RIN_UPDATE_PRIVATE_KEY and RIN_UPDATE_PUBLIC_KEY appear swapped in environment secrets.',
    };
  }

  let privObj: crypto.KeyObject;
  try {
    privObj = crypto.createPrivateKey(normPriv.pem);
  } catch (err) {
    const code = err instanceof Error ? err.message : 'decode failed';
    return { ok: false, reason: `RIN_UPDATE_PRIVATE_KEY could not be decoded (${code}).` };
  }

  let pubObj: crypto.KeyObject;
  try {
    pubObj = crypto.createPublicKey(normPub.pem);
  } catch (err) {
    const code = err instanceof Error ? err.message : 'decode failed';
    return { ok: false, reason: `RIN_UPDATE_PUBLIC_KEY could not be decoded (${code}).` };
  }

  if (privObj.asymmetricKeyType !== 'ed25519' || pubObj.asymmetricKeyType !== 'ed25519') {
    return {
      ok: false,
      reason: `Expected Ed25519 keypair, received private=${privObj.asymmetricKeyType}, public=${pubObj.asymmetricKeyType}.`,
    };
  }

  const probe = Buffer.from('rin-ota-key-probe', 'utf8');
  const sig = crypto.sign(null, probe, privObj);
  if (!crypto.verify(null, probe, pubObj, sig)) {
    return {
      ok: false,
      reason: 'RIN_UPDATE_PRIVATE_KEY and RIN_UPDATE_PUBLIC_KEY do not belong to the same Ed25519 keypair.',
    };
  }

  const canonicalPrivPem = privObj.export({ type: 'pkcs8', format: 'pem' }).toString('utf8');
  const canonicalPubPem = pubObj.export({ type: 'spki', format: 'pem' }).toString('utf8');
  const spki = pemToSpkiBase64(canonicalPubPem);
  return {
    ok: true,
    keyPair: {
      privateKeyPem: canonicalPrivPem,
      publicKeyPem: canonicalPubPem,
      publicKeySpkiBase64: spki,
      keyFingerprint: computeKeyFingerprint(spki),
    },
  };
}

function pemToSpkiBase64(publicKeyPem: string): string {
  const pubObj = crypto.createPublicKey(publicKeyPem);
  const der = pubObj.export({ type: 'spki', format: 'der' });
  return Buffer.from(der).toString('base64');
}

export function computeKeyFingerprint(publicKeySpkiBase64: string): string {
  return crypto
    .createHash('sha256')
    .update(Buffer.from(publicKeySpkiBase64, 'base64'))
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
}

/**
 * Loads or initializes the Ed25519 signing keypair for RIN OTA updates.
 * Prefers environment variables (RIN_UPDATE_PRIVATE_KEY / RIN_UPDATE_PUBLIC_KEY),
 * falls back to local gitignored .rin-keys/ files if env vars are unset or malformed.
 */
export function ensureOtaKeyPair(): OtaKeyPair {
  if (cachedKeyPair) return cachedKeyPair;

  const rawEnvPriv = process.env.RIN_UPDATE_PRIVATE_KEY?.trim() || '';
  const rawEnvPub = process.env.RIN_UPDATE_PUBLIC_KEY?.trim() || '';

  if (rawEnvPriv && rawEnvPub) {
    const parsed = tryParseEnvKeyPair(rawEnvPriv, rawEnvPub);
    if (parsed.ok) {
      cachedKeyPair = parsed.keyPair;
      cachedEnvKeyStatus = { source: 'env', envConfigured: true, envIssue: null };
      return cachedKeyPair;
    }
    console.warn(`[OTA] Ignoring invalid env keypair: ${parsed.reason} Falling back to local .rin-keys/ if available.`);
    cachedEnvKeyStatus = { source: 'local-file', envConfigured: true, envIssue: parsed.reason };
  } else if (rawEnvPriv || rawEnvPub) {
    const missing = rawEnvPriv ? 'RIN_UPDATE_PUBLIC_KEY' : 'RIN_UPDATE_PRIVATE_KEY';
    console.warn(`[OTA] ${missing} is missing; both key secrets must be set together. Falling back to local .rin-keys/.`);
    cachedEnvKeyStatus = { source: 'local-file', envConfigured: true, envIssue: `${missing} is missing.` };
  }

  fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(PRIVATE_KEY_FILE) && fs.existsSync(PUBLIC_KEY_FILE)) {
    const priv = fs.readFileSync(PRIVATE_KEY_FILE, 'utf8');
    const pub = fs.readFileSync(PUBLIC_KEY_FILE, 'utf8');
    const spki = pemToSpkiBase64(pub);
    cachedKeyPair = {
      privateKeyPem: priv,
      publicKeyPem: pub,
      publicKeySpkiBase64: spki,
      keyFingerprint: computeKeyFingerprint(spki),
    };
    if (!cachedEnvKeyStatus) {
      cachedEnvKeyStatus = { source: 'local-file', envConfigured: false, envIssue: null };
    }
    return cachedKeyPair;
  }

  if (cachedEnvKeyStatus?.envIssue) {
    throw new Error(cachedEnvKeyStatus.envIssue);
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  fs.writeFileSync(PRIVATE_KEY_FILE, privateKey, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(PUBLIC_KEY_FILE, publicKey, { encoding: 'utf8', mode: 0o644 });

  const spki = pemToSpkiBase64(publicKey);
  cachedKeyPair = {
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
    publicKeySpkiBase64: spki,
    keyFingerprint: computeKeyFingerprint(spki),
  };
  cachedEnvKeyStatus = { source: 'generated', envConfigured: false, envIssue: null };
  return cachedKeyPair;
}

export function getPublicOtaKeyInfo(): { publicKeySpki: string; keyFingerprint: string } {
  const kp = ensureOtaKeyPair();
  return { publicKeySpki: kp.publicKeySpkiBase64, keyFingerprint: kp.keyFingerprint };
}

/**
 * Returns true only while keys are still loaded from local gitignored .rin-keys/ files
 * (i.e. before valid RIN_UPDATE_PRIVATE_KEY and RIN_UPDATE_PUBLIC_KEY are active from Secrets).
 */
export function canExportLocalOtaKeys(): boolean {
  try {
    ensureOtaKeyPair();
    if (cachedEnvKeyStatus?.source === 'env') return false;
  } catch {
    return false;
  }
  return fs.existsSync(PRIVATE_KEY_FILE) && fs.existsSync(PUBLIC_KEY_FILE);
}

/**
 * Resolves an existing local .rin-keys PEM file strictly by allowlisted kind without
 * ever creating, rotating, or modifying files.
 */
export function resolveExistingLocalKeyPath(kind: 'private' | 'public'): string | null {
  const base = path.resolve(KEYS_DIR);
  const target = kind === 'private' ? path.resolve(PRIVATE_KEY_FILE) : path.resolve(PUBLIC_KEY_FILE);
  if (!target.startsWith(base + path.sep)) return null;
  if (!fs.existsSync(target)) return null;
  return target;
}

export function signManifestPayload(payload: ReleaseManifestPayload): {
  signature: string;
  publicKeySpki: string;
  keyFingerprint: string;
} {
  const kp = ensureOtaKeyPair();
  const canonical = Buffer.from(canonicalizeManifestPayload(payload), 'utf8');
  const signature = crypto.sign(null, canonical, crypto.createPrivateKey(kp.privateKeyPem));
  return {
    signature: signature.toString('base64'),
    publicKeySpki: kp.publicKeySpkiBase64,
    keyFingerprint: kp.keyFingerprint,
  };
}

export function verifyManifestSignature(
  payload: ReleaseManifestPayload,
  signatureBase64: string,
  publicKeySpkiBase64: string
): boolean {
  try {
    const pubDer = Buffer.from(publicKeySpkiBase64, 'base64');
    const pubKey = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    const canonical = Buffer.from(canonicalizeManifestPayload(payload), 'utf8');
    const sig = Buffer.from(signatureBase64, 'base64');
    return crypto.verify(null, canonical, pubKey, sig);
  } catch {
    return false;
  }
}

export function resolveSafeReleaseBundlePath(version: string): string | null {
  if (!isValidSemver(version)) return null;
  const base = path.resolve(UPDATES_RELEASES_DIR);
  const candidate = path.resolve(base, version, 'bundle.json.gz');
  if (!candidate.startsWith(base + path.sep)) return null;
  return candidate;
}

/**
 * Collects files from dist/ (or lightweight core shell files when dist/ is absent)
 * and builds a gzipped checksummed release archive at updates/releases/<version>/bundle.json.gz.
 */
export function buildReleaseArchive(version: string): {
  bundlePath: string;
  bundleSha256: string;
  bundleSize: number;
  files: ReleaseFileEntry[];
} {
  if (!isValidSemver(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  const releaseDir = path.resolve(UPDATES_RELEASES_DIR, version);
  const base = path.resolve(UPDATES_RELEASES_DIR);
  if (!releaseDir.startsWith(base + path.sep)) {
    throw new Error('Release path escaped updates directory.');
  }
  fs.mkdirSync(releaseDir, { recursive: true });

  const files: ReleaseFileEntry[] = [];
  const bundleAssets: Record<string, { contentType: string; base64: string; sha256: string; size: number }> = {};

  const mimeForExt = (ext: string): string => {
    switch (ext.toLowerCase()) {
      case '.html':
        return 'text/html; charset=utf-8';
      case '.js':
      case '.mjs':
        return 'application/javascript; charset=utf-8';
      case '.css':
        return 'text/css; charset=utf-8';
      case '.json':
      case '.webmanifest':
        return 'application/manifest+json; charset=utf-8';
      case '.svg':
        return 'image/svg+xml';
      case '.png':
        return 'image/png';
      case '.ico':
        return 'image/x-icon';
      case '.woff2':
        return 'font/woff2';
      default:
        return 'application/octet-stream';
    }
  };

  // Include lightweight core app shell files (skip large multi-MB character WebM videos
  // so OTA patch bundles stay tiny and install in seconds; media assets remain cached).
  const collectDir = (dir: string, relPrefix = '') => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // Keep media/animation directories out of hot OTA code bundle
        if (rel === 'assets/aistudio' || rel === 'src/assets') continue;
        collectDir(abs, rel);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (['.mp4', '.webm', '.mov', '.map'].includes(ext)) continue;
        const raw = fs.readFileSync(abs);
        if (raw.length > 4 * 1024 * 1024) continue;
        const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
        const webPath = `/${rel.replace(/\\/g, '/')}`;
        files.push({ path: webPath, sha256, size: raw.length });
        bundleAssets[webPath] = {
          contentType: mimeForExt(ext),
          base64: raw.toString('base64'),
          sha256,
          size: raw.length,
        };
      }
    }
  };

  if (fs.existsSync(DIST_DIR) && fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    collectDir(DIST_DIR);
  } else {
    // Fallback metadata-only baseline if built assets aren't present yet
    const fallbackFiles = [
      path.join(PROJECT_ROOT, 'index.html'),
      path.join(PROJECT_ROOT, 'public', 'manifest.webmanifest'),
      path.join(PROJECT_ROOT, 'public', 'sw.js'),
    ];
    for (const fp of fallbackFiles) {
      if (!fs.existsSync(fp)) continue;
      const raw = fs.readFileSync(fp);
      const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
      const webPath = `/${path.basename(fp)}`;
      files.push({ path: webPath, sha256, size: raw.length });
      bundleAssets[webPath] = {
        contentType: mimeForExt(path.extname(fp)),
        base64: raw.toString('base64'),
        sha256,
        size: raw.length,
      };
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  const archivePayload = JSON.stringify({
    version,
    createdAt: new Date().toISOString(),
    fileCount: files.length,
    assets: bundleAssets,
  });
  const gzipped = zlib.gzipSync(Buffer.from(archivePayload, 'utf8'), { level: 6 });
  const bundlePath = path.join(releaseDir, 'bundle.json.gz');
  fs.writeFileSync(bundlePath, gzipped);

  const bundleSha256 = crypto.createHash('sha256').update(gzipped).digest('hex');
  return {
    bundlePath: path.relative(PROJECT_ROOT, bundlePath),
    bundleSha256,
    bundleSize: gzipped.length,
    files,
  };
}

export function writeCentralManifestFile(manifest: SignedReleaseManifest, history: ReleaseSummary[]): void {
  fs.mkdirSync(UPDATES_DIR, { recursive: true });
  const tempPath = `${UPDATES_MANIFEST_FILE}.tmp`;
  const payload = JSON.stringify(
    {
      updatedAt: new Date().toISOString(),
      latest: manifest,
      history: history.slice(0, 20),
    },
    null,
    2
  );
  fs.writeFileSync(tempPath, payload, 'utf8');
  fs.renameSync(tempPath, UPDATES_MANIFEST_FILE);
}

export function readCurrentAppVersion(): string {
  try {
    const raw = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'shared', 'version.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    if (parsed.version && isValidSemver(parsed.version)) {
      return parsed.version;
    }
  } catch {
    // ignore
  }
  return '1.0.0';
}

export function toSignedManifest(row: {
  id: number;
  version: string;
  channel: ReleaseChannel;
  summary: string;
  features: string[];
  fixes: string[];
  minSupportedVersion: string;
  isCritical: boolean;
  isRollback: boolean;
  status: 'stable' | 'rolled_back' | 'yanked';
  isActive: boolean;
  bundleSha256: string;
  bundleSize: number;
  files: ReleaseFileEntry[];
  signature: string;
  publicKeySpki: string;
  keyFingerprint: string;
  publishedBy: string | null;
  publishedAt: Date;
}): SignedReleaseManifest {
  return {
    id: row.id,
    version: row.version,
    channel: row.channel,
    releasedAt: row.publishedAt.toISOString(),
    summary: row.summary,
    features: Array.isArray(row.features) ? row.features : [],
    fixes: Array.isArray(row.fixes) ? row.fixes : [],
    minSupportedVersion: row.minSupportedVersion,
    isCritical: Boolean(row.isCritical),
    isRollback: Boolean(row.isRollback),
    bundleSha256: row.bundleSha256,
    bundleSize: row.bundleSize,
    files: Array.isArray(row.files) ? row.files : [],
    status: row.status,
    isActive: row.isActive,
    signature: row.signature,
    publicKeySpki: row.publicKeySpki,
    keyFingerprint: row.keyFingerprint,
    publishedBy: row.publishedBy,
    bundleUrl: `/api/updates/packages/${encodeURIComponent(row.version)}/bundle`,
  };
}

export function toReleaseSummary(row: {
  id: number;
  version: string;
  channel: ReleaseChannel;
  summary: string;
  features: string[];
  fixes: string[];
  minSupportedVersion: string;
  isCritical: boolean;
  isRollback: boolean;
  status: 'stable' | 'rolled_back' | 'yanked';
  isActive: boolean;
  bundleSize: number;
  bundleSha256: string;
  keyFingerprint: string;
  publishedBy: string | null;
  publishedAt: Date;
}): ReleaseSummary {
  return {
    id: row.id,
    version: row.version,
    channel: row.channel,
    summary: row.summary,
    features: Array.isArray(row.features) ? row.features : [],
    fixes: Array.isArray(row.fixes) ? row.fixes : [],
    minSupportedVersion: row.minSupportedVersion,
    isCritical: Boolean(row.isCritical),
    isRollback: Boolean(row.isRollback),
    status: row.status,
    isActive: row.isActive,
    bundleSize: row.bundleSize,
    bundleSha256: row.bundleSha256,
    keyFingerprint: row.keyFingerprint,
    publishedBy: row.publishedBy,
    publishedAt: row.publishedAt.toISOString(),
  };
}

export function isVersionAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const configured = (process.env.RIN_ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length > 0) {
    return configured.includes(normalized);
  }
  return normalized === 'kawsaranas9@gmail.com';
}

export function isValidPublishToken(headerValue?: string | null): boolean {
  const configured = process.env.RIN_PUBLISH_TOKEN?.trim();
  if (!configured || !headerValue) return false;
  const raw = headerValue.startsWith('Bearer ')
    ? headerValue.slice('Bearer '.length).trim()
    : headerValue.trim();
  const a = Buffer.from(raw, 'utf8');
  const b = Buffer.from(configured, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isNewerOrRollbackAllowed(
  currentVersion: string,
  target: Pick<SignedReleaseManifest, 'version' | 'isRollback' | 'minSupportedVersion'>
): {
  updateAvailable: boolean;
  compatible: boolean;
  isDowngradeBlocked: boolean;
} {
  const cmp = compareSemver(target.version, currentVersion);
  const compatible = compareSemver(currentVersion, target.minSupportedVersion) >= 0;
  if (cmp > 0) {
    return { updateAvailable: true, compatible, isDowngradeBlocked: false };
  }
  if (cmp < 0 && target.isRollback) {
    return { updateAvailable: true, compatible: true, isDowngradeBlocked: false };
  }
  if (cmp < 0 && !target.isRollback) {
    return { updateAvailable: false, compatible: true, isDowngradeBlocked: true };
  }
  return { updateAvailable: false, compatible: true, isDowngradeBlocked: false };
}
