import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  AudioLines,
  Check,
  Copy,
  Globe,
  Mic,
  Square,
  Volume2,
  ExternalLink,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import {
  SUPPORTED_LANGUAGES,
  type ChatMessage,
  type PcActionSummary,
  type UserProfile,
} from '../shared/types.ts';

interface ChatViewProps {
  profile: UserProfile;
  messages: ChatMessage[];
  sending: boolean;
  onSendMessage: (options: {
    text: string;
    enableSearch: boolean;
    thinkingLevel: 'low' | 'medium' | 'high';
    language: string;
  }) => Promise<void>;
  onOpenVoice: () => void;
  onApproveAction: (actionId: number, decision: 'approve' | 'reject') => Promise<void>;
  onSpeakText: (messageId: number, text: string) => Promise<void>;
  speakingMessageId: number | null;
}

const STARTER_PROMPTS = [
  {
    title: 'বাংলা ও English conversation',
    prompt: 'আজকে আমার TypeScript project architecture নিয়ে একটু brainstorm করি — বাংলা আর English মিলিয়ে বলো।',
  },
  {
    title: 'Grounded web research',
    prompt: 'Compare the latest open-source PostgreSQL vector indexing options and cite primary documentation.',
  },
  {
    title: 'Save a long-term preference',
    prompt: 'Remember that I prefer concise code explanations in English and conversational replies in Bengali.',
  },
  {
    title: 'PC health & diagnostics',
    prompt: 'Check my paired computer CPU, RAM, and storage health so I know if anything is slowing down.',
  },
];

export function ChatView({
  profile,
  messages,
  sending,
  onSendMessage,
  onOpenVoice,
  onApproveAction,
  onSpeakText,
  speakingMessageId,
}: ChatViewProps) {
  const [input, setInput] = useState('');
  const [enableSearch, setEnableSearch] = useState(true);
  const [thinkingLevel, setThinkingLevel] = useState<'low' | 'medium' | 'high'>('low');
  const [language, setLanguage] = useState<string>(profile.preferredLanguage || 'auto');
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [expandedSourcesId, setExpandedSourcesId] = useState<number | null>(null);
  const [expandedMemoriesId, setExpandedMemoriesId] = useState<number | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [dictateError, setDictateError] = useState<string | null>(null);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  useEffect(() => {
    setLanguage(profile.preferredLanguage || 'auto');
  }, [profile.preferredLanguage]);

  const submit = async () => {
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    await onSendMessage({ text, enableSearch, thinkingLevel, language });
  };

  const handleCopy = async (id: number, content: string) => {
    await navigator.clipboard.writeText(content);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1600);
  };

  const toggleDictation = async () => {
    setDictateError(null);
    if (recording) {
      recorderRef.current?.stop();
      setRecording(false);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 300) return;
        setTranscribing(true);
        try {
          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = '';
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          const res = await authFetch('/api/voice/transcribe', {
            method: 'POST',
            body: JSON.stringify({ audioBase64: btoa(binary), mimeType: blob.type || 'audio/webm' }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Transcription failed.');
          if (data.transcript) {
            setInput((prev) => (prev ? `${prev} ${data.transcript}` : data.transcript));
            textareaRef.current?.focus();
          }
        } catch (err) {
          setDictateError(err instanceof Error ? err.message : 'Voice transcription failed.');
        } finally {
          setTranscribing(false);
        }
      };

      recorder.start();
      setRecording(true);
    } catch {
      setDictateError('Allow microphone access to dictate messages.');
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* Scrollable Conversation Area */}
      <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-8">
        <div className="mx-auto max-w-3xl">
          {messages.length === 0 ? (
            <div className="space-y-8 py-4 sm:py-10">
              <div className="relative overflow-hidden rounded-xl border border-[#232E3D] bg-[#10161F]">
                <img
                  src="/src/assets/images/rin_welcome_canvas_1798086847412.jpg"
                  alt="RIN dark acoustic workspace"
                  referrerPolicy="no-referrer"
                  className="h-48 w-full object-cover opacity-50 sm:h-56"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[#090D12] via-[#090D12]/65 to-transparent" />
                <div className="absolute inset-x-0 bottom-0 p-6 sm:p-8">
                  <h1 className="font-display text-2xl font-semibold text-[#F3F7FC] sm:text-3xl text-balance">
                    Good to see you{profile.displayName ? `, ${profile.displayName.split(' ')[0]}` : ''}
                  </h1>
                  <p className="mt-2 max-w-xl text-sm leading-relaxed text-[#C6D4E5]">
                    Ask anything in Bengali, English, Hindi, Arabic, Spanish, French, Japanese, Chinese — or switch languages mid-conversation.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    onClick={() =>
                      void onSendMessage({
                        text: item.prompt,
                        enableSearch,
                        thinkingLevel,
                        language,
                      })
                    }
                    className="group rounded-xl border border-[#232E3D] bg-[#10161F] p-4 text-left transition-colors hover:border-[#324257] hover:bg-[#161E29]"
                  >
                    <div className="text-xs font-medium text-[#73AEE4]">{item.title}</div>
                    <p className="mt-1.5 line-clamp-2 text-sm text-[#C6D4E5] group-hover:text-[#F3F7FC]">
                      {item.prompt}
                    </p>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-7 pb-4">
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                return (
                  <div
                    key={msg.id}
                    className={`flex gap-3.5 ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isUser && (
                      <img
                        src="/src/assets/images/rin_avatar_1798086846812.jpg"
                        alt="RIN"
                        referrerPolicy="no-referrer"
                        className="mt-0.5 h-8 w-8 rounded-full border border-[#232E3D] object-cover shrink-0"
                      />
                    )}
                    <div className={`min-w-0 max-w-[88%] sm:max-w-[82%] ${isUser ? 'space-y-1.5' : 'flex-1 space-y-2.5'}`}>
                      {isUser ? (
                        <div className="rounded-xl border border-[#232E3D] bg-[#161E29] px-4 py-3 text-[0.9375rem] leading-relaxed text-[#F3F7FC] whitespace-pre-wrap">
                          {msg.content}
                        </div>
                      ) : (
                        <>
                          <MarkdownContent content={msg.content} />

                          {/* Inline PC Action Approvals */}
                          {msg.pcActions && msg.pcActions.length > 0 && (
                            <div className="space-y-2 pt-1">
                              {msg.pcActions.map((act: PcActionSummary) => (
                                <div
                                  key={act.id}
                                  className="flex flex-col gap-3 rounded-lg border border-[#232E3D] bg-[#10161F] p-3.5 sm:flex-row sm:items-center sm:justify-between"
                                >
                                  <div className="min-w-0">
                                    <div className="text-xs font-medium text-[#F3F7FC]">
                                      {act.summary || `${act.actionType}: ${act.target}`}
                                    </div>
                                    <div className="mt-0.5 text-xs text-[#64758B]">
                                      <span className="font-mono">{act.actionType}</span>
                                      <span aria-hidden="true"> · </span>
                                      <span>{act.riskLevel} risk</span>
                                      <span aria-hidden="true"> · </span>
                                      <span className="capitalize">
                                        {act.status.replace('_', ' ')}
                                      </span>
                                    </div>
                                  </div>
                                  {act.status === 'pending_approval' && (
                                    <div className="flex items-center gap-2 shrink-0">
                                      <button
                                        type="button"
                                        onClick={() => void onApproveAction(act.id, 'approve')}
                                        className="rounded-md bg-[#5B9BD5] px-3 py-1.5 text-xs font-medium text-[#090D12] hover:bg-[#73AEE4]"
                                      >
                                        Approve
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void onApproveAction(act.id, 'reject')}
                                        className="rounded-md border border-[#232E3D] px-3 py-1.5 text-xs text-[#C6D4E5] hover:bg-[#1C2635]"
                                      >
                                        Reject
                                      </button>
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}

                          {/* Clean Unboxed Metadata & Action Line */}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1 text-xs text-[#64758B]">
                            {msg.language && (
                              <span className="uppercase">{msg.language}</span>
                            )}
                            {msg.sources && msg.sources.length > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedSourcesId(
                                      expandedSourcesId === msg.id ? null : msg.id
                                    )
                                  }
                                  className="text-[#93A4BA] hover:text-[#73AEE4] transition-colors"
                                >
                                  {msg.sources.length} {msg.sources.length === 1 ? 'source' : 'sources'}
                                </button>
                              </>
                            )}
                            {msg.memoriesUsed && msg.memoriesUsed.length > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedMemoriesId(
                                      expandedMemoriesId === msg.id ? null : msg.id
                                    )
                                  }
                                  className="text-[#93A4BA] hover:text-[#73AEE4] transition-colors"
                                >
                                  {msg.memoriesUsed.length} recalled
                                </button>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <button
                              type="button"
                              onClick={() => void onSpeakText(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 text-[#93A4BA] hover:text-[#E6ECF4] transition-colors"
                            >
                              {speakingMessageId === msg.id ? (
                                <>
                                  <Square className="h-3 w-3" />
                                  Stop
                                </>
                              ) : (
                                <>
                                  <Volume2 className="h-3.5 w-3.5" />
                                  Speak
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleCopy(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 text-[#93A4BA] hover:text-[#E6ECF4] transition-colors"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="h-3.5 w-3.5" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  Copy
                                </>
                              )}
                            </button>
                          </div>

                          {/* Expandable Citations */}
                          {expandedSourcesId === msg.id && msg.sources.length > 0 && (
                            <div className="divide-y divide-[#232E3D] rounded-lg border border-[#232E3D] bg-[#10161F]">
                              {msg.sources.map((src) => (
                                <a
                                  key={src.url}
                                  href={src.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs text-[#C6D4E5] hover:bg-[#161E29]"
                                >
                                  <span className="truncate">{src.title || src.url}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0 text-[#64758B]" />
                                </a>
                              ))}
                            </div>
                          )}

                          {/* Expandable Recalled Memories */}
                          {expandedMemoriesId === msg.id && msg.memoriesUsed.length > 0 && (
                            <div className="divide-y divide-[#232E3D] rounded-lg border border-[#232E3D] bg-[#10161F]">
                              {msg.memoriesUsed.map((mem) => (
                                <div key={mem.id} className="px-3.5 py-2 text-xs">
                                  <div className="text-[#E6ECF4]">{mem.content}</div>
                                  <div className="mt-0.5 text-[#64758B]">
                                    <span className="capitalize">{mem.category}</span>
                                    <span aria-hidden="true"> · </span>
                                    <span className="font-mono tabular-nums">
                                      {Math.round(mem.score * 100)}% relevance
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}

              {sending && (
                <div className="flex items-center gap-3.5">
                  <img
                    src="/src/assets/images/rin_avatar_1798086846812.jpg"
                    alt="RIN"
                    referrerPolicy="no-referrer"
                    className="h-8 w-8 rounded-full border border-[#232E3D] object-cover shrink-0"
                  />
                  <div className="flex items-center gap-2 text-sm text-[#93A4BA]">
                    <Loader2 className="h-4 w-4 animate-spin text-[#5B9BD5]" />
                    <span>Thinking…</span>
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          )}
        </div>
      </div>

      {/* Bottom Composer */}
      <div className="border-t border-[#232E3D] bg-[#090D12] px-4 py-3.5 sm:px-8">
        <div className="mx-auto max-w-3xl space-y-2">
          {dictateError && (
            <div className="flex items-center gap-1.5 text-xs text-rose-300">
              <AlertCircle className="h-3.5 w-3.5" />
              <span>{dictateError}</span>
            </div>
          )}

          <div className="rounded-xl border border-[#232E3D] bg-[#10161F] focus-within:border-[#3A4D66] transition-colors">
            <textarea
              ref={textareaRef}
              value={input}
              rows={1}
              onChange={(e) => {
                setInput(e.target.value);
                e.target.style.height = 'auto';
                e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder="Ask RIN in any language, search the web, or request a PC action…"
              className="w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-sm text-[#F3F7FC] placeholder-[#64758B] focus:outline-none"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setEnableSearch((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    enableSearch
                      ? 'bg-[#5B9BD5]/15 text-[#9EC8EF]'
                      : 'text-[#64758B] hover:text-[#C6D4E5]'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5" />
                  Web search
                </button>

                <select
                  aria-label="Reasoning depth"
                  value={thinkingLevel}
                  onChange={(e) => setThinkingLevel(e.target.value as 'low' | 'medium' | 'high')}
                  className="rounded-md bg-transparent px-2 py-1 text-xs text-[#93A4BA] hover:text-[#E6ECF4] focus:outline-none"
                >
                  <option className="bg-[#10161F]" value="low">Fast</option>
                  <option className="bg-[#10161F]" value="medium">Balanced</option>
                  <option className="bg-[#10161F]" value="high">Deep</option>
                </select>

                <select
                  aria-label="Reply language"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="rounded-md bg-transparent px-2 py-1 text-xs text-[#93A4BA] hover:text-[#E6ECF4] focus:outline-none"
                >
                  {SUPPORTED_LANGUAGES.map((l) => (
                    <option className="bg-[#10161F]" key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void toggleDictation()}
                  disabled={transcribing}
                  title={recording ? 'Stop dictation' : 'Voice dictation'}
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                    recording
                      ? 'bg-rose-600 text-white'
                      : 'text-[#93A4BA] hover:bg-[#1C2635] hover:text-[#F3F7FC]'
                  }`}
                >
                  {transcribing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : recording ? (
                    <Square className="h-3.5 w-3.5" />
                  ) : (
                    <Mic className="h-4 w-4" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={onOpenVoice}
                  title="Open live voice mode"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#93A4BA] transition-colors hover:bg-[#1C2635] hover:text-[#73AEE4]"
                >
                  <AudioLines className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={!input.trim() || sending}
                  title="Send message"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[#5B9BD5] text-[#090D12] transition-colors hover:bg-[#73AEE4] disabled:opacity-40"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
