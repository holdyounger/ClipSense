/**
 * frecency.test.js - 习惯常用面板·打分纯函数用例（2026-12-16 红灯先行）
 *
 * Spec : archive/习惯常用面板-2026-12-16/需求文档/技术Spec-习惯常用面板-2026-12-16.md §2.1
 * 被测：src/common/frecency.ts（scoreFrecency / rankFrequent / migrateUsage）——零依赖 node:test 直测。
 * 用例映射：固定样本回归 / 半衰期 / 噪音抑制 / 防呆 / 迁移幂等。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const F = require(path.join(__dirname, '..', 'dist', 'common', 'frecency.js'));

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const DAY = 86400000;
function usage(copy, paste, daysAgo) {
  const t = NOW - daysAgo * DAY;
  return { copy, paste, lastCopyAt: t, lastPasteAt: paste > 0 ? t : 0 };
}
function item(name, copy, paste, daysAgo) {
  return { id: name, name, usage: usage(copy, paste, daysAgo) };
}

// 算法评估文档的 8 条固定样本
function sample() {
  return [
    item('工作邮箱', 5, 14, 0),
    item('验证码883921', 30, 0, 1),
    item('报销链接', 8, 6, 3),
    item('客服话术模板', 4, 9, 2),
    item('临时搜索词', 12, 1, 5),
    item('GitHub仓库地址', 3, 7, 8),
    item('调试代码片段', 45, 0, 0),
    item('常用地址', 6, 5, 20),
  ];
}

describe('固定样本回归（算法评估 §1.1）', () => {
  test('改进版前三 = 工作邮箱 / 客服话术 / 报销链接；验证码不入前 5', () => {
    const top = F.rankFrequent(sample(), NOW, 12);
    assert.strictEqual(top[0].id, '工作邮箱');
    assert.strictEqual(top[1].id, '客服话术模板');
    assert.strictEqual(top[2].id, '报销链接');
    const top5 = top.slice(0, 5).map((x) => x.id);
    assert.ok(!top5.includes('验证码883921'), '验证码不得进前 5');
  });

  test('纯 count 对比：不加噪音抑制时调试片段会霸榜（证明抑制的必要性）', () => {
    const byCount = sample().slice().sort((a, b) => b.usage.copy - a.usage.copy);
    assert.strictEqual(byCount[0].id, '调试代码片段');
  });
});

describe('半衰期与权重', () => {
  test('Δt=0 与 Δt=10 天得分比约 1:0.5（同频率）', () => {
    const now = item('now', 2, 2, 0);
    const ten = item('ten', 2, 2, 10);
    const sNow = F.scoreFrecency(now, NOW);
    const sTen = F.scoreFrecency(ten, NOW);
    assert.ok(Math.abs(sTen / sNow - 0.5) < 1e-9, `${sTen}/${sNow} 应=0.5`);
  });

  test('wPaste=2：同 copy 下 paste 高的分数更高', () => {
    const a = item('a', 5, 0, 0);
    const b = item('b', 5, 3, 0);
    assert.ok(F.scoreFrecency(b, NOW) > F.scoreFrecency(a, NOW));
  });

  test('噪音抑制：paste=0 时 copy 权重 0.3', () => {
    const zeroPaste = item('z', 10, 0, 0);
    // freq = 0.3*10 + 0 = 3
    assert.strictEqual(F.scoreFrecency(zeroPaste, NOW), 3);
  });

  test('自定义半衰期生效', () => {
    const ten = item('ten', 2, 2, 10);
    assert.ok(F.scoreFrecency(ten, NOW, 20) > F.scoreFrecency(ten, NOW, 10));
  });
});

describe('防呆', () => {
  test('usage 缺失 → 用 count/timestamp 兜底，不抛错', () => {
    const s = F.scoreFrecency({ id: 'x', count: 4, timestamp: NOW - DAY }, NOW);
    assert.ok(Number.isFinite(s) && s > 0);
  });

  test('NaN / 负数 / 非法值 → 有限分数', () => {
    const bad = { id: 'b', usage: { copy: NaN, paste: -1, lastCopyAt: Infinity, lastPasteAt: 'x' } };
    const s = F.scoreFrecency(bad, NOW);
    assert.ok(Number.isFinite(s), '必须有限');
    assert.ok(s >= 0);
  });

  test('时间回拨（未来 lastUsed）→ clamp 0，不放大', () => {
    const future = item('f', 2, 2, -10); // lastUsed 在未来
    const s = F.scoreFrecency(future, NOW);
    assert.ok(Number.isFinite(s) && s <= (F.W_COPY_WITH_PASTE * 2 + F.W_PASTE * 2) + 1e-9);
  });

  test('空数组 / limit=0 / 负数 limit 不抛错', () => {
    assert.deepStrictEqual(F.rankFrequent([], NOW, 12), []);
    assert.strictEqual(F.rankFrequent(sample(), NOW, 0).length, 0);
    assert.strictEqual(F.rankFrequent(sample(), NOW, -3).length, 0);
  });
});

describe('migrateUsage 迁移', () => {
  test('旧条目 count/timestamp → usage 初值', () => {
    const old = [{ id: 'a', count: 7, timestamp: NOW - DAY }];
    const r = F.migrateUsage(old);
    assert.strictEqual(r.migrated, 1);
    assert.deepStrictEqual(r.items[0].usage, { copy: 7, paste: 0, lastCopyAt: NOW - DAY, lastPasteAt: 0 });
  });

  test('无 count 的旧条目从 1 起算', () => {
    const r = F.migrateUsage([{ id: 'a', timestamp: NOW }]);
    assert.strictEqual(r.items[0].usage.copy, 1);
  });

  test('幂等：已有 usage 跳过，二次迁移 migrated=0', () => {
    const once = F.migrateUsage([{ id: 'a', count: 3, timestamp: NOW }]);
    const twice = F.migrateUsage(once.items);
    assert.strictEqual(twice.migrated, 0);
    assert.strictEqual(twice.items[0], once.items[0], '不应重建对象');
  });

  test('不修改入参', () => {
    const old = [{ id: 'a', count: 2, timestamp: NOW }];
    F.migrateUsage(old);
    assert.strictEqual(old[0].usage, undefined);
  });
});
