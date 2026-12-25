import { useEffect, useRef, type RefObject } from 'react';
import { DEFAULT_THEME, hexToRgbTuple, type RinThemeConfig } from '../shared/theme.ts';
import { RIN_EXPRESSIONS, type RinExpression } from '../shared/types.ts';

export type CoreState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

interface RinCoreVisualizerProps {
  state: CoreState;
  expression?: RinExpression;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
  theme?: RinThemeConfig;
  sizeClassName?: string;
}

interface CoreParticle {
  theta: number;
  phi: number;
  radiusOffset: number;
  speed: number;
  size: number;
  phase: number;
  layer: number;
}

const PARTICLE_COUNT = 136;

function createParticles(): CoreParticle[] {
  const list: CoreParticle[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    const y = 1 - (i / (PARTICLE_COUNT - 1)) * 2;
    const phi = Math.acos(Math.max(-1, Math.min(1, y)));
    const theta = golden * i;
    list.push({
      theta,
      phi,
      radiusOffset: (Math.sin(i * 12.9898) * 0.5 + 0.5) * 0.24 - 0.08,
      speed: 0.13 + (i % 7) * 0.028,
      size: 0.95 + (i % 5) * 0.36,
      phase: (i * 0.73) % (Math.PI * 2),
      layer: i % 3 === 0 ? 1 : 0,
    });
  }
  return list;
}

// 3D Octahedron vertices & edges for inner holographic entity wireframe
const OCTA_VERTS: Array<[number, number, number]> = [
  [0, 1, 0],
  [1, 0, 0],
  [0, 0, 1],
  [-1, 0, 0],
  [0, 0, -1],
  [0, -1, 0],
];

const OCTA_EDGES: Array<[number, number]> = [
  [0, 1], [0, 2], [0, 3], [0, 4],
  [5, 1], [5, 2], [5, 3], [5, 4],
  [1, 2], [2, 3], [3, 4], [4, 1],
];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function blendTuple(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

export function RinCoreVisualizer({
  state,
  expression = 'calm',
  inputAnalyserRef,
  outputAnalyserRef,
  theme = DEFAULT_THEME,
  sizeClassName = 'h-[235px] w-[235px] sm:h-[290px] sm:w-[290px] md:h-[330px] md:w-[330px] lg:h-[360px] lg:w-[360px]',
}: RinCoreVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<CoreState>(state);
  const expressionRef = useRef<RinExpression>(expression);
  const themeRef = useRef<RinThemeConfig>(theme);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    expressionRef.current = expression;
  }, [expression]);

  useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const particles = createParticles();
    const freqBuffer = new Uint8Array(128);
    const timeBuffer = new Uint8Array(128);

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let smoothedAmp = 0;
    let phase = 0;
    let lastTime = performance.now();

    const curPrimary = hexToRgbTuple(themeRef.current.corePrimary, [92, 184, 255]);
    const curSecondary = hexToRgbTuple(themeRef.current.coreSecondary, [56, 132, 232]);
    const curCore = hexToRgbTuple(themeRef.current.coreAccent, [226, 244, 255]);
    let curGlow = themeRef.current.glowIntensity || 1;
    let curExprSpeed = 1;
    let curExprGlow = 1;
    let curExprEnergy = 0.25;
    let curLatticeBoost = 1;
    let curTiltAmp = 0.16;

    let pendingResizeRaf = 0;
    const applyResize = () => {
      pendingResizeRaf = 0;
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };

    const scheduleResize = () => {
      if (!pendingResizeRaf) {
        pendingResizeRaf = requestAnimationFrame(applyResize);
      }
    };

    const ro = new ResizeObserver(scheduleResize);
    ro.observe(canvas);
    applyResize();

    const draw = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const curState = stateRef.current;
      const curTheme = themeRef.current;
      const exprMeta = RIN_EXPRESSIONS[expressionRef.current] || RIN_EXPRESSIONS.calm;
      const isLight = curTheme.mode === 'light';

      const baseP = hexToRgbTuple(curTheme.corePrimary, [92, 184, 255]);
      const baseS = hexToRgbTuple(curTheme.coreSecondary, [56, 132, 232]);
      const baseC = hexToRgbTuple(curTheme.coreAccent, [226, 244, 255]);

      // Apply subtle expression tint blended cleanly with the active theme palette
      const exprP = blendTuple(baseP, exprMeta.tintRgb, exprMeta.tintMix);
      const exprS = blendTuple(baseS, exprMeta.tintRgb, exprMeta.tintMix * 0.48);

      const listeningShift: [number, number, number] = [94, 234, 212];
      const thinkingShift: [number, number, number] = [148, 166, 255];

      const targetP =
        curState === 'listening'
          ? blendTuple(exprP, listeningShift, 0.42)
          : curState === 'thinking' || curState === 'connecting'
            ? blendTuple(exprP, thinkingShift, 0.34)
            : exprP;
      const targetS =
        curState === 'speaking' ? blendTuple(exprS, exprP, 0.38) : exprS;
      const targetC =
        curState === 'listening'
          ? blendTuple(baseC, [204, 251, 241], 0.35)
          : blendTuple(baseC, exprMeta.tintRgb, exprMeta.tintMix * 0.25);

      const blend = Math.min(1, dt * 3.4);
      for (let i = 0; i < 3; i++) {
        curPrimary[i] = lerp(curPrimary[i], targetP[i], blend);
        curSecondary[i] = lerp(curSecondary[i], targetS[i], blend);
        curCore[i] = lerp(curCore[i], targetC[i], blend);
      }
      curExprSpeed = lerp(curExprSpeed, exprMeta.speedMult, blend);
      curExprGlow = lerp(curExprGlow, exprMeta.glowMult, blend);
      curExprEnergy = lerp(curExprEnergy, exprMeta.energy, blend);
      curLatticeBoost = lerp(curLatticeBoost, exprMeta.latticeBoost, blend);
      curTiltAmp = lerp(curTiltAmp, exprMeta.tiltAmp, blend);
      curGlow = lerp(
        curGlow,
        Math.max(0.25, Math.min(1.65, (curTheme.glowIntensity || 1) * curExprGlow)),
        blend
      );

      const rgbP = `${Math.round(curPrimary[0])}, ${Math.round(curPrimary[1])}, ${Math.round(curPrimary[2])}`;
      const rgbS = `${Math.round(curSecondary[0])}, ${Math.round(curSecondary[1])}, ${Math.round(curSecondary[2])}`;
      const rgbC = `${Math.round(curCore[0])}, ${Math.round(curCore[1])}, ${Math.round(curCore[2])}`;

      const activeAnalyser =
        curState === 'speaking'
          ? outputAnalyserRef.current || inputAnalyserRef.current
          : curState === 'listening'
            ? inputAnalyserRef.current || outputAnalyserRef.current
            : null;

      let rawAmp = 0;
      let hasLiveAudio = false;
      if (activeAnalyser) {
        try {
          activeAnalyser.getByteFrequencyData(freqBuffer);
          activeAnalyser.getByteTimeDomainData(timeBuffer);
          let sum = 0;
          const bins = Math.min(64, freqBuffer.length);
          for (let i = 1; i < bins; i++) sum += freqBuffer[i];
          rawAmp = sum / ((bins - 1) * 255);
          hasLiveAudio = true;
        } catch {
          hasLiveAudio = false;
        }
      }

      const attack = rawAmp > smoothedAmp ? 18 : 6;
      smoothedAmp = lerp(smoothedAmp, rawAmp, Math.min(1, dt * attack));

      const animMult =
        curTheme.animationStyle === 'pulse'
          ? 1.3
          : curTheme.animationStyle === 'orbital'
            ? 1.15
            : curTheme.animationStyle === 'calm'
              ? 0.65
              : 1.0;

      const motionSpeed =
        (reducedMotion
          ? 0.18
          : curState === 'speaking'
            ? 1.48 + smoothedAmp * 2.1
            : curState === 'listening'
              ? 1.12 + smoothedAmp * 1.5
              : curState === 'thinking' || curState === 'connecting'
                ? 1.35
                : 0.44 + curExprEnergy * 0.28) *
        animMult *
        curExprSpeed;
      phase += dt * motionSpeed;

      const w = canvas.width;
      const h = canvas.height;
      const cx = w / 2;
      // Subtle buoyant bob for warm/excited/playful expressions
      const bobAmp =
        reducedMotion
          ? 0
          : (curExprEnergy > 0.55 ? 0.012 * curExprEnergy : 0.004) * Math.min(w, h);
      const cy = h / 2 + Math.sin(phase * 1.6) * bobAmp;

      const baseR = Math.min(w, h) * 0.268;
      const breatheAmp =
        curTheme.animationStyle === 'pulse'
          ? 0.052
          : curTheme.animationStyle === 'calm'
            ? 0.02
            : 0.03 + curExprEnergy * 0.016;
      const breathe = Math.sin(phase * (curTheme.animationStyle === 'pulse' ? 2.0 : 1.2)) * breatheAmp;
      const reactiveBoost = smoothedAmp * (curState === 'speaking' ? 0.26 : 0.2);
      const sphereR = baseR * (1 + breathe + reactiveBoost);
      const alphaScale = isLight ? 0.85 : 1.0;

      ctx.clearRect(0, 0, w, h);

      // 1. Deep multi-layer volumetric holographic aura
      const haloR = sphereR * (1.88 + smoothedAmp * 0.42 + curExprEnergy * 0.12);
      const halo = ctx.createRadialGradient(cx, cy, sphereR * 0.12, cx, cy, haloR);
      halo.addColorStop(
        0,
        `rgba(${rgbP}, ${Math.min(0.68, (0.26 + smoothedAmp * 0.25 + curExprEnergy * 0.06) * curGlow * alphaScale)})`
      );
      halo.addColorStop(
        0.34,
        `rgba(${rgbS}, ${Math.min(0.42, (0.14 + smoothedAmp * 0.14) * curGlow * alphaScale)})`
      );
      halo.addColorStop(0.68, `rgba(${rgbP}, ${0.035 * curGlow * alphaScale})`);
      halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
      ctx.fill();

      // 2. Precision holographic outer telemetry arcs & micro ticks
      const outerArcR = sphereR * 1.44;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.strokeStyle = `rgba(${rgbP}, ${(0.22 + smoothedAmp * 0.24) * alphaScale})`;
      ctx.lineWidth = Math.max(0.9, w * 0.002);
      const arcSegments = [
        { a0: phase * 0.22, len: 1.05 },
        { a0: phase * 0.22 + Math.PI * 0.72, len: 0.78 },
        { a0: phase * 0.22 + Math.PI * 1.44, len: 0.92 },
      ];
      for (const seg of arcSegments) {
        ctx.beginPath();
        ctx.arc(0, 0, outerArcR, seg.a0, seg.a0 + seg.len);
        ctx.stroke();
      }
      // Subtle counter-rotating tick marks
      const tickCount = 36;
      const tickRot = -phase * 0.14;
      ctx.strokeStyle = `rgba(${rgbC}, ${(0.14 + smoothedAmp * 0.16) * alphaScale})`;
      ctx.lineWidth = Math.max(0.7, w * 0.0014);
      for (let i = 0; i < tickCount; i++) {
        const a = tickRot + (i / tickCount) * Math.PI * 2;
        const isMajor = i % 6 === 0;
        const r0 = outerArcR + (isMajor ? -sphereR * 0.055 : -sphereR * 0.025);
        const r1 = outerArcR + (isMajor ? sphereR * 0.04 : sphereR * 0.015);
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
        ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
        ctx.stroke();
      }
      ctx.restore();

      // Use additive light blending on dark canvas for genuine holographic luminescence
      ctx.save();
      if (!isLight) {
        ctx.globalCompositeOperation = 'lighter';
      }

      // 3. Harmonic plasma wave rings (voice-reactive)
      const waveCount = 104;
      const waveBaseR = sphereR * 1.15;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= waveCount; i++) {
        const idx = i % waveCount;
        const angle = (idx / waveCount) * Math.PI * 2;
        let energy = 0;
        if (hasLiveAudio) {
          const bin = Math.floor((idx / waveCount) * 48) % 48;
          const mirrorBin = bin < 24 ? bin : 47 - bin;
          energy = (freqBuffer[mirrorBin + 1] / 255) * baseR * (curState === 'speaking' ? 0.36 : 0.26);
        } else {
          energy =
            (Math.sin(angle * 4 + phase * 1.9) * 0.55 +
              Math.cos(angle * 7 - phase * 1.2) * 0.45) *
            baseR *
            (curState === 'idle' ? 0.016 + curExprEnergy * 0.02 : 0.045);
        }
        const r = waveBaseR + energy;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = `rgba(${rgbP}, ${Math.min(0.95, (0.34 + smoothedAmp * 0.46) * alphaScale)})`;
      ctx.lineWidth = Math.max(1.2, w * 0.003);
      ctx.shadowColor = `rgba(${rgbP}, ${Math.min(1, 0.72 * curGlow)})`;
      ctx.shadowBlur = w * 0.028 * curGlow;
      ctx.stroke();
      ctx.restore();

      // Secondary counter-phase harmonic ribbon
      ctx.save();
      ctx.beginPath();
      const outerWaveR = sphereR * (1.27 + smoothedAmp * 0.06);
      for (let i = 0; i <= waveCount; i++) {
        const idx = i % waveCount;
        const angle = (idx / waveCount) * Math.PI * 2;
        const td = hasLiveAudio ? (timeBuffer[idx % timeBuffer.length] - 128) / 128 : 0;
        const wobble = hasLiveAudio
          ? td * baseR * 0.26
          : Math.sin(angle * 5 - phase * 1.45) * baseR * (0.018 + curExprEnergy * 0.018);
        const r = outerWaveR + wobble;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = `rgba(${rgbS}, ${(0.22 + smoothedAmp * 0.28) * alphaScale})`;
      ctx.lineWidth = Math.max(0.85, w * 0.0019);
      ctx.stroke();
      ctx.restore();

      // 4. Visualizer Style Geometry (Sphere / Rings / Helix)
      if (curTheme.visualizerStyle === 'rings') {
        const ringScales = [0.64, 0.86, 1.06, 1.24, 1.38];
        ringScales.forEach((sc, idx) => {
          ctx.save();
          ctx.beginPath();
          const segs = 96;
          for (let i = 0; i <= segs; i++) {
            const angle =
              (i / segs) * Math.PI * 2 +
              phase * (idx % 2 === 0 ? 0.35 : -0.28) * (idx + 1) * 0.38;
            const mod = hasLiveAudio
              ? (freqBuffer[(i + idx * 5) % 48] / 255) * baseR * 0.14
              : Math.sin(angle * (3 + idx) + phase * 1.5) * baseR * 0.025;
            const rr = sphereR * sc * 0.9 + mod;
            const x = cx + Math.cos(angle) * rr;
            const y = cy + Math.sin(angle) * rr;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.closePath();
          ctx.strokeStyle =
            idx % 2 === 0
              ? `rgba(${rgbP}, ${Math.min(0.92, (0.25 + (idx === 2 ? 0.24 : 0) + smoothedAmp * 0.35) * alphaScale)})`
              : `rgba(${rgbS}, ${Math.min(0.85, (0.2 + smoothedAmp * 0.26) * alphaScale)})`;
          ctx.lineWidth = Math.max(1.0, w * (idx === 2 ? 0.0036 : 0.002));
          ctx.stroke();
          ctx.restore();
        });
      } else if (curTheme.visualizerStyle === 'helix') {
        for (let strand = 0; strand < 2; strand++) {
          ctx.save();
          const pts = 76;
          for (let i = 0; i < pts; i++) {
            const t = i / (pts - 1);
            const y = cy + (t - 0.5) * sphereR * 2.15;
            const ang = t * Math.PI * 4.5 + phase * 1.32 + strand * Math.PI;
            const bin = hasLiveAudio ? freqBuffer[i % 48] / 255 : 0;
            const rad = sphereR * (0.56 + bin * 0.28) * (0.42 + Math.sin(t * Math.PI) * 0.58);
            const x = cx + Math.cos(ang) * rad;
            const z = Math.sin(ang);
            const alpha = (0.3 + (z + 1) * 0.35) * (0.75 + smoothedAmp * 0.4) * alphaScale;
            const size = Math.max(1.2, w * (0.0042 + (z + 1) * 0.0028 + bin * 0.0036));
            ctx.fillStyle = strand === 0 ? `rgba(${rgbP}, ${alpha})` : `rgba(${rgbS}, ${alpha})`;
            ctx.beginPath();
            ctx.arc(x, y, size, 0, Math.PI * 2);
            ctx.fill();
            if (i % 5 === 0 && strand === 0) {
              const x2 = cx + Math.cos(ang + Math.PI) * rad;
              ctx.strokeStyle = `rgba(${rgbC}, ${alpha * 0.38})`;
              ctx.lineWidth = Math.max(0.7, w * 0.0014);
              ctx.beginPath();
              ctx.moveTo(x, y);
              ctx.lineTo(x2, y);
              ctx.stroke();
            }
          }
          ctx.restore();
        }
      } else {
        // Default 3D holographic sphere: 3 counter-rotating tilted orbital energy rings with luminous nodes
        const orbitDefs = [
          { tiltX: 1.18, tiltY: 0.32 + Math.sin(phase * 0.3) * 0.08, rot: phase * 0.58, scale: 1.02, alpha: 0.48 },
          { tiltX: 0.58, tiltY: -0.96, rot: -phase * 0.44, scale: 0.96, alpha: 0.38 },
          { tiltX: -0.84, tiltY: 0.62, rot: phase * 0.36 + 1.2, scale: 1.08, alpha: 0.3 },
        ];
        for (const orb of orbitDefs) {
          ctx.save();
          ctx.beginPath();
          const segs = 92;
          let nodeX = cx;
          let nodeY = cy;
          for (let i = 0; i <= segs; i++) {
            const t = (i / segs) * Math.PI * 2 + orb.rot;
            const localAmp = hasLiveAudio
              ? (freqBuffer[(i % 32) + 2] / 255) * 0.14
              : Math.sin(t * 5 + phase) * 0.014;
            const rr = sphereR * orb.scale * (1 + localAmp);
            const x0 = Math.cos(t) * rr;
            const y0 = Math.sin(t) * rr * Math.cos(orb.tiltX);
            const xRot = x0 * Math.cos(orb.tiltY) - y0 * Math.sin(orb.tiltY);
            const yRot = x0 * Math.sin(orb.tiltY) + y0 * Math.cos(orb.tiltY);
            if (i === 0) {
              ctx.moveTo(cx + xRot, cy + yRot);
              nodeX = cx + xRot;
              nodeY = cy + yRot;
            } else {
              ctx.lineTo(cx + xRot, cy + yRot);
            }
          }
          ctx.closePath();
          ctx.strokeStyle = `rgba(${rgbP}, ${(orb.alpha + smoothedAmp * 0.3) * alphaScale})`;
          ctx.lineWidth = Math.max(0.85, w * 0.0022);
          ctx.stroke();

          // Orbiting luminous satellite bead
          ctx.fillStyle = `rgba(${rgbC}, ${(0.88 + smoothedAmp * 0.12) * alphaScale})`;
          ctx.shadowColor = `rgba(${rgbP}, 0.9)`;
          ctx.shadowBlur = w * 0.018;
          ctx.beginPath();
          ctx.arc(nodeX, nodeY, Math.max(1.8, w * 0.0062), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      ctx.restore(); // end additive blend for glass shell

      // 5. Iridescent Fresnel glass sphere shell + specular crescent highlight
      const shell = ctx.createRadialGradient(
        cx - sphereR * 0.28,
        cy - sphereR * 0.3,
        sphereR * 0.05,
        cx,
        cy,
        sphereR * 0.94
      );
      shell.addColorStop(0, `rgba(${rgbC}, ${(isLight ? 0.18 : 0.28) + smoothedAmp * 0.16})`);
      shell.addColorStop(0.52, `rgba(${rgbP}, ${(0.08 + smoothedAmp * 0.11) * alphaScale})`);
      shell.addColorStop(0.86, `rgba(${rgbS}, ${(0.22 + smoothedAmp * 0.22) * alphaScale})`);
      shell.addColorStop(1, `rgba(${rgbP}, ${(0.48 + smoothedAmp * 0.28) * alphaScale})`);
      ctx.fillStyle = shell;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR * 0.92, 0, Math.PI * 2);
      ctx.fill();

      // Subtle rim highlight arc for 3D glass realism
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR * 0.9, -Math.PI * 0.86, -Math.PI * 0.28);
      ctx.strokeStyle = `rgba(255, 255, 255, ${isLight ? 0.55 : 0.32})`;
      ctx.lineWidth = Math.max(1.1, w * 0.003);
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();

      // 6. 3D neural constellation particles + glowing filament links
      const projected: Array<{
        x: number;
        y: number;
        z: number;
        size: number;
        alpha: number;
        layer: number;
      }> = [];
      const tilt = Math.sin(phase * 0.28) * curTiltAmp;
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        const bin = hasLiveAudio ? freqBuffer[(i * 2) % 48] / 255 : 0;
        const speedMult = curTheme.animationStyle === 'orbital' ? 1.5 : 1;
        const theta =
          p.theta +
          phase * p.speed * speedMult * (curState === 'listening' ? -1.08 : 1);
        const phi = p.phi + Math.sin(phase * 0.7 + p.phase) * (0.07 + curExprEnergy * 0.04);
        const radialMod =
          curState === 'listening'
            ? 1 - smoothedAmp * 0.1 + bin * 0.15
            : 1 + bin * 0.24 + smoothedAmp * 0.1;
        const r = sphereR * (0.82 + p.radiusOffset) * radialMod;

        const sinPhi = Math.sin(phi);
        const x3 = r * sinPhi * Math.cos(theta);
        const y3 = r * Math.cos(phi);
        const z3 = r * sinPhi * Math.sin(theta);

        const yRot = y3 * Math.cos(tilt) - z3 * Math.sin(tilt);
        const zRot = y3 * Math.sin(tilt) + z3 * Math.cos(tilt);

        const depth = (zRot / (sphereR * 1.2) + 1) * 0.5;
        const persp = 0.76 + depth * 0.38;
        const twinkle = 0.86 + Math.sin(phase * 2.4 + p.phase) * 0.14 * (0.6 + curExprEnergy);
        projected.push({
          x: cx + x3 * persp,
          y: cy + yRot * persp,
          z: zRot,
          size: p.size * (w / 420) * (0.72 + depth * 0.88 + bin * 0.85),
          alpha: Math.min(
            1,
            (0.2 + depth * 0.65) *
              twinkle *
              (0.84 + smoothedAmp * 0.52 + bin * 0.3) *
              alphaScale
          ),
          layer: p.layer,
        });
      }

      // Draw neural lattice filaments between nearby front-hemisphere nodes
      const frontNodes = projected.filter((p) => p.z > -sphereR * 0.18 && p.layer === 1);
      const maxDist = sphereR * (0.34 + 0.08 * curLatticeBoost);
      const maxDistSq = maxDist * maxDist;
      ctx.save();
      ctx.lineWidth = Math.max(0.6, w * 0.0014);
      for (let i = 0; i < frontNodes.length; i++) {
        const a = frontNodes[i];
        let connections = 0;
        for (let j = i + 1; j < frontNodes.length && connections < 3; j++) {
          const b = frontNodes[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dSq = dx * dx + dy * dy;
          if (dSq < maxDistSq) {
            const strength = 1 - Math.sqrt(dSq) / maxDist;
            ctx.strokeStyle = `rgba(${rgbC}, ${strength * (0.2 + smoothedAmp * 0.22) * curLatticeBoost * alphaScale})`;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
            connections += 1;
          }
        }
      }
      ctx.restore();

      projected.sort((a, b) => a.z - b.z);
      for (const pt of projected) {
        ctx.fillStyle =
          pt.z > 0
            ? `rgba(${isLight ? rgbP : rgbC}, ${pt.alpha})`
            : `rgba(${rgbP}, ${pt.alpha * 0.68})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size, 0, Math.PI * 2);
        ctx.fill();
      }

      // 7. Inner rotating sacred-geometry wireframe (intelligent entity core)
      const wireR = sphereR * (0.34 + smoothedAmp * 0.09);
      const rx = phase * 0.55;
      const ry = phase * 0.78;
      const cosX = Math.cos(rx);
      const sinX = Math.sin(rx);
      const cosY = Math.cos(ry);
      const sinY = Math.sin(ry);
      const projVerts = OCTA_VERTS.map(([vx, vy, vz]) => {
        const x1 = vx * cosY + vz * sinY;
        const z1 = -vx * sinY + vz * cosY;
        const y2 = vy * cosX - z1 * sinX;
        const z2 = vy * sinX + z1 * cosX;
        const p = 1 / (1 - z2 * 0.22);
        return { x: cx + x1 * wireR * p, y: cy + y2 * wireR * p };
      });
      ctx.save();
      ctx.strokeStyle = `rgba(${rgbC}, ${Math.min(0.85, (0.38 + smoothedAmp * 0.35) * alphaScale)})`;
      ctx.lineWidth = Math.max(0.9, w * 0.0022);
      ctx.shadowColor = `rgba(${rgbP}, 0.85)`;
      ctx.shadowBlur = w * 0.016;
      for (const [i, j] of OCTA_EDGES) {
        ctx.beginPath();
        ctx.moveTo(projVerts[i].x, projVerts[i].y);
        ctx.lineTo(projVerts[j].x, projVerts[j].y);
        ctx.stroke();
      }
      ctx.restore();

      // 8. Luminous intelligent nucleus glow
      const coreR = sphereR * (0.28 + smoothedAmp * 0.14 + Math.sin(phase * 2.1) * 0.02);
      const nucleus = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 1.72);
      nucleus.addColorStop(
        0,
        `rgba(255, 255, 255, ${Math.min(0.95, (0.82 + smoothedAmp * 0.14) * curGlow)})`
      );
      nucleus.addColorStop(
        0.22,
        `rgba(${rgbC}, ${Math.min(1, (0.88 + smoothedAmp * 0.12) * curGlow)})`
      );
      nucleus.addColorStop(
        0.48,
        `rgba(${rgbP}, ${Math.min(0.9, (0.56 + smoothedAmp * 0.2) * curGlow * alphaScale)})`
      );
      nucleus.addColorStop(0.76, `rgba(${rgbS}, ${0.16 * curGlow * alphaScale})`);
      nucleus.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = nucleus;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR * 1.72, 0, Math.PI * 2);
      ctx.fill();

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(rafId);
      if (pendingResizeRaf) cancelAnimationFrame(pendingResizeRaf);
      ro.disconnect();
    };
  }, [inputAnalyserRef, outputAnalyserRef]);

  return (
    <div className={`relative flex items-center justify-center ${sizeClassName}`}>
      <canvas
        ref={canvasRef}
        className="h-full w-full"
        aria-label={`RIN holographic visualizer — ${state}, ${expression}`}
      />
    </div>
  );
}
