#!/usr/bin/env node
/**
 * RIN Developer Over-The-Air (OTA) Release Publishing & Rollback CLI
 *
 * Examples:
 *   npm run release:publish -- --version 1.1.0 --summary "Improved voice clarity" \
 *     --features "Signed OTA updates|Faster TTS buffering" \
 *     --fixes "Fixed audio pop on interrupt"
 *
 *   npm run release:rollback -- --to 1.0.0
 *
 * Options:
 *   --version <semver>     Target version (defaults to patch bump from src/shared/version.json)
 *   --channel <stable|beta> Release channel (default: stable)
 *   --summary <text>       Short release description
 *   --features <a|b|c>     Pipe-separated list of new features
 *   --fixes <a|b|c>        Pipe-separated list of bug fixes
 *   --min-supported <ver>  Minimum compatible installed version (default: 1.0.0)
 *   --critical             Mark release as critical update
 *   --skip-build           Package existing dist/ without re-running vite build
 *   --remote <url>         Publish manifest to a remote RIN server via RIN_PUBLISH_TOKEN
 *   --rollback --to <ver>  Roll back active stable release to a preserved version
 *   --dry-run              Build and verify signature without writing DB or bumping version.json
 */

import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const ROOT = process.cwd();
const VERSION_FILE = path.join(ROOT, 'src', 'shared', 'version.json');
const PACKAGE_FILE = path.join(ROOT, 'package.json');
const KEYS_DIR = path.join(ROOT, '.rin-keys');
const PRIV_KEY_PATH = path.join(KEYS_DIR, 'ota-private.pem');
const PUB_KEY_PATH = path.join(KEYS_DIR, 'ota-public.pem');
const UPDATES_DIR = path.join(ROOT, 'updates');
const RELEASES_DIR = path.join(UPDATES_DIR, 'releases');
const MANIFEST_FILE = path.join(UPDATES_DIR, 'manifest.json');
const DIST_DIR = path.join(ROOT, 'dist');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function bumpPatch(version) {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return '1.0.1';
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3]) + 1}`;
}

function normalizePem(raw, expectedLabel) {
  let s = String(raw || '').replace(/^\uFEFF/, '').trim();
  for (let i = 0; i < 2; i++) {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('`') && s.endsWith('`'))
    ) {
      s = s.slice(1, -1).trim();
    }
  }
  s = s
    .replace(/\\\\r\\\\n/g, '\n')
    .replace(/\\\\n/g, '\n')
    .replace(/\\\\r/g, '\n')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  const wrap = (b64) =>
    b64.replace(/[^A-Za-z0-9+/=]/g, '').match(/.{1,64}/g)?.join('\n') || '';
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END ([A-Z0-9 ]+)-----/.exec(s);
  if (match) {
    const label = match[1].trim();
    return `-----BEGIN ${label}-----\n${wrap(match[2])}\n-----END ${label}-----\n`;
  }
  const compact = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length >= 40) {
    return `-----BEGIN ${expectedLabel}-----\n${wrap(compact)}\n-----END ${expectedLabel}-----\n`;
  }
  return s;
}

function ensureKeys() {
  const rawPriv = process.env.RIN_UPDATE_PRIVATE_KEY?.trim();
  const rawPub = process.env.RIN_UPDATE_PUBLIC_KEY?.trim();
  if (rawPriv && rawPub) {
    const envPriv = normalizePem(rawPriv, 'PRIVATE KEY');
    const envPub = normalizePem(rawPub, 'PUBLIC KEY');
    const privObj = crypto.createPrivateKey(envPriv);
    const pubObj = crypto.createPublicKey(envPub);
    const der = pubObj.export({ type: 'spki', format: 'der' });
    const spki = Buffer.from(der).toString('base64');
    return {
      privateKeyPem: privObj.export({ type: 'pkcs8', format: 'pem' }).toString('utf8'),
      publicKeySpki: spki,
      keyFingerprint: crypto.createHash('sha256').update(der).digest('hex').slice(0, 16).toUpperCase(),
    };
  }

  fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(PRIV_KEY_PATH) || !fs.existsSync(PUB_KEY_PATH)) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    fs.writeFileSync(PRIV_KEY_PATH, privateKey, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(PUB_KEY_PATH, publicKey, { encoding: 'utf8', mode: 0o644 });
  }
  const priv = fs.readFileSync(PRIV_KEY_PATH, 'utf8');
  const pub = fs.readFileSync(PUB_KEY_PATH, 'utf8');
  const der = crypto.createPublicKey(pub).export({ type: 'spki', format: 'der' });
  const spki = Buffer.from(der).toString('base64');
  return {
    privateKeyPem: priv,
    publicKeySpki: spki,
    keyFingerprint: crypto.createHash('sha256').update(der).digest('hex').slice(0, 16).toUpperCase(),
  };
}

function canonicalPayload(payload) {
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

function mimeForExt(ext) {
  switch (ext.toLowerCase()) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs': return 'application/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json':
    case '.webmanifest': return 'application/manifest+json; charset=utf-8';
    case '.svg': return 'image/svg+xml';
    case '.png': return 'image/png';
    case '.ico': return 'image/x-icon';
    case '.woff2': return 'font/woff2';
    default: return 'application/octet-stream';
  }
}

function packageDist(version) {
  const releaseDir = path.resolve(RELEASES_DIR, version);
  const base = path.resolve(RELEASES_DIR);
  if (!releaseDir.startsWith(base + path.sep)) {
    throw new Error('Release directory escaped updates/releases.');
  }
  fs.mkdirSync(releaseDir, { recursive: true });

  const files = [];
  const assets = {};
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (rel === 'assets/aistudio' || rel === 'src/assets') continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (['.mp4', '.webm', '.mov', '.map'].includes(ext)) continue;
        const raw = fs.readFileSync(abs);
        if (raw.length > 4 * 1024 * 1024) continue;
        const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
        const webPath = `/${rel.replace(/\\/g, '/')}`;
        files.push({ path: webPath, sha256, size: raw.length });
        assets[webPath] = {
          contentType: mimeForExt(ext),
          base64: raw.toString('base64'),
          sha256,
          size: raw.length,
        };
      }
    }
  };

  walk(DIST_DIR);
  files.sort((a, b) => a.path.localeCompare(b.path));

  const json = JSON.stringify({
    version,
    createdAt: new Date().toISOString(),
    fileCount: files.length,
    assets,
  });
  const gzipped = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
  const bundleFile = path.join(releaseDir, 'bundle.json.gz');
  fs.writeFileSync(bundleFile, gzipped);

  return {
    bundleRelPath: path.relative(ROOT, bundleFile),
    bundleSha256: crypto.createHash('sha256').update(gzipped).digest('hex'),
    bundleSize: gzipped.length,
    files,
  };
}

function splitList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw.split('|').map((s) => s.trim()).filter(Boolean);
}

async function createDbClient() {
  const client = new pg.Client({
    host: process.env.SQL_HOST,
    database: process.env.SQL_DB_NAME,
    user: process.env.SQL_USER || process.env.SQL_ADMIN_USER,
    password: process.env.SQL_PASSWORD || process.env.SQL_ADMIN_PASSWORD,
    ssl: false,
  });
  await client.connect();
  return client;
}

async function runRollback(args) {
  const targetVersion = String(args.to || args.rollback || '').trim();
  if (!SEMVER_RE.test(targetVersion)) {
    console.error('Usage: npm run release:rollback -- --to <semver>');
    process.exit(1);
  }
  const keys = ensureKeys();
  const client = await createDbClient();
  try {
    const res = await client.query(
      'SELECT * FROM app_releases WHERE version = $1 LIMIT 1',
      [targetVersion]
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`Release ${targetVersion} not found in database.`);
    }
    const releasedAt = new Date().toISOString();
    const payload = {
      version: row.version,
      channel: row.channel,
      releasedAt,
      summary: row.summary,
      features: Array.isArray(row.features) ? row.features : [],
      fixes: Array.isArray(row.fixes) ? row.fixes : [],
      minSupportedVersion: row.min_supported_version,
      isCritical: Boolean(row.is_critical),
      isRollback: true,
      bundleSha256: row.bundle_sha256,
      bundleSize: Number(row.bundle_size),
      files: Array.isArray(row.files) ? row.files : [],
    };
    const sig = crypto
      .sign(null, Buffer.from(canonicalPayload(payload), 'utf8'), crypto.createPrivateKey(keys.privateKeyPem))
      .toString('base64');

    await client.query('BEGIN');
    await client.query("UPDATE app_releases SET is_active = false, status = 'rolled_back' WHERE is_active = true");
    await client.query(
      "UPDATE app_releases SET is_active = true, is_rollback = true, status = 'stable', signature = $1, public_key_spki = $2, key_fingerprint = $3, published_at = $4 WHERE version = $5",
      [sig, keys.publicKeySpki, keys.keyFingerprint, releasedAt, targetVersion]
    );
    await client.query('COMMIT');

    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    const manifestObj = {
      ...payload,
      status: 'stable',
      isActive: true,
      signature: sig,
      publicKeySpki: keys.publicKeySpki,
      keyFingerprint: keys.keyFingerprint,
      bundleUrl: `/api/updates/packages/${encodeURIComponent(targetVersion)}/bundle`,
    };
    fs.writeFileSync(
      `${MANIFEST_FILE}.tmp`,
      JSON.stringify({ updatedAt: releasedAt, latest: manifestObj }, null, 2),
      'utf8'
    );
    fs.renameSync(`${MANIFEST_FILE}.tmp`, MANIFEST_FILE);
    console.log(`Rolled back active release to v${targetVersion} (key ${keys.keyFingerprint}).`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.rollback) {
    await runRollback(args);
    return;
  }

  const currentMeta = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
  const targetVersion = typeof args.version === 'string' ? args.version.trim() : bumpPatch(currentMeta.version);
  if (!SEMVER_RE.test(targetVersion)) {
    throw new Error(`Invalid semantic version "${targetVersion}". Expected e.g. 1.1.0`);
  }

  const channel = args.channel === 'beta' ? 'beta' : 'stable';
  const summary = typeof args.summary === 'string' && args.summary.trim()
    ? args.summary.trim()
    : `RIN v${targetVersion} maintenance and stability update.`;
  const features = splitList(args.features);
  const fixes = splitList(args.fixes);
  const minSupportedVersion =
    typeof args['min-supported'] === 'string' && SEMVER_RE.test(args['min-supported'].trim())
      ? args['min-supported'].trim()
      : '1.0.0';
  const isCritical = Boolean(args.critical);
  const releasedAt = new Date().toISOString();
  const nextBuild = Number(currentMeta.build || 1) + 1;

  const keys = ensureKeys();

  if (!args['dry-run']) {
    fs.writeFileSync(
      VERSION_FILE,
      `${JSON.stringify({ version: targetVersion, channel, build: nextBuild, releasedAt }, null, 2)}\n`,
      'utf8'
    );
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
    pkg.version = targetVersion;
    fs.writeFileSync(PACKAGE_FILE, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }

  if (!args['skip-build']) {
    console.log(`Building RIN v${targetVersion} (${channel})...`);
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        RIN_BUILD_VERSION: targetVersion,
        RIN_BUILD_CHANNEL: channel,
        RIN_OTA_PUBLIC_KEY_SPKI: keys.publicKeySpki,
      },
    });
  }

  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html not found. Run without --skip-build to produce a release build.');
  }

  console.log(`Packaging and hashing dist/ for v${targetVersion}...`);
  const archived = packageDist(targetVersion);

  const payload = {
    version: targetVersion,
    channel,
    releasedAt,
    summary,
    features,
    fixes,
    minSupportedVersion,
    isCritical,
    isRollback: false,
    bundleSha256: archived.bundleSha256,
    bundleSize: archived.bundleSize,
    files: archived.files,
  };

  const signature = crypto
    .sign(null, Buffer.from(canonicalPayload(payload), 'utf8'), crypto.createPrivateKey(keys.privateKeyPem))
    .toString('base64');

  const manifestEntry = {
    ...payload,
    status: 'stable',
    isActive: true,
    signature,
    publicKeySpki: keys.publicKeySpki,
    keyFingerprint: keys.keyFingerprint,
    bundleUrl: `/api/updates/packages/${encodeURIComponent(targetVersion)}/bundle`,
  };

  if (args['dry-run']) {
    console.log('Dry-run release verified:', {
      version: targetVersion,
      files: archived.files.length,
      bundleBytes: archived.bundleSize,
      bundleSha256: archived.bundleSha256,
      keyFingerprint: keys.keyFingerprint,
    });
    return;
  }

  // Write central manifest atomically
  fs.mkdirSync(UPDATES_DIR, { recursive: true });
  fs.writeFileSync(
    `${MANIFEST_FILE}.tmp`,
    JSON.stringify({ updatedAt: releasedAt, latest: manifestEntry }, null, 2),
    'utf8'
  );
  fs.renameSync(`${MANIFEST_FILE}.tmp`, MANIFEST_FILE);

  // Publish to remote server if --remote provided, else update Cloud SQL PostgreSQL directly
  if (typeof args.remote === 'string' && args.remote.trim()) {
    const token = process.env.RIN_PUBLISH_TOKEN?.trim();
    if (!token) throw new Error('RIN_PUBLISH_TOKEN is required when publishing with --remote.');
    const endpoint = `${args.remote.replace(/\/+$/, '')}/api/updates/publish`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...payload,
        signature,
        publicKeySpki: keys.publicKeySpki,
        keyFingerprint: keys.keyFingerprint,
        bundlePath: archived.bundleRelPath,
      }),
    });
    if (!res.ok) {
      throw new Error(`Remote publish failed (${res.status}): ${await res.text()}`);
    }
    console.log(`Published v${targetVersion} to remote server ${endpoint}.`);
  } else if (process.env.SQL_HOST && process.env.SQL_DB_NAME) {
    const client = await createDbClient();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE app_releases SET is_active = false WHERE is_active = true');
      await client.query(
        `INSERT INTO app_releases (
          version, channel, summary, features, fixes, min_supported_version,
          is_critical, is_rollback, status, is_active, bundle_path, bundle_sha256,
          bundle_size, files, signature, public_key_spki, key_fingerprint,
          published_by, published_at
        ) VALUES (
          $1, $2, $3, $4::jsonb, $5::jsonb, $6,
          $7, false, 'stable', true, $8, $9,
          $10, $11::jsonb, $12, $13, $14,
          $15, $16
        )
        ON CONFLICT (version) DO UPDATE SET
          channel = EXCLUDED.channel,
          summary = EXCLUDED.summary,
          features = EXCLUDED.features,
          fixes = EXCLUDED.fixes,
          min_supported_version = EXCLUDED.min_supported_version,
          is_critical = EXCLUDED.is_critical,
          is_rollback = false,
          status = 'stable',
          is_active = true,
          bundle_path = EXCLUDED.bundle_path,
          bundle_sha256 = EXCLUDED.bundle_sha256,
          bundle_size = EXCLUDED.bundle_size,
          files = EXCLUDED.files,
          signature = EXCLUDED.signature,
          public_key_spki = EXCLUDED.public_key_spki,
          key_fingerprint = EXCLUDED.key_fingerprint,
          published_by = EXCLUDED.published_by,
          published_at = EXCLUDED.published_at`,
        [
          targetVersion,
          channel,
          summary,
          JSON.stringify(features),
          JSON.stringify(fixes),
          minSupportedVersion,
          isCritical,
          archived.bundleRelPath,
          archived.bundleSha256,
          archived.bundleSize,
          JSON.stringify(archived.files),
          signature,
          keys.publicKeySpki,
          keys.keyFingerprint,
          process.env.USER || 'developer-cli',
          releasedAt,
        ]
      );
      await client.query('COMMIT');
      console.log(
        `Published RIN v${targetVersion} (${channel}) to PostgreSQL and updates/manifest.json!`
      );
      console.log(
        `  Bundle: ${archived.bundleRelPath} (${archived.bundleSize} bytes, ${archived.files.length} files)`
      );
      console.log(`  SHA-256: ${archived.bundleSha256}`);
      console.log(`  Ed25519 Key Fingerprint: ${keys.keyFingerprint}`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.end();
    }
  } else {
    console.log(`Packaged RIN v${targetVersion} locally (no SQL_HOST configured): ${archived.bundleRelPath}`);
  }
}

main().catch((err) => {
  console.error('[release:publish] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
