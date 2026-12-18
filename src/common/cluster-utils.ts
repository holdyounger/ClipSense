/**
 * cluster-utils.ts - 习惯常用面板·语义聚类纯函数（2026-12-16）
 *
 * 职责：把「带向量的候选条目」按余弦相似度聚成若干簇，每簇取分数最高的代表，
 * 供常用面板做「近似内容归并」（工作邮箱的多种写法合并为一簇，避免票数割裂 + 抗噪）。
 * 零依赖、零 electron、node:test 直测；IIFE + 双端挂载（沿 tag-utils 惯例）。
 *
 * 算法：贪心单遍——输入须已按习惯分降序，首项即簇代表；后续项与现存代表比余弦，
 *       ≥阈值归入首个命中簇，否则自成新簇。O(k×n)，k=簇数、n=候选数（Top 50 量级）。
 * 回退：向量缺失/维度不符/空向量 → 相似度 0 → 各自独立成簇（不聚类，行为安全）。
 */
(function () {
  'use strict';

  const DEFAULT_SIM_THRESHOLD = 0.92;

  interface ClusterVectorItem {
    id: string;
    vector?: number[] | null;
    [key: string]: unknown;
  }

  interface ClusterGroup {
    repId: string;
    memberIds: string[];
    size: number;
  }

  /** 余弦相似度；空/维度不符/非法 → 0 */
  function cosine(a: number[] | null | undefined, b: number[] | null | undefined): number {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      const x = typeof a[i] === 'number' && isFinite(a[i]) ? a[i] : 0;
      const y = typeof b[i] === 'number' && isFinite(b[i]) ? b[i] : 0;
      dot += x * y;
      na += x * x;
      nb += y * y;
    }
    if (na <= 0 || nb <= 0) return 0;
    const sim = dot / (Math.sqrt(na) * Math.sqrt(nb));
    return isFinite(sim) ? sim : 0;
  }

  /** 贪心聚类：返回簇数组（每簇 repId = 输入序中最先出现者，即最高分代表） */
  function clusterByVector<T extends ClusterVectorItem>(
    items: T[],
    threshold?: number
  ): ClusterGroup[] {
    const list = Array.isArray(items) ? items : [];
    const th = typeof threshold === 'number' && isFinite(threshold) ? threshold : DEFAULT_SIM_THRESHOLD;
    const groups: Array<{ rep: T; members: T[] }> = [];
    for (const item of list) {
      let placed = false;
      for (const g of groups) {
        if (cosine(item.vector, g.rep.vector) >= th) {
          g.members.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) groups.push({ rep: item, members: [item] });
    }
    return groups.map((g) => ({
      repId: g.rep.id,
      memberIds: g.members.map((m) => m.id),
      size: g.members.length,
    }));
  }

  const api = {
    DEFAULT_SIM_THRESHOLD: DEFAULT_SIM_THRESHOLD,
    cosine: cosine,
    clusterByVector: clusterByVector,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__clipSenseCluster = api;
  }
})();
