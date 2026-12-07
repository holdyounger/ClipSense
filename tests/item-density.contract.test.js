/**
 * item 密度微调守卫（2026-12-04）
 * 背景：小M「item 大小可以优化一下」。上下 padding 10→8（保持 4px 网格），
 * contain-intrinsic-size 86→82 同步收紧。本测试静态守卫该口径不被无意回退。
 * 运行：node --test tests/item-density.contract.test.js
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const repo = join(import.meta.dirname, '..');
const css = readFileSync(join(repo, 'src/renderer/main.css'), 'utf8');

function itemBlock() {
  const start = css.indexOf('.item {');
  assert.ok(start > -1, '须保留 .item 规则');
  return css.slice(start, css.indexOf('}', start));
}

test('.item 上下 padding 为 8px（4px 网格），左右不动', () => {
  const block = itemBlock();
  assert.match(block, /padding:\s*8px 12px 8px 18px;/, 'padding 须为 8px 12px 8px 18px');
});

test('.item 间距口径：gap 4px / margin-bottom 6px 保持', () => {
  const block = itemBlock();
  assert.match(block, /gap:\s*4px;/, 'gap 须保持 4px');
  assert.match(block, /margin-bottom:\s*6px;/, 'margin-bottom 须保持 6px');
});

test('.item contain-intrinsic-size 与 padding 同步（auto 82px）', () => {
  const block = itemBlock();
  assert.match(block, /contain-intrinsic-size:\s*auto 82px;/, '估算高须随 padding 收紧为 82px');
});

test('.item 不得改写 padding-right（item-actions-overlap 契约口径不变）', () => {
  const block = itemBlock();
  assert.ok(!/padding-right/.test(block), '不得侵占正文宽度');
});
