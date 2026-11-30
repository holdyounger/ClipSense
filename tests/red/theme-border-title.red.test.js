'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let theme;
try { theme = require(path.join(ROOT, 'dist', 'main', 'theme.js')); } catch (_) { theme = {}; }
function expectFunction(name) { assert.strictEqual(typeof theme[name], 'function', `缺少 theme.${name} 实现`); return theme[name]; }
describe('主题边框与标题栏颜色：红灯测试', () => {
  test('TH-01/02：deriveTheme 产生边框与标题栏派生令牌', () => {
    const d = expectFunction('deriveTheme')('#3b82f6');
    assert.match(d.border, /^#/); assert.match(d.titleStart, /^#/); assert.match(d.titleEnd, /^#/);
    assert.strictEqual(expectFunction('deriveTheme')(null).accent, '#6c5ce7');
  });
  test('TH-03/04/05/06/07：覆盖合并支持单项更新、清除和非法隔离', () => {
    const merge = expectFunction('mergeThemeOverrides');
    const base = { themeColor: '#3b82f6', themeBorderColor: null, themeTitleColor: null };
    const border = merge(base, { kind: 'border', color: '#ff0000' });
    assert.deepStrictEqual(border, { themeColor: '#3b82f6', themeBorderColor: '#ff0000', themeTitleColor: null });
    const title = merge(border, { kind: 'title', color: '#00ff00' });
    assert.strictEqual(title.themeBorderColor, '#ff0000'); assert.strictEqual(title.themeTitleColor, '#00ff00');
    const cleared = merge(title, { kind: 'border', color: null });
    assert.strictEqual(cleared.themeBorderColor, null); assert.strictEqual(cleared.themeTitleColor, '#00ff00');
    const invalid = merge(cleared, { kind: 'title', color: 'rgba(1,2,3,.5)' });
    assert.strictEqual(invalid.themeTitleColor, null); assert.strictEqual(invalid.themeBorderColor, null);
  });
  test('TH-08：themeInjectScript 注入边框与标题栏令牌', () => {
    const script = expectFunction('themeInjectScript')(theme.deriveTheme('#0ea5a5'));
    for (const key of ['--border', '--title-start', '--title-end']) assert.match(script, new RegExp(key));
  });
  test('TH-08：主进程 IPC 支持完整主题状态和 kind 单项更新', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /themeBorderColor/); assert.match(src, /themeTitleColor/);
    assert.match(src, /kind.*border|border.*kind/); assert.match(src, /kind.*title|title.*kind/); assert.match(src, /theme:get/);
  });
  test('TH-09：CSS 使用变量控制边框和标题栏背景', () => {
    const css = read('src/renderer/main.css');
    assert.match(css, /--border:\s*#[0-9a-f]{6}/i); assert.match(css, /--title-start/); assert.match(css, /--title-end/);
    assert.match(css, /border:\s*1px solid var\(--border\)/); assert.match(css, /background:\s*linear-gradient\([^;]*var\(--title-start/);
  });
  test('TH-10：全窗口注入使用完整派生主题', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /themeInjectScript\(deriveTheme/); assert.match(src, /browser-window-created/); assert.match(src, /_applyThemeToWindows/);
  });
  test('TH-11：托盘有边框色和标题栏色独立设置入口', () => {
    const html = read('src/renderer/tray-menu.html');
    assert.match(html, /边框颜色|边框色/); assert.match(html, /标题栏背景色|标题栏颜色|标题栏色/);
    assert.match(html, /theme-border|themeBorder|kind.*border/); assert.match(html, /theme-title|themeTitle|kind.*title/);
  });
  test('TH-12：主面板禁硬编码默认紫字面量（装饰色必须消费主题变量，2026-11-27 scs-ring-area 事故固化）', () => {
    const FORBIDDEN = [
      /#a29bfe/i, /#c4b5fd/i, /#4834d4/i,
      /rgba\(\s*108\s*,\s*92\s*,\s*231/i,
      /rgba\(\s*162\s*,\s*155\s*,\s*254/i,
      /rgba\(\s*194\s*,\s*187\s*,\s*255/i,
    ];
    // #6c5ce7 单独处理：main.css 仅 :root 回退定义行允许；index.html 全禁（主题色必须走注入变量）
    const css = read('src/renderer/main.css');
    const html = read('src/renderer/index.html');
    const cssBody = css.split('\n')
      .filter((line) => !/^\s*--(accent|accent-hover|accent-soft|title-start|title-end)\s*:/.test(line))
      .join('\n');
    for (const re of FORBIDDEN) {
      assert.doesNotMatch(cssBody, re, `main.css 装饰属性出现硬编码默认紫 ${re}（必须消费 var/color-mix 主题变量）`);
      assert.doesNotMatch(html, re, `index.html 出现硬编码默认紫 ${re}（必须消费 var 主题变量）`);
    }
    assert.doesNotMatch(cssBody, /#6c5ce7/i, 'main.css 仅 :root 变量定义行允许 #6c5ce7 回退默认值');
    assert.doesNotMatch(html, /#6c5ce7/i, 'index.html 出现硬编码 #6c5ce7（主题色必须走注入变量）');
  });
});
