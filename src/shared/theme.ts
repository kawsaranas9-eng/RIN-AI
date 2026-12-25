export type ThemeMode = 'dark' | 'light';
export type AnimationStyle = 'harmonic' | 'pulse' | 'orbital' | 'calm';
export type VisualizerStyle = 'sphere' | 'rings' | 'helix';

export interface RinThemeConfig {
  name: string;
  mode: ThemeMode;
  background: string;
  surface: string;
  corePrimary: string;
  coreSecondary: string;
  coreAccent: string;
  accentColor: string;
  glowIntensity: number; // 0.2 to 1.6
  animationStyle: AnimationStyle;
  visualizerStyle: VisualizerStyle;
}

export interface SavedThemeItem {
  id: number;
  name: string;
  isActive: boolean;
  isPreset: boolean;
  config: RinThemeConfig;
  createdAt: string;
}

export const DEFAULT_THEME: RinThemeConfig = {
  name: 'Horizon Blue',
  mode: 'dark',
  background: '#03060C',
  surface: '#0A101B',
  corePrimary: '#5CB8FF',
  coreSecondary: '#3884E8',
  coreAccent: '#CEECFF',
  accentColor: '#5CB8FF',
  glowIntensity: 1.0,
  animationStyle: 'harmonic',
  visualizerStyle: 'sphere',
};

export const THEME_PRESETS: RinThemeConfig[] = [
  DEFAULT_THEME,
  {
    name: 'Obsidian Violet',
    mode: 'dark',
    background: '#07040E',
    surface: '#110B1E',
    corePrimary: '#A78BFA',
    coreSecondary: '#7C3AED',
    coreAccent: '#EDE9FE',
    accentColor: '#A78BFA',
    glowIntensity: 1.15,
    animationStyle: 'orbital',
    visualizerStyle: 'sphere',
  },
  {
    name: 'Crimson Pulse',
    mode: 'dark',
    background: '#0D0406',
    surface: '#1A0A0F',
    corePrimary: '#FB7185',
    coreSecondary: '#E11D48',
    coreAccent: '#FFE4E6',
    accentColor: '#F43F5E',
    glowIntensity: 1.2,
    animationStyle: 'pulse',
    visualizerStyle: 'rings',
  },
  {
    name: 'Pure Obsidian',
    mode: 'dark',
    background: '#000000',
    surface: '#0B0D12',
    corePrimary: '#CBD5E1',
    coreSecondary: '#64748B',
    coreAccent: '#F8FAFC',
    accentColor: '#E2E8F0',
    glowIntensity: 0.75,
    animationStyle: 'calm',
    visualizerStyle: 'rings',
  },
  {
    name: 'Emerald Circuit',
    mode: 'dark',
    background: '#030A08',
    surface: '#091612',
    corePrimary: '#34D399',
    coreSecondary: '#059669',
    coreAccent: '#D1FAE5',
    accentColor: '#34D399',
    glowIntensity: 1.05,
    animationStyle: 'harmonic',
    visualizerStyle: 'helix',
  },
  {
    name: 'Solar Amber',
    mode: 'dark',
    background: '#0B0703',
    surface: '#171007',
    corePrimary: '#FBBF24',
    coreSecondary: '#D97706',
    coreAccent: '#FEF3C7',
    accentColor: '#F59E0B',
    glowIntensity: 1.05,
    animationStyle: 'orbital',
    visualizerStyle: 'sphere',
  },
  {
    name: 'Pearl Light',
    mode: 'light',
    background: '#F4F7FB',
    surface: '#FFFFFF',
    corePrimary: '#2563EB',
    coreSecondary: '#0284C7',
    coreAccent: '#1E3A8A',
    accentColor: '#2563EB',
    glowIntensity: 0.75,
    animationStyle: 'calm',
    visualizerStyle: 'sphere',
  },
];

export function hexToRgbTuple(hex: string, fallback: [number, number, number]): [number, number, number] {
  const clean = hex.trim().replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function sanitizeHex(value: unknown, fallback: string): string {
  if (typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    return value.trim();
  }
  return fallback;
}

export function applyThemeToDocument(theme: RinThemeConfig) {
  const root = document.documentElement;
  const isLight = theme.mode === 'light';

  if (isLight) {
    root.classList.remove('dark');
  } else {
    root.classList.add('dark');
  }

  const [ar, ag, ab] = hexToRgbTuple(theme.accentColor, [92, 184, 255]);
  const [pr, pg, pb] = hexToRgbTuple(theme.corePrimary, [92, 184, 255]);

  root.style.setProperty('--rin-bg', theme.background);
  root.style.setProperty('--rin-surface', theme.surface);
  root.style.setProperty('--rin-accent', theme.accentColor);
  root.style.setProperty('--rin-accent-rgb', `${ar}, ${ag}, ${ab}`);
  root.style.setProperty('--rin-core-rgb', `${pr}, ${pg}, ${pb}`);
  root.style.setProperty('--rin-glow', String(Math.max(0.2, Math.min(1.6, theme.glowIntensity || 1))));
  root.style.setProperty('--rin-ink', isLight ? '#0F172A' : '#F1F6FC');
  root.style.setProperty('--rin-ink-muted', isLight ? '#475569' : '#8FA2BD');
  root.style.setProperty('--rin-ink-subtle', isLight ? '#64748B' : '#5D708A');
  root.style.setProperty('--rin-glass-bg', isLight ? 'rgba(255, 255, 255, 0.82)' : 'rgba(7, 11, 19, 0.8)');
  root.style.setProperty('--rin-border', isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.1)');
  document.body.style.backgroundColor = theme.background;
  document.body.style.color = isLight ? '#0F172A' : '#E8EEF7';
}
