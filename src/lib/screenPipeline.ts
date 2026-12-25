import type { ScreenFrameInfo } from '../shared/perf.ts';

/**
 * Reusable, zero-DOM-churn screen frame extractor & change detector.
 * Keeps all offscreen canvases in memory to avoid per-frame allocations,
 * computes a compact perceptual signature to suppress duplicate uploads,
 * and encodes crisp WebP/JPEG frames optimized for fast vision models.
 */
export class ScreenFramePipeline {
  private captureCanvas: HTMLCanvasElement | null = null;
  private probeCanvas: HTMLCanvasElement | null = null;
  private diffCanvas: HTMLCanvasElement | null = null;
  private lastSample: Uint8ClampedArray | null = null;
  private lastHash: string | null = null;
  private lastSentHash: string | null = null;
  private lastSentAt = 0;
  private webpSupported: boolean | null = null;

  private ensureCanvas(
    existing: HTMLCanvasElement | null,
    w?: number,
    h?: number
  ): HTMLCanvasElement {
    const c = existing ?? document.createElement('canvas');
    if (w && c.width !== w) c.width = w;
    if (h && c.height !== h) c.height = h;
    return c;
  }

  private supportsWebp(): boolean {
    if (this.webpSupported !== null) return this.webpSupported;
    try {
      const c = this.ensureCanvas(this.probeCanvas, 4, 4);
      this.probeCanvas = c;
      this.webpSupported = c.toDataURL('image/webp', 0.6).startsWith('data:image/webp');
    } catch {
      this.webpSupported = false;
    }
    return this.webpSupported;
  }

  public reset(): void {
    this.lastSample = null;
    this.lastHash = null;
    this.lastSentHash = null;
    this.lastSentAt = 0;
  }

  public markFrameSent(hash: string): void {
    this.lastSentHash = hash;
    this.lastSentAt = Date.now();
  }

  public getLastSentInfo(): { hash: string | null; ageMs: number } {
    return {
      hash: this.lastSentHash,
      ageMs: this.lastSentAt ? Date.now() - this.lastSentAt : Infinity,
    };
  }

  private isMostlyBlack(source: HTMLCanvasElement): boolean {
    this.probeCanvas = this.ensureCanvas(this.probeCanvas, 16, 16);
    const ctx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(source, 0, 0, 16, 16);
    const data = ctx.getImageData(0, 0, 16, 16).data;
    let lumSum = 0;
    let maxChan = 0;
    const pixels = 16 * 16;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > maxChan) maxChan = r;
      if (g > maxChan) maxChan = g;
      if (b > maxChan) maxChan = b;
      lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    return maxChan <= 4 && lumSum / pixels <= 1.5;
  }

  /**
   * Computes a fast 64x36 frame signature & mean absolute pixel delta.
   * Returns both the perceptual hash and whether a meaningful change occurred.
   */
  public checkChange(
    video: HTMLVideoElement,
    threshold = 5.0
  ): { changed: boolean; meanDiff: number; hash: string } {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return { changed: false, meanDiff: 0, hash: this.lastHash ?? '' };
    }
    this.diffCanvas = this.ensureCanvas(this.diffCanvas, 64, 36);
    const ctx = this.diffCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { changed: true, meanDiff: 255, hash: '' };
    ctx.drawImage(video, 0, 0, 64, 36);
    const sample = ctx.getImageData(0, 0, 64, 36).data;

    // Lightweight FNV-1a hash over quantized luminance so identical frames match reliably
    let h = 2166136261;
    let diffSum = 0;
    const prev = this.lastSample;
    const hasPrev = Boolean(prev && prev.length === sample.length);

    for (let i = 0; i < sample.length; i += 4) {
      const r = sample[i];
      const g = sample[i + 1];
      const b = sample[i + 2];
      // Quantize to 4-bit buckets to ignore tiny video encoder shimmer
      const q = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      h ^= q & 0xff;
      h = Math.imul(h, 16777619);
      h ^= (q >> 8) & 0xff;
      h = Math.imul(h, 16777619);

      if (hasPrev && prev) {
        diffSum +=
          Math.abs(r - prev[i]) +
          Math.abs(g - prev[i + 1]) +
          Math.abs(b - prev[i + 2]);
      }
    }

    const hash = (h >>> 0).toString(16).padStart(8, '0');
    const meanDiff = hasPrev ? diffSum / (64 * 36 * 3) : 255;
    const changed = !hasPrev || meanDiff > threshold || (this.lastHash !== null && hash !== this.lastHash && meanDiff > 1.8);

    this.lastSample = new Uint8ClampedArray(sample);
    this.lastHash = hash;
    return { changed, meanDiff, hash };
  }

  /**
   * Captures the latest decoded frame from the active <video> element,
   * skipping full-resolution drawing and encoding when the screen is unchanged
   * and adaptively lowering quality once if the encoded frame exceeds maxBytes.
   */
  public captureLatest(
    video: HTMLVideoElement,
    options: {
      maxWidth?: number;
      quality?: number;
      preferWebp?: boolean;
      changeThreshold?: number;
      skipEncodeIfUnchanged?: boolean;
      maxBytes?: number;
    } = {}
  ): ScreenFrameInfo | null {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    const {
      maxWidth = 960,
      quality = 0.68,
      preferWebp = true,
      changeThreshold = 4.5,
      skipEncodeIfUnchanged = false,
      maxBytes = 140_000,
    } = options;

    const tExtract0 = performance.now();
    const diff = this.checkChange(video, changeThreshold);
    const scale = Math.min(1, maxWidth / video.videoWidth);
    const targetW = Math.max(1, Math.round(video.videoWidth * scale));
    const targetH = Math.max(1, Math.round(video.videoHeight * scale));

    // Fast path: skip full-res canvas draw & image compression when frame matches last sent hash.
    if (
      skipEncodeIfUnchanged &&
      !diff.changed &&
      this.lastSentHash &&
      diff.hash === this.lastSentHash
    ) {
      return {
        data: '',
        mimeType: preferWebp && this.supportsWebp() ? 'image/webp' : 'image/jpeg',
        width: targetW,
        height: targetH,
        byteLength: 0,
        hash: diff.hash,
        changed: false,
        extractMs: Math.round(performance.now() - tExtract0),
        preprocessMs: 0,
      };
    }

    this.captureCanvas = this.ensureCanvas(this.captureCanvas, targetW, targetH);
    const ctx = this.captureCanvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, targetW, targetH);
    const extractMs = Math.round(performance.now() - tExtract0);

    const tPrep0 = performance.now();
    if (this.isMostlyBlack(this.captureCanvas)) {
      return null;
    }

    const useWebp = preferWebp && this.supportsWebp();
    const mimeType: 'image/webp' | 'image/jpeg' = useWebp ? 'image/webp' : 'image/jpeg';
    let dataUrl = this.captureCanvas.toDataURL(mimeType, quality);
    let activeMime: 'image/webp' | 'image/jpeg' = mimeType;

    // Fallback to JPEG if browser returned an unexpected header or empty payload
    if (!dataUrl.startsWith(`data:${mimeType};base64,`)) {
      activeMime = 'image/jpeg';
      dataUrl = this.captureCanvas.toDataURL('image/jpeg', quality);
    }

    let base64 = dataUrl.split(',')[1];
    if (!base64 || base64.length < 1500) return null;

    // Estimate exact decoded byte size in O(1)
    let padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    let byteLength = Math.floor((base64.length * 3) / 4) - padding;

    // Adaptive single-pass re-compress if frame is unusually heavy (keeps upload fast & crisp)
    if (maxBytes > 0 && byteLength > maxBytes) {
      const lowerQ = Math.max(0.46, Math.round((quality - 0.14) * 100) / 100);
      const retryUrl = this.captureCanvas.toDataURL(activeMime, lowerQ);
      const retryB64 = retryUrl.split(',')[1];
      if (retryB64 && retryB64.length >= 1500) {
        base64 = retryB64;
        padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
        byteLength = Math.floor((base64.length * 3) / 4) - padding;
      }
    }

    const preprocessMs = Math.round(performance.now() - tPrep0);

    return {
      data: base64,
      mimeType: activeMime,
      width: targetW,
      height: targetH,
      byteLength,
      hash: diff.hash,
      changed: diff.changed,
      extractMs,
      preprocessMs,
    };
  }
}
