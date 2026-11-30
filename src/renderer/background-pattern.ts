import type { BackgroundPattern } from '../main/background-pattern';

export function applyBackgroundPattern(root: HTMLElement, value: BackgroundPattern): void {
  const safe = value && typeof value === 'object' ? value : { patternId: 'none', density: 'sparse', strength: 'low', colorMode: 'follow-accent' } as BackgroundPattern;
  root.dataset.backgroundPattern = safe.patternId;
  root.dataset.patternDensity = safe.density;
  root.dataset.patternStrength = safe.strength;
  root.dataset.patternColorMode = safe.colorMode;
}
