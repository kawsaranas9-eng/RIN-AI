import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Clock,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Plus,
  RotateCw,
  Search,
  Sparkles,
  Trash2,
  X,
  FileText,
  Monitor,
  ShieldAlert,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import type {
  BrowserActionDirective,
  BrowserBookmarkItem,
  BrowserHistoryItem,
  WebSource,
} from '../shared/types.ts';

interface TabHistoryEntry {
  kind: 'newtab' | 'url' | 'search';
  value: string;
}

interface BrowserTab {
  id: string;
  title: string;
  mode: 'newtab' | 'reader' | 'search' | 'embed';
  url: string;
  query: string;
  content: string;
  description: string;
  links: Array<{ text: string; url: string }>;
  embedAllowed: boolean;
  searchSummary: string;
  searchResults: WebSource[];
  pageSummary: string;
  loading: boolean;
  summarizing: boolean;
  error: string | null;
  history: TabHistoryEntry[];
  historyIndex: number;
}

interface ActionLogItem {
  id: string;
  text: string;
  time: string;
}

interface BrowserDrawerProps {
  open: boolean;
  onClose: () => void;
  incomingDirective: { seq: number; directive: BrowserActionDirective } | null;
  preferredLanguage?: string;
}

const QUICK_SITES = [
  { label: 'Google', url: 'https://www.google.com' },
  { label: 'YouTube', url: 'https://www.youtube.com' },
  { label: 'Wikipedia', url: 'https://en.wikipedia.org' },
  { label: 'GitHub', url: 'https://github.com' },
  { label: 'MDN Docs', url: 'https://developer.mozilla.org' },
];

function createEmptyTab(): BrowserTab {
  return {
    id: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: 'New Tab',
    mode: 'newtab',
    url: '',
    query: '',
    content: '',
    description: '',
    links: [],
    embedAllowed: false,
    searchSummary: '',
    searchResults: [],
    pageSummary: '',
    loading: false,
    summarizing: false,
    error: null,
    history: [{ kind: 'newtab', value: '' }],
    historyIndex: 0,
  };
}

function isLikelyUrl(input: string): boolean {
  const s = input.trim();
  if (!s || /\s/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(s);
}

function normalizeUrl(raw: string): string {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s}`;
}

export function BrowserDrawer({
  open,
  onClose,
  incomingDirective,
  preferredLanguage = 'auto',
}: BrowserDrawerProps) {
  const [tabs, setTabs] = useState<BrowserTab[]>(() => [createEmptyTab()]);
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id ?? '');
  const [addressInput, setAddressInput] = useState('');
  const [sidePanel, setSidePanel] = useState<'none' | 'bookmarks' | 'history' | 'log'>('none');
  const [bookmarks, setBookmarks] = useState<BrowserBookmarkItem[]>([]);
  const [historyItems, setHistoryItems] = useState<BrowserHistoryItem[]>([]);
  const [actionLog, setActionLog] = useState<ActionLogItem[]>([]);
  const [pendingDownload, setPendingDownload] = useState<{ url: string; label: string } | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lastSeqRef = useRef<number>(0);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  const appendLog = useCallback((text: string) => {
    setActionLog((prev) => [
      { id: `${Date.now()}_${Math.random()}`, text, time: new Date().toLocaleTimeString() },
      ...prev.slice(0, 29),
    ]);
  }, []);

  const loadMeta = useCallback(async () => {
    try {
      const [bRes, hRes] = await Promise.all([
        authFetch('/api/browser/bookmarks'),
        authFetch('/api/browser/history'),
      ]);
      if (bRes.ok) {
        const bData = await bRes.json();
        setBookmarks(bData.bookmarks || []);
      }
      if (hRes.ok) {
        const hData = await hRes.json();
        setHistoryItems(hData.history || []);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadMeta();
    }
  }, [open, loadMeta]);

  useEffect(() => {
    if (!activeTab) return;
    setAddressInput(
      activeTab.mode === 'search' ? activeTab.query : activeTab.url
    );
  }, [activeTab?.id, activeTab?.url, activeTab?.query, activeTab?.mode]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const updateTab = useCallback((tabId: string, updater: (t: BrowserTab) => BrowserTab) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
  }, []);

  const navigateUrl = useCallback(
    async (tabId: string, rawUrl: string, pushHistory = true) => {
      const targetUrl = normalizeUrl(rawUrl);
      setAddressInput(targetUrl);
      updateTab(tabId, (t) => ({
        ...t,
        mode: 'reader',
        url: targetUrl,
        loading: true,
        error: null,
        pageSummary: '',
        ...(pushHistory
          ? {
              history: [...t.history.slice(0, t.historyIndex + 1), { kind: 'url', value: targetUrl }],
              historyIndex: t.historyIndex + 1,
            }
          : {}),
      }));
      appendLog(`Opening ${targetUrl}`);
      try {
        const res = await authFetch('/api/browser/fetch', {
          method: 'POST',
          body: JSON.stringify({ url: targetUrl }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load webpage.');
        const page = data.page;
        updateTab(tabId, (t) => ({
          ...t,
          title: page.title || targetUrl,
          url: page.finalUrl || targetUrl,
          description: page.description || '',
          content: page.content || '',
          links: Array.isArray(page.links) ? page.links : [],
          embedAllowed: Boolean(page.embedAllowed),
          loading: false,
          error: null,
        }));
        void loadMeta();
      } catch (err) {
        updateTab(tabId, (t) => ({
          ...t,
          loading: false,
          error: err instanceof Error ? err.message : 'Unable to reach website.',
        }));
      }
    },
    [appendLog, loadMeta, updateTab]
  );

  const runSearch = useCallback(
    async (tabId: string, query: string, pushHistory = true) => {
      const q = query.trim();
      if (!q) return;
      setAddressInput(q);
      updateTab(tabId, (t) => ({
        ...t,
        title: `Search: ${q}`,
        mode: 'search',
        query: q,
        url: '',
        loading: true,
        error: null,
        searchSummary: '',
        searchResults: [],
        ...(pushHistory
          ? {
              history: [...t.history.slice(0, t.historyIndex + 1), { kind: 'search', value: q }],
              historyIndex: t.historyIndex + 1,
            }
          : {}),
      }));
      appendLog(`Searching for "${q}"`);
      try {
        const res = await authFetch('/api/browser/search', {
          method: 'POST',
          body: JSON.stringify({ query: q, language: preferredLanguage }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Search failed.');
        updateTab(tabId, (t) => ({
          ...t,
          loading: false,
          searchSummary: data.summary || '',
          searchResults: Array.isArray(data.results) ? data.results : [],
        }));
      } catch (err) {
        updateTab(tabId, (t) => ({
          ...t,
          loading: false,
          error: err instanceof Error ? err.message : 'Web search failed.',
        }));
      }
    },
    [appendLog, preferredLanguage, updateTab]
  );

  const summarizeActive = useCallback(
    async (tab: BrowserTab) => {
      if (!tab.content || tab.summarizing) return;
      updateTab(tab.id, (t) => ({ ...t, summarizing: true, error: null }));
      appendLog(`Summarizing ${tab.title || tab.url}`);
      try {
        const res = await authFetch('/api/browser/summarize', {
          method: 'POST',
          body: JSON.stringify({
            url: tab.url,
            title: tab.title,
            content: tab.content,
            language: preferredLanguage,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not summarize page.');
        updateTab(tab.id, (t) => ({
          ...t,
          summarizing: false,
          pageSummary: data.summary || '',
        }));
      } catch (err) {
        updateTab(tab.id, (t) => ({
          ...t,
          summarizing: false,
          error: err instanceof Error ? err.message : 'Summary failed.',
        }));
      }
    },
    [appendLog, preferredLanguage, updateTab]
  );

  const handleToggleBookmark = useCallback(
    async (url: string, title: string) => {
      if (!url) return;
      const existing = bookmarks.find((b) => b.url === url);
      if (existing) {
        await authFetch(`/api/browser/bookmarks/${existing.id}`, { method: 'DELETE' });
        setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
        appendLog(`Removed bookmark: ${title}`);
      } else {
        const res = await authFetch('/api/browser/bookmarks', {
          method: 'POST',
          body: JSON.stringify({ url, title: title || url }),
        });
        if (res.ok) {
          const data = await res.json();
          setBookmarks((prev) => [data.bookmark, ...prev]);
          appendLog(`Bookmarked: ${title || url}`);
        }
      }
    },
    [appendLog, bookmarks]
  );

  const handleNewTab = useCallback(() => {
    const nt = createEmptyTab();
    setTabs((prev) => [...prev, nt]);
    setActiveTabId(nt.id);
    return nt.id;
  }, []);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      setTabs((prev) => {
        if (prev.length <= 1) {
          const fresh = createEmptyTab();
          setActiveTabId(fresh.id);
          return [fresh];
        }
        const next = prev.filter((t) => t.id !== tabId);
        if (activeTabId === tabId) {
          setActiveTabId(next[next.length - 1].id);
        }
        return next;
      });
    },
    [activeTabId]
  );

  const handleGoBack = useCallback(() => {
    if (!activeTab || activeTab.historyIndex <= 0) return;
    const prevIdx = activeTab.historyIndex - 1;
    const entry = activeTab.history[prevIdx];
    updateTab(activeTab.id, (t) => ({ ...t, historyIndex: prevIdx }));
    if (entry.kind === 'newtab') {
      updateTab(activeTab.id, (t) => ({ ...t, mode: 'newtab', title: 'New Tab', url: '', query: '' }));
    } else if (entry.kind === 'url') {
      void navigateUrl(activeTab.id, entry.value, false);
    } else {
      void runSearch(activeTab.id, entry.value, false);
    }
  }, [activeTab, navigateUrl, runSearch, updateTab]);

  const handleGoForward = useCallback(() => {
    if (!activeTab || activeTab.historyIndex >= activeTab.history.length - 1) return;
    const nextIdx = activeTab.historyIndex + 1;
    const entry = activeTab.history[nextIdx];
    updateTab(activeTab.id, (t) => ({ ...t, historyIndex: nextIdx }));
    if (entry.kind === 'newtab') {
      updateTab(activeTab.id, (t) => ({ ...t, mode: 'newtab', title: 'New Tab', url: '', query: '' }));
    } else if (entry.kind === 'url') {
      void navigateUrl(activeTab.id, entry.value, false);
    } else {
      void runSearch(activeTab.id, entry.value, false);
    }
  }, [activeTab, navigateUrl, runSearch, updateTab]);

  const handleReload = useCallback(() => {
    if (!activeTab) return;
    if (activeTab.mode === 'search' && activeTab.query) {
      void runSearch(activeTab.id, activeTab.query, false);
    } else if (activeTab.url) {
      void navigateUrl(activeTab.id, activeTab.url, false);
    }
  }, [activeTab, navigateUrl, runSearch]);

  // Execute AI browser directives pushed from chat or live voice
  useEffect(() => {
    if (!incomingDirective || incomingDirective.seq === lastSeqRef.current) return;
    lastSeqRef.current = incomingDirective.seq;
    const { directive } = incomingDirective;
    const targetTab = activeTab ?? tabs[0];
    if (!targetTab) return;

    if (directive.action === 'new_tab') {
      const id = handleNewTab();
      appendLog('Opened a new tab');
      if (directive.url) void navigateUrl(id, directive.url);
      else if (directive.query) void runSearch(id, directive.query);
    } else if (directive.action === 'close_tab') {
      handleCloseTab(targetTab.id);
      appendLog('Closed active tab');
    } else if (directive.action === 'open_url' && directive.url) {
      void navigateUrl(targetTab.id, directive.url);
    } else if (directive.action === 'search_web' && directive.query) {
      void runSearch(targetTab.id, directive.query);
    } else if (directive.action === 'summarize_page') {
      void summarizeActive(targetTab);
    } else if (directive.action === 'bookmark') {
      const url = directive.url || targetTab.url;
      if (url) void handleToggleBookmark(url, directive.title || targetTab.title || url);
    } else if (directive.action === 'back') {
      handleGoBack();
    } else if (directive.action === 'forward') {
      handleGoForward();
    } else if (directive.action === 'reload') {
      handleReload();
    } else if (directive.action === 'scroll' && viewportRef.current) {
      const el = viewportRef.current;
      const dir = directive.direction || 'down';
      if (dir === 'top') el.scrollTo({ top: 0, behavior: 'smooth' });
      else if (dir === 'bottom') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      else if (dir === 'up') el.scrollBy({ top: -420, behavior: 'smooth' });
      else el.scrollBy({ top: 420, behavior: 'smooth' });
      appendLog(`Scrolled ${dir}`);
    }
  }, [
    incomingDirective,
    activeTab,
    tabs,
    handleNewTab,
    handleCloseTab,
    navigateUrl,
    runSearch,
    summarizeActive,
    handleToggleBookmark,
    handleGoBack,
    handleGoForward,
    handleReload,
    appendLog,
  ]);

  if (!open || !activeTab) return null;

  const isBookmarked = Boolean(activeTab.url && bookmarks.some((b) => b.url === activeTab.url));

  const submitAddress = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = addressInput.trim();
    if (!raw) return;
    if (isLikelyUrl(raw)) {
      void navigateUrl(activeTab.id, raw);
    } else {
      void runSearch(activeTab.id, raw);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5">
      <div
        className="rin-fade-enter fixed inset-0 bg-black/55 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-label="RIN Web Browser"
        className="rin-glass rin-fade-enter relative z-10 flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-[var(--rin-border)] shadow-2xl"
      >
        {/* Tab Bar */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--rin-border)] px-3 pt-2.5 shrink-0">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pb-2">
            {tabs.map((tab) => {
              const active = tab.id === activeTab.id;
              return (
                <div
                  key={tab.id}
                  onClick={() => setActiveTabId(tab.id)}
                  role="tab"
                  aria-selected={active}
                  className={`group flex max-w-[200px] min-w-[116px] cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                    active
                      ? 'border-[rgba(var(--rin-accent-rgb),0.45)] bg-[rgba(var(--rin-accent-rgb),0.14)] text-[var(--rin-ink)]'
                      : 'border-transparent text-[var(--rin-ink-muted)] hover:bg-black/5 dark:hover:bg-white/[0.05]'
                  }`}
                >
                  <Globe className="h-3.5 w-3.5 shrink-0 opacity-70" />
                  <span className="truncate flex-1">{tab.title}</span>
                  <button
                    type="button"
                    aria-label="Close tab"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(tab.id);
                    }}
                    className="rounded p-0.5 opacity-60 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              onClick={handleNewTab}
              aria-label="New tab"
              title="New tab"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--rin-ink-muted)] hover:bg-black/5 hover:text-[var(--rin-ink)] dark:hover:bg-white/[0.08]"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close browser"
            className="mb-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--rin-border)] text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Navigation & Address Bar */}
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--rin-border)] px-3 py-2 shrink-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleGoBack}
              disabled={activeTab.historyIndex <= 0}
              aria-label="Back"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--rin-ink-muted)] hover:bg-black/5 hover:text-[var(--rin-ink)] disabled:opacity-30 dark:hover:bg-white/[0.08]"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleGoForward}
              disabled={activeTab.historyIndex >= activeTab.history.length - 1}
              aria-label="Forward"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--rin-ink-muted)] hover:bg-black/5 hover:text-[var(--rin-ink)] disabled:opacity-30 dark:hover:bg-white/[0.08]"
            >
              <ArrowRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleReload}
              aria-label="Reload"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--rin-ink-muted)] hover:bg-black/5 hover:text-[var(--rin-ink)] dark:hover:bg-white/[0.08]"
            >
              <RotateCw className={`h-3.5 w-3.5 ${activeTab.loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <form onSubmit={submitAddress} className="relative flex min-w-[200px] flex-1 items-center">
            <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--rin-ink-subtle)]" />
            <input
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder="Enter website URL or search the web…"
              className="w-full rounded-full border border-[var(--rin-border)] bg-black/5 py-1.5 pl-9 pr-4 text-xs text-[var(--rin-ink)] placeholder-[var(--rin-ink-subtle)] focus:border-[rgba(var(--rin-accent-rgb),0.55)] focus:outline-none dark:bg-white/[0.04]"
            />
          </form>

          <div className="flex items-center gap-1">
            {activeTab.url && (
              <>
                <button
                  type="button"
                  onClick={() => void handleToggleBookmark(activeTab.url, activeTab.title)}
                  title={isBookmarked ? 'Remove bookmark' : 'Bookmark page'}
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                    isBookmarked
                      ? 'text-[rgb(var(--rin-accent-rgb))] bg-[rgba(var(--rin-accent-rgb),0.14)]'
                      : 'text-[var(--rin-ink-muted)] hover:bg-black/5 dark:hover:bg-white/[0.08]'
                  }`}
                >
                  <Bookmark className={`h-4 w-4 ${isBookmarked ? 'fill-current' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => void summarizeActive(activeTab)}
                  disabled={activeTab.summarizing || !activeTab.content}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-2.5 text-xs font-medium text-[var(--rin-ink)] hover:border-[rgba(var(--rin-accent-rgb),0.5)] disabled:opacity-40"
                >
                  {activeTab.summarizing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
                  )}
                  <span className="hidden sm:inline">Summarize</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPendingDownload({
                      url: activeTab.url,
                      label: activeTab.title || activeTab.url,
                    })
                  }
                  title="Download or open externally"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--rin-ink-muted)] hover:bg-black/5 hover:text-[var(--rin-ink)] dark:hover:bg-white/[0.08]"
                >
                  <Download className="h-4 w-4" />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setSidePanel((p) => (p === 'bookmarks' ? 'none' : 'bookmarks'))}
              title="Bookmarks"
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${
                sidePanel === 'bookmarks'
                  ? 'bg-[rgba(var(--rin-accent-rgb),0.18)] text-[var(--rin-ink)]'
                  : 'text-[var(--rin-ink-muted)] hover:bg-black/5 dark:hover:bg-white/[0.08]'
              }`}
            >
              <Bookmark className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setSidePanel((p) => (p === 'history' ? 'none' : 'history'))}
              title="Browser history"
              className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${
                sidePanel === 'history'
                  ? 'bg-[rgba(var(--rin-accent-rgb),0.18)] text-[var(--rin-ink)]'
                  : 'text-[var(--rin-ink-muted)] hover:bg-black/5 dark:hover:bg-white/[0.08]'
              }`}
            >
              <Clock className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Mode Switcher Bar when viewing a URL */}
        {activeTab.url && (activeTab.mode === 'reader' || activeTab.mode === 'embed') && (
          <div className="flex items-center justify-between gap-2 border-b border-[var(--rin-border)] px-4 py-1.5 text-[11px] shrink-0">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => updateTab(activeTab.id, (t) => ({ ...t, mode: 'reader' }))}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                  activeTab.mode === 'reader'
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.18)] text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]'
                }`}
              >
                <FileText className="h-3 w-3" /> Reader
              </button>
              <button
                type="button"
                onClick={() => updateTab(activeTab.id, (t) => ({ ...t, mode: 'embed' }))}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${
                  activeTab.mode === 'embed'
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.18)] text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]'
                }`}
              >
                <Monitor className="h-3 w-3" /> Live Frame
              </button>
            </div>
            <div className="flex items-center gap-3">
              {activeTab.mode === 'embed' && !activeTab.embedAllowed && (
                <span className="text-amber-500 dark:text-amber-300">
                  This site may restrict embedded frames.
                </span>
              )}
              <a
                href={activeTab.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[rgb(var(--rin-accent-rgb))] hover:underline"
              >
                Open externally <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </div>
        )}

        {/* Main Browser Area */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div ref={viewportRef} className="min-w-0 flex-1 overflow-y-auto">
            {activeTab.loading ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-[var(--rin-ink-muted)]">
                <Loader2 className="h-6 w-6 animate-spin text-[rgb(var(--rin-accent-rgb))]" />
                <span>Loading…</span>
              </div>
            ) : activeTab.error ? (
              <div className="mx-auto max-w-xl p-8 text-center space-y-3">
                <ShieldAlert className="mx-auto h-7 w-7 text-amber-400" />
                <p className="text-sm font-medium text-[var(--rin-ink)]">{activeTab.error}</p>
                {activeTab.url && (
                  <a
                    href={activeTab.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--rin-border)] px-4 py-2 text-xs text-[rgb(var(--rin-accent-rgb))] hover:underline"
                  >
                    Open in external browser <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
            ) : activeTab.mode === 'newtab' ? (
              <div className="mx-auto flex max-w-2xl flex-col items-center justify-center px-6 py-16 text-center space-y-6">
                <h3 className="font-display text-2xl font-medium tracking-wide text-[var(--rin-ink)]">
                  RIN Browser
                </h3>
                <p className="text-xs text-[var(--rin-ink-muted)]">
                  Ask RIN to open any site, search the web, or summarize an article—or start below.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  {QUICK_SITES.map((s) => (
                    <button
                      key={s.url}
                      type="button"
                      onClick={() => void navigateUrl(activeTab.id, s.url)}
                      className="inline-flex items-center gap-2 rounded-full border border-[var(--rin-border)] bg-black/5 px-4 py-2 text-xs font-medium text-[var(--rin-ink)] hover:border-[rgba(var(--rin-accent-rgb),0.55)] dark:bg-white/[0.04]"
                    >
                      <Globe className="h-3.5 w-3.5 text-[rgb(var(--rin-accent-rgb))]" />
                      {s.label}
                    </button>
                  ))}
                </div>
                {actionLog.length > 0 && (
                  <div className="w-full max-w-md pt-4 text-left space-y-1.5">
                    <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--rin-ink-subtle)]">
                      Recent browser actions
                    </div>
                    {actionLog.slice(0, 4).map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 text-xs text-[var(--rin-ink-muted)]"
                      >
                        <span className="truncate">{item.text}</span>
                        <span className="font-mono text-[10px] opacity-65 shrink-0">{item.time}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : activeTab.mode === 'search' ? (
              <div className="mx-auto max-w-3xl px-6 py-6 space-y-6">
                {activeTab.searchSummary && (
                  <div className="rounded-xl border border-[var(--rin-border)] bg-black/5 p-5 dark:bg-white/[0.03]">
                    <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-[rgb(var(--rin-accent-rgb))]">
                      <Sparkles className="h-3.5 w-3.5" /> Web overview
                    </div>
                    <MarkdownContent content={activeTab.searchSummary} />
                  </div>
                )}
                <div className="space-y-3">
                  {activeTab.searchResults.map((res) => (
                    <div
                      key={res.url}
                      className="rounded-xl border border-[var(--rin-border)] p-4 transition-colors hover:border-[rgba(var(--rin-accent-rgb),0.45)]"
                    >
                      <button
                        type="button"
                        onClick={() => void navigateUrl(activeTab.id, res.url)}
                        className="text-left text-sm font-semibold text-[rgb(var(--rin-accent-rgb))] hover:underline"
                      >
                        {res.title || res.url}
                      </button>
                      <div className="mt-0.5 truncate text-[11px] text-[var(--rin-ink-subtle)]">
                        {res.url}
                      </div>
                      {res.snippet && (
                        <p className="mt-2 text-xs leading-relaxed text-[var(--rin-ink-muted)]">
                          {res.snippet}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : activeTab.mode === 'embed' ? (
              <div className="h-full w-full bg-white">
                <iframe
                  src={activeTab.url}
                  title={activeTab.title}
                  sandbox="allow-scripts allow-same-origin allow-forms"
                  referrerPolicy="no-referrer"
                  className="h-full w-full border-0"
                />
              </div>
            ) : (
              <article className="mx-auto max-w-3xl px-6 py-6 space-y-5">
                {activeTab.pageSummary && (
                  <div className="rounded-xl border border-[rgba(var(--rin-accent-rgb),0.35)] bg-[rgba(var(--rin-accent-rgb),0.08)] p-4 space-y-2">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-[rgb(var(--rin-accent-rgb))]">
                      <Sparkles className="h-3.5 w-3.5" /> Page summary
                    </div>
                    <MarkdownContent content={activeTab.pageSummary} />
                  </div>
                )}

                <header className="space-y-1.5 border-b border-[var(--rin-border)] pb-4">
                  <h2 className="font-display text-xl font-semibold text-[var(--rin-ink)]">
                    {activeTab.title}
                  </h2>
                  <p className="truncate text-xs text-[var(--rin-ink-subtle)]">{activeTab.url}</p>
                  {activeTab.description && (
                    <p className="text-sm text-[var(--rin-ink-muted)]">{activeTab.description}</p>
                  )}
                </header>

                <div className="rin-prose whitespace-pre-wrap">{activeTab.content}</div>

                {activeTab.links.length > 0 && (
                  <div className="border-t border-[var(--rin-border)] pt-5 space-y-2.5">
                    <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--rin-ink-subtle)]">
                      Links on this page
                    </h3>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {activeTab.links.map((lk) => (
                        <button
                          key={lk.url}
                          type="button"
                          onClick={() => void navigateUrl(activeTab.id, lk.url)}
                          className="truncate rounded-lg border border-[var(--rin-border)] px-3 py-2 text-left text-xs text-[var(--rin-ink)] hover:border-[rgba(var(--rin-accent-rgb),0.45)] hover:text-[rgb(var(--rin-accent-rgb))]"
                        >
                          {lk.text}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </article>
            )}
          </div>

          {/* Side Panel: Bookmarks or History */}
          {sidePanel !== 'none' && (
            <aside className="flex w-72 shrink-0 flex-col border-l border-[var(--rin-border)] bg-black/5 dark:bg-black/25">
              <div className="flex items-center justify-between border-b border-[var(--rin-border)] px-4 py-2.5">
                <span className="text-xs font-semibold capitalize text-[var(--rin-ink)]">
                  {sidePanel}
                </span>
                {sidePanel === 'history' && historyItems.length > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      await authFetch('/api/browser/history', { method: 'DELETE' });
                      setHistoryItems([]);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-rose-400 hover:underline"
                  >
                    <Trash2 className="h-3 w-3" /> Clear
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-y-auto divide-y divide-[var(--rin-border)]">
                {sidePanel === 'bookmarks' ? (
                  bookmarks.length === 0 ? (
                    <p className="p-4 text-xs text-[var(--rin-ink-subtle)]">No bookmarks yet.</p>
                  ) : (
                    bookmarks.map((bm) => (
                      <div key={bm.id} className="flex items-center gap-2 px-3 py-2.5">
                        <button
                          type="button"
                          onClick={() => void navigateUrl(activeTab.id, bm.url)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="truncate text-xs font-medium text-[var(--rin-ink)]">
                            {bm.title}
                          </div>
                          <div className="truncate text-[10px] text-[var(--rin-ink-subtle)]">
                            {bm.url}
                          </div>
                        </button>
                        <button
                          type="button"
                          aria-label="Delete bookmark"
                          onClick={() => void handleToggleBookmark(bm.url, bm.title)}
                          className="p-1 text-[var(--rin-ink-subtle)] hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))
                  )
                ) : historyItems.length === 0 ? (
                  <p className="p-4 text-xs text-[var(--rin-ink-subtle)]">No browsing history yet.</p>
                ) : (
                  historyItems.map((hi) => (
                    <button
                      key={hi.id}
                      type="button"
                      onClick={() => void navigateUrl(activeTab.id, hi.url)}
                      className="block w-full px-3 py-2.5 text-left hover:bg-black/5 dark:hover:bg-white/[0.04]"
                    >
                      <div className="truncate text-xs font-medium text-[var(--rin-ink)]">
                        {hi.title}
                      </div>
                      <div className="truncate text-[10px] text-[var(--rin-ink-subtle)]">
                        {hi.url}
                      </div>
                    </button>
                  ))
                )}
              </div>
            </aside>
          )}
        </div>

        {/* Permission-Gated Download / External Open Confirmation */}
        {pendingDownload && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
            <div className="rin-glass w-full max-w-md rounded-2xl border border-[var(--rin-border)] p-5 space-y-4 shadow-2xl">
              <div className="space-y-1">
                <h4 className="font-display text-base font-semibold text-[var(--rin-ink)]">
                  Confirm external download
                </h4>
                <p className="text-xs text-[var(--rin-ink-muted)]">
                  RIN requires your permission before downloading files or opening external resources.
                </p>
              </div>
              <div className="rounded-lg border border-[var(--rin-border)] bg-black/5 px-3 py-2 text-xs text-[var(--rin-ink)] break-all dark:bg-white/[0.04]">
                {pendingDownload.url}
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingDownload(null)}
                  className="rounded-lg border border-[var(--rin-border)] px-3.5 py-2 text-xs text-[var(--rin-ink-muted)]"
                >
                  Cancel
                </button>
                <a
                  href={pendingDownload.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    appendLog(`Authorized external open: ${pendingDownload.url}`);
                    setPendingDownload(null);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-3.5 py-2 text-xs font-medium text-white dark:text-[#03060C]"
                >
                  Allow & open <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
