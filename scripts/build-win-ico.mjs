#!/usr/bin/env node
/**
 * Converts RIN's existing 512x512 PNG icon (public/favicon.ico or public/pwa-512x512.png)
 * into a genuine multi-resolution Windows .ico file (16, 24, 32, 48, 64, 128, 256 px)
 * and a 512x512 PNG copy in electron/build/.
 *
 * Uses only built-in Node.js modules (fs, path, zlib) — zero external dependencies.
 */

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, 'electron', 'build');
const SOURCE_CANDIDATES = [
  path.join(ROOT, 'public', 'favicon.ico'),
  path.join(ROOT, 'public', 'pwa-512x512.png'),
];
const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed CRC-32 table for PNG chunk generation
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Source icon is not a valid PNG.');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}).`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const raw = new Uint8Array(width * height * bpp);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = inflated[rowStart + x];
      const left = x >= bpp ? raw[outStart + x - bpp] : 0;
      const up = y > 0 ? raw[outStart - stride + x] : 0;
      const upLeft = (y > 0 && x >= bpp) ? raw[outStart - stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      raw[outStart + x] = recon;
    }
  }

  // Convert to RGBA for consistent downsampling
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = raw[i * bpp];
    rgba[i * 4 + 1] = raw[i * bpp + 1];
    rgba[i * 4 + 2] = raw[i * bpp + 2];
    rgba[i * 4 + 3] = bpp === 4 ? raw[i * bpp + 3] : 255;
  }
  return { width, height, rgba };
}

function downsampleRgba(src, dstSize) {
  const { width, height, rgba } = src;
  const out = new Uint8Array(dstSize * dstSize * 4);
  const scaleX = width / dstSize;
  const scaleY = height / dstSize;

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = Math.floor(dy * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(height, Math.ceil((dy + 1) * scaleY)));
    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = Math.floor(dx * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(width, Math.ceil((dx + 1) * scaleX)));
      let r = 0, g = 0, b = 0, a = 0, count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const si = (sy * width + sx) * 4;
          r += rgba[si];
          g += rgba[si + 1];
          b += rgba[si + 2];
          a += rgba[si + 3];
          count++;
        }
      }
      const di = (dy * dstSize + dx) * 4;
      out[di] = Math.round(r / count);
      out[di + 1] = Math.round(g / count);
      out[di + 2] = Math.round(b / count);
      out[di + 3] = Math.round(a / count);
    }
  }
  return out;
}

function encodeRgbaPng(size, rgba) {
  const stride = size * 4;
  const scanlines = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    scanlines[y * (stride + 1)] = 0; // filter None
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(
      scanlines,
      y * (stride + 1) + 1
    );
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(scanlines, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let dataOffset = 6 + dir.length;

  entries.forEach((entry, idx) => {
    const o = idx * 16;
    dir[o] = entry.size >= 256 ? 0 : entry.size;
    dir[o + 1] = entry.size >= 256 ? 0 : entry.size;
    dir[o + 2] = 0; // palette count
    dir[o + 3] = 0; // reserved
    dir.writeUInt16LE(1, o + 4); // color planes
    dir.writeUInt16LE(32, o + 6); // bits per pixel
    dir.writeUInt32LE(entry.png.length, o + 8);
    dir.writeUInt32LE(dataOffset, o + 12);
    dataOffset += entry.png.length;
  });

  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

function main() {
  const sourcePath = SOURCE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!sourcePath) {
    throw new Error('Could not find source icon (public/favicon.ico or public/pwa-512x512.png).');
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const sourceBuf = fs.readFileSync(sourcePath);
  const decoded = decodePng(sourceBuf);

  const entries = ICON_SIZES.map((size) => ({
    size,
    png: encodeRgbaPng(size, downsampleRgba(decoded, size)),
  }));

  const icoBuf = buildIco(entries);
  const icoPath = path.join(OUT_DIR, 'icon.ico');
  const pngPath = path.join(OUT_DIR, 'icon.png');
  fs.writeFileSync(icoPath, icoBuf);
  fs.writeFileSync(pngPath, sourceBuf);

  console.log(`Generated Windows icon from ${path.relative(ROOT, sourcePath)}:`);
  console.log(`  ${path.relative(ROOT, icoPath)} (${icoBuf.length} bytes, sizes: ${ICON_SIZES.join(', ')} px)`);
  console.log(`  ${path.relative(ROOT, pngPath)} (${sourceBuf.length} bytes, ${decoded.width}x${decoded.height})`);
}

main();
