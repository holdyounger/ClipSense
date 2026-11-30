/**
 * actions-ghost-btn.test.js - actions 区新增按钮白底残留回归（2026-11-30）
 *
 * 背景：图片条目「⤢ 放大查看」与文件条目「👁 预览」是同批新增的 <button>，
 * 但只加了 cursor:pointer，没进既有 ghost 按钮组 → 落回浏览器默认白底+边框。
 * 本测试锁死「两个按钮必须走统一组 + emoji 字体单独覆盖」这条修复口径。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'src/renderer/main.css'), 'utf8');

/** 取从起始选择器到其声明块结束的文本（选择器组可跨行） */
function group(anchor) {
  const from = css.indexOf(anchor);
  assert.ok(from >= 0, 'CSS 中应存在选择器组：' + anchor);
  const open = css.indexOf('{', from);
  const close = css.indexOf('}', open);
  assert.ok(close > open, '选择器组应有声明块：' + anchor);
  return css.slice(from, close + 1);
}

describe('actions 区按钮统一 ghost 样式', () => {
  test('⤢ 放大 / 👁 预览已并入统一 ghost 按钮组', () => {
    const base = group('.copy-btn, .copy-path-btn');
    assert.match(base, /\.lightbox-zoom-btn/, '放大按钮进组');
    assert.match(base, /\.file-preview-btn/, '预览按钮进组');
  });

  test('统一组提供透明底、无可见边框、muted 文字与 24px 规格', () => {
    const base = group('.copy-btn, .copy-path-btn');
    assert.match(base, /background:\s*transparent/, '无白底');
    assert.match(base, /border:\s*1px solid transparent/, '无默认边框');
    assert.match(base, /color:\s*var\(--muted\)/, '文字随主题');
    assert.match(base, /width:\s*24px/);
    assert.match(base, /height:\s*24px/);
    assert.match(base, /cursor:\s*pointer/);
  });

  test('hover 语义色同步覆盖两个新按钮', () => {
    const hover = group('.copy-btn:hover, .open-btn:hover');
    assert.match(hover, /\.lightbox-zoom-btn:hover/);
    assert.match(hover, /\.file-preview-btn:hover/);
    assert.match(hover, /var\(--accent-hover\)/);
  });

  test('emoji 内容单独覆盖字体（不能套 Segoe 图标字体）', () => {
    // 统一组末尾也出现这两个类的并列写法，取最后一个块才是独立覆盖规则
    const rules = [...css.matchAll(/\.lightbox-zoom-btn,\s*\.file-preview-btn\s*\{([^}]*)\}/g)];
    assert.ok(rules.length >= 2, '应有独立的 emoji 字体覆盖规则');
    assert.match(rules[rules.length - 1][1], /font-family:\s*inherit/);
  });

  test('不再存在只设 cursor 的孤立放大按钮规则（白底残留回退守卫）', () => {
    assert.ok(
      !/\.lightbox-zoom-btn\s*\{\s*cursor:\s*pointer;?\s*\}/.test(css),
      '放大按钮不得退回只有 cursor 的空规则',
    );
  });
});
