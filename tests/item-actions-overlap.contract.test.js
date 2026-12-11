/**
 * 卡片操作区与正文重叠回归（2026-12-01 / 12-02 修订）。
 *
 * 迭代过程：
 *   ① 右上角绝对定位 ghost 按钮 → 正文从按钮下穿过，按钮被文字透穿；
 *   ② 常驻预留右侧空间 → 用户打回「四个按钮占了一半的空间」；
 *   ③ 带底色悬浮条 → 仍有局部遮挡；
 *   ④ 当前方案：操作区并入 meta 行（时间/标签那一行）靠右排列，正文零参与。
 *
 * 契约：
 *   1) 渲染层把 actions 挂到 meta 行，而不是 item 根节点；
 *   2) actions 在文档流内靠右（margin-left:auto），不再绝对定位覆盖正文；
 *   3) 不预留正文宽度、不改卡片 padding-right；
 *   4) hover 只切 opacity/pointer-events，不产生几何变化；
 *   5) 敏感条目二次确认条仍插入 item 根节点，不受 actions 归属变化影响。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'src/renderer/main.css'), 'utf8');
const rendererTs = fs.readFileSync(path.join(ROOT, 'src/renderer/renderer.ts'), 'utf8');

const actionBlock = () => {
  const start = css.indexOf('.list .item .actions {');
  assert.ok(start > -1, '须保留 .list .item .actions 规则');
  return css.slice(start, css.indexOf('}', start));
};

describe('卡片操作区归入 meta 行（正文零遮挡、零预留）', () => {
  test('渲染层把 actions 挂到 meta 行，而非 item 根节点', () => {
    assert.match(rendererTs, /meta\.appendChild\(actions\)/, '操作区须并入 meta 行');
    assert.ok(!/div\.appendChild\(actions\)/.test(rendererTs), '不得再作为 item 根节点末尾子元素');
  });

  test('操作区在文档流内靠右，不再绝对定位覆盖正文', () => {
    const block = actionBlock();
    assert.match(block, /margin-left:\s*auto/, '须靠 meta 行右侧');
    assert.match(block, /flex:\s*0\s+0\s+auto/, '须防止被 flex 压缩');
    assert.ok(!/position:\s*absolute/.test(block), '绝对定位会重新压到正文上');
  });

  test('不预留正文宽度：无 --actions-reserve，卡片 padding-right 未被改写', () => {
    assert.ok(!css.includes('--actions-reserve'), 'CSS 不得再消费预留变量');
    assert.ok(!rendererTs.includes('--actions-reserve'), '渲染层不得再写预留变量');
    assert.ok(!/\.list \.item\s*\{[^}]*padding-right/.test(css), '不得改写卡片 padding-right 侵占正文宽度');
  });

  test('hover 只切 opacity/pointer-events，正文不重排', () => {
    const start = css.indexOf('.list .item:hover .actions,');
    assert.ok(start > -1, '须保留 hover/focus-within 显隐规则');
    const hover = css.slice(start, css.indexOf('}', start));
    assert.match(hover, /opacity:\s*1/);
    assert.match(hover, /pointer-events:\s*auto/);
    assert.ok(!/padding|margin|width|position/.test(hover), 'hover 不得改几何属性');
  });

  test('敏感条目二次确认条仍挂 item 根节点（actions 已不在根节点）', () => {
    assert.ok(!/div\.insertBefore\(cf,\s*actions\)/.test(rendererTs), '旧锚点会抛 NotFoundError');
    assert.match(rendererTs, /div\.appendChild\(cf\)/, '确认条须直接追加到 item 根节点');
  });
});
