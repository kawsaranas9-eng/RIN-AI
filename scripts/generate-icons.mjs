import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const publicDir = path.resolve(process.cwd(), 'public');
fs.mkdirSync(publicDir, { recursive: true });

// Pure-Node PNG writer using built-in zlib (zero external dependencies)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function renderRinIcon(size, maskable = false) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const maxR = size / 2;
  // Maskable icons keep critical glyph comfortably inside central 72% safe zone
  const coreScale = maskable ? 0.62 : 0.78;
  const ringR1 = maxR * coreScale * 0.88;
  const ringR2 = maxR * coreScale * 0.62;
  const orbR = maxR * coreScale * 0.36;
  const cornerR = maskable ? 0 : size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded-square alpha clip for non-maskable icons; full-bleed for maskable
      let alpha = 1;
      if (cornerR > 0) {
        const ax = Math.max(0, Math.abs(x - cx) - (maxR - cornerR));
        const ay = Math.max(0, Math.abs(y - cy) - (maxR - cornerR));
        const cd = Math.sqrt(ax * ax + ay * ay);
        alpha = clamp01(cornerR - cd + 0.8);
      }

      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const normD = dist / maxR;

      // Deep midnight obsidian background gradient with subtle holographic cyan core glow
      const bgGlow = Math.exp(-normD * normD * 3.1);
      let r = 5 + bgGlow * 14;
      let g = 10 + bgGlow * 42;
      let b = 22 + bgGlow * 86;

      // Outer holographic orbit ring
      const ring1Width = Math.max(1.5, size * 0.022);
      const ring1 = Math.exp(-Math.pow((dist - ringR1) / ring1Width, 2));
      const angle = Math.atan2(dy, dx);
      const arcMod1 = 0.55 + 0.45 * Math.cos(angle * 2 - 0.6);
      r += ring1 * arcMod1 * 68;
      g += ring1 * arcMod1 * 188;
      b += ring1 * arcMod1 * 255;

      // Inner orbital ring
      const ring2Width = Math.max(1.2, size * 0.015);
      const ring2 = Math.exp(-Math.pow((dist - ringR2) / ring2Width, 2));
      const arcMod2 = 0.45 + 0.55 * Math.sin(angle * 3 + 0.9);
      r += ring2 * arcMod2 * 94;
      g += ring2 * arcMod2 * 234;
      b += ring2 * arcMod2 * 212;

      // Luminous inner core sphere
      if (dist < orbR * 1.45) {
        const od = dist / orbR;
        const sphere = clamp01(1 - Math.pow(Math.max(0, od), 2.1));
        const specDx = (dx + orbR * 0.28) / orbR;
        const specDy = (dy + orbR * 0.28) / orbR;
        const spec = Math.exp(-(specDx * specDx + specDy * specDy) * 5.2);
        const halo = Math.exp(-od * od * 1.8) * 0.45;
        r += sphere * 95 + spec * 165 + halo * 52;
        g += sphere * 195 + spec * 155 + halo * 150;
        b += sphere * 255 + spec * 145 + halo * 225;
      }

      // Subtle diamond sparkle nodes along outer ring
      const nodeAngles = [-0.65, 2.49];
      for (const na of nodeAngles) {
        const nx = cx + Math.cos(na) * ringR1;
        const ny = cy + Math.sin(na) * ringR1;
        const nd = Math.sqrt((x - nx) ** 2 + (y - ny) ** 2);
        const spark = Math.exp(-Math.pow(nd / (size * 0.032), 2));
        r += spark * 220;
        g += spark * 245;
        b += spark * 255;
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = Math.min(255, Math.round(r));
      rgba[idx + 1] = Math.min(255, Math.round(g));
      rgba[idx + 2] = Math.min(255, Math.round(b));
      rgba[idx + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <radialGradient id="bg" cx="50%" cy="50%" r="60%">
      <stop offset="0%" stop-color="#13335d"/>
      <stop offset="65%" stop-color="#080e1c"/>
      <stop offset="100%" stop-color="#050810"/>
    </radialGradient>
    <radialGradient id="core" cx="40%" cy="38%" r="58%">
      <stop offset="0%" stop-color="#eefbff"/>
      <stop offset="38%" stop-color="#60c8ff"/>
      <stop offset="100%" stop-color="#2563eb" stop-opacity="0.15"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <circle cx="256" cy="256" r="176" fill="none" stroke="#5cb8ff" stroke-opacity="0.65" stroke-width="10"/>
  <circle cx="256" cy="256" r="124" fill="none" stroke="#5eead4" stroke-opacity="0.6" stroke-width="7" stroke-dasharray="180 65"/>
  <circle cx="256" cy="256" r="78" fill="url(#core)"/>
  <circle cx="395" cy="148" r="14" fill="#d9f5ff"/>
  <circle cx="117" cy="364" r="12" fill="#99f6e4"/>
</svg>
`;

fs.writeFileSync(path.join(publicDir, 'icon.svg'), iconSvg, 'utf8');
fs.writeFileSync(path.join(publicDir, 'pwa-192x192.png'), renderRinIcon(192, false));
fs.writeFileSync(path.join(publicDir, 'pwa-512x512.png'), renderRinIcon(512, false));
fs.writeFileSync(path.join(publicDir, 'pwa-maskable-512x512.png'), renderRinIcon(512, true));
fs.writeFileSync(path.join(publicDir, 'apple-touch-icon.png'), renderRinIcon(180, true));

console.log('Generated RIN PWA icons successfully.');
