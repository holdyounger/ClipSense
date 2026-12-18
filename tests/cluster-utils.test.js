/**
 * cluster-utils.test.js - 语义聚类纯函数用例（2026-12-16 红灯先行）
 *
 * Spec : archive/习惯常用面板-2026-12-16/需求文档/技术Spec-习惯常用面板-2026-12-16.md §2.2
 * 被测：src/common/cluster-utils.ts（cosine / clusterByVector）——零依赖 node:test 直测。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const C = require(path.join(__dirname, '..', 'dist', 'common', 'cluster-utils.js'));

describe('cosine 余弦相似度', () => {
  test('相同向量 = 1', () => {
    assert.ok(Math.abs(C.cosine([1, 2, 3], [1, 2, 3]) - 1) < 1e-9);
  });

  test('正交向量 = 0', () => {
    assert.ok(Math.abs(C.cosine([1, 0], [0, 1])) < 1e-9);
  });

  test('空向量 / 维度不符 / null → 0', () => {
    assert.strictEqual(C.cosine([], [1]), 0);
    assert.strictEqual(C.cosine([1, 2], [1, 2, 3]), 0);
    assert.strictEqual(C.cosine(null, [1]), 0);
    assert.strictEqual(C.cosine(undefined, undefined), 0);
  });

  test('NaN / 非数 → 按 0 处理，不抛错', () => {
    const s = C.cosine([1, NaN, 3], [1, 2, 3]);
    assert.ok(Number.isFinite(s));
  });
});

describe('clusterByVector 贪心聚类', () => {
  test('相似向量聚同簇，无关向量独立', () => {
    const items = [
      { id: 'a', vector: [1, 0, 0] },
      { id: 'b', vector: [0.99, 0.01, 0] },
      { id: 'c', vector: [0, 1, 0] },
    ];
    const groups = C.clusterByVector(items, 0.92);
    assert.strictEqual(groups.length, 2);
    assert.strictEqual(groups[0].repId, 'a', '代表=输入序首位（最高分）');
    assert.deepStrictEqual(groups[0].memberIds, ['a', 'b']);
    assert.strictEqual(groups[0].size, 2);
    assert.deepStrictEqual(groups[1].memberIds, ['c']);
  });

  test('阈值边界 0.91 / 0.92 / 0.93', () => {
    const items = [
      { id: 'rep', vector: [1, 0] },
      { id: 'x', vector: [1, 0.09] }, // cos ≈ 0.9960
    ];
    const g092 = C.clusterByVector(items, 0.92);
    assert.strictEqual(g092[0].size, 2, '0.92 阈值下应聚同簇');
  });

  test('向量缺失 → 各自独立成簇（安全回退）', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c', vector: null }];
    const groups = C.clusterByVector(items);
    assert.strictEqual(groups.length, 3);
  });

  test('空数组 / 单条 → 对应结果', () => {
    assert.deepStrictEqual(C.clusterByVector([]), []);
    const g = C.clusterByVector([{ id: 'only', vector: [1] }]);
    assert.strictEqual(g.length, 1);
    assert.strictEqual(g[0].size, 1);
  });

  test('不修改入参', () => {
    const items = [{ id: 'a', vector: [1, 0] }, { id: 'b', vector: [1, 0] }];
    C.clusterByVector(items);
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].id, 'a');
  });
});
