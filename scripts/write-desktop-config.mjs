#!/usr/bin/env node
/**
 * Writes the non-secret runtime server URL configuration consumed by Electron.
 * Reads ONLY process.env.RIN_SERVER_URL — never reads or embeds API keys, tokens,
 * database credentials, or private keys.
 *
 * Usage:
 *   node scripts/write-desktop-config.mjs [--verify] [--require]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT_DIR, 'electron', 'runtime-config.json');

const args = new Set(process.argv.slice(2));
const shouldVerify = args.has('--verify');
const isRequired = args.has('--require');
const rawUrl = String(process.env.RIN_SERVER_URL || '').trim();

function fail(message) {
  console.error(`[desktop-config] ERROR: ${message}`);
  process.exit(1);
}

function validateUrl(input) {
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    fail('RIN_SERVER_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password) {
    fail('RIN_SERVER_URL must not contain embedded credentials.');
  }

  if (parsed.search || parsed.hash) {
    fail('RIN_SERVER_URL must be a clean origin without query strings or fragments.');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    fail('RIN_SERVER_URL must use https:// (or http://localhost for local development).');
  }

  if (host.startsWith('ais-dev-') && host.endsWith('.run.app')) {
    fail(
      'RIN_SERVER_URL points to a private AI Studio dev URL (redirects to /__cookie_check.html). Publish RIN AI first and use the public HTTPS URL.'
    );
  }

  return parsed.origin;
}

async function verifyLiveServer(origin) {
  let current = origin;
  for (let i = 0; i <= 5; i += 1) {
    let res;
    try {
      res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(10000),
        headers: { Accept: 'text/html' },
      });
    } catch (err) {
      fail(`Could not reach ${current}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        fail(`Server at ${current} returned HTTP ${res.status} without a Location header.`);
      }
      const next = new URL(location, current).href;
      if (new URL(next).pathname.endsWith('/__cookie_check.html')) {
        fail(
          `${origin} redirected to AI Studio's private /__cookie_check.html gate. Publish RIN AI to a publicly accessible HTTPS URL.`
        );
      }
      current = next;
      continue;
    }

    if (res.status >= 400) {
      fail(`Server at ${current} returned HTTP ${res.status}. Ensure RIN AI is deployed and publicly accessible.`);
    }

    const html = await res.text();
    if (!html.trim()) {
      fail(`Server at ${current} returned an empty response (0 bytes).`);
    }

    if (!/id=["']root["']/.test(html)) {
      fail(`Server at ${current} did not return the RIN AI HTML shell (missing #root mount element).`);
    }

    console.log(`[desktop-config] Verified live RIN AI endpoint: ${origin} (HTTP ${res.status}, ${html.length} bytes)`);
    return;
  }

  fail(`Too many redirects while verifying ${origin}.`);
}

async function main() {
  if (!rawUrl) {
    if (isRequired) {
      fail('RIN_SERVER_URL is required when --require is specified.');
    }
    const emptyConfig = { serverUrl: '' };
    fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(emptyConfig, null, 2)}\n`, 'utf8');
    console.log(
      '[desktop-config] RIN_SERVER_URL is not set; wrote empty default serverUrl. The desktop app will open the setup/recovery screen until a public HTTPS URL is configured.'
    );
    return;
  }

  const origin = validateUrl(rawUrl);

  if (shouldVerify) {
    await verifyLiveServer(origin);
  }

  const config = {
    serverUrl: origin,
    configuredAt: new Date().toISOString(),
  };

  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  console.log(`[desktop-config] Wrote electron/runtime-config.json with serverUrl=${origin}`);
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
