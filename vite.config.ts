import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

function readBuildVersionMeta(): { version: string; channel: string } {
  if (process.env.RIN_BUILD_VERSION) {
    return {
      version: process.env.RIN_BUILD_VERSION.trim(),
      channel: process.env.RIN_BUILD_CHANNEL?.trim() || 'stable',
    };
  }
  try {
    const raw = fs.readFileSync(path.resolve(__dirname, 'src/shared/version.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string; channel?: string };
    return {
      version: parsed.version || '1.0.0',
      channel: parsed.channel || 'stable',
    };
  } catch {
    return { version: '1.0.0', channel: 'stable' };
  }
}

function normalizePemPublicKey(raw: string): string {
  let s = raw.replace(/^\uFEFF/, '').trim();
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
  const wrap = (b64: string) =>
    b64.replace(/[^A-Za-z0-9+/=]/g, '').match(/.{1,64}/g)?.join('\n') || '';
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END ([A-Z0-9 ]+)-----/.exec(s);
  if (match) {
    const label = match[1].trim();
    return `-----BEGIN ${label}-----\n${wrap(match[2])}\n-----END ${label}-----\n`;
  }
  const compact = s.replace(/\s+/g, '');
  if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length >= 40) {
    return `-----BEGIN PUBLIC KEY-----\n${wrap(compact)}\n-----END PUBLIC KEY-----\n`;
  }
  return s;
}

function readPublicOtaKeySpki(): string {
  const envPub = process.env.RIN_OTA_PUBLIC_KEY_SPKI?.trim();
  if (envPub) return envPub;
  const rawEnvPem = process.env.RIN_UPDATE_PUBLIC_KEY;
  if (rawEnvPem?.trim()) {
    try {
      const envPem = normalizePemPublicKey(rawEnvPem);
      const der = crypto.createPublicKey(envPem).export({ type: 'spki', format: 'der' });
      return Buffer.from(der).toString('base64');
    } catch {
      // Fall through to local public key file if env formatting is invalid
    }
  }
  const pubFile = path.resolve(__dirname, '.rin-keys/ota-public.pem');
  if (fs.existsSync(pubFile)) {
    try {
      const pem = fs.readFileSync(pubFile, 'utf8');
      const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
      return Buffer.from(der).toString('base64');
    } catch {
      return '';
    }
  }
  return '';
}

export default defineConfig(() => {
  const versionMeta = readBuildVersionMeta();
  const publicKeySpki = readPublicOtaKeySpki();

  return {
    define: {
      __RIN_APP_VERSION__: JSON.stringify(versionMeta.version),
      __RIN_BUILD_CHANNEL__: JSON.stringify(versionMeta.channel),
      __RIN_OTA_PUBLIC_KEY_SPKI__: JSON.stringify(publicKeySpki),
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
          // Stamp built Service Worker cache version cleanly for deterministic OTA swaps
          const distSw = path.resolve(distDir, 'sw.js');
          if (fs.existsSync(distSw)) {
            const content = fs.readFileSync(distSw, 'utf8');
            fs.writeFileSync(
              distSw,
              content.replace(/__RIN_SW_VERSION__/g, versionMeta.version),
              'utf8'
            );
          }
        },
      },
    ],
    // Pre-bundle pre-installed React hook libraries at boot so lazy discovery
    // with HMR disabled cannot split React across mismatched .vite/deps hashes.
    optimizeDeps: {
      include: ['react', 'react-dom', 'react-dom/client', 'lucide-react'],
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
