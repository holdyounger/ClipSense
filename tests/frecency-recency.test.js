'use strict';
/**
 * @file frecency-recency.test.js
 * @brief 近因加权（2026-12-17 方案 B）纯函数直测
 *
 * 覆盖：
 *   - 默认关闭：不传 recency 时分数与旧版完全一致（零回归）
 *   - 刚复制的条目被托举：单次复制 + 近因加成可进 Top 前列
 *   - 短窗口：15 分钟外加成归零，旧高频噪音不会因误复制冒头
 *   - 快速衰减：3 分钟半衰期、加成封顶不压过真正常用项
 *   - 防呆：时间回拨 / 非法 opt / 0 加成不抛错、恒有限
 *
 * 被测：src/common/frecency.ts → dist/common/frecency.js（node:test 直测）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const F = require(path.join(__dirname, '..', 'dist', 'common', 'frecency.js'));

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const MIN = 60 * 1000;
function item(name, copy, paste, ageMs, opts = {}) {
  return {
    id: name, name,
    usage: { copy, paste, lastCopyAt: NOW - ageMs, lastPasteAt: paste > 0 ? NOW - ageMs : 0 },
    ...opts,
  };
}

describe('默认关闭（零回归）', () => {
  test('不传 recency：分数 = 纯习惯分', () => {
    const it = item('x', 2, 3, 0);
    assert.strictEqual(F.scoreFrecency(it, NOW), 1 * 2 + 2 * 3); // paste>0 → wCopy=1，2 + 2×3 = 8
  });
  test('显式 null / 空对象行为分离：null 关闭，空对象用默认加成', () => {
    const it = item('x', 1, 0, 0);
    assert.strictEqual(F.scoreFrecency(it, NOW, undefined, null), 0.3);
    assert.ok(F.scoreFrecency(it, NOW, undefined, {}) > F.scoreFrecency(it, NOW, undefined, null));
  });
});

describe('近因加成托举刚复制条目', () => {
  test('刚复制一次的低频项可排到沉默中频项之前', () => {
    const fresh = item('刚复制', 1, 0, 0);                       // 0.3 + 12 ≈ 12.3
    const stale = item('三天前中频', 2, 3, 3 * 86400000);        // 8 × 0.5^(3/10) ≈ 6.5
    const withRecency = F.rankFrequent([stale, fresh], NOW, 2, undefined, {});
    assert.strictEqual(withRecency[0].id, '刚复制', '近因加权后刚复制的应排首位');
    // 对照组：关闭近因时，习惯分高的仍是第一
    const without = F.rankFrequent([stale, fresh], NOW, 2, undefined, null);
    assert.strictEqual(without[0].id, '三天前中频');
  });

  test('真·高频且刚用的条目仍压过刚复制一次的新项（不颠覆习惯榜）', () => {
    const fresh = item('刚复制', 1, 0, 0);              // 0.3 + 12 ≈ 12.3
    const power = item('真常用', 8, 20, 0);            // 8 + 40 = 48 + 12
    const top = F.rankFrequent([fresh, power], NOW, 2, undefined, {});
    assert.strictEqual(top[0].id, '真常用');
  });
});

describe('窗口与衰减', () => {
  test('加成封顶 = RECENCY_BONUS（age=0 拿满额）', () => {
    const it = item('x', 1, 0, 0);
    const s = F.scoreFrecency(it, NOW, undefined, {});
    assert.ok(Math.abs(s - (0.3 + F.RECENCY_BONUS)) < 1e-9, `${s} 应≈${0.3 + F.RECENCY_BONUS}`);
  });

  test('半衰期 3 分钟：age=3min 时近因加成约减半', () => {
    const it = item('x', 1, 0, 3 * MIN);
    // 习惯分自身也有 10 天半衰期，需按同口径扣除后才是净近因加成
    const habitOnly = F.scoreFrecency(it, NOW, undefined, null);
    const boost = F.scoreFrecency(it, NOW, undefined, {}) - habitOnly;
    assert.ok(Math.abs(boost - F.RECENCY_BONUS / 2) < 1e-6, `加成=${boost} 应≈${F.RECENCY_BONUS / 2}`);
  });

  test('超过 15 分钟窗口：近因加成归零（旧噪音不冒头）', () => {
    const it = item('x', 1, 0, F.RECENCY_WINDOW_MS + 1);
    const withBoost = F.scoreFrecency(it, NOW, undefined, {});
    const without = F.scoreFrecency(it, NOW, undefined, null);
    assert.strictEqual(withBoost, without, '窗口外两者应完全一致');
  });

  test('paste=0 的纯复制才吃满额近因；有 paste 的条目只按习惯分叠加同样加成', () => {
    // 注意：近因加成只看时间，不看 copy/paste 构成——避免验证码类被特殊照顾
    const a = item('a', 1, 0, 0);
    const b = item('b', 1, 1, 0);
    const sa = F.scoreFrecency(a, NOW, undefined, {});
    const sb = F.scoreFrecency(b, NOW, undefined, {});
    assert.ok(sb > sa, '习惯分仍区分 paste，加成只是加法平移');
  });
});

describe('防呆', () => {
  test('时间回拨（未来 lastCopyAt）→ age 视 0，不放大超封顶', () => {
    const it = item('x', 1, 0, -10 * MIN);
    const s = F.scoreFrecency(it, NOW, undefined, {});
    assert.ok(s <= 0.3 + F.RECENCY_BONUS + 1e-9, '加成不得超过封顶');
  });

  test('非法 opt（bonus 负数 / halfLife 0 / window 负数）→ 有限非负', () => {
    const it = item('x', 1, 0, MIN);
    const s = F.scoreFrecency(it, NOW, undefined, { bonus: -5, halfLifeMs: 0, windowMs: -1 });
    assert.ok(Number.isFinite(s) && s >= 0);
  });

  test('usage 缺失走兜底，近因不抛错', () => {
    const s = F.scoreFrecency({ id: 'x', count: 2, timestamp: NOW }, NOW, undefined, {});
    assert.ok(Number.isFinite(s) && s > 0);
  });
});
