import { useEffect, useState } from 'react';
import {
  Search,
  Plus,
  Pin,
  Trash2,
  Pencil,
  Check,
  X,
  Database,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import type { MemoryCategory, MemoryItem, UserProfile } from '../shared/types.ts';

interface MemoryViewProps {
  profile: UserProfile;
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<void>;
}

const CATEGORIES: Array<{ id: 'all' | MemoryCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'preference', label: 'Preferences' },
  { id: 'project', label: 'Projects' },
  { id: 'instruction', label: 'Instructions' },
  { id: 'fact', label: 'Facts' },
  { id: 'app', label: 'Apps' },
  { id: 'conversation', label: 'Conversations' },
];

export function MemoryView({ profile, onUpdateProfile }: MemoryViewProps) {
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [category, setCategory] = useState<'all' | MemoryCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [newContent, setNewContent] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference');
  const [newImportance, setNewImportance] = useState(3);
  const [adding, setAdding] = useState(false);

  const [editingId, setEditingId] = useState<number | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editCategory, setEditCategory] = useState<MemoryCategory>('fact');
  const [editImportance, setEditImportance] = useState(3);

  const loadMemories = async (cat: 'all' | MemoryCategory = category) => {
    setLoading(true);
    setError(null);
    try {
      const qs = cat !== 'all' ? `?category=${encodeURIComponent(cat)}` : '';
      const res = await authFetch(`/api/memories${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load memories.');
      setMemories(data.memories || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load memories.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!searchQuery.trim()) {
      void loadMemories(category);
    }
  }, [category]);

  const handleSemanticSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) {
      await loadMemories(category);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const res = await authFetch('/api/memories/search', {
        method: 'POST',
        body: JSON.stringify({ query: searchQuery.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Search failed.');
      setMemories(data.memories || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Semantic search failed.');
    } finally {
      setSearching(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.trim()) return;
    setAdding(true);
    setError(null);
    try {
      const res = await authFetch('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          content: newContent.trim(),
          category: newCategory,
          importance: newImportance,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save memory.');
      setNewContent('');
      setMemories((prev) => [data.memory, ...prev]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save memory.');
    } finally {
      setAdding(false);
    }
  };

  const handleSaveEdit = async (id: number) => {
    if (!editContent.trim()) return;
    try {
      const res = await authFetch(`/api/memories/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          content: editContent.trim(),
          category: editCategory,
          importance: editImportance,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update memory.');
      setMemories((prev) => prev.map((m) => (m.id === id ? data.memory : m)));
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed.');
    }
  };

  const handleTogglePin = async (m: MemoryItem) => {
    try {
      const res = await authFetch(`/api/memories/${m.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ pinned: !m.pinned }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update pin.');
      setMemories((prev) => prev.map((item) => (item.id === m.id ? data.memory : item)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update pin.');
    }
  };

  const handleDelete = async (id: number) => {
    try {
      const res = await authFetch(`/api/memories/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Could not delete memory.');
      setMemories((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-5 py-7 sm:px-8 space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between border-b border-[#232E3D] pb-6">
        <div>
          <h1 className="font-display text-2xl font-semibold text-[#F3F7FC]">
            Long-term memory
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-[#93A4BA]">
            Saved in PostgreSQL with vector embeddings so RIN recalls your preferences, projects, and instructions across sessions and devices.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onUpdateProfile({ memoryEnabled: !profile.memoryEnabled })}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            profile.memoryEnabled
              ? 'border-[#5B9BD5]/40 bg-[#5B9BD5]/10 text-[#9EC8EF]'
              : 'border-[#232E3D] bg-[#10161F] text-[#93A4BA]'
          }`}
        >
          <Database className="h-3.5 w-3.5" />
          Auto-remember: {profile.memoryEnabled ? 'On' : 'Paused'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Add Memory Form */}
      <form
        onSubmit={handleCreate}
        className="rounded-xl border border-[#232E3D] bg-[#10161F] p-5 space-y-4"
      >
        <div className="text-sm font-medium text-[#E6ECF4]">Add a memory</div>
        <textarea
          value={newContent}
          onChange={(e) => setNewContent(e.target.value)}
          rows={2}
          placeholder="Example: Prefer mixed Bengali and English explanations when debugging TypeScript projects."
          className="w-full rounded-lg border border-[#232E3D] bg-[#090D12] px-3.5 py-2.5 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
              className="rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-xs text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
            >
              {CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <select
              value={newImportance}
              onChange={(e) => setNewImportance(Number(e.target.value))}
              className="rounded-lg border border-[#232E3D] bg-[#090D12] px-3 py-2 text-xs text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
            >
              <option value={5}>Importance 5 (Critical)</option>
              <option value={4}>Importance 4 (High)</option>
              <option value={3}>Importance 3 (Normal)</option>
              <option value={2}>Importance 2 (Low)</option>
              <option value={1}>Importance 1 (Minor)</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={adding || !newContent.trim()}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-[#5B9BD5] px-4 py-2 text-xs font-medium text-[#090D12] transition-colors hover:bg-[#73AEE4] disabled:opacity-50 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            {adding ? 'Saving…' : 'Save memory'}
          </button>
        </div>
      </form>

      {/* Semantic Search + Category Filter */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <form onSubmit={handleSemanticSearch} className="relative flex-1 max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64758B]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Semantic search across memories…"
            className="w-full rounded-lg border border-[#232E3D] bg-[#10161F] py-2 pl-9 pr-20 text-sm text-[#E6ECF4] placeholder-[#64758B] focus:border-[#5B9BD5] focus:outline-none"
          />
          <button
            type="submit"
            disabled={searching}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md bg-[#1C2635] px-2.5 py-1 text-xs font-medium text-[#E6ECF4] hover:bg-[#263447]"
          >
            {searching ? '…' : 'Search'}
          </button>
        </form>

        <div className="flex items-center gap-1 overflow-x-auto rounded-lg border border-[#232E3D] bg-[#10161F] p-1">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setSearchQuery('');
                setCategory(c.id);
              }}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                category === c.id
                  ? 'bg-[#1C2635] text-[#F3F7FC]'
                  : 'text-[#93A4BA] hover:text-[#E6ECF4]'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>

      {/* Memory List */}
      <div className="divide-y divide-[#232E3D] rounded-xl border border-[#232E3D] bg-[#10161F]">
        {loading ? (
          <div className="p-6 space-y-4">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-12 animate-pulse rounded-lg bg-[#161E29]" />
            ))}
          </div>
        ) : memories.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-[#93A4BA]">
              {searchQuery.trim()
                ? 'No memories matched that semantic search.'
                : 'No saved memories yet. Add one above or chat with RIN naturally.'}
            </p>
          </div>
        ) : (
          memories.map((m) => (
            <div key={m.id} className="px-5 py-4 transition-colors hover:bg-[#141C27]">
              {editingId === m.id ? (
                <div className="space-y-3">
                  <textarea
                    value={editContent}
                    onChange={(e) => setEditContent(e.target.value)}
                    rows={2}
                    className="w-full rounded-lg border border-[#324257] bg-[#090D12] px-3 py-2 text-sm text-[#E6ECF4] focus:border-[#5B9BD5] focus:outline-none"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <select
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                        className="rounded-md border border-[#232E3D] bg-[#090D12] px-2.5 py-1.5 text-xs text-[#E6ECF4]"
                      >
                        {CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                      <select
                        value={editImportance}
                        onChange={(e) => setEditImportance(Number(e.target.value))}
                        className="rounded-md border border-[#232E3D] bg-[#090D12] px-2.5 py-1.5 text-xs text-[#E6ECF4]"
                      >
                        {[1, 2, 3, 4, 5].map((n) => (
                          <option key={n} value={n}>
                            Priority {n}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleSaveEdit(m.id)}
                        className="inline-flex items-center gap-1 rounded-md bg-[#5B9BD5] px-3 py-1.5 text-xs font-medium text-[#090D12]"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="inline-flex items-center gap-1 rounded-md border border-[#232E3D] px-3 py-1.5 text-xs text-[#93A4BA] hover:text-[#E6ECF4]"
                      >
                        <X className="h-3.5 w-3.5" />
                        Cancel
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1.5">
                    <p className="text-sm leading-relaxed text-[#E6ECF4]">{m.content}</p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#64758B]">
                      <span className="capitalize text-[#93A4BA]">{m.category}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">Priority {m.importance}/5</span>
                      {m.pinned && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#73AEE4]">Pinned</span>
                        </>
                      )}
                      {typeof m.similarity === 'number' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-[#73AEE4]">
                            {Math.round(m.similarity * 100)}% match
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {new Date(m.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleTogglePin(m)}
                      title={m.pinned ? 'Unpin memory' : 'Pin memory'}
                      className={`rounded-md p-2 transition-colors ${
                        m.pinned
                          ? 'text-[#73AEE4] hover:bg-[#1C2635]'
                          : 'text-[#64758B] hover:bg-[#1C2635] hover:text-[#E6ECF4]'
                      }`}
                    >
                      <Pin className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(m.id);
                        setEditContent(m.content);
                        setEditCategory(m.category);
                        setEditImportance(m.importance);
                      }}
                      title="Edit memory"
                      className="rounded-md p-2 text-[#64758B] transition-colors hover:bg-[#1C2635] hover:text-[#E6ECF4]"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(m.id)}
                      title="Delete memory"
                      className="rounded-md p-2 text-[#64758B] transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
