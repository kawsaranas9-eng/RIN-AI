import { authFetch } from './firebase.ts';
import type { RinExpression } from '../shared/types.ts';

function applyMicroEnvelope(samples: Float32Array<ArrayBuffer>, sampleRate = 24000): void {
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.004), Math.floor(samples.length / 4));
  if (fadeSamples < 4) return;
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    samples[i] *= gain;
    samples[samples.length - 1 - i] *= gain;
  }
}

function decodeBase64PcmToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const len = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(new ArrayBuffer(int16.length * 4));
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 0x8000;
  }
  applyMicroEnvelope(float32);
  return float32;
}

/**
 * Keep natural young-adult female vocal timbre intact by avoiding Web Audio pitch-shifting
 * for near-normal speeds; Gemini TTS speech_metadata controls natural speaking tempo.
 */
export function resolvePlaybackRate(speed: number): number {
  if (!Number.isFinite(speed) || (speed >= 0.94 && speed <= 1.06)) {
    return 1.0;
  }
  return Math.max(0.75, Math.min(1.35, speed));
}

/**
 * Extracts completed speakable sentences from a growing text buffer
 * without breaking words, abbreviations, numbers, or Bangla danda (।).
 */
export function extractSpeakableSentences(
  buffer: string,
  flushAll = false
): { ready: string[]; remainder: string } {
  const ready: string[] = [];
  const remaining = buffer;

  // Strip code blocks and mood tags so they are never read aloud character-by-character
  const sanitized = remaining
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[\s*mood\s*:\s*[a-z_]+\s*\]\]/gi, '');

  // Match sentence endings: English . ! ? or Bangla danda । followed by whitespace/newline
  const sentenceRegex = /^(.*?[.!?।]+)(\s+|$)/s;
  let working = sanitized;

  while (true) {
    const m = sentenceRegex.exec(working);
    if (!m) break;
    const candidate = m[1].trim();
    const consumedLen = m[0].length;

    // Avoid splitting on common abbreviations or initials mid-sentence unless flushing
    const endsWithBoundarySpace = m[2].length > 0;
    if (!endsWithBoundarySpace && !flushAll) break;
    if (
      !flushAll &&
      /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|vs|etc|e\.g|i\.e)\.$/i.test(candidate)
    ) {
      // Advance past this dot into the rest of the sentence instead of stopping the loop
      const nextMatch = sentenceRegex.exec(working.slice(consumedLen));
      if (!nextMatch) break;
      const mergedLen = consumedLen + nextMatch[0].length;
      const mergedCandidate = working.slice(0, consumedLen) + nextMatch[1];
      if (nextMatch[2].length > 0 && mergedCandidate.trim().length >= 2) {
        ready.push(mergedCandidate.trim());
        working = working.slice(mergedLen);
        continue;
      }
      break;
    }

    if (candidate.length >= 2) {
      ready.push(candidate);
    }
    working = working.slice(consumedLen);
  }

  if (flushAll && working.trim().length > 0) {
    ready.push(working.trim());
    working = '';
  }

  return { ready, remainder: working };
}

export interface StreamingTtsCallbacks {
  onFirstAudio?: (ttfaMs: number, ttsStartMs: number) => void;
  onStart?: () => void;
  onIdle?: () => void;
  onError?: (message: string) => void;
  analyserRef?: { current: AnalyserNode | null };
}

interface TtsMeta {
  text: string;
  voiceName: string;
  expression: RinExpression;
  speed: number;
  tEnqueued: number;
}

/**
 * Progressive push/pull chunk pipe so sentence N+1 begins fetching immediately in parallel
 * while drain() can start playing its very first chunk without waiting for the entire sentence.
 */
class ChunkPipe {
  private buffer: Float32Array<ArrayBuffer>[] = [];
  private waiters: Array<() => void> = [];
  private closed = false;
  public failed = false;
  public receivedAny = false;
  public errorMessage: string | null = null;

  public push(chunk: Float32Array<ArrayBuffer>): void {
    if (this.closed || !chunk.length) return;
    this.receivedAny = true;
    this.buffer.push(chunk);
    const w = this.waiters.shift();
    if (w) w();
  }

  public close(failed = false, errorMessage: string | null = null): void {
    this.closed = true;
    this.failed = failed;
    this.errorMessage = errorMessage;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      if (w) w();
    }
  }

  public async next(): Promise<Float32Array<ArrayBuffer> | null> {
    while (this.buffer.length === 0) {
      if (this.closed) return null;
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    return this.buffer.shift() ?? null;
  }
}

interface TtsQueueItem extends TtsMeta {
  pipe: ChunkPipe;
  startedFetch: boolean;
}

/**
 * Gapless, progressive, sentence-pipelined streaming PCM TTS player.
 * Uses /api/voice/tts/stream (raw 24kHz mono 16-bit LE PCM) through a soft peak limiter
 * and master gain node so interruptions fade cleanly without clicks, clipping, or pitch drift.
 */
export class StreamingTtsPlayer {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private masterGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private nextStartTime = 0;
  private activeSources: AudioBufferSourceNode[] = [];
  private generation = 0;
  private controllers: AbortController[] = [];
  private queue: TtsQueueItem[] = [];
  private draining = false;
  private firstAudioReported = false;
  private activeCallbacks: StreamingTtsCallbacks = {};
  private seenSentenceHashes = new Set<string>();
  private inFlightFetches = 0;
  private pendingMeta: TtsMeta[] = [];

  private ensureContext(callbacks: StreamingTtsCallbacks): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      const ctx = new AudioContext({ sampleRate: 24000 });
      const masterGain = ctx.createGain();
      masterGain.gain.value = 1.0;

      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 12;
      limiter.ratio.value = 4;
      limiter.attack.value = 0.004;
      limiter.release.value = 0.08;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;

      masterGain.connect(limiter);
      limiter.connect(analyser);
      analyser.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = masterGain;
      this.limiter = limiter;
      this.analyser = analyser;
      this.nextStartTime = ctx.currentTime;
    } else if (this.masterGain) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(1.0, now);
    }

    if (callbacks.analyserRef) {
      callbacks.analyserRef.current = this.analyser;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private async ensureContextRunning(callbacks: StreamingTtsCallbacks): Promise<AudioContext> {
    const ctx = this.ensureContext(callbacks);
    if (ctx.state === 'suspended') {
      await Promise.race([
        ctx.resume().catch(() => {}),
        new Promise<void>((resolve) => window.setTimeout(resolve, 250)),
      ]);
    }
    return ctx;
  }

  public startSession(callbacks: StreamingTtsCallbacks): number {
    this.stop();
    this.generation += 1;
    this.firstAudioReported = false;
    this.activeCallbacks = callbacks;
    this.seenSentenceHashes.clear();
    if (this.ctx && this.ctx.state !== 'closed' && this.masterGain) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(1.0, now);
    }
    return this.generation;
  }

  public stop(): void {
    this.generation += 1;
    for (const item of this.queue) {
      item.pipe.close(false, null);
    }
    this.queue = [];
    this.pendingMeta = [];
    this.inFlightFetches = 0;

    for (const c of this.controllers) {
      try {
        c.abort();
      } catch {
        // ignore
      }
    }
    this.controllers = [];

    const oldSources = this.activeSources;
    this.activeSources = [];

    if (this.ctx && this.ctx.state !== 'closed' && this.masterGain && oldSources.length > 0) {
      // Tiny 12ms linear fade-out avoids audible click/pop when interrupting RIN mid-syllable
      const now = this.ctx.currentTime;
      try {
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(Math.max(0.001, this.masterGain.gain.value), now);
        this.masterGain.gain.linearRampToValueAtTime(0, now + 0.012);
      } catch {
        // ignore
      }
      window.setTimeout(() => {
        for (const src of oldSources) {
          try {
            src.onended = null;
            src.stop();
          } catch {
            // ignore
          }
        }
      }, 16);
      this.nextStartTime = now + 0.02;
    } else {
      for (const src of oldSources) {
        try {
          src.onended = null;
          src.stop();
        } catch {
          // ignore
        }
      }
      if (this.ctx && this.ctx.state !== 'closed') {
        this.nextStartTime = this.ctx.currentTime;
      }
    }

    if (this.activeCallbacks.analyserRef) {
      this.activeCallbacks.analyserRef.current = null;
    }
    this.draining = false;
  }

  public enqueueSentence(
    sessionGen: number,
    rawText: string,
    opts: { voiceName: string; expression: RinExpression; speed: number; tRef?: number }
  ): void {
    if (sessionGen !== this.generation) return;
    const cleaned = rawText
      .replace(/\[\[\s*mood\s*:\s*[a-z_]+\s*\]\]/gi, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[#*_>`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2) return;

    const dedupeKey = cleaned.toLowerCase();
    if (this.seenSentenceHashes.has(dedupeKey)) return;
    this.seenSentenceHashes.add(dedupeKey);

    this.pendingMeta.push({
      text: cleaned,
      voiceName: opts.voiceName,
      expression: opts.expression,
      speed: opts.speed || 1.0,
      tEnqueued: opts.tRef ?? performance.now(),
    });

    this.pumpPrefetch(sessionGen);
    if (!this.draining) {
      void this.drain(sessionGen);
    }
  }

  private pumpPrefetch(sessionGen: number): void {
    // Keep up to 2 progressive streams in flight so sentence N+1 is already arriving
    // before sentence N finishes speaking, with zero full-sentence buffering wait.
    while (this.inFlightFetches < 2 && this.pendingMeta.length > 0 && sessionGen === this.generation) {
      const meta = this.pendingMeta.shift()!;
      const item: TtsQueueItem = {
        ...meta,
        pipe: new ChunkPipe(),
        startedFetch: true,
      };
      this.queue.push(item);
      this.inFlightFetches += 1;
      void this.streamIntoPipe(sessionGen, item).finally(() => {
        if (sessionGen === this.generation) {
          this.inFlightFetches = Math.max(0, this.inFlightFetches - 1);
          this.pumpPrefetch(sessionGen);
        }
      });
    }
  }

  private async streamIntoPipe(sessionGen: number, item: TtsQueueItem): Promise<void> {
    const controller = new AbortController();
    this.controllers.push(controller);
    try {
      const res = await authFetch('/api/voice/tts/stream', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          text: item.text,
          voiceName: item.voiceName,
          expression: item.expression,
          speakingSpeed: item.speed,
        }),
      });
      if (sessionGen !== this.generation) {
        item.pipe.close(false, null);
        return;
      }
      if (!res.ok || !res.body) {
        item.pipe.close(true, 'Speech stream unavailable.');
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let lineBuf = '';
      let carryByte: number | null = null;
      let streamErr: string | null = null;

      while (sessionGen === this.generation) {
        const { value, done } = await reader.read();
        if (done) break;
        lineBuf += decoder.decode(value, { stream: true });
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let evt: { type?: string; data?: string; error?: string };
          try {
            evt = JSON.parse(line);
          } catch {
            continue;
          }
          if (evt.type === 'error') {
            streamErr = evt.error || 'Speech stream error.';
            break;
          }
          if (evt.type === 'audio' && evt.data) {
            const bin = atob(evt.data);
            const rawLen = bin.length + (carryByte !== null ? 1 : 0);
            const evenLen = rawLen - (rawLen % 2);
            if (evenLen <= 0) {
              if (bin.length === 1) carryByte = bin.charCodeAt(0);
              continue;
            }
            const aligned = new Uint8Array(evenLen);
            let offset = 0;
            if (carryByte !== null) {
              aligned[0] = carryByte;
              offset = 1;
              carryByte = null;
            }
            const copyCount = evenLen - offset;
            for (let i = 0; i < copyCount; i++) aligned[offset + i] = bin.charCodeAt(i);
            if (copyCount < bin.length) carryByte = bin.charCodeAt(bin.length - 1);
            const int16 = new Int16Array(aligned.buffer);
            const float32 = new Float32Array(new ArrayBuffer(int16.length * 4));
            for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;
            applyMicroEnvelope(float32);
            item.pipe.push(float32);
          }
        }
        if (streamErr) break;
      }

      item.pipe.close(Boolean(streamErr), streamErr);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        item.pipe.close(false, null);
        return;
      }
      item.pipe.close(true, err instanceof Error ? err.message : 'Speech stream failed.');
    } finally {
      this.controllers = this.controllers.filter((c) => c !== controller);
    }
  }

  private scheduleAudioBuffer(
    sessionGen: number,
    ctx: AudioContext,
    buffer: AudioBuffer,
    speed: number,
    tEnqueued: number,
    tReqStart: number,
    callbacks: StreamingTtsCallbacks
  ): void {
    if (sessionGen !== this.generation) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const rate = resolvePlaybackRate(speed);
    src.playbackRate.value = rate;

    if (this.masterGain) src.connect(this.masterGain);
    else if (this.analyser) src.connect(this.analyser);
    else src.connect(ctx.destination);

    // Slight jitter cushion prevents underrun crackles on uneven network bursts
    const startAt = Math.max(ctx.currentTime + 0.02, this.nextStartTime);
    src.start(startAt);
    this.nextStartTime = startAt + buffer.duration / rate;
    this.activeSources.push(src);

    // Only transition UI/animation to TALKING once AudioContext is actually running
    if (!this.firstAudioReported && ctx.state === 'running') {
      this.firstAudioReported = true;
      const now = performance.now();
      callbacks.onStart?.();
      callbacks.onFirstAudio?.(Math.round(now - tEnqueued), Math.round(now - tReqStart));
    }

    src.onended = () => {
      this.activeSources = this.activeSources.filter((s) => s !== src);
      if (
        sessionGen === this.generation &&
        !this.draining &&
        this.queue.length === 0 &&
        this.pendingMeta.length === 0 &&
        this.activeSources.length === 0
      ) {
        callbacks.onIdle?.();
      }
    };
  }

  private async drain(sessionGen: number): Promise<void> {
    this.draining = true;
    const callbacks = this.activeCallbacks;
    try {
      while (sessionGen === this.generation) {
        if (this.queue.length === 0 && this.pendingMeta.length > 0) {
          this.pumpPrefetch(sessionGen);
        }
        if (this.queue.length === 0) break;
        const item = this.queue.shift()!;
        this.pumpPrefetch(sessionGen);

        const tReqStart = performance.now();
        let ctx: AudioContext | null = null;

        while (sessionGen === this.generation) {
          const chunk = await item.pipe.next();
          if (sessionGen !== this.generation) return;
          if (!chunk) break;
          if (!ctx) {
            ctx = await this.ensureContextRunning(callbacks);
            if (sessionGen !== this.generation) return;
          }
          const buffer = ctx.createBuffer(1, chunk.length, 24000);
          buffer.copyToChannel(chunk, 0);
          this.scheduleAudioBuffer(
            sessionGen,
            ctx,
            buffer,
            item.speed,
            item.tEnqueued,
            tReqStart,
            callbacks
          );
        }

        // If streaming yielded zero audio bytes (transient failure), fall back once to WAV TTS
        if (!item.pipe.receivedAny && sessionGen === this.generation) {
          await this.fallbackWavOne(sessionGen, item, tReqStart, callbacks);
        }
      }
    } finally {
      if (sessionGen === this.generation) {
        this.draining = false;
        if (
          this.activeSources.length === 0 &&
          this.queue.length === 0 &&
          this.pendingMeta.length === 0
        ) {
          callbacks.onIdle?.();
        }
      }
    }
  }

  private async fallbackWavOne(
    sessionGen: number,
    item: TtsMeta,
    tReqStart: number,
    callbacks: StreamingTtsCallbacks
  ): Promise<void> {
    const controller = new AbortController();
    this.controllers.push(controller);
    try {
      const res = await authFetch('/api/voice/tts', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          text: item.text,
          voiceName: item.voiceName,
          expression: item.expression,
          speakingSpeed: item.speed,
        }),
      });
      if (sessionGen !== this.generation) return;
      const data = await res.json();
      if (res.ok && data.audioBase64) {
        const ctx = await this.ensureContextRunning(callbacks);
        if (sessionGen !== this.generation) return;
        const bin = atob(data.audioBase64);
        const buf = new ArrayBuffer(bin.length);
        const view = new Uint8Array(buf);
        for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
        const decoded = await ctx.decodeAudioData(buf).catch(() => null);
        if (sessionGen !== this.generation) return;
        if (decoded) {
          this.scheduleAudioBuffer(
            sessionGen,
            ctx,
            decoded,
            item.speed,
            item.tEnqueued,
            tReqStart,
            callbacks
          );
          return;
        }
        const fallbackFloat = decodeBase64PcmToFloat32(data.audioBase64);
        if (fallbackFloat.length) {
          const buffer = ctx.createBuffer(1, fallbackFloat.length, 24000);
          buffer.copyToChannel(fallbackFloat, 0);
          this.scheduleAudioBuffer(
            sessionGen,
            ctx,
            buffer,
            item.speed,
            item.tEnqueued,
            tReqStart,
            callbacks
          );
          return;
        }
      }
      callbacks.onError?.('Speech playback failed.');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (sessionGen === this.generation) {
        callbacks.onError?.(err instanceof Error ? err.message : 'Speech playback failed.');
      }
    } finally {
      this.controllers = this.controllers.filter((c) => c !== controller);
    }
  }
}
