import { useState } from 'react';
import { Globe, ExternalLink, Loader2, ArrowRight } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { SUPPORTED_LANGUAGES, type UserProfile, type WebSource } from '../shared/types.ts';

interface ResearchViewProps {
  profile: UserProfile;
  onOpenConversation: (conversationId: number) => void;
}

export function ResearchView({ profile, onOpenConversation }: ResearchViewProps) {
  const [query, setQuery] = useState('');
  const [urlsInput, setUrlsInput] = useState('');
  const [language, setLanguage] = useState(profile.preferredLanguage || 'auto');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<string | null>(null);
  const [sources, setSources] = useState<WebSource[]>([]);
  const [savedConversationId, setSavedConversationId] = useState<number | null>(null);

  const handleResearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || loading) return;
    setLoading(true);
    setError(null);
    setReport(null);
    setSources([]);

    const urls = urlsInput
      .split('\n')
      .map((u) => u.trim())
      .filter(Boolean);

    try {
      const res = await authFetch('/api/research', {
        method: 'POST',
        body: JSON.stringify({
          query: query.trim(),
          urls,
          language,
          saveToHistory: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Web research failed.');
      setReport(data.report || '');
      setSources(data.sources || []);
      setSavedConversationId(data.conversationId ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Research request failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl px-5 py-7 sm:px-8 space-y-8">
      <div className="border-b border-[#232E3D] pb-6">
        <h1 className="font-display text-2xl font-semibold text-[#F3F7FC]">
          Web research
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-[#93A4BA]">
          Search live information, compare multiple web pages, and surface source citations while distinguishing verified facts from uncertainty.
        </p>
      </div>

      <form
        onSubmit={handleResearch}
        className="rounded-xl border border-[#232E3D] bg-[#10161F] p-5 space-y-4"
      >
        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-[#C6D4E5]">Research topic or question</span>
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Example: Compare Tauri vs Electron memory footprint and security trade-offs"
            className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3.5 py-2.5 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-[#C6D4E5]">
            Specific URLs to summarize or compare (optional, one per line)
          </span>
          <textarea
            rows={3}
            value={urlsInput}
            onChange={(e) => setUrlsInput(e.target.value)}
            placeholder="https://..."
            className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3.5 py-2.5 font-mono text-xs text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            className="rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-xs text-[#E6ECF4]"
          >
            {SUPPORTED_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                Report language: {l.label}
              </option>
            ))}
          </select>

          <button
            type="submit"
            disabled={loading || query.trim().length < 3}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#5B9BD5] px-5 py-2 text-xs font-medium text-[#090D12] transition-colors hover:bg-[#73AEE4] disabled:opacity-50 whitespace-nowrap"
          >
            {loading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Researching…
              </>
            ) : (
              <>
                <Globe className="h-3.5 w-3.5" />
                Run research
              </>
            )}
          </button>
        </div>
      </form>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {report !== null && (
        <div className="space-y-6 rounded-xl border border-[#232E3D] bg-[#10161F] p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#232E3D] pb-4">
            <h2 className="font-display text-lg font-semibold text-[#F3F7FC]">
              Research brief
            </h2>
            {savedConversationId && (
              <button
                type="button"
                onClick={() => onOpenConversation(savedConversationId)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#73AEE4] hover:text-[#9EC8EF]"
              >
                Continue in chat
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <MarkdownContent content={report} />

          {sources.length > 0 && (
            <div className="space-y-2 border-t border-[#232E3D] pt-5">
              <div className="text-xs font-medium text-[#93A4BA]">
                Verified sources ({sources.length})
              </div>
              <div className="divide-y divide-[#232E3D] rounded-lg border border-[#232E3D] bg-[#090D12]">
                {sources.map((src) => (
                  <a
                    key={src.url}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs text-[#C6D4E5] hover:bg-[#141C27]"
                  >
                    <span className="truncate">{src.title || src.url}</span>
                    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[#64758B]" />
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
