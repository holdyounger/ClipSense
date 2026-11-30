/**
 * theme-auto.ts - 主题色定时自动切换（2026-11-30）
 *
 * 需求：主题色可按定时器自动切换，取色来源二选一——用户自定义色表 / 随机色；
 *       另内置几套切换色方案，用户一键选用即可。
 *
 * 设计：
 *   - 纯函数负责配置净化、方案取色、随机柔和色生成，便于 node:test 直接验证；
 *   - scheduler 只管「何时 tick」，取色与持久化回调交给调用方（index.ts），
 *     避免本模块依赖 Electron / 磁盘；
 *   - 配置落盘统一走 storage._writeConfig({ themeAuto })，与既有主题色配置同文件；
 *   - 色号一律经 theme.normalizeHex 规范化，非法输入丢弃，不做静默猜测；
 *   - 随机色用 HSL 生成（限明度/饱和度区间），避免纯 RGB 随机的灰暗脏色。
 */

import { normalizeHex } from './theme';

/** 切换间隔档位（秒）；自定义值单独存 intervalSec，不在此表内 */
export const INTERVAL_PRESETS: Array<{ label: string; seconds: number }> = [
  { label: '30 秒', seconds: 30 },
  { label: '1 分钟', seconds: 60 },
  { label: '5 分钟', seconds: 300 },
  { label: '15 分钟', seconds: 900 },
  { label: '30 分钟', seconds: 1800 },
  { label: '1 小时', seconds: 3600 },
];

export const MIN_INTERVAL_SEC = 10;
export const MAX_INTERVAL_SEC = 86400;
export const MAX_CUSTOM_COLORS = 24;

/** 内置切换色方案（名字用于 UI 展示，colors 已规范化） */
export interface AutoScheme {
  id: string;
  name: string;
  colors: string[];
}

export const AUTO_SCHEMES: AutoScheme[] = [
  { id: 'cool', name: '静谧冷调', colors: ['#6c5ce7', '#3b82f6', '#0ea5a5', '#22a06b', '#64748b'] },
  { id: 'warm', name: '暖阳流转', colors: ['#f59e0b', '#ef4444', '#ec4899', '#f97316', '#eab308'] },
  { id: 'candy', name: '马卡龙', colors: ['#f472b6', '#a78bfa', '#60a5fa', '#34d399', '#fbbf24'] },
  { id: 'neon', name: '霓虹夜色', colors: ['#8b5cf6', '#06b6d4', '#f43f5e', '#84cc16', '#f59e0b'] },
  { id: 'nature', name: '四季自然', colors: ['#22a06b', '#0ea5a5', '#6c5ce7', '#f59e0b', '#ef4444'] },
];

export type AutoMode = 'list' | 'random';
export type AutoSource = 'builtin' | 'custom';

export interface ThemeAutoConfig {
  enabled: boolean;
  mode: AutoMode;
  intervalSec: number;
  source: AutoSource;
  schemeId: string;
  /** 用户自定义色表（source='custom' 时使用） */
  colors: string[];
  /** 下一次取色在 colors 中的位置；随机模式下保持 0 */
  cursor: number;
}

export const DEFAULT_AUTO_CONFIG: ThemeAutoConfig = {
  enabled: false,
  mode: 'list',
  intervalSec: 60,
  source: 'builtin',
  schemeId: 'cool',
  colors: [],
  cursor: 0,
};

/** 外部配置（磁盘 / IPC）一律经此净化；任何异常字段回落默认值 */
export function normalizeAutoConfig(raw: unknown): ThemeAutoConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const mode: AutoMode = src.mode === 'random' ? 'random' : 'list';
  const source: AutoSource = src.source === 'custom' ? 'custom' : 'builtin';
  const rawInterval = typeof src.intervalSec === 'number' && Number.isFinite(src.intervalSec)
    ? Math.round(src.intervalSec)
    : DEFAULT_AUTO_CONFIG.intervalSec;
  const intervalSec = Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, rawInterval));
  const schemeId = typeof src.schemeId === 'string' && AUTO_SCHEMES.some((s) => s.id === src.schemeId)
    ? src.schemeId
    : DEFAULT_AUTO_CONFIG.schemeId;
  const colors = Array.isArray(src.colors)
    ? (src.colors as unknown[])
      .map(normalizeHex)
      .filter((c): c is string => !!c)
      .slice(0, MAX_CUSTOM_COLORS)
    : [];
  const cursor = typeof src.cursor === 'number' && Number.isFinite(src.cursor) && src.cursor >= 0
    ? Math.floor(src.cursor)
    : 0;
  return {
    enabled: src.enabled === true,
    mode,
    intervalSec,
    source,
    schemeId,
    colors,
    cursor,
  };
}

/** 当前生效的色表（内置方案 / 用户自定义）；自定义为空时回落内置默认方案 */
export function resolveAutoColors(config: ThemeAutoConfig): string[] {
  if (config.source === 'custom' && config.colors.length > 0) return config.colors;
  const scheme = AUTO_SCHEMES.find((s) => s.id === config.schemeId) || AUTO_SCHEMES[0];
  return scheme.colors;
}

/** HSL → #rrggbb（h:0..359, s/l:0..100） */
export function hslToHex(h: number, s: number, l: number): string {
  const sat = Math.min(100, Math.max(0, s)) / 100;
  const light = Math.min(100, Math.max(0, l)) / 100;
  const k = (n: number): number => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number): number => light - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return '#' + [f(0), f(8), f(4)]
    .map((v) => Math.round(255 * v).toString(16).padStart(2, '0'))
    .join('');
}

/** 色相环距离（0..180），用于随机色避免和当前色太接近 */
function hueDistance(a: string, b: string): number {
  const toHue = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, bl), min = Math.min(r, g, bl), d = max - min;
    if (d === 0) return 0;
    let h = 0;
    if (max === r) h = ((g - bl) / d) % 6;
    else if (max === g) h = (bl - r) / d + 2;
    else h = (r - g) / d + 4;
    return ((h * 60) + 360) % 360;
  };
  const d = Math.abs(toHue(a) - toHue(b)) % 360;
  return Math.min(d, 360 - d);
}

/**
 * 随机柔和主题色：饱和度 55..80%、明度 48..68%，保证在深色底上可读；
 * 尽量与当前色相拉开 ≥40°，最多重试 8 次（注入 rng 便于测试确定性）。
 */
export function randomPleasantColor(currentColor?: string | null, rng: () => number = Math.random): string {
  const current = normalizeHex(currentColor);
  let candidate = '';
  for (let i = 0; i < 8; i++) {
    const h = Math.floor(rng() * 360);
    candidate = hslToHex(h, 55 + Math.floor(rng() * 26), 48 + Math.floor(rng() * 21));
    if (!current || hueDistance(candidate, current) >= 40) break;
  }
  return candidate;
}

/** 取下一次应应用的色号 + 新游标（纯函数，不修改入参） */
export function pickNextColor(
  config: ThemeAutoConfig,
  currentColor?: string | null,
  rng: () => number = Math.random
): { color: string; cursor: number } {
  if (config.mode === 'random') {
    return { color: randomPleasantColor(currentColor, rng), cursor: 0 };
  }
  const colors = resolveAutoColors(config);
  const cursor = ((config.cursor % colors.length) + colors.length) % colors.length;
  return { color: colors[cursor], cursor: (cursor + 1) % colors.length };
}

/** 定时器：只在启用时持有 interval；configure 幂等，重复调用先停后起 */
export class ThemeAutoScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private config: ThemeAutoConfig = DEFAULT_AUTO_CONFIG;

  constructor(private readonly onTick: (color: string, cursor: number) => void) {}

  get isRunning(): boolean { return this.timer !== null; }

  configure(config: ThemeAutoConfig): void {
    this.stop();
    this.config = config;
    if (config.enabled) this.start();
  }

  start(): void {
    if (this.timer || !this.config.enabled) return;
    this.timer = setInterval(() => this.tick(), this.config.intervalSec * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dispose(): void { this.stop(); }

  /** 立即走一次切换（供「立即换一个」按钮与测试使用） */
  tick(currentColor?: string | null): string | null {
    if (!this.config.enabled) return null;
    const { color, cursor } = pickNextColor(this.config, currentColor);
    this.config = { ...this.config, cursor };
    this.onTick(color, cursor);
    return color;
  }

  nextAt(now: number = Date.now()): number | null {
    return this.config.enabled ? now + this.config.intervalSec * 1000 : null;
  }
}
