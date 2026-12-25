import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';

const CLIPS = [
  {
    name: 'idle',
    input: 'public/assets/aistudio/rin_idle_e68fa20f.mp4',
    output: 'public/assets/aistudio/rin_idle_alpha.webm',
    mode: 'black',
    previewTime: 1.0,
    particleMin: 18,
    particleMax: 185,
  },
  {
    name: 'thinking',
    input: 'public/assets/aistudio/rin_thinking_2b3c31bc.mp4',
    output: 'public/assets/aistudio/rin_thinking_alpha.webm',
    mode: 'gradient',
    previewTime: 1.5,
    particleMin: 26,
    particleMax: 175,
  },
  {
    name: 'talking',
    input: 'public/assets/aistudio/rin_talking_59722d97.mp4',
    output: 'public/assets/aistudio/rin_talking_alpha.webm',
    mode: 'gradient',
    previewTime: 1.5,
    particleMin: 24,
    particleMax: 170,
  },
];

const OUT_W = 540;
const OUT_H = 960;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function buildBackgroundField(rgb, W, H, bgR, bgG, bgB) {
  const sampleW = 48;
  const tmpR = new Uint8Array(sampleW);
  const tmpG = new Uint8Array(sampleW);
  const tmpB = new Uint8Array(sampleW);

  const p20 = (arr, len) => {
    const sub = arr.subarray(0, len);
    sub.sort();
    return sub[Math.floor(len * 0.2)];
  };

  const sLR = new Float32Array(H);
  const sLG = new Float32Array(H);
  const sLB = new Float32Array(H);
  const sRR = new Float32Array(H);
  const sRG = new Float32Array(H);
  const sRB = new Float32Array(H);

  for (let y = 0; y < H; y++) {
    const rowOff = y * W * 3;
    for (let x = 0; x < sampleW; x++) {
      const i = rowOff + x * 3;
      tmpR[x] = rgb[i];
      tmpG[x] = rgb[i + 1];
      tmpB[x] = rgb[i + 2];
    }
    sLR[y] = p20(tmpR, sampleW);
    sLG[y] = p20(tmpG, sampleW);
    sLB[y] = p20(tmpB, sampleW);

    for (let x = 0; x < sampleW; x++) {
      const i = rowOff + (W - 1 - x) * 3;
      tmpR[x] = rgb[i];
      tmpG[x] = rgb[i + 1];
      tmpB[x] = rgb[i + 2];
    }
    sRR[y] = p20(tmpR, sampleW);
    sRG[y] = p20(tmpG, sampleW);
    sRB[y] = p20(tmpB, sampleW);
  }

  const smoothV = (src, dst, rad = 14) => {
    for (let y = 0; y < H; y++) {
      let sum = 0;
      let cnt = 0;
      const y0 = Math.max(0, y - rad);
      const y1 = Math.min(H - 1, y + rad);
      for (let yy = y0; yy <= y1; yy++) {
        sum += src[yy];
        cnt++;
      }
      dst[y] = sum / cnt;
    }
  };

  const tLR = new Float32Array(H);
  const tLG = new Float32Array(H);
  const tLB = new Float32Array(H);
  const tRR = new Float32Array(H);
  const tRG = new Float32Array(H);
  const tRB = new Float32Array(H);
  smoothV(sLR, tLR);
  smoothV(sLG, tLG);
  smoothV(sLB, tLB);
  smoothV(sRR, tRR);
  smoothV(sRG, tRG);
  smoothV(sRB, tRB);

  for (let y = 0; y < H; y++) {
    const ny = y / (H - 1);
    const centerBellY = Math.pow(Math.sin(ny * Math.PI), 0.7);
    const boostR = 8 * centerBellY;
    const boostG = 14 * centerBellY;
    const boostB = 18 * centerBellY;
    for (let x = 0; x < W; x++) {
      const tx = x / (W - 1);
      const bellX = Math.sin(tx * Math.PI);
      const idx = y * W + x;
      bgR[idx] = Math.min(255, tLR[y] * (1 - tx) + tRR[y] * tx + boostR * bellX);
      bgG[idx] = Math.min(255, tLG[y] * (1 - tx) + tRG[y] * tx + boostG * bellX);
      bgB[idx] = Math.min(255, tLB[y] * (1 - tx) + tRB[y] * tx + boostB * bellX);
    }
  }
}

function morphDilate(src, dst, W, H, rad) {
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(H - 1, y + rad);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(W - 1, x + rad);
      let any = 0;
      for (let yy = y0; yy <= y1 && !any; yy++) {
        const ro = yy * W;
        for (let xx = x0; xx <= x1; xx++) {
          if (src[ro + xx]) { any = 1; break; }
        }
      }
      dst[y * W + x] = any;
    }
  }
}

function morphErode(src, dst, W, H, rad) {
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(H - 1, y + rad);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(W - 1, x + rad);
      let all = 1;
      for (let yy = y0; yy <= y1 && all; yy++) {
        const ro = yy * W;
        for (let xx = x0; xx <= x1; xx++) {
          if (!src[ro + xx]) { all = 0; break; }
        }
      }
      dst[y * W + x] = all;
    }
  }
}

function createFrameProcessor(W, H, cfg) {
  const N = W * H;
  const bgR = new Float32Array(N);
  const bgG = new Float32Array(N);
  const bgB = new Float32Array(N);
  const passThrough = new Uint8Array(N);
  const visited = new Uint8Array(N);
  const bodyRaw = new Uint8Array(N);
  const bodyClean = new Uint8Array(N);
  const bodyTmp = new Uint8Array(N);
  const compId = new Int32Array(N);
  const eroded = new Uint8Array(N);
  const edgeMask = new Uint8Array(N);
  const alphaF = new Float32Array(N);
  const blurTmp = new Float32Array(N);
  const queue = new Int32Array(N);
  const isBlack = cfg.mode === 'black';
  const cx = W * 0.5;

  return function processFrame(rgb, rgbaOut) {
    if (isBlack) {
      bgR.fill(0);
      bgG.fill(0);
      bgB.fill(0);
    } else {
      buildBackgroundField(rgb, W, H, bgR, bgG, bgB);
    }

    // Pass 1: Identify exterior background + pure cyan glow haze (strictly protecting RIN's hair, skirt, waist, socks & shoes!)
    for (let y = 0; y < H; y++) {
      const ro = y * W;
      const inLegGapBand = y > H * 0.56 && y < H * 0.91;
      for (let x = 0; x < W; x++) {
        const i = ro + x;
        const o = i * 3;
        const r = rgb[o];
        const g = rgb[o + 1];
        const b = rgb[o + 2];
        const br = bgR[i];
        const bg = bgG[i];
        const bb = bgB[i];

        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const dxCenter = Math.abs(x - cx);

        if (isBlack) {
          // Pure-black clip: protect navy skirt/ribbon/hair and glossy dark edges, swallow black bg & cyan ribbon halos
          const isNavy = b >= 22 && (b - g) >= 10 && (b - g) >= (g - r) - 2;
          const isDarkBg = maxC <= 20;
          const isCyanTail = !isNavy && r < 30 && g < 72 && b < 90 && (g - r) >= 8;
          const isBrightCyanRibbon =
            !isNavy && dxCenter > W * 0.10 && (g - r) > 28 && (b - r) > 38 && (b - g) <= 40 && luma < 245;
          passThrough[i] = isDarkBg || isCyanTail || isBrightCyanRibbon ? 1 : 0;
        } else {
          // On gradient dark teal / midnight-blue clips (thinking, talking):
          // Separate true royal navy/indigo ((b - g) > (g - r)) from teal/cyan floor & background ((g - r) >= (b - g)).
          const dr = r - br;
          const dg = g - bg;
          const db = b - bb;
          const dist = Math.sqrt(dr * dr + dg * dg + db * db);
          const isNavyIndigo =
            b >= 28 && (b - g) >= 15 && (b - r) >= 28 && (b - g) > (g - r) - 2;
          const isWarm = (r - g) >= 3 && r > 30;
          const isWhite = minC > 125;
          const bgLikeHue = r <= g + 4 && g <= b + 4 && (b - g) <= 36;

          const isFlatBg =
            !isNavyIndigo &&
            !isWarm &&
            !isWhite &&
            bgLikeHue &&
            (dist < 62 || (luma < 92 && (g - r) >= 3 && (b - r) >= 12));

          // Bright cyan-blue energy light under the skirt (g - r >= 52, low r) never matches navy skirt pleats
          const isStrongCyanLight =
            !isWarm &&
            !isWhite &&
            (g - r) >= 52 &&
            (b - r) >= 68 &&
            r < 78;

          const isLegGapGlow =
            inLegGapBand &&
            dxCenter < W * 0.04 &&
            !isWarm &&
            !isWhite &&
            r < 56 &&
            g < 104 &&
            b < 138 &&
            (g - r) >= 4 &&
            (b - g) <= 44;

          const allowCyanBypass =
            !isWarm &&
            (isStrongCyanLight ||
              (!isNavyIndigo && (g - r) >= 14 && (b - r) >= 22 && (b - g) <= 38) ||
              (!isNavyIndigo && maxC > 195 && g > r + 26 && b > r + 32 && (b - g) < 34));

          passThrough[i] =
            isFlatBg || isLegGapGlow || allowCyanBypass ? 1 : 0;
        }
      }
    }

    // Pass 2: border-seeded flood-fill marks exterior pixels
    visited.fill(0);
    let qHead = 0;
    let qTail = 0;
    const pushIf = (idx) => {
      if (!visited[idx] && passThrough[idx]) {
        visited[idx] = 1;
        queue[qTail++] = idx;
      }
    };
    for (let x = 0; x < W; x++) {
      pushIf(x);
      pushIf((H - 1) * W + x);
    }
    for (let y = 0; y < H; y++) {
      pushIf(y * W);
      pushIf(y * W + (W - 1));
    }
    // Also seed enclosed background pockets inside looping cyan ribbons & between her thighs/calves
    for (let y = Math.floor(H * 0.52); y < Math.floor(H * 0.90); y++) {
      const ro = y * W;
      for (let x = Math.floor(cx - W * 0.34); x <= Math.floor(cx + W * 0.34); x++) {
        const idx = ro + x;
        const o = idx * 3;
        const r = rgb[o];
        const g = rgb[o + 1];
        const b = rgb[o + 2];
        if (isBlack) {
          if (Math.max(r, g, b) <= 16) pushIf(idx);
        } else if (
          Math.abs(x - cx) <= W * 0.036 &&
          Math.max(r, g, b) < 125 &&
          r < 60 &&
          g > r + 4 &&
          (b - g) <= 46
        ) {
          pushIf(idx);
        }
      }
    }
    while (qHead < qTail) {
      const idx = queue[qHead++];
      const x = idx % W;
      const y = (idx - x) / W;
      if (x > 0) pushIf(idx - 1);
      if (x < W - 1) pushIf(idx + 1);
      if (y > 0) pushIf(idx - W);
      if (y < H - 1) pushIf(idx + W);
    }

    for (let i = 0; i < N; i++) {
      bodyRaw[i] = visited[i] ? 0 : 1;
    }

    // Pass 3: Keep largest connected component (RIN's body) + shoe islands
    compId.fill(0);
    let bestComp = 0;
    let bestSize = 0;
    let curComp = 0;
    const keptComps = new Set();

    for (let i = 0; i < N; i++) {
      if (!bodyRaw[i] || compId[i]) continue;
      curComp++;
      qHead = 0;
      qTail = 0;
      compId[i] = curComp;
      queue[qTail++] = i;
      let minY = H, maxY = 0, minX = W, maxX = 0;
      while (qHead < qTail) {
        const idx = queue[qHead++];
        const x = idx % W;
        const y = (idx - x) / W;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x > 0 && bodyRaw[idx - 1] && !compId[idx - 1]) { compId[idx - 1] = curComp; queue[qTail++] = idx - 1; }
        if (x < W - 1 && bodyRaw[idx + 1] && !compId[idx + 1]) { compId[idx + 1] = curComp; queue[qTail++] = idx + 1; }
        if (y > 0 && bodyRaw[idx - W] && !compId[idx - W]) { compId[idx - W] = curComp; queue[qTail++] = idx - W; }
        if (y < H - 1 && bodyRaw[idx + W] && !compId[idx + W]) { compId[idx + W] = curComp; queue[qTail++] = idx + W; }
      }
      const size = qTail;
      if (size > bestSize) {
        bestSize = size;
        bestComp = curComp;
      }
      const nearShoes = minY > H * 0.86 && maxY < H * 0.995 && maxX > cx - W * 0.16 && minX < cx + W * 0.16;
      if (nearShoes && size > 100) {
        keptComps.add(curComp);
      }
    }
    keptComps.add(bestComp);

    for (let i = 0; i < N; i++) {
      bodyClean[i] = keptComps.has(compId[i]) ? 1 : 0;
    }

    // Pass 4: Smoothly close ONLY the bottom shoe region (separate left & right foot) using
    // dark leather + bright highlight detection + vertical closing (ZERO horizontal comb lines!).
    const shoeY0 = Math.floor(H * 0.905);
    const shoeY1 = Math.floor(H * 0.985);
    const footMinX = Math.floor(cx - W * 0.14);
    const footMaxX = Math.floor(cx + W * 0.15);
    for (let y = shoeY0; y <= shoeY1; y++) {
      const ro = y * W;
      for (let x = footMinX; x <= footMaxX; x++) {
        const i = ro + x;
        const o = i * 3;
        const r = rgb[o];
        const g = rgb[o + 1];
        const b = rgb[o + 2];
        const spread = Math.max(r, g, b) - Math.min(r, g, b);
        const isBlackLeather = !isBlack && spread <= 15 && r < 42 && g < 44 && b < 48;
        const isWhiteGlintOrSock = Math.min(r, g, b) > 90 && spread < 40;
        if (isBlackLeather || isWhiteGlintOrSock) {
          bodyClean[i] = 1;
        }
      }
      // On pure-black idle clip, close ONLY narrow interior leather/highlight gaps (<= 14px)
      // so the real empty space between left & right loafers remains genuinely transparent in every frame.
      if (isBlack) {
        let runStart = -1;
        for (let x = footMinX; x <= footMaxX; x++) {
          const on = bodyClean[ro + x];
          if (on) {
            if (runStart !== -1 && x - runStart <= 8) {
              for (let xx = runStart; xx < x; xx++) bodyClean[ro + xx] = 1;
            }
            runStart = x + 1;
          }
        }
      }
    }

    // Small morphological close strictly inside the foot area to seal glossy glints without square ears
    const closeBox = (yStart, yEnd, xStart, xEnd, rad) => {
      bodyTmp.set(bodyClean);
      for (let y = yStart; y <= yEnd; y++) {
        const y0 = Math.max(yStart, y - rad);
        const y1 = Math.min(yEnd, y + rad);
        for (let x = xStart; x <= xEnd; x++) {
          const x0 = Math.max(xStart, x - rad);
          const x1 = Math.min(xEnd, x + rad);
          let any = 0;
          for (let yy = y0; yy <= y1 && !any; yy++) {
            const ro = yy * W;
            for (let xx = x0; xx <= x1; xx++) {
              if (bodyClean[ro + xx]) { any = 1; break; }
            }
          }
          bodyTmp[y * W + x] = any;
        }
      }
      for (let y = yStart; y <= yEnd; y++) {
        const y0 = Math.max(yStart, y - rad);
        const y1 = Math.min(yEnd, y + rad);
        for (let x = xStart; x <= xEnd; x++) {
          const x0 = Math.max(xStart, x - rad);
          const x1 = Math.min(xEnd, x + rad);
          let all = 1;
          for (let yy = y0; yy <= y1 && all; yy++) {
            const ro = yy * W;
            for (let xx = x0; xx <= x1; xx++) {
              if (!bodyTmp[ro + xx]) { all = 0; break; }
            }
          }
          bodyClean[y * W + x] = all;
        }
      }
    };

    closeBox(shoeY0, shoeY1, footMinX, footMaxX, 2);

    // Fill ONLY tiny enclosed interior holes (<= 450px, e.g. pupils, hair specks, shoe glints)
    // so large background pockets enclosed by looping ribbons or between calves stay genuinely transparent!
    compId.fill(0);
    curComp = 0;
    for (let i = 0; i < N; i++) {
      if (bodyClean[i] || compId[i]) continue;
      curComp++;
      qHead = 0;
      qTail = 0;
      compId[i] = curComp;
      queue[qTail++] = i;
      let touchesBorder = false;
      let minX = W, maxX = 0, minY = H, maxY = 0;
      while (qHead < qTail) {
        const idx = queue[qHead++];
        const x = idx % W;
        const y = (idx - x) / W;
        if (x === 0 || x === W - 1 || y === 0 || y === H - 1) touchesBorder = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x > 0 && !bodyClean[idx - 1] && !compId[idx - 1]) { compId[idx - 1] = curComp; queue[qTail++] = idx - 1; }
        if (x < W - 1 && !bodyClean[idx + 1] && !compId[idx + 1]) { compId[idx + 1] = curComp; queue[qTail++] = idx + 1; }
        if (y > 0 && !bodyClean[idx - W] && !compId[idx - W]) { compId[idx - W] = curComp; queue[qTail++] = idx - W; }
        if (y < H - 1 && !bodyClean[idx + W] && !compId[idx + W]) { compId[idx + W] = curComp; queue[qTail++] = idx + W; }
      }
      const inTorsoSkirt = minY > H * 0.34 && maxY < H * 0.56 && minX > W * 0.22 && maxX < W * 0.78;
      const inLegGapCenter =
        minY > H * 0.52 && maxY < H * 0.95 && minX > cx - W * 0.06 && maxX < cx + W * 0.06;
      const limit = inLegGapCenter ? 0 : inTorsoSkirt ? 3500 : isBlack ? 60 : 450;
      if (!touchesBorder && qTail <= limit) {
        for (let k = 0; k < qTail; k++) {
          bodyClean[queue[k]] = 1;
        }
      }
    }

    // Identify pure interior (erode 1) and 1px outer ring
    eroded.fill(0);
    edgeMask.fill(0);
    for (let y = 1; y < H - 1; y++) {
      const ro = y * W;
      for (let x = 1; x < W - 1; x++) {
        const i = ro + x;
        if (bodyClean[i]) {
          eroded[i] =
            bodyClean[i - 1] && bodyClean[i + 1] && bodyClean[i - W] && bodyClean[i + W] ? 1 : 0;
        } else if (bodyClean[i - 1] || bodyClean[i + 1] || bodyClean[i - W] || bodyClean[i + W]) {
          edgeMask[i] = 1;
        }
      }
    }

    // Pass 5: Build smooth float alpha (solid character + translucent luminous cyan particles/ribbons)
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const r = rgb[o];
      const g = rgb[o + 1];
      const b = rgb[o + 2];
      const br = bgR[i];
      const bg = bgG[i];
      const bb = bgB[i];

      const dr = r - br;
      const dg = g - bg;
      const db = b - bb;
      const maxDelta = Math.max(dr, dg, db);
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const bgLuma = 0.2126 * br + 0.7152 * bg + 0.0722 * bb;
      const dLuma = luma - bgLuma;

      if (eroded[i]) {
        alphaF[i] = 1.0;
      } else if (bodyClean[i]) {
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        alphaF[i] = isBlack
          ? clamp((Math.max(r, g, b) - 8) / 30, 0.76, 1.0)
          : clamp((dist - 16) / 30, 0.74, 1.0);
      } else {
        // Exterior glowing cyan particles & ribbons ONLY (zero black/teal shadow halos!)
        const glowEnergy = Math.max(dLuma, maxDelta * 0.85);
        const isTrueGlow =
          glowEnergy > cfg.particleMin &&
          (b > r + 14 || g > r + 12 || dLuma > cfg.particleMin + 14);
        if (isTrueGlow) {
          const t = clamp((glowEnergy - cfg.particleMin) / (cfg.particleMax - cfg.particleMin), 0, 1);
          alphaF[i] = Math.pow(t, 0.82);
        } else if (edgeMask[i] && maxDelta > 30) {
          alphaF[i] = 0.35;
        } else {
          alphaF[i] = 0.0;
        }
      }
    }

    // Pass 6: Anti-aliased separable alpha smoothing (never touches solid interior)
    for (let y = 0; y < H; y++) {
      const ro = y * W;
      for (let x = 0; x < W; x++) {
        const i = ro + x;
        if (eroded[i]) { blurTmp[i] = 1.0; continue; }
        const a = alphaF[i];
        const l = x > 0 ? alphaF[i - 1] : a;
        const r = x < W - 1 ? alphaF[i + 1] : a;
        blurTmp[i] = l * 0.22 + a * 0.56 + r * 0.22;
      }
    }

    for (let y = 0; y < H; y++) {
      const ro = y * W;
      const uo = Math.max(0, y - 1) * W;
      const do_ = Math.min(H - 1, y + 1) * W;
      for (let x = 0; x < W; x++) {
        const i = ro + x;
        const o3 = i * 3;
        const o4 = i * 4;
        const r = rgb[o3];
        const g = rgb[o3 + 1];
        const b = rgb[o3 + 2];

        const a = eroded[i]
          ? 1.0
          : blurTmp[uo + x] * 0.22 + blurTmp[i] * 0.56 + blurTmp[do_ + x] * 0.22;

        if (a < 0.015) {
          rgbaOut[o4] = 0;
          rgbaOut[o4 + 1] = 0;
          rgbaOut[o4 + 2] = 0;
          rgbaOut[o4 + 3] = 0;
        } else if (!bodyClean[i]) {
          // Pure particle/ribbon unmix: lift RGB away from bg so glow renders clean over any color
          const br = bgR[i];
          const bg = bgG[i];
          const bb = bgB[i];
          const invA = 1 / Math.max(a, 0.35);
          rgbaOut[o4] = clamp(Math.round((r - br) * invA), 0, 255);
          rgbaOut[o4 + 1] = clamp(Math.round((g - bg) * invA), 0, 255);
          rgbaOut[o4 + 2] = clamp(Math.round((b - bb) * invA), 0, 255);
          rgbaOut[o4 + 3] = clamp(Math.round(a * 255), 0, 255);
        } else if (a < 0.98 && !isBlack) {
          const br = bgR[i];
          const bg = bgG[i];
          const bb = bgB[i];
          const invA = 1 / Math.max(a, 0.5);
          rgbaOut[o4] = clamp(Math.round(br + (r - br) * invA), 0, 255);
          rgbaOut[o4 + 1] = clamp(Math.round(bg + (g - bg) * invA), 0, 255);
          rgbaOut[o4 + 2] = clamp(Math.round(bb + (b - bb) * invA), 0, 255);
          rgbaOut[o4 + 3] = clamp(Math.round(a * 255), 0, 255);
        } else {
          rgbaOut[o4] = r;
          rgbaOut[o4 + 1] = g;
          rgbaOut[o4 + 2] = b;
          rgbaOut[o4 + 3] = clamp(Math.round(a * 255), 0, 255);
        }
      }
    }
  };
}

function makeCheckerComposite(rgba, W, H, outPath) {
  const comp = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const o4 = i * 4;
      const o3 = i * 3;
      const tile = ((Math.floor(x / 18) + Math.floor(y / 18)) & 1) === 0;
      const bgR = tile ? 210 : 120;
      const bgG = tile ? 90 : 140;
      const bgB = tile ? 180 : 165;
      const a = rgba[o4 + 3] / 255;
      comp[o3] = Math.round(rgba[o4] * a + bgR * (1 - a));
      comp[o3 + 1] = Math.round(rgba[o4 + 1] * a + bgG * (1 - a));
      comp[o3 + 2] = Math.round(rgba[o4 + 2] * a + bgB * (1 - a));
    }
  }
  const ff = spawn(
    'ffmpeg',
    [
      '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-i', 'pipe:0',
      '-vframes', '1', outPath,
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] }
  );
  return new Promise((resolve, reject) => {
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg fail ' + code))));
    ff.stdin.end(comp);
  });
}

async function runPreview() {
  fs.mkdirSync('.tmp_rin_preview', { recursive: true });
  for (const cfg of CLIPS) {
    const t0 = performance.now();
    const rgb = execSync(
      `ffmpeg -ss ${cfg.previewTime} -i ${cfg.input} -vframes 1 -vf scale=${OUT_W}:${OUT_H}:flags=lanczos -f rawvideo -pix_fmt rgb24 pipe:1 2>/dev/null`,
      { maxBuffer: 10 * 1024 * 1024 }
    );
    const rgba = Buffer.alloc(OUT_W * OUT_H * 4);
    const proc = createFrameProcessor(OUT_W, OUT_H, cfg);
    proc(rgb, rgba);
    let transparentPx = 0;
    let opaquePx = 0;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] < 10) transparentPx++;
      else if (rgba[i] > 240) opaquePx++;
    }
    const outPath = `.tmp_rin_preview/cutout_v3_${cfg.name}.png`;
    await makeCheckerComposite(rgba, OUT_W, OUT_H, outPath);
    console.log(
      `PREVIEW_V3 ${cfg.name}: ${Math.round(performance.now() - t0)}ms | transparent=${((transparentPx / (OUT_W * OUT_H)) * 100).toFixed(1)}% | opaque=${((opaquePx / (OUT_W * OUT_H)) * 100).toFixed(1)}% -> ${outPath}`
    );
  }
}

async function runEncode() {
  for (const cfg of CLIPS) {
    const t0 = performance.now();
    const frameSize = OUT_W * OUT_H * 3;
    const rgba = Buffer.alloc(OUT_W * OUT_H * 4);
    const proc = createFrameProcessor(OUT_W, OUT_H, cfg);

    const dec = spawn(
      'ffmpeg',
      [
        '-v', 'error',
        '-i', cfg.input,
        '-an',
        '-vf', `scale=${OUT_W}:${OUT_H}:flags=lanczos`,
        '-r', '24',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );

    const enc = spawn(
      'ffmpeg',
      [
        '-y',
        '-v', 'error',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgba',
        '-s', `${OUT_W}x${OUT_H}`,
        '-r', '24',
        '-i', 'pipe:0',
        '-an',
        '-c:v', 'libvpx-vp9',
        '-pix_fmt', 'yuva420p',
        '-b:v', '0',
        '-crf', '28',
        '-g', '48',
        '-cpu-used', '5',
        '-row-mt', '1',
        '-deadline', 'good',
        '-auto-alt-ref', '0',
        '-metadata:s:v:0', 'alpha_mode=1',
        cfg.output,
      ],
      { stdio: ['pipe', 'ignore', 'inherit'] }
    );

    let carry = Buffer.alloc(0);
    let frames = 0;

    for await (const chunk of dec.stdout) {
      carry = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      while (carry.length >= frameSize) {
        const frame = carry.subarray(0, frameSize);
        carry = carry.subarray(frameSize);
        proc(frame, rgba);
        if (!enc.stdin.write(rgba)) {
          await new Promise((r) => enc.stdin.once('drain', r));
        }
        frames++;
      }
    }

    enc.stdin.end();
    await new Promise((resolve, reject) => {
      enc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`enc exit ${code}`))));
    });

    const sz = fs.statSync(cfg.output).size;
    console.log(
      `ENCODED ${cfg.name}: ${frames} frames in ${((performance.now() - t0) / 1000).toFixed(1)}s -> ${(sz / 1024 / 1024).toFixed(2)} MB (${cfg.output})`
    );
  }
}

const isPreview = process.argv.includes('--preview');
(isPreview ? runPreview() : runEncode()).catch((e) => {
  console.error('REMOVE_BG_ERR:', e);
  process.exit(1);
});
