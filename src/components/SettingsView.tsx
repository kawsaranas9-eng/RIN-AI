import { useEffect, useState } from 'react';
import {
  Activity,
  Download,
  Trash2,
  LogOut,
  Check,
  Palette,
  RotateCcw,
  Sun,
  Moon,
} from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';
import {
  DEFAULT_THEME,
  THEME_PRESETS,
  type AnimationStyle,
  type RinThemeConfig,
  type SavedThemeItem,
  type VisualizerStyle,
} from '../shared/theme.ts';
import {
  PERSONALITY_PRESETS,
  SUPPORTED_LANGUAGES,
  VOICE_OPTIONS,
  type ConversationMode,
  type PersonalityPreset,
  type UserProfile,
  type VoiceOption,
} from '../shared/types.ts';

import { UpdatesSettingsSection } from './UpdatesSettingsSection.tsx';
import type { OtaProgressState, UpdateCheckResponse } from '../shared/ota.ts';

interface SettingsViewProps {
  profile: UserProfile;
  theme: RinThemeConfig;
  onApplyTheme: (theme: RinThemeConfig, saveCustom?: boolean) => Promise<void>;
  onRestoreTheme: () => Promise<void>;
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<void>;
  onHistoryCleared: () => void;
  onSignOut: () => Promise<void>;
  onOpenDiagnostics?: () => void;
  updateCheck?: UpdateCheckResponse | null;
  otaProgress?: OtaProgressState;
  onCheckForUpdates?: () => Promise<UpdateCheckResponse | null>;
  onCheckBetaTest?: () => Promise<UpdateCheckResponse | null>;
  onStartUpdate?: () => void;
  onRollbackComplete?: () => void;
}

export function SettingsView({
  profile,
  theme,
  onApplyTheme,
  onRestoreTheme,
  onUpdateProfile,
  onHistoryCleared,
  onSignOut,
  onOpenDiagnostics,
  updateCheck = null,
  otaProgress = { phase: 'idle', percent: 0, bytesDownloaded: 0, totalBytes: 0, message: '', error: null },
  onCheckForUpdates,
  onCheckBetaTest,
  onStartUpdate,
  onRollbackComplete,
}: SettingsViewProps) {
  const [displayName, setDisplayName] = useState(profile.displayName || '');
  const [preferredLanguage, setPreferredLanguage] = useState(profile.preferredLanguage || 'auto');
  const [communicationStyle, setCommunicationStyle] = useState(profile.communicationStyle || 'balanced');
  const [voiceName, setVoiceName] = useState<VoiceOption>(profile.voiceName || 'Kore');
  const [speakingSpeed, setSpeakingSpeed] = useState(profile.speakingSpeed || 1.0);
  const [autoSpeak, setAutoSpeak] = useState(Boolean(profile.autoSpeak));
  const [memoryEnabled, setMemoryEnabled] = useState(Boolean(profile.memoryEnabled));
  const [captionsEnabled, setCaptionsEnabled] = useState(profile.captionsEnabled !== false);
  const [conversationMode, setConversationMode] = useState<ConversationMode>(
    profile.conversationMode || 'combined'
  );
  const [activeProject, setActiveProject] = useState(profile.activeProject || '');
  const [customInstructions, setCustomInstructions] = useState(profile.customInstructions || '');
  const [appsText, setAppsText] = useState((profile.frequentlyUsedApps || []).join(', '));
  const [personalityPreset, setPersonalityPreset] = useState<PersonalityPreset>(
    profile.personalityPreset || 'warm'
  );
  const [proactiveEnabled, setProactiveEnabled] = useState(profile.proactiveEnabled !== false);
  const [quietMode, setQuietMode] = useState(Boolean(profile.quietMode));
  const [dndEnabled, setDndEnabled] = useState(Boolean(profile.dndEnabled));
  const [proactiveIntervalSec, setProactiveIntervalSec] = useState(
    profile.proactiveIntervalSec || 180
  );
  const [quietHoursStart, setQuietHoursStart] = useState(profile.quietHoursStart || '23:00');
  const [quietHoursEnd, setQuietHoursEnd] = useState(profile.quietHoursEnd || '07:00');
  const [voiceMuted, setVoiceMuted] = useState(Boolean(profile.voiceMuted));

  // Theme customization state
  const [savedThemes, setSavedThemes] = useState<SavedThemeItem[]>([]);
  const [draftTheme, setDraftTheme] = useState<RinThemeConfig>(theme || DEFAULT_THEME);
  const [applyingTheme, setApplyingTheme] = useState(false);

  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraftTheme(theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    authFetch('/api/themes')
      .then((r) => r.json())
      .then((data) => {
        if (active && Array.isArray(data.savedThemes)) {
          setSavedThemes(data.savedThemes);
        }
      })
      .catch(() => {
        // ignore
      });
    return () => {
      active = false;
    };
  }, [theme.name]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const frequentlyUsedApps = appsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30);

      await onUpdateProfile({
        displayName: displayName.trim() || null,
        preferredLanguage,
        communicationStyle,
        voiceName,
        speakingSpeed,
        autoSpeak,
        memoryEnabled,
        captionsEnabled,
        conversationMode,
        activeProject: activeProject.trim() || null,
        customInstructions: customInstructions.trim() || null,
        frequentlyUsedApps,
        personalityPreset,
        proactiveEnabled,
        quietMode,
        dndEnabled,
        proactiveIntervalSec,
        quietHoursStart: quietHoursStart || null,
        quietHoursEnd: quietHoursEnd || null,
        voiceMuted,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2200);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save preferences.');
    } finally {
      setSaving(false);
    }
  };

  const applyAndRefresh = async (next: RinThemeConfig, saveCustom = true) => {
    setApplyingTheme(true);
    setError(null);
    try {
      await onApplyTheme(next, saveCustom);
      const r = await authFetch('/api/themes');
      if (r.ok) {
        const d = await r.json();
        setSavedThemes(d.savedThemes || []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply theme.');
    } finally {
      setApplyingTheme(false);
    }
  };

  const deleteCustomTheme = async (id: number) => {
    const res = await authFetch(`/api/themes/${id}`, { method: 'DELETE' });
    if (res.ok) {
      setSavedThemes((prev) => prev.filter((t) => t.id !== id));
    }
  };

  const handleExport = async () => {
    try {
      const res = await authFetch('/api/export');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Export failed.');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `rin-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export data.');
    }
  };

  const handleClearHistory = async () => {
    try {
      const res = await authFetch('/api/conversations', { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to clear history.');
      setConfirmClear(false);
      onHistoryCleared();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear conversations.');
    }
  };

  const cardCls =
    'rounded-xl border border-[var(--rin-border)] bg-black/[0.03] p-5 space-y-4 dark:bg-[#10161F]/80';
  const inputCls =
    'w-full rounded-lg border border-[var(--rin-border)] bg-white px-3 py-2 text-sm text-[var(--rin-ink)] placeholder-[var(--rin-ink-subtle)] focus:border-[rgba(var(--rin-accent-rgb),0.6)] focus:outline-none dark:bg-[#090D12]';

  return (
    <div className="mx-auto max-w-3xl px-5 py-7 sm:px-8 space-y-8">
      <div className="border-b border-[var(--rin-border)] pb-5">
        <h1 className="font-display text-2xl font-semibold text-[var(--rin-ink)]">Settings</h1>
        <p className="mt-1.5 text-sm text-[var(--rin-ink-muted)]">
          Customize RIN appearance, conversation modes, voice, captions, and memory.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-500 dark:text-rose-200">
          {error}
        </div>
      )}

      {/* Appearance & Self Theme Control */}
      <section className={cardCls}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Palette className="h-4 w-4 text-[rgb(var(--rin-accent-rgb))]" />
            <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
              Appearance & theme
            </h2>
          </div>
          <button
            type="button"
            onClick={() => void onRestoreTheme()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-3 py-1.5 text-xs text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
          >
            <RotateCcw className="h-3.5 w-3.5" /> Restore previous
          </button>
        </div>

        <p className="text-xs text-[var(--rin-ink-muted)]">
          You can also ask RIN directly, e.g. &ldquo;Change your theme to purple&rdquo; or
          &ldquo;Switch to light mode.&rdquo;
        </p>

        {/* Presets */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {THEME_PRESETS.map((preset) => {
            const active = theme.name === preset.name && theme.background === preset.background;
            return (
              <button
                key={preset.name}
                type="button"
                disabled={applyingTheme}
                onClick={() => void applyAndRefresh(preset, false)}
                className={`flex items-center gap-2.5 rounded-lg border p-2.5 text-left transition-colors ${
                  active
                    ? 'border-[rgba(var(--rin-accent-rgb),0.75)] bg-[rgba(var(--rin-accent-rgb),0.12)]'
                    : 'border-[var(--rin-border)] hover:border-[rgba(var(--rin-accent-rgb),0.4)]'
                }`}
              >
                <span
                  className="h-6 w-6 shrink-0 rounded-full border border-white/20"
                  style={{
                    background: `radial-gradient(circle at 35% 35%, ${preset.coreAccent}, ${preset.corePrimary} 55%, ${preset.background})`,
                  }}
                />
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-[var(--rin-ink)]">
                    {preset.name}
                  </div>
                  <div className="text-[10px] capitalize text-[var(--rin-ink-subtle)]">
                    {preset.mode} · {preset.visualizerStyle}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Custom Theme Builder */}
        <div className="border-t border-[var(--rin-border)] pt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--rin-ink)]">Custom theme builder</span>
            <div className="inline-flex rounded-lg border border-[var(--rin-border)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() =>
                  setDraftTheme((d) => ({
                    ...d,
                    mode: 'dark',
                    background: '#050810',
                    surface: '#0E1524',
                  }))
                }
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 ${
                  draftTheme.mode === 'dark'
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.2)] text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-muted)]'
                }`}
              >
                <Moon className="h-3 w-3" /> Dark
              </button>
              <button
                type="button"
                onClick={() =>
                  setDraftTheme((d) => ({
                    ...d,
                    mode: 'light',
                    background: '#F4F7FB',
                    surface: '#FFFFFF',
                  }))
                }
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 ${
                  draftTheme.mode === 'light'
                    ? 'bg-[rgba(var(--rin-accent-rgb),0.2)] text-[var(--rin-ink)]'
                    : 'text-[var(--rin-ink-muted)]'
                }`}
              >
                <Sun className="h-3 w-3" /> Light
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="block space-y-1 sm:col-span-3">
              <span className="text-[11px] text-[var(--rin-ink-muted)]">Theme name</span>
              <input
                type="text"
                value={draftTheme.name}
                onChange={(e) => setDraftTheme((d) => ({ ...d, name: e.target.value }))}
                className={inputCls}
              />
            </label>

            {([
              ['background', 'Background'],
              ['corePrimary', 'Core primary'],
              ['coreSecondary', 'Core secondary'],
              ['coreAccent', 'Core highlight'],
              ['accentColor', 'Interface accent'],
            ] as const).map(([key, label]) => (
              <label key={key} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--rin-border)] px-3 py-2">
                <span className="text-xs text-[var(--rin-ink-muted)]">{label}</span>
                <input
                  type="color"
                  value={draftTheme[key]}
                  onChange={(e) => setDraftTheme((d) => ({ ...d, [key]: e.target.value }))}
                  className="h-6 w-8 cursor-pointer rounded border-0 bg-transparent"
                />
              </label>
            ))}

            <label className="block space-y-1">
              <div className="flex justify-between text-[11px] text-[var(--rin-ink-muted)]">
                <span>Glow</span>
                <span className="font-mono tabular-nums">{draftTheme.glowIntensity.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min="0.3"
                max="1.6"
                step="0.05"
                value={draftTheme.glowIntensity}
                onChange={(e) =>
                  setDraftTheme((d) => ({ ...d, glowIntensity: Number(e.target.value) }))
                }
                className="w-full accent-[rgb(var(--rin-accent-rgb))]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--rin-ink-muted)]">Animation style</span>
              <select
                value={draftTheme.animationStyle}
                onChange={(e) =>
                  setDraftTheme((d) => ({
                    ...d,
                    animationStyle: e.target.value as AnimationStyle,
                  }))
                }
                className={inputCls}
              >
                <option value="harmonic">Harmonic</option>
                <option value="pulse">Pulse</option>
                <option value="orbital">Orbital</option>
                <option value="calm">Calm</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--rin-ink-muted)]">Visualizer style</span>
              <select
                value={draftTheme.visualizerStyle}
                onChange={(e) =>
                  setDraftTheme((d) => ({
                    ...d,
                    visualizerStyle: e.target.value as VisualizerStyle,
                  }))
                }
                className={inputCls}
              >
                <option value="sphere">Sphere</option>
                <option value="rings">Concentric rings</option>
                <option value="helix">Helix</option>
              </select>
            </label>
          </div>

          <button
            type="button"
            disabled={applyingTheme}
            onClick={() => void applyAndRefresh(draftTheme, true)}
            className="inline-flex min-h-[38px] items-center gap-2 rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#03060C]"
          >
            {applyingTheme ? 'Applying…' : 'Apply & save custom theme'}
          </button>
        </div>

        {savedThemes.length > 0 && (
          <div className="border-t border-[var(--rin-border)] pt-3 space-y-2">
            <span className="text-[11px] font-medium uppercase tracking-wider text-[var(--rin-ink-subtle)]">
              Saved custom themes
            </span>
            <div className="flex flex-wrap gap-2">
              {savedThemes.slice(0, 10).map((st) => (
                <div
                  key={st.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--rin-border)] px-2.5 py-1 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => void applyAndRefresh(st.config, false)}
                    className="inline-flex items-center gap-1.5 text-[var(--rin-ink)] hover:underline"
                  >
                    <span
                      className="h-3 w-3 rounded-full"
                      style={{ backgroundColor: st.config.corePrimary }}
                    />
                    {st.name}
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${st.name}`}
                    onClick={() => void deleteCustomTheme(st.id)}
                    className="text-[var(--rin-ink-subtle)] hover:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <form onSubmit={handleSave} className="space-y-6">
        {/* Conversation Mode & Live Captions */}
        <section className={cardCls}>
          <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
            Conversation mode & captions
          </h2>

          <div className="grid grid-cols-3 gap-2">
            {([
              ['text', 'Text only', 'Hide mic emphasis'],
              ['voice', 'Voice only', 'Pure speech stage'],
              ['combined', 'Text + Voice', 'Both together'],
            ] as const).map(([id, title, desc]) => (
              <button
                key={id}
                type="button"
                onClick={() => setConversationMode(id)}
                className={`rounded-lg border p-3 text-left transition-colors ${
                  conversationMode === id
                    ? 'border-[rgba(var(--rin-accent-rgb),0.75)] bg-[rgba(var(--rin-accent-rgb),0.14)]'
                    : 'border-[var(--rin-border)] hover:border-[rgba(var(--rin-accent-rgb),0.4)]'
                }`}
              >
                <div className="text-xs font-semibold text-[var(--rin-ink)]">{title}</div>
                <div className="mt-0.5 text-[10px] text-[var(--rin-ink-subtle)]">{desc}</div>
              </button>
            ))}
          </div>

          <label className="flex items-center justify-between gap-4 pt-1 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Show live conversation captions</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Display synchronized USER and RIN captions at the bottom of the main screen.
              </div>
            </div>
            <input
              type="checkbox"
              checked={captionsEnabled}
              onChange={(e) => setCaptionsEnabled(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>
        </section>

        {/* Personalization */}
        <section className={cardCls}>
          <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
            Personalization
          </h2>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Display name</span>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className={inputCls}
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Preferred language</span>
              <select
                value={preferredLanguage}
                onChange={(e) => setPreferredLanguage(e.target.value)}
                className={inputCls}
              >
                {SUPPORTED_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label} ({l.native})
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Communication style</span>
              <select
                value={communicationStyle}
                onChange={(e) => setCommunicationStyle(e.target.value)}
                className={inputCls}
              >
                <option value="concise">Concise</option>
                <option value="balanced">Balanced</option>
                <option value="detailed">Detailed</option>
                <option value="friendly">Friendly</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Active project</span>
              <input
                type="text"
                value={activeProject}
                onChange={(e) => setActiveProject(e.target.value)}
                placeholder="e.g. Portfolio redesign, Thesis research"
                className={inputCls}
              />
            </label>
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs text-[var(--rin-ink-muted)]">
              Frequently used apps (comma separated)
            </span>
            <input
              type="text"
              value={appsText}
              onChange={(e) => setAppsText(e.target.value)}
              placeholder="VS Code, Chrome, Figma, Terminal"
              className={inputCls}
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs text-[var(--rin-ink-muted)]">
              Standing instructions for RIN
            </span>
            <textarea
              rows={3}
              value={customInstructions}
              onChange={(e) => setCustomInstructions(e.target.value)}
              placeholder="Example: Switch freely between Bengali and English when we talk casually, and explain errors step by step."
              className={inputCls}
            />
          </label>
        </section>

        {/* Voice Preferences */}
        <section className={cardCls}>
          <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">Voice</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Default voice</span>
              <select
                value={voiceName}
                onChange={(e) => setVoiceName(e.target.value as VoiceOption)}
                className={inputCls}
              >
                {VOICE_OPTIONS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label} — {v.tone}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-xs text-[var(--rin-ink-muted)]">
                <span>Speaking speed</span>
                <span className="font-mono tabular-nums text-[var(--rin-ink)]">
                  {speakingSpeed.toFixed(2)}x
                </span>
              </div>
              <input
                type="range"
                min="0.75"
                max="1.5"
                step="0.05"
                value={speakingSpeed}
                onChange={(e) => setSpeakingSpeed(Number(e.target.value))}
                className="mt-2.5 w-full accent-[rgb(var(--rin-accent-rgb))]"
              />
            </label>
          </div>

          <label className="flex items-center justify-between gap-4 pt-1 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Speak text replies automatically</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Plays natural voice output after RIN answers a typed message.
              </div>
            </div>
            <input
              type="checkbox"
              checked={autoSpeak}
              onChange={(e) => setAutoSpeak(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>
          <label className="flex items-center justify-between gap-4 pt-1 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Mute all voice responses</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Silence spoken TTS and live speaker output while keeping captions active.
              </div>
            </div>
            <input
              type="checkbox"
              checked={voiceMuted}
              onChange={(e) => setVoiceMuted(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>
        </section>

        {/* Personality & Expressive Style */}
        <section className={cardCls}>
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
              Personality & expressions
            </h2>
            <p className="mt-1 text-xs text-[var(--rin-ink-subtle)]">
              Shapes RIN&rsquo;s conversational warmth, pacing, and expressive core animations. These
              are expressive interface states, not human feelings.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {PERSONALITY_PRESETS.map((preset) => {
              const active = personalityPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setPersonalityPreset(preset.id)}
                  className={`rounded-lg border p-3 text-left transition-colors ${
                    active
                      ? 'border-[rgba(var(--rin-accent-rgb),0.75)] bg-[rgba(var(--rin-accent-rgb),0.14)]'
                      : 'border-[var(--rin-border)] hover:border-[rgba(var(--rin-accent-rgb),0.4)]'
                  }`}
                >
                  <div className="text-xs font-semibold text-[var(--rin-ink)]">{preset.label}</div>
                  <div className="mt-0.5 text-[11px] text-[var(--rin-ink-subtle)]">
                    {preset.description}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Proactive Conversation & Quiet Controls */}
        <section className={cardCls}>
          <div>
            <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
              Proactive conversation & quiet hours
            </h2>
            <p className="mt-1 text-xs text-[var(--rin-ink-subtle)]">
              When enabled, RIN may occasionally follow up on unfinished topics or saved memories
              during quiet pauses—never with random filler and never while you are busy.
            </p>
          </div>

          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Proactive conversations</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Allow context-aware check-ins based on recent chats and saved memories.
              </div>
            </div>
            <input
              type="checkbox"
              checked={proactiveEnabled}
              onChange={(e) => setProactiveEnabled(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>

          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Quiet mode</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Pause proactive messages while keeping normal chat and voice available.
              </div>
            </div>
            <input
              type="checkbox"
              checked={quietMode}
              onChange={(e) => setQuietMode(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>

          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Do not disturb</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Suppress all unsolicited check-ins until turned off.
              </div>
            </div>
            <input
              type="checkbox"
              checked={dndEnabled}
              onChange={(e) => setDndEnabled(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>

          <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-xs text-[var(--rin-ink-muted)]">
                <span>Silence delay</span>
                <span className="font-mono tabular-nums text-[var(--rin-ink)]">
                  {Math.round(proactiveIntervalSec / 60)}m
                </span>
              </div>
              <input
                type="range"
                min="60"
                max="900"
                step="30"
                value={proactiveIntervalSec}
                onChange={(e) => setProactiveIntervalSec(Number(e.target.value))}
                className="mt-2.5 w-full accent-[rgb(var(--rin-accent-rgb))]"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Quiet hours start</span>
              <input
                type="time"
                value={quietHoursStart}
                onChange={(e) => setQuietHoursStart(e.target.value)}
                className={inputCls}
              />
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs text-[var(--rin-ink-muted)]">Quiet hours end</span>
              <input
                type="time"
                value={quietHoursEnd}
                onChange={(e) => setQuietHoursEnd(e.target.value)}
                className={inputCls}
              />
            </label>
          </div>
        </section>

        {/* Privacy & Memory */}
        <section className={cardCls}>
          <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
            Memory & privacy
          </h2>
          <label className="flex items-center justify-between gap-4 cursor-pointer">
            <div>
              <div className="text-sm text-[var(--rin-ink)]">Save durable memories automatically</div>
              <div className="text-xs text-[var(--rin-ink-subtle)]">
                Allows RIN to remember non-sensitive preferences and project facts across sessions.
              </div>
            </div>
            <input
              type="checkbox"
              checked={memoryEnabled}
              onChange={(e) => setMemoryEnabled(e.target.checked)}
              className="h-4 w-4 accent-[rgb(var(--rin-accent-rgb))]"
            />
          </label>
        </section>

        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-[rgb(var(--rin-accent-rgb))] px-5 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#03060C]"
          >
            {savedNotice ? <Check className="h-4 w-4" /> : null}
            {saving ? 'Saving…' : savedNotice ? 'Saved' : 'Save settings'}
          </button>
        </div>
      </form>

      {/* Over-The-Air Software Updates */}
      {onCheckForUpdates && onStartUpdate && (
        <UpdatesSettingsSection
          updateCheck={updateCheck}
          progress={otaProgress}
          profileVoice={profile.voiceName || 'Kore'}
          themeLabel={`${theme.name}/${theme.mode}`}
          onCheckNow={onCheckForUpdates}
          onCheckBetaTest={onCheckBetaTest}
          onUpdateNow={onStartUpdate}
          onRollbackComplete={onRollbackComplete}
        />
      )}

      {/* Account & Data Management */}
      <section className={cardCls}>
        <div className="flex flex-col gap-1">
          <h2 className="font-display text-base font-semibold text-[var(--rin-ink)]">
            Account & data
          </h2>
          <p className="text-xs text-[var(--rin-ink-muted)]">
            Signed in as <span className="text-[var(--rin-ink)]">{profile.email}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            onClick={() => void handleExport()}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[var(--rin-border)] px-4 py-2 text-xs font-medium text-[var(--rin-ink)] hover:border-[rgba(var(--rin-accent-rgb),0.45)]"
          >
            <Download className="h-3.5 w-3.5" />
            Export my data (JSON)
          </button>

          <button
            type="button"
            onClick={() => setConfirmClear(true)}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-xs font-medium text-rose-500 dark:text-rose-200 hover:bg-rose-500/20"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear chat history
          </button>

          <button
            type="button"
            onClick={() => void onSignOut()}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[var(--rin-border)] bg-transparent px-4 py-2 text-xs font-medium text-[var(--rin-ink-muted)] hover:text-[var(--rin-ink)]"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </button>

          {onOpenDiagnostics && (
            <button
              type="button"
              onClick={onOpenDiagnostics}
              title="Shortcut: Ctrl+Shift+D"
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[var(--rin-border)] bg-transparent px-4 py-2 text-xs font-medium text-[var(--rin-ink-subtle)] hover:text-[var(--rin-ink)]"
            >
              <Activity className="h-3.5 w-3.5" />
              Diagnostics
            </button>
          )}
        </div>

        {confirmClear && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-600 dark:text-rose-100">
            <span>Delete all conversations permanently? Saved memories will be kept.</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleClearHistory()}
                className="rounded-md bg-rose-600 px-3 py-1.5 font-medium text-white hover:bg-rose-500"
              >
                Confirm delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="rounded-md border border-rose-300/30 px-3 py-1.5 hover:bg-rose-500/20"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
