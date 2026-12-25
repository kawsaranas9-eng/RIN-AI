import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronLeft,
  Globe,
  Loader2,
  Mic,
  Plus,
  Search,
  Square,
  Trash2,
  Volume2,
  ExternalLink,
  Copy,
  Check,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import {
  SUPPORTED_LANGUAGES,
  type ChatMessage,
  type ConversationItem,
  type PcActionSummary,
  type UserProfile,
} from '../shared/types.ts';

interface HistoryDrawerProps {
  profile: UserProfile;
  conversations: ConversationItem[];
  activeConversationId: number | null;
  messages: ChatMessage[];
  sending: boolean;
  speakingMessageId: number | null;
  onSelectConversation: (id: number) => Promise<void>;
  onNewChat: () => void;
  onDeleteConversation: (id: number) => Promise<void>;
  onSendMessage: (options: {
    text: string;
    enableSearch: boolean;
    thinkingLevel: 'low' | 'medium' | 'high';
    language: string;
  }) => Promise<void>;
  onApproveAction: (actionId: number, decision: 'approve' | 'reject') => Promise<void>;
  onSpeakText: (messageId: number, text: string) => Promise<void>;
  onOpenBrowser?: () => void;
}

export function HistoryDrawer({
  profile,
  conversations,
  activeConversationId,
  messages,
  sending,
  speakingMessageId,
  onSelectConversation,
  onNewChat,
  onDeleteConversation,
  onSendMessage,
  onApproveAction,
  onSpeakText,
  onOpenBrowser,
}: HistoryDrawerProps) {
  const [view, setView] = useState<'list' | 'thread'>(
    activeConversationId || messages.length > 0 ? 'thread' : 'list'
  );
  const [search, setSearch] = useState('');
  const [input, setInput] = useState('');
  const [enableSearch, setEnableSearch] = useState(true);
  const [language, setLanguage] = useState(profile.preferredLanguage || 'auto');
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [expandedSourcesId, setExpandedSourcesId] = useState<number | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending, view]);

  const filtered = conversations.filter((c) =>
    search.trim() ? c.title.toLowerCase().includes(search.trim().toLowerCase()) : true
  );

  const submit = async () => {
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    setView('thread');
    await onSendMessage({ text, enableSearch, thinkingLevel: 'low', language });
  };

  const handleCopy = async (id: number, content: string) => {
    await navigator.clipboard.writeText(content);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const toggleDictate = async () => {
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
          if (res.ok && data.transcript) {
            setInput((prev) => (prev ? `${prev} ${data.transcript}` : data.transcript));
          }
        } finally {
          setTranscribing(false);
        }
      };
      recorder.start();
      setRecording(true);
    } catch {
      setRecording(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {/* Sub-navigation bar */}
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] px-5 py-3 shrink-0">
        {view === 'thread' ? (
          <button
            type="button"
            onClick={() => setView('list')}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#9EB2CC] transition-colors hover:text-white"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
            All conversations
          </button>
        ) : (
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#5D708A]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search conversations…"
              className="w-full rounded-lg border border-white/[0.08] bg-white/[0.03] py-1.5 pl-8 pr-3 text-xs text-[#E8EEF7] placeholder-[#5D708A] focus:border-[#5CB8FF]/50 focus:outline-none"
            />
          </div>
        )}
        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenBrowser && (
            <button
              type="button"
              onClick={onOpenBrowser}
              title="Open RIN Web Browser"
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--rin-border)] bg-black/5 px-2.5 py-1.5 text-xs font-medium text-[var(--rin-ink-muted)] transition-colors hover:border-[rgba(var(--rin-accent-rgb),0.5)] hover:text-[var(--rin-ink)] dark:bg-white/[0.04]"
            >
              <Globe className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
              Browser
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onNewChat();
              setView('thread');
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--rin-border)] bg-black/5 px-2.5 py-1.5 text-xs font-medium text-[var(--rin-ink)] transition-colors hover:bg-black/10 dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
          >
            <Plus className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
            New
          </button>
        </div>
      </div>

      {view === 'list' ? (
        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.05] px-2 py-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-12 text-center text-xs text-[#64758B]">
              {search.trim()
                ? 'No conversations match your search.'
                : 'No conversations saved yet. Tap the microphone on the main screen or start a text chat.'}
            </div>
          ) : (
            filtered.map((c) => (
              <div
                key={c.id}
                className="group flex items-center justify-between gap-2 rounded-lg px-3.5 py-3 transition-colors hover:bg-white/[0.04]"
              >
                <button
                  type="button"
                  onClick={async () => {
                    await onSelectConversation(c.id);
                    setView('thread');
                  }}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="truncate text-sm font-medium text-[#E8EEF7]">
                    {c.title}
                  </div>
                  <div className="mt-0.5 text-xs text-[#64758B]">
                    <span className="uppercase">{c.language || 'auto'}</span>
                    <span aria-hidden="true"> · </span>
                    <span className="font-mono tabular-nums">
                      {new Date(c.updatedAt).toLocaleDateString()}
                    </span>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => void onDeleteConversation(c.id)}
                  aria-label="Delete conversation"
                  className="rounded-md p-1.5 text-[#5D708A] opacity-0 transition-opacity hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
      ) : (
        <>
          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
            {messages.length === 0 ? (
              <div className="py-12 text-center text-xs text-[#64758B]">
                Type a message in any language below, or close this drawer to talk directly with RIN.
              </div>
            ) : (
              messages.map((msg) => {
                const isUser = msg.role === 'user';
                return (
                  <div key={msg.id} className={isUser ? 'flex justify-end' : 'space-y-2'}>
                    {isUser ? (
                      <div className="max-w-[85%] rounded-2xl border border-white/[0.08] bg-white/[0.06] px-4 py-2.5 text-sm leading-relaxed text-[#F1F6FC] whitespace-pre-wrap">
                        {msg.content}
                      </div>
                    ) : (
                      <>
                        <MarkdownContent content={msg.content} />
                        {msg.pcActions && msg.pcActions.length > 0 && (
                          <div className="space-y-2 pt-1">
                            {msg.pcActions.map((act: PcActionSummary) => (
                              <div
                                key={act.id}
                                className="flex flex-col gap-2 rounded-lg border border-white/[0.09] bg-white/[0.03] p-3 sm:flex-row sm:items-center sm:justify-between"
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-[#F1F6FC]">
                                    {act.summary || `${act.actionType}: ${act.target}`}
                                  </div>
                                  <div className="mt-0.5 text-[11px] text-[#7D91AD]">
                                    {act.riskLevel} risk · {act.status.replace('_', ' ')}
                                  </div>
                                </div>
                                {act.status === 'pending_approval' && (
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => void onApproveAction(act.id, 'approve')}
                                      className="rounded-md bg-[#5CB8FF] px-2.5 py-1 text-xs font-medium text-[#03060C]"
                                    >
                                      Approve
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void onApproveAction(act.id, 'reject')}
                                      className="rounded-md border border-white/[0.1] px-2.5 py-1 text-xs text-[#C6D4E5]"
                                    >
                                      Reject
                                    </button>
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#64758B]">
                          {msg.sources && msg.sources.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedSourcesId(expandedSourcesId === msg.id ? null : msg.id)
                              }
                              className="text-[#8FA2BD] hover:text-[#7CC4FF]"
                            >
                              {msg.sources.length} {msg.sources.length === 1 ? 'source' : 'sources'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void onSpeakText(msg.id, msg.content)}
                            className="inline-flex items-center gap-1 text-[#8FA2BD] hover:text-white"
                          >
                            {speakingMessageId === msg.id ? (
                              <>
                                <Square className="h-2.5 w-2.5" /> Stop
                              </>
                            ) : (
                              <>
                                <Volume2 className="h-3 w-3" /> Speak
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCopy(msg.id, msg.content)}
                            className="inline-flex items-center gap-1 text-[#8FA2BD] hover:text-white"
                          >
                            {copiedId === msg.id ? (
                              <>
                                <Check className="h-3 w-3" /> Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-2.5 w-2.5" /> Copy
                              </>
                            )}
                          </button>
                        </div>
                        {expandedSourcesId === msg.id && msg.sources.length > 0 && (
                          <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-black/25">
                            {msg.sources.map((src) => (
                              <a
                                key={src.url}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-[#C6D4E5] hover:bg-white/[0.04]"
                              >
                                <span className="truncate">{src.title || src.url}</span>
                                <ExternalLink className="h-3 w-3 shrink-0 text-[#64758B]" />
                              </a>
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })
            )}
            {sending && (
              <div className="flex items-center gap-2 text-xs text-[#8FA2BD]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#5CB8FF]" />
                <span>Thinking…</span>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Drawer Text Composer */}
          <div className="border-t border-white/[0.07] p-4 shrink-0">
            <div className="rounded-xl border border-white/[0.1] bg-white/[0.03] p-2.5 space-y-2">
              <textarea
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder="Write to RIN in any language…"
                className="w-full resize-none bg-transparent px-1.5 text-sm text-[#F1F6FC] placeholder-[#5D708A] focus:outline-none"
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEnableSearch((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                      enableSearch
                        ? 'bg-[#5CB8FF]/15 text-[#87CDFF]'
                        : 'text-[#5D708A] hover:text-[#C6D4E5]'
                    }`}
                  >
                    <Globe className="h-3 w-3" />
                    Web
                  </button>
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                    aria-label="Language"
                    className="rounded-md bg-transparent px-1.5 py-1 text-[11px] text-[#8FA2BD] focus:outline-none"
                  >
                    {SUPPORTED_LANGUAGES.map((l) => (
                      <option className="bg-[#0A101B]" key={l.code} value={l.code}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void toggleDictate()}
                    disabled={transcribing}
                    aria-label={recording ? 'Stop dictation' : 'Dictate message'}
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                      recording
                        ? 'bg-rose-600 text-white'
                        : 'text-[#8FA2BD] hover:bg-white/[0.08] hover:text-white'
                    }`}
                  >
                    {transcribing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : recording ? (
                      <Square className="h-3 w-3" />
                    ) : (
                      <Mic className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={!input.trim() || sending}
                    aria-label="Send message"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#5CB8FF] text-[#03060C] transition-colors hover:bg-[#87CDFF] disabled:opacity-40"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
