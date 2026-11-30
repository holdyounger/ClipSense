/** Safe, built-in background pattern preferences and CSS token derivation. */
export const PATTERN_IDS = ['none', 'dots', 'grid', 'stripes', 'rings', 'waves'] as const;
export const DENSITIES = ['sparse', 'normal', 'dense'] as const;
export const STRENGTHS = ['low', 'medium', 'noticeable'] as const;
export const COLOR_MODES = ['follow-accent', 'neutral'] as const;

export type PatternId = typeof PATTERN_IDS[number];
export type PatternDensity = typeof DENSITIES[number];
export type PatternStrength = typeof STRENGTHS[number];
export type PatternColorMode = typeof COLOR_MODES[number];

export interface BackgroundPattern {
  patternId: PatternId;
  density: PatternDensity;
  strength: PatternStrength;
  colorMode: PatternColorMode;
}

export const DEFAULT_BACKGROUND_PATTERN: BackgroundPattern = {
  patternId: 'none', density: 'sparse', strength: 'low', colorMode: 'follow-accent',
};

const allowed = <T extends string>(value: unknown, values: readonly T[], fallback: T): T =>
  typeof value === 'string' && values.includes(value as T) ? value as T : fallback;

export function normalizeBackgroundPattern(input: unknown): BackgroundPattern {
  const v = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const patternId = allowed(v.patternId, PATTERN_IDS, 'none');
  let density = allowed(v.density, DENSITIES, 'sparse');
  let strength = allowed(v.strength, STRENGTHS, 'low');
  const colorMode = allowed(v.colorMode, COLOR_MODES, 'follow-accent');
  // Guard combinations likely to create visual noise; do not expose unsafe combinations even for old config.
  if (patternId === 'stripes' || patternId === 'rings' || patternId === 'waves') {
    density = 'sparse';
    if (strength === 'noticeable') strength = 'medium';
  }
  if ((patternId === 'grid' || patternId === 'rings' || patternId === 'waves') && strength === 'noticeable') strength = 'medium';
  if (patternId === 'none') { density = 'sparse'; strength = 'low'; }
  return { patternId, density, strength, colorMode };
}

export function updateBackgroundPattern<T extends Record<string, unknown>>(
  config: T, patch: unknown,
): T & { backgroundPattern: BackgroundPattern } {
  return { ...config, backgroundPattern: normalizeBackgroundPattern(patch) };
}

export function derivePatternColor(accent: unknown, mode: unknown): string {
  if (mode === 'neutral') return 'rgba(202, 202, 218, 0.055)';
  const hex = typeof accent === 'string' && /^#[0-9a-f]{6}$/i.test(accent) ? accent : '#6c5ce7';
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  // Low-alpha overlay and restrained chroma keep vivid accents from dominating content.
  return `rgba(${r}, ${g}, ${b}, 0.075)`;
}
