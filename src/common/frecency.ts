/**
 * frecency.ts - 习惯常用面板·打分纯函数（2026-12-16 习惯常用面板需求）
 *
 * 职责：把「条目级 usage」换算成习惯优先级分数，并做 Top-K 选择。
 * 零依赖、零 electron、node:test 直测；脚本风格 IIFE + 双端挂载（沿 tag-utils 惯例）。
 *
 * 算法（详见 archive/习惯常用面板-2026-12-16/需求文档/算法评估与AI增强路径-2026-12-16.md）：
 *   score = (wCopy × copy + 2 × paste) × 0.5 ^ (Δt / (halfLife × 86400000))
 *   wCopy = paste > 0 ? 1 : 0.3   ← 噪音抑制：只有复制、从不粘贴的条目，复制权重打 3 折
 *   根因：剪贴板高频复制 ≠ 常用（验证码/调试片段高频但一次性），2:1 权重扛不住数量级差距，
 *        故对「从未被粘贴」的条目的复制信号降权，让「主动粘贴过」的强信号主导榜单。
 *
 * 防呆：usage 缺失→count/timestamp 兜底（兼容迁移前数据）；Δt<0（系统时钟回拨）→clamp 0；
 *       NaN/负数/非法值→0 或默认值，保证分数恒有限（对齐 stats.ts 的 NaN 防呆教训）。
 *
 * 近因加权（2026-12-17 方案 B）：score += bonus × 0.5^(age / 3min)，仅最近 15 分钟内生效，
 * 封顶 12 分（≈6 次粘贴）。解决「刚复制的项目进不了手边榜首」——即时意图是最强信号，
 * 但窗口极短，不会让旧的高频噪音重新霸榜。默认关闭，由主进程 get-frequent 显式开启。
 */
(function () {
  'use strict';

  const DAY_MS = 86400000;
  const DEFAULT_HALF_LIFE_DAYS = 10;
  const W_PASTE = 2;
  const W_COPY_WITH_PASTE = 1;
  const W_COPY_NO_PASTE = 0.3;
  const DEFAULT_LIMIT = 12;
  /** 近因加成封顶（分）：约等于 6 次粘贴的权重，托举刚复制项但不压过真正常用项 */
  const RECENCY_BONUS = 12;
  /** 近因半衰期：3 分钟（3 分钟后加成减半、6 分钟后 1/4，衰减远快于习惯分） */
  const RECENCY_HALF_LIFE_MS = 3 * 60 * 1000;
  /** 生效窗口：15 分钟，超时加成归零（旧高频噪音不会因一次误复制重新冒头） */
  const RECENCY_WINDOW_MS = 15 * 60 * 1000;

  interface FrecencyUsage {
    copy: number;
    paste: number;
    lastCopyAt: number;
    lastPasteAt: number;
  }

  interface FrecencyItem {
    id: string;
    usage?: FrecencyUsage;
    count?: number;
    timestamp?: number;
    [key: string]: unknown;
  }

  /** 有限数取值：非 number / NaN / Infinity → fallback */
  function finite(v: unknown, fallback: number): number {
    return typeof v === 'number' && isFinite(v) ? v : fallback;
  }

  /** 非负有限数 */
  function nonNegative(v: unknown): number {
    return Math.max(0, finite(v, 0));
  }

  /** 取条目的 usage 视图；usage 缺失或损坏时用 count/timestamp 兜底（迁移前兼容） */
  function usageOf(item: FrecencyItem): FrecencyUsage {
    const u = item && item.usage;
    if (u && typeof u === 'object') {
      return {
        copy: nonNegative(u.copy),
        paste: nonNegative(u.paste),
        lastCopyAt: nonNegative(u.lastCopyAt),
        lastPasteAt: nonNegative(u.lastPasteAt),
      };
    }
    return {
      copy: nonNegative(item && item.count),
      paste: 0,
      lastCopyAt: nonNegative(item && item.timestamp),
      lastPasteAt: 0,
    };
  }

  /** 近因加权选项（2026-12-17 方案 B）：默认关闭，主进程 get-frequent 显式开启 */
  interface RecencyOptions {
    /** 加成封顶分，默认 RECENCY_BONUS */
    bonus?: number;
    /** 近因半衰期 ms，默认 RECENCY_HALF_LIFE_MS */
    halfLifeMs?: number;
    /** 生效窗口 ms，默认 RECENCY_WINDOW_MS */
    windowMs?: number;
  }

  /** 单条近因加成：最近一次使用距今越近加成越高，窗口外/非法时间归零（恒非负有限） */
  function recencyBoost(u: FrecencyUsage, now: number, opt: RecencyOptions): number {
    const t = finite(now, Date.now());
    const bonus = nonNegative(opt.bonus === undefined ? RECENCY_BONUS : opt.bonus);
    const half = Math.max(1, finite(opt.halfLifeMs, RECENCY_HALF_LIFE_MS));
    const window = Math.max(1, finite(opt.windowMs, RECENCY_WINDOW_MS));
    const lastUsed = Math.max(u.lastCopyAt, u.lastPasteAt);
    if (bonus <= 0 || lastUsed <= 0) return 0;
    const age = t - lastUsed;
    // 时间回拨（未来使用）视作 age=0 拿满额；超过窗口归零——不因误复制让旧噪音冒头
    if (age > window) return 0;
    const decay = Math.pow(0.5, Math.max(0, age) / half);
    const value = bonus * decay;
    return isFinite(value) && value > 0 ? value : 0;
  }

  /** 单条习惯分数（恒为非负有限数）；recency 传入时叠加近因加成（默认关闭） */
  function scoreFrecency(item: FrecencyItem, now: number, halfLifeDays?: number, recency?: RecencyOptions | null): number {
    const u = usageOf(item);
    const t = finite(now, Date.now());
    const half = finite(halfLifeDays, DEFAULT_HALF_LIFE_DAYS);
    if (half <= 0) return 0;
    const wCopy = u.paste > 0 ? W_COPY_WITH_PASTE : W_COPY_NO_PASTE;
    const freq = wCopy * u.copy + W_PASTE * u.paste;
    if (freq <= 0) return 0;
    const lastUsed = Math.max(u.lastCopyAt, u.lastPasteAt);
    const delta = Math.max(0, t - lastUsed); // 时间回拨 clamp
    const decay = Math.pow(0.5, delta / (half * DAY_MS));
    const base = freq * decay;
    const boost = recency ? recencyBoost(u, t, recency) : 0;
    const score = base + boost;
    return isFinite(score) && score > 0 ? score : 0;
  }

  /** Top-K 选择：降序取前 limit（先全排序，n≤5000 量级可接受；避免就地改入参） */
  function rankFrequent<T extends FrecencyItem>(
    items: T[],
    now: number,
    limit?: number,
    halfLifeDays?: number,
    recency?: RecencyOptions | null
  ): T[] {
    const list = Array.isArray(items) ? items : [];
    const n = Math.max(0, Math.floor(finite(limit, DEFAULT_LIMIT)));
    const scored = list.map((item) => ({ item: item, score: scoreFrecency(item, now, halfLifeDays, recency) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, n).map((x) => x.item);
  }

  /** 启动迁移：旧条目 count/timestamp → usage；幂等（已有 usage 跳过，字段本身即标记） */
  function migrateUsage<T extends FrecencyItem>(items: T[]): { items: T[]; migrated: number } {
    const list = Array.isArray(items) ? items : [];
    let migrated = 0;
    const out = list.map((item) => {
      const u = item && item.usage;
      if (u && typeof u === 'object') return item;
      migrated += 1;
      const copy = nonNegative(item && item.count) || 1; // 旧数据无字段从 1 起算（与 count 角标同口径）
      const ts = nonNegative(item && item.timestamp);
      const next: FrecencyItem = Object.assign({}, item, {
        usage: { copy: copy, paste: 0, lastCopyAt: ts, lastPasteAt: 0 },
      });
      return next as T;
    });
    return { items: out, migrated: migrated };
  }

  const api = {
    DAY_MS: DAY_MS,
    DEFAULT_HALF_LIFE_DAYS: DEFAULT_HALF_LIFE_DAYS,
    W_PASTE: W_PASTE,
    W_COPY_WITH_PASTE: W_COPY_WITH_PASTE,
    W_COPY_NO_PASTE: W_COPY_NO_PASTE,
    DEFAULT_LIMIT: DEFAULT_LIMIT,
    RECENCY_BONUS: RECENCY_BONUS,
    RECENCY_HALF_LIFE_MS: RECENCY_HALF_LIFE_MS,
    RECENCY_WINDOW_MS: RECENCY_WINDOW_MS,
    scoreFrecency: scoreFrecency,
    rankFrequent: rankFrequent,
    migrateUsage: migrateUsage,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__clipSenseFrecency = api;
  }
})();
