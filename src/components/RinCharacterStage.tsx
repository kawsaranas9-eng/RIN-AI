import { useEffect, useRef, useState, type RefObject } from 'react';
import { DEFAULT_THEME, hexToRgbTuple, type RinThemeConfig } from '../shared/theme.ts';
import type { RinExpression } from '../shared/types.ts';
import type { CoreState } from './RinCoreVisualizer.tsx';

export type CharacterAnimState = 'idle' | 'thinking' | 'talking';

export const RIN_ANIMATION_SOURCES: Record<CharacterAnimState, string> = {
  idle: '/assets/aistudio/rin_idle_alpha.webm',
  thinking: '/assets/aistudio/rin_thinking_alpha.webm',
  talking: '/assets/aistudio/rin_talking_alpha.webm',
};

// Knee-up / medium-full shot geometry matching the exact 540x960 (9:16) character frames:
// Head sits near y=0.7%-1.3%, knees near y=61%-66%, and top sock stripe at y=73.2%-73.5%.
// Showing 0..700px frames RIN cleanly from full head/hair down to slightly below her knees
// across all three clips while keeping calves, ankles, and feet outside the viewport.
export const RIN_FRAME_WIDTH = 540;
export const RIN_FRAME_HEIGHT = 960;
export const RIN_KNEE_UP_HEIGHT = 700;

const VIDEO_HEIGHT_PERCENT = `${((RIN_FRAME_HEIGHT / RIN_KNEE_UP_HEIGHT) * 100).toFixed(4)}%`;

const ANIM_ORDER: CharacterAnimState[] = ['idle', 'thinking', 'talking'];
const CROSSFADE_MS = 200;
const PAUSE_AFTER_FADE_MS = 260;
// Short debounce strictly when returning from talking -> idle to absorb tiny gaps between TTS sentences.
// Transitions into thinking or talking happen immediately with zero delay.
const TALKING_TO_IDLE_DEBOUNCE_MS = 180;
// Max wait for a genuinely presented decoded frame before crossfading so switches never stall.
const FRAME_READY_TIMEOUT_MS = 110;

export function mapCoreStateToAnimation(coreState: CoreState): CharacterAnimState {
  if (coreState === 'speaking') return 'talking';
  if (coreState === 'thinking' || coreState === 'connecting') return 'thinking';
  return 'idle';
}

type VideoWithVfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

interface RinCharacterStageProps {
  state: CoreState;
  expression?: RinExpression;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
  theme?: RinThemeConfig;
  className?: string;
}

/**
 * Renders RIN's three transparent-background VP9 alpha animation clips (idle, thinking, talking)
 * as a large, borderless, knee-up 2D assistant framed consistently from head to slightly below
 * her knees across all screen resolutions with frame-synced crossfades and zero distortion.
 */
export function RinCharacterStage({
  state,
  expression = 'calm',
  inputAnalyserRef,
  outputAnalyserRef,
  theme = DEFAULT_THEME,
  className = '',
}: RinCharacterStageProps) {
  const desiredAnim = mapCoreStateToAnimation(state);

  const [visibleAnim, setVisibleAnim] = useState<CharacterAnimState>(desiredAnim);
  const [readyMap, setReadyMap] = useState<Record<CharacterAnimState, boolean>>({
    idle: false,
    thinking: false,
    talking: false,
  });

  const videoRefs = useRef<Record<CharacterAnimState, HTMLVideoElement | null>>({
    idle: null,
    thinking: null,
    talking: null,
  });
  const activeRef = useRef<CharacterAnimState>(desiredAnim);
  const desiredRef = useRef<CharacterAnimState>(desiredAnim);
  const readyMapRef = useRef<Record<CharacterAnimState, boolean>>({
    idle: false,
    thinking: false,
    talking: false,
  });
  const pauseTimersRef = useRef<Partial<Record<CharacterAnimState, number>>>({});
  const idleDebounceRef = useRef<number | null>(null);
  const pendingFrameCancelRef = useRef<(() => void) | null>(null);
  const transitionGenRef = useRef(0);
  const reducedMotionRef = useRef(false);
  const auraRef = useRef<HTMLDivElement | null>(null);

  const [pr, pg, pb] = hexToRgbTuple(theme.corePrimary, [92, 184, 255]);
  const [sr, sg, sb] = hexToRgbTuple(theme.coreSecondary, [56, 132, 232]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = mq.matches;
    const onChange = (e: MediaQueryListEvent) => {
      reducedMotionRef.current = e.matches;
      if (e.matches) {
        for (const key of ANIM_ORDER) {
          videoRefs.current[key]?.pause();
        }
      } else {
        const current = videoRefs.current[activeRef.current];
        if (current && !document.hidden) {
          void current.play().catch(() => {});
        }
      }
    };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const clearPauseTimer = (key: CharacterAnimState) => {
    const timer = pauseTimersRef.current[key];
    if (timer !== undefined) {
      window.clearTimeout(timer);
      delete pauseTimersRef.current[key];
    }
  };

  const clearIdleDebounce = () => {
    if (idleDebounceRef.current !== null) {
      window.clearTimeout(idleDebounceRef.current);
      idleDebounceRef.current = null;
    }
  };

  const cancelPendingFrameWait = () => {
    if (pendingFrameCancelRef.current) {
      pendingFrameCancelRef.current();
      pendingFrameCancelRef.current = null;
    }
  };

  const recordPlaybackQuality = (key: CharacterAnimState) => {
    const vid = videoRefs.current[key] as (HTMLVideoElement & {
      getVideoPlaybackQuality?: () => { totalVideoFrames: number; droppedVideoFrames: number };
    }) | null;
    if (!vid || typeof vid.getVideoPlaybackQuality !== 'function') return;
    try {
      const q = vid.getVideoPlaybackQuality();
      vid.dataset.rinFrames = String(q.totalVideoFrames);
      vid.dataset.rinDropped = String(q.droppedVideoFrames);
    } catch {
      // ignore unsupported browsers
    }
  };

  const pauseAllExcept = (keep: CharacterAnimState, delayed: boolean) => {
    for (const key of ANIM_ORDER) {
      if (key === keep) continue;
      clearPauseTimer(key);
      const vid = videoRefs.current[key];
      if (!vid) continue;
      recordPlaybackQuality(key);
      if (delayed) {
        pauseTimersRef.current[key] = window.setTimeout(() => {
          delete pauseTimersRef.current[key];
          if (desiredRef.current !== key && activeRef.current !== key) {
            vid.pause();
          }
        }, PAUSE_AFTER_FADE_MS);
      } else {
        vid.pause();
      }
    }
  };

  /**
   * Waits until the target video actually presents a moving decoded frame before raising opacity,
   * avoiding stale paused-frame flashes while keeping transitions snappy (110ms cap).
   */
  const waitForPresentedFrame = (vid: VideoWithVfc, onReady: () => void): (() => void) => {
    let settled = false;
    let vfcId: number | null = null;
    let rafId: number | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (vfcId !== null && typeof vid.cancelVideoFrameCallback === 'function') {
        try {
          vid.cancelVideoFrameCallback(vfcId);
        } catch {
          // ignore
        }
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      onReady();
    };

    const timer = window.setTimeout(finish, FRAME_READY_TIMEOUT_MS);

    if (typeof vid.requestVideoFrameCallback === 'function') {
      vfcId = vid.requestVideoFrameCallback(() => {
        finish();
      });
    } else {
      rafId = requestAnimationFrame(() => {
        rafId = requestAnimationFrame(() => {
          finish();
        });
      });
    }

    return () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (vfcId !== null && typeof vid.cancelVideoFrameCallback === 'function') {
        try {
          vid.cancelVideoFrameCallback(vfcId);
        } catch {
          // ignore
        }
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
    };
  };

  const activateClip = (target: CharacterAnimState, isFreshStateChange: boolean) => {
    const vid = videoRefs.current[target] as VideoWithVfc | null;
    if (!vid) return;

    vid.muted = true;
    vid.defaultMuted = true;
    vid.playsInline = true;

    clearPauseTimer(target);
    cancelPendingFrameWait();

    // Only rewind non-idle clips when entering them fresh after being paused past start;
    // keep idle continuing naturally from its last position.
    if (
      isFreshStateChange &&
      target !== activeRef.current &&
      target !== 'idle' &&
      vid.paused &&
      vid.currentTime > 0.25
    ) {
      try {
        vid.currentTime = 0;
      } catch {
        // ignore seek before metadata
      }
    }

    const gen = ++transitionGenRef.current;

    const commitVisible = () => {
      if (gen !== transitionGenRef.current || desiredRef.current !== target) return;
      cancelPendingFrameWait();
      const prev = activeRef.current;
      activeRef.current = target;
      setVisibleAnim(target);
      recordPlaybackQuality(target);
      if (prev !== target) {
        pauseAllExcept(target, true);
      } else {
        pauseAllExcept(target, false);
      }
    };

    if (!reducedMotionRef.current && !document.hidden) {
      const playPromise = vid.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            if (gen !== transitionGenRef.current || desiredRef.current !== target) return;
            // If switching to a different clip, wait for the first freshly presented frame.
            if (activeRef.current !== target) {
              pendingFrameCancelRef.current = waitForPresentedFrame(vid, commitVisible);
            } else {
              commitVisible();
            }
          })
          .catch(() => {
            if (readyMapRef.current[target] || vid.readyState >= 2) {
              commitVisible();
            }
          });
      } else if (activeRef.current !== target) {
        pendingFrameCancelRef.current = waitForPresentedFrame(vid, commitVisible);
      } else {
        commitVisible();
      }
    } else {
      commitVisible();
    }
  };

  useEffect(() => {
    const prevDesired = desiredRef.current;
    const changed = prevDesired !== desiredAnim;
    desiredRef.current = desiredAnim;

    if (!changed && activeRef.current === desiredAnim) {
      const curVid = videoRefs.current[desiredAnim];
      if (curVid && curVid.paused && !reducedMotionRef.current && !document.hidden) {
        curVid.muted = true;
        void curVid.play().catch(() => {});
      }
      return;
    }

    clearIdleDebounce();

    // Debounce strictly talking -> idle so tiny inter-sentence audio pauses don't flicker back to idle.
    // Interruptions or rapid consecutive questions (talking -> thinking, idle -> thinking, thinking -> talking)
    // switch immediately.
    if (activeRef.current === 'talking' && desiredAnim === 'idle') {
      idleDebounceRef.current = window.setTimeout(() => {
        idleDebounceRef.current = null;
        if (desiredRef.current === 'idle') {
          activateClip('idle', true);
        }
      }, TALKING_TO_IDLE_DEBOUNCE_MS);
      return;
    }

    activateClip(desiredAnim, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desiredAnim]);

  useEffect(() => {
    const initial = desiredRef.current;
    for (const key of ANIM_ORDER) {
      const vid = videoRefs.current[key];
      if (!vid) continue;
      vid.muted = true;
      vid.defaultMuted = true;
      vid.playsInline = true;
      if (vid.readyState >= 2 && !readyMapRef.current[key]) {
        readyMapRef.current[key] = true;
        setReadyMap((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
      }
      if (key !== initial) {
        vid.pause();
      }
    }
    activateClip(initial, false);

    const onVisibility = () => {
      if (document.hidden) {
        clearIdleDebounce();
        cancelPendingFrameWait();
        for (const key of ANIM_ORDER) {
          clearPauseTimer(key);
          videoRefs.current[key]?.pause();
        }
      } else if (!reducedMotionRef.current) {
        const cur = videoRefs.current[activeRef.current];
        if (cur) {
          cur.muted = true;
          void cur.play().catch(() => {});
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearIdleDebounce();
      cancelPendingFrameWait();
      for (const key of ANIM_ORDER) {
        clearPauseTimer(key);
        videoRefs.current[key]?.pause();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subtle voice-reactive radial glow behind RIN (compositor-only opacity + scale; zero blur filter)
  useEffect(() => {
    let rafId = 0;
    const freqBuffer = new Uint8Array(64);
    let smoothed = 0;

    const tick = () => {
      const el = auraRef.current;
      const analyser =
        state === 'speaking'
          ? outputAnalyserRef.current
          : state === 'listening'
            ? inputAnalyserRef.current
            : null;
      let raw = 0;
      if (analyser) {
        try {
          analyser.getByteFrequencyData(freqBuffer);
          let sum = 0;
          const bins = 32;
          for (let i = 1; i < bins; i++) sum += freqBuffer[i];
          raw = sum / ((bins - 1) * 255);
        } catch {
          raw = 0;
        }
      }
      smoothed += (raw - smoothed) * (raw > smoothed ? 0.28 : 0.1);
      if (el) {
        const baseOpacity =
          state === 'speaking' ? 0.32 : state === 'listening' ? 0.24 : state === 'thinking' ? 0.2 : 0.08;
        const opacity = Math.min(0.58, baseOpacity + smoothed * 0.4);
        const scale = 1 + smoothed * 0.1;
        el.style.opacity = opacity.toFixed(3);
        el.style.transform = `translate3d(0, 0, 0) scale(${scale.toFixed(3)})`;
      }
      if (state === 'speaking' || state === 'listening') {
        rafId = requestAnimationFrame(tick);
      }
    };

    if (state === 'speaking' || state === 'listening') {
      rafId = requestAnimationFrame(tick);
    } else if (auraRef.current) {
      auraRef.current.style.opacity = state === 'thinking' || state === 'connecting' ? '0.2' : '0.08';
      auraRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [inputAnalyserRef, outputAnalyserRef, state]);

  const handleVideoReady = (key: CharacterAnimState) => {
    if (!readyMapRef.current[key]) {
      readyMapRef.current[key] = true;
      setReadyMap((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    }
    if (desiredRef.current === key && activeRef.current !== key) {
      activateClip(key, false);
    }
  };

  const auraColor =
    state === 'listening'
      ? '45, 212, 191'
      : state === 'thinking' || state === 'connecting'
        ? `${sr}, ${sg}, ${sb}`
        : `${pr}, ${pg}, ${pb}`;

  return (
    <div
      className={`relative flex h-full w-full items-start justify-center overflow-hidden ${className}`}
      style={{ containerType: 'size' }}
      data-rin-anim-state={visibleAnim}
      data-rin-target-state={desiredAnim}
      data-rin-core-state={state}
      data-rin-framing="knee-up"
      aria-label={`RIN character animation — ${visibleAnim}${expression !== 'calm' ? `, ${expression}` : ''}`}
    >
      {/* Pure soft radial aura behind RIN (compositor-only, zero blur filter or edges) */}
      <div
        ref={auraRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 bottom-0 m-auto transition-opacity duration-300"
        style={{
          width: `min(100cqw, calc(100cqh * ${RIN_FRAME_WIDTH} / ${RIN_KNEE_UP_HEIGHT}))`,
          height: `min(100cqh, calc(100cqw * ${RIN_KNEE_UP_HEIGHT} / ${RIN_FRAME_WIDTH}))`,
          background: `radial-gradient(ellipse 64% 52% at 50% 42%, rgba(${auraColor}, 0.34) 0%, rgba(${auraColor}, 0.12) 44%, transparent 74%)`,
          opacity: 0.08,
          transform: 'translate3d(0, 0, 0) scale(1)',
          willChange: 'opacity, transform',
        }}
      />

      {/* Responsive exact knee-up camera viewport (540:700 aspect ratio):
          fills available height on desktop while never cropping head/hair/shoulders on narrow screens. */}
      <div
        className="relative shrink-0 overflow-hidden"
        style={{
          width: `min(100cqw, calc(100cqh * ${RIN_FRAME_WIDTH} / ${RIN_KNEE_UP_HEIGHT}))`,
          height: `min(100cqh, calc(100cqw * ${RIN_KNEE_UP_HEIGHT} / ${RIN_FRAME_WIDTH}))`,
        }}
      >
        {ANIM_ORDER.map((key) => {
          const isActive = visibleAnim === key;
          return (
            <video
              key={key}
              ref={(el) => {
                videoRefs.current[key] = el;
              }}
              src={RIN_ANIMATION_SOURCES[key]}
              muted
              loop
              playsInline
              preload="auto"
              disablePictureInPicture
              disableRemotePlayback
              aria-hidden={!isActive}
              data-rin-clip={key}
              data-rin-ready={readyMap[key] ? 'true' : 'false'}
              onLoadedData={() => handleVideoReady(key)}
              onCanPlay={() => handleVideoReady(key)}
              className="pointer-events-none absolute left-0 top-0 w-full select-none object-contain object-top"
              style={{
                height: VIDEO_HEIGHT_PERCENT,
                opacity: isActive ? 1 : 0,
                zIndex: isActive ? 2 : 1,
                transition: `opacity ${CROSSFADE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                transform: 'translateZ(0)',
                willChange: 'opacity',
                backgroundColor: 'transparent',
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
