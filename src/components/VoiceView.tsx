import { useEffect, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  PhoneOff,
  Square,
  Volume2,
  AudioLines,
  AlertCircle,
} from 'lucide-react';
import { authFetch, getFreshIdToken } from '../lib/firebase.ts';
import { StreamingTtsPlayer, extractSpeakableSentences } from '../lib/audioStream.ts';
import {
  SUPPORTED_LANGUAGES,
  VOICE_OPTIONS,
  type RinExpression,
  type UserProfile,
  type VoiceOption,
} from '../shared/types.ts';

interface VoiceTurn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  time: string;
}

interface VoiceViewProps {
  profile: UserProfile;
  activeConversationId: number | null;
  onConversationCreated: (id: number) => void;
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<void>;
}

function pcmFloat32ToBase64(input: Float32Array): string {
  const int16 = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64PcmToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(new ArrayBuffer(int16.length * 4));
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 0x8000;
  }
  return float32;
}

export function VoiceView({
  profile,
  activeConversationId,
  onConversationCreated,
  onUpdateProfile,
}: VoiceViewProps) {
  const [voiceMode, setVoiceMode] = useState<'live' | 'studio'>('live');
  const [status, setStatus] = useState<'idle' | 'connecting' | 'listening' | 'speaking' | 'processing'>('idle');
  const [muted, setMuted] = useState(false);
  const [voiceName, setVoiceName] = useState<VoiceOption>(profile.voiceName || 'Kore');
  const [speakingSpeed, setSpeakingSpeed] = useState<number>(profile.speakingSpeed || 1.0);
  const [language, setLanguage] = useState<string>(profile.preferredLanguage || 'auto');
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [turns, setTurns] = useState<VoiceTurn[]>([]);
  const [liveUserDraft, setLiveUserDraft] = useState('');
  const [liveAssistantDraft, setLiveAssistantDraft] = useState('');

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const mutedRef = useRef<boolean>(false);
  const speedRef = useRef<number>(speakingSpeed);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const streamingTtsRef = useRef<StreamingTtsPlayer>(new StreamingTtsPlayer());
  const studioAbortRef = useRef<AbortController | null>(null);
  const userDraftRef = useRef('');
  const assistantDraftRef = useRef('');
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    speedRef.current = speakingSpeed;
  }, [speakingSpeed]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, liveUserDraft, liveAssistantDraft]);

  useEffect(() => {
    return () => {
      stopAll();
    };
  }, []);

  const stopPlayback = () => {
    if (studioAbortRef.current) {
      studioAbortRef.current.abort();
      studioAbortRef.current = null;
    }
    streamingTtsRef.current.stop();
    for (const node of activeSourcesRef.current) {
      try {
        node.stop();
      } catch {
        // ignore stopped source
      }
    }
    activeSourcesRef.current = [];
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    }
    if (currentAudioRef.current) {
      currentAudioRef.current.pause();
      currentAudioRef.current = null;
    }
  };

  const stopAll = () => {
    stopPlayback();
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (inputCtxRef.current) {
      void inputCtxRef.current.close();
      inputCtxRef.current = null;
    }
    if (outputCtxRef.current) {
      void outputCtxRef.current.close();
      outputCtxRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setLevel(0);
    setStatus('idle');
    setMuted(false);
  };

  const schedulePcmChunk = (base64: string) => {
    if (!outputCtxRef.current) {
      outputCtxRef.current = new AudioContext({ sampleRate: 24000 });
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    }
    const ctx = outputCtxRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
    const float32 = decodeBase64PcmToFloat32(base64);
    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = speedRef.current;
    source.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.02, nextStartTimeRef.current);
    source.start(startAt);
    nextStartTimeRef.current = startAt + buffer.duration / speedRef.current;
    activeSourcesRef.current.push(source);
    setStatus('speaking');

    source.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
      if (activeSourcesRef.current.length === 0 && wsRef.current) {
        setStatus('listening');
      }
    };
  };

  const commitDrafts = () => {
    const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const u = userDraftRef.current.trim();
    const a = assistantDraftRef.current.trim();
    userDraftRef.current = '';
    assistantDraftRef.current = '';
    setLiveUserDraft('');
    setLiveAssistantDraft('');
    if (!u && !a) return;
    setTurns((prev) => [
      ...prev,
      ...(u ? [{ id: `u-${Date.now()}-${Math.random()}`, role: 'user' as const, text: u, time: now }] : []),
      ...(a ? [{ id: `a-${Date.now()}-${Math.random()}`, role: 'assistant' as const, text: a, time: now }] : []),
    ]);
  };

  const startLiveSession = async () => {
    setError(null);
    setStatus('connecting');
    try {
      const token = await getFreshIdToken();
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = mediaStream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = new AudioContext({ sampleRate: 24000 });
      nextStartTimeRef.current = outputCtxRef.current.currentTime;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/api/live`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            token,
            conversationId: activeConversationId,
            voiceName,
            language,
          })
        );
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data) as Record<string, unknown>;
        if (msg.type === 'ready') {
          if (typeof msg.conversationId === 'number') {
            onConversationCreated(msg.conversationId);
          }
          setStatus('listening');
          const source = inputCtx.createMediaStreamSource(mediaStream);
          const processor = inputCtx.createScriptProcessor(2048, 1, 1);
          processorRef.current = processor;
          source.connect(processor);
          processor.connect(inputCtx.destination);

          processor.onaudioprocess = (e) => {
            const channel = e.inputBuffer.getChannelData(0);
            let sum = 0;
            for (let i = 0; i < channel.length; i++) {
              sum += channel[i] * channel[i];
            }
            const rms = Math.sqrt(sum / channel.length);
            setLevel(mutedRef.current ? 0 : Math.min(1, rms * 6));
            if (mutedRef.current || ws.readyState !== WebSocket.OPEN) return;
            ws.send(
              JSON.stringify({
                type: 'audio',
                data: pcmFloat32ToBase64(channel),
              })
            );
          };
        } else if (msg.type === 'audio' && typeof msg.data === 'string') {
          schedulePcmChunk(msg.data);
        } else if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
          userDraftRef.current += msg.text;
          setLiveUserDraft(userDraftRef.current);
        } else if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
          assistantDraftRef.current += msg.text;
          setLiveAssistantDraft(assistantDraftRef.current);
        } else if (msg.type === 'interrupted') {
          stopPlayback();
          setStatus('listening');
        } else if (msg.type === 'turn_complete') {
          commitDrafts();
          if (activeSourcesRef.current.length === 0) {
            setStatus('listening');
          }
        } else if (msg.type === 'error') {
          setError(typeof msg.error === 'string' ? msg.error : 'Voice session error.');
          stopAll();
        } else if (msg.type === 'closed') {
          stopAll();
        }
      };

      ws.onerror = () => {
        setError('Unable to connect to real-time voice service.');
        stopAll();
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          stopAll();
        }
      };
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Microphone access is required for real-time voice conversation.'
      );
      stopAll();
    }
  };

  const startStudioRecording = async () => {
    setError(null);
    stopPlayback();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      recordedChunksRef.current = [];
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordedChunksRef.current.push(e.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        const blob = new Blob(recordedChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 400) {
          setStatus('idle');
          return;
        }
        await processStudioAudio(blob);
      };

      recorder.start();
      setStatus('listening');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not access microphone.');
      setStatus('idle');
    }
  };

  const stopStudioRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  const processStudioAudio = async (blob: Blob) => {
    setStatus('processing');
    try {
      const arrayBuf = await blob.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary);

      const trRes = await authFetch('/api/voice/transcribe', {
        method: 'POST',
        body: JSON.stringify({ audioBase64: base64, mimeType: blob.type || 'audio/webm' }),
      });
      const trData = await trRes.json();
      if (!trRes.ok || !trData.transcript) {
        throw new Error(trData.error || 'Could not understand audio. Please try again.');
      }

      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setTurns((prev) => [
        ...prev,
        { id: `u-${Date.now()}`, role: 'user', text: trData.transcript, time: now },
      ]);

      const controller = new AbortController();
      studioAbortRef.current = controller;
      const ttsGen = streamingTtsRef.current.startSession({
        onStart: () => setStatus('speaking'),
        onIdle: () => {
          if (!wsRef.current) setStatus('idle');
        },
        onError: () => {
          if (!wsRef.current) setStatus('idle');
        },
      });

      const chatRes = await authFetch('/api/chat/stream', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: activeConversationId,
          message: trData.transcript,
          enableSearch: true,
          thinkingLevel: 'low',
          language,
          mode: 'voice',
        }),
      });
      if (!chatRes.ok || !chatRes.body) {
        const errData = await chatRes.json().catch(() => ({}));
        throw new Error(errData.error || 'Assistant reply failed.');
      }

      const reader = chatRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = '';
      let sentenceBuf = '';
      let accumulated = '';
      let finalReplyText = '';
      let finalExpr: RinExpression = 'calm';
      const assistantId = `a-${Date.now()}`;
      let turnInserted = false;

      const upsertDraftTurn = (text: string) => {
        if (!text.trim()) return;
        if (!turnInserted) {
          turnInserted = true;
          setTurns((prev) => [
            ...prev,
            { id: assistantId, role: 'assistant', text, time: now },
          ]);
        } else {
          setTurns((prev) =>
            prev.map((t) => (t.id === assistantId ? { ...t, text } : t))
          );
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const blocks = sseBuf.split('\n\n');
        sseBuf = blocks.pop() ?? '';

        for (const block of blocks) {
          let evtName = 'message';
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evtName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (!dataRaw) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataRaw);
          } catch {
            continue;
          }

          if (evtName === 'meta' && (payload.conversation as { id?: number })?.id) {
            onConversationCreated((payload.conversation as { id: number }).id);
          } else if (evtName === 'delta' && typeof payload.text === 'string') {
            accumulated += payload.text;
            sentenceBuf += payload.text;
            upsertDraftTurn(accumulated);

            const extracted = extractSpeakableSentences(sentenceBuf, false);
            sentenceBuf = extracted.remainder;
            for (const s of extracted.ready) {
              streamingTtsRef.current.enqueueSentence(ttsGen, s, {
                voiceName,
                expression: finalExpr,
                speed: speedRef.current,
              });
            }
          } else if (evtName === 'done') {
            if ((payload.conversation as { id?: number })?.id) {
              onConversationCreated((payload.conversation as { id: number }).id);
            }
            const msgObj = payload.assistantMessage as { content?: string } | undefined;
            finalReplyText = String(msgObj?.content || accumulated || '');
            finalExpr = (payload.expression as RinExpression) || 'calm';
            upsertDraftTurn(finalReplyText);
          } else if (evtName === 'error') {
            throw new Error(String(payload.error || 'Assistant reply failed.'));
          }
        }
      }

      if (sentenceBuf.trim()) {
        const tail = extractSpeakableSentences(sentenceBuf, true);
        for (const s of tail.ready) {
          streamingTtsRef.current.enqueueSentence(ttsGen, s, {
            voiceName,
            expression: finalExpr,
            speed: speedRef.current,
          });
        }
      } else if (!accumulated && finalReplyText) {
        const all = extractSpeakableSentences(finalReplyText, true);
        for (const s of all.ready) {
          streamingTtsRef.current.enqueueSentence(ttsGen, s, {
            voiceName,
            expression: finalExpr,
            speed: speedRef.current,
          });
        }
      }
      if (!finalReplyText && !accumulated) {
        setStatus('idle');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatus('idle');
        return;
      }
      setError(err instanceof Error ? err.message : 'Voice processing failed.');
      setStatus('idle');
    } finally {
      studioAbortRef.current = null;
    }
  };

  const handleSaveVoicePref = (nextVoice: VoiceOption, nextSpeed: number) => {
    void onUpdateProfile({ voiceName: nextVoice, speakingSpeed: nextSpeed });
  };

  const orbScale =
    status === 'listening'
      ? 1 + level * 0.14
      : status === 'speaking'
        ? 1.07
        : 1;

  const statusLabel = {
    idle: 'Ready to listen',
    connecting: 'Connecting voice session',
    listening: muted ? 'Microphone muted' : 'Listening',
    processing: 'Thinking',
    speaking: 'RIN is speaking',
  }[status];

  return (
    <div className="flex h-full flex-col lg:flex-row">
      {/* Main Orb & Controls */}
      <div className="flex flex-1 flex-col items-center justify-between px-6 py-8 lg:border-r lg:border-[#232E3D]">
        <div className="flex w-full max-w-xl items-center justify-between gap-4">
          <div className="flex items-center gap-1 rounded-lg bg-[#10161F] p-1 border border-[#232E3D]">
            <button
              type="button"
              onClick={() => {
                if (status !== 'idle') stopAll();
                setVoiceMode('live');
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                voiceMode === 'live'
                  ? 'bg-[#1C2635] text-[#F3F7FC]'
                  : 'text-[#93A4BA] hover:text-[#E6ECF4]'
              }`}
            >
              Live conversation
            </button>
            <button
              type="button"
              onClick={() => {
                if (status !== 'idle') stopAll();
                setVoiceMode('studio');
              }}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                voiceMode === 'studio'
                  ? 'bg-[#1C2635] text-[#F3F7FC]'
                  : 'text-[#93A4BA] hover:text-[#E6ECF4]'
              }`}
            >
              Turn by turn
            </button>
          </div>
          <div className="text-xs text-[#93A4BA]">{statusLabel}</div>
        </div>

        {/* Sculpted Voice Orb */}
        <div className="flex flex-col items-center gap-6 my-6">
          <div className="relative flex h-56 w-56 items-center justify-center sm:h-64 sm:w-64">
            <div
              className="absolute inset-0 rounded-full border border-[#5B9BD5]/25 transition-transform duration-150"
              style={{
                transform: `scale(${orbScale + 0.08})`,
                opacity: status === 'idle' ? 0.2 : 0.7,
              }}
            />
            <div
              className="h-44 w-44 overflow-hidden rounded-full border border-[#324257] bg-[#0B0F14] transition-transform duration-150 sm:h-52 sm:w-52"
              style={{ transform: `scale(${orbScale})` }}
            >
              <img
                src="/src/assets/images/rin_avatar_1798086846812.jpg"
                alt="RIN acoustic voice orb"
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            </div>
          </div>

          <div className="text-center max-w-md">
            <h2 className="font-display text-2xl font-semibold text-[#F3F7FC] text-balance">
              {voiceMode === 'live'
                ? 'Speak naturally in any language'
                : 'Record a turn for crisp transcription'}
            </h2>
            <p className="mt-2 text-sm text-[#93A4BA]">
              {voiceMode === 'live'
                ? 'Continuous two-way voice with automatic language detection and instant interruption.'
                : 'Captures Bengali, English, mixed phrases, and more with adjustable voice playback speed.'}
            </p>
          </div>

          {error && (
            <div className="flex max-w-md items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Action Controls */}
          <div className="flex items-center gap-3">
            {voiceMode === 'live' ? (
              status === 'idle' ? (
                <button
                  type="button"
                  onClick={startLiveSession}
                  className="inline-flex min-h-[44px] items-center gap-2.5 rounded-lg bg-[#5B9BD5] px-6 py-2.5 text-sm font-medium text-[#090D12] transition-colors hover:bg-[#73AEE4] whitespace-nowrap"
                >
                  <AudioLines className="h-4 w-4" />
                  Start live voice
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setMuted((m) => !m)}
                    className={`inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-4 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                      muted
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                        : 'border-[#232E3D] bg-[#10161F] text-[#E6ECF4] hover:bg-[#1C2635]'
                    }`}
                  >
                    {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                    {muted ? 'Unmute' : 'Mute'}
                  </button>
                  {status === 'speaking' && (
                    <button
                      type="button"
                      onClick={() => {
                        stopPlayback();
                        setStatus('listening');
                      }}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#232E3D] bg-[#10161F] px-4 py-2.5 text-sm font-medium text-[#E6ECF4] transition-colors hover:bg-[#1C2635] whitespace-nowrap"
                    >
                      <Square className="h-3.5 w-3.5" />
                      Interrupt
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={stopAll}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-rose-500 whitespace-nowrap"
                  >
                    <PhoneOff className="h-4 w-4" />
                    End session
                  </button>
                </>
              )
            ) : status === 'listening' ? (
              <button
                type="button"
                onClick={stopStudioRecording}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-rose-600 px-6 py-2.5 text-sm font-medium text-white transition-colors hover:bg-rose-500 whitespace-nowrap"
              >
                <Square className="h-4 w-4" />
                Stop and send
              </button>
            ) : status === 'speaking' ? (
              <button
                type="button"
                onClick={() => {
                  stopPlayback();
                  setStatus('idle');
                }}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#232E3D] bg-[#10161F] px-6 py-2.5 text-sm font-medium text-[#E6ECF4] hover:bg-[#1C2635] whitespace-nowrap"
              >
                <Square className="h-4 w-4" />
                Stop speaking
              </button>
            ) : (
              <button
                type="button"
                disabled={status === 'processing'}
                onClick={startStudioRecording}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#5B9BD5] px-6 py-2.5 text-sm font-medium text-[#090D12] transition-colors hover:bg-[#73AEE4] disabled:opacity-50 whitespace-nowrap"
              >
                <Mic className="h-4 w-4" />
                {status === 'processing' ? 'Processing…' : 'Tap to speak'}
              </button>
            )}
          </div>
        </div>

        {/* Voice Settings Strip */}
        <div className="grid w-full max-w-2xl grid-cols-1 gap-4 border-t border-[#232E3D] pt-5 sm:grid-cols-3">
          <label className="block">
            <span className="text-xs text-[#93A4BA]">Voice</span>
            <select
              value={voiceName}
              onChange={(e) => {
                const v = e.target.value as VoiceOption;
                setVoiceName(v);
                handleSaveVoicePref(v, speakingSpeed);
              }}
              className="mt-1.5 w-full rounded-lg border border-[#232E3D] bg-[#10161F] px-3 py-2 text-sm text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label} — {v.tone}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="text-xs text-[#93A4BA]">Language</span>
            <select
              value={language}
              onChange={(e) => {
                setLanguage(e.target.value);
                void onUpdateProfile({ preferredLanguage: e.target.value });
              }}
              className="mt-1.5 w-full rounded-lg border border-[#232E3D] bg-[#10161F] px-3 py-2 text-sm text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
            >
              {SUPPORTED_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label} ({l.native})
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <div className="flex items-center justify-between text-xs text-[#93A4BA]">
              <span>Speaking speed</span>
              <span className="font-mono tabular-nums text-[#E6ECF4]">
                {speakingSpeed.toFixed(2)}x
              </span>
            </div>
            <input
              type="range"
              min="0.75"
              max="1.5"
              step="0.05"
              value={speakingSpeed}
              onChange={(e) => {
                const next = Number(e.target.value);
                setSpeakingSpeed(next);
              }}
              onMouseUp={() => handleSaveVoicePref(voiceName, speakingSpeed)}
              onTouchEnd={() => handleSaveVoicePref(voiceName, speakingSpeed)}
              className="mt-3 w-full accent-[#5B9BD5]"
            />
          </label>
        </div>
      </div>

      {/* Live Transcript Column */}
      <aside className="flex h-64 flex-col bg-[#0C1118] lg:h-full lg:w-[360px] border-t border-[#232E3D] lg:border-t-0">
        <div className="flex items-center justify-between border-b border-[#232E3D] px-5 py-3.5">
          <div className="flex items-center gap-2 text-sm font-medium text-[#E6ECF4]">
            <Volume2 className="h-4 w-4 text-[#5B9BD5]" />
            <span>Transcript</span>
          </div>
          {turns.length > 0 && (
            <button
              type="button"
              onClick={() => setTurns([])}
              className="text-xs text-[#93A4BA] hover:text-[#E6ECF4]"
            >
              Clear
            </button>
          )}
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {turns.length === 0 && !liveUserDraft && !liveAssistantDraft ? (
            <p className="text-xs leading-relaxed text-[#64758B]">
              Spoken messages and RIN responses appear here in real time and save automatically to your conversation history.
            </p>
          ) : (
            <>
              {turns.map((t) => (
                <div key={t.id} className="space-y-1">
                  <div className="flex items-center gap-2 text-xs text-[#64758B]">
                    <span className="font-medium text-[#93A4BA]">
                      {t.role === 'user' ? 'You' : 'RIN'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">{t.time}</span>
                  </div>
                  <p className="text-sm leading-relaxed text-[#E6ECF4]">{t.text}</p>
                </div>
              ))}
              {liveUserDraft && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[#93A4BA]">You</div>
                  <p className="text-sm leading-relaxed text-[#C6D4E5]">{liveUserDraft}</p>
                </div>
              )}
              {liveAssistantDraft && (
                <div className="space-y-1">
                  <div className="text-xs font-medium text-[#5B9BD5]">RIN</div>
                  <p className="text-sm leading-relaxed text-[#E6ECF4]">{liveAssistantDraft}</p>
                </div>
              )}
            </>
          )}
          <div ref={transcriptEndRef} />
        </div>
      </aside>
    </div>
  );
}
