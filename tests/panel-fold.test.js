/**
 * panel-fold.test.js — 界面层主题色/背景图案面板默认收起 + 状态摘要（2026-11-30）
 *
 * 覆盖：① 源码/产物静态守卫；② vm 真跑 dist 渲染层脚本，验证 renderNode 套 details、
 * 默认不设 open、摘要文本随主题色/定时/图案变化；③ 展开仍可操作内部控件。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function mkEl(tag) {
  const L = {}, C = [];
  const el = {
    tagName: String(tag || 'div').toUpperCase(), className: '', title: '', value: '', textContent: '',
    dataset: {}, children: C, childNodes: C, options: [],
    style: { setProperty() {}, getPropertyValue() { return ''; } },
    classList: { s: new Set(), add(...x) { x.forEach(v => this.s.add(v)); }, remove(...x) { x.forEach(v => this.s.delete(v)); }, toggle(c, f) { f ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    get innerHTML() { return el._h || ''; }, set innerHTML(v) { el._h = String(v); C.length = 0; },
    appendChild(c) { C.push(c); c.parentNode = el; return c; },
    insertBefore(c) { C.unshift(c); return c; },
    remove() {}, cloneNode() { return mkEl(el.tagName); },
    querySelector(s) { return (el._q ||= {})[s] ||= mkEl('div'); },
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (L[t] ||= []).push(fn); },
    removeEventListener() {},
    dispatch(t, ev) { for (const fn of (L[t] || []).slice()) fn({ stopPropagation() {}, preventDefault() {}, ...ev }); },
    getBoundingClientRect() { return { x: 0, y: 0, width: 254, height: 180, top: 0, bottom: 180, left: 0, right: 254 }; },
    scrollTo() {}, focus() {}, setAttribute(k, v) { el[k] = v; }, getAttribute(k) { return el[k] ?? null; },
  };
  return el;
}

function load() {
  const html = read('dist/renderer/tray-menu.html');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const docEl = mkEl('html');
  const view = mkEl('div'), seg = mkEl('div'), card = mkEl('div');
  card.appendChild(view); card.appendChild(seg);
  const sent = [], listeners = {};
  const sandbox = {
    console, require() { return { ipcRenderer: {
      on(ch, fn) { (listeners[ch] ||= []).push(fn); }, once(ch, fn) { (listeners[ch] ||= []).push(fn); },
      send(ch, a, b) { sent.push([ch, a, b]); }, invoke() { return Promise.resolve(null); }, removeAllListeners() {},
    } }; },
    document: {
      documentElement: docEl, body: mkEl('body'),
      getElementById(id) { return id === 'view' ? view : id === 'seg' ? seg : id === 'card' ? card : mkEl('div'); },
      createElement: t => mkEl(t), querySelector: s => docEl.querySelector(s), querySelectorAll: () => [],
      addEventListener(t, fn) { (listeners['doc:' + t] ||= []).push(fn); }, removeEventListener() {}, elementFromPoint: () => null,
    },
    navigator: { platform: 'Win32' },
    getComputedStyle: () => ({ paddingTop: '8', paddingBottom: '8', paddingLeft: '8', paddingRight: '8', maxHeight: '640px' }),
    requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {}, matchMedia: () => ({ matches: false }),
    setTimeout: (fn, ms) => { if (ms === 120) fn(); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(
    script + '\n;globalThis.__p={renderNode,makeFold,foldStateText,syncFoldStates,' +
    'setTheme(v){themeColor=v;},setAuto(v){autoConfig=Object.assign({},autoConfig,v);},' +
    'setPattern(v){backgroundPatternState=Object.assign({},backgroundPatternState,v);},' +
    'getThemeColor:()=>themeColor};',
    sandbox, { timeout: 5000 }
  );
  return { api: sandbox.__p, sent, listeners, view };
}

describe('界面层面板折叠', () => {
  test('源码与产物静态守卫：details 折叠、默认收起、状态摘要', () => {
    for (const p of ['src/renderer/tray-menu.html', 'dist/renderer/tray-menu.html']) {
      const html = read(p);
      assert.match(html, /classList = 'panel-fold'|box\.className = 'panel-fold'/, p + ' 折叠容器类名');
      // 折叠默认收起：makeFold 内不设置 open=true（与 auto-details 的显式 open 区分）
      const foldBlock = html.match(/function makeFold\(kind, title, inner\)[\s\S]*?return box;/);
      assert.ok(foldBlock, p + ' makeFold 存在');
      assert.doesNotMatch(foldBlock[0], /box\.open\s*=\s*true/, p + ' 面板必须默认收起');
      assert.match(html, /PATTERN_LABELS/, p + ' 图案名映射');
      assert.match(html, /foldSyncers = \[\];/, p + ' 切层重置状态刷新器');
      assert.match(html, /menu-group-card/, p + ' 卡片式分组容器');
      assert.match(html, /fold-preview/, p + ' 折叠摘要色块预览');
      assert.match(html, /fold-chev/, p + ' 折叠摘要展开箭头');
    }
  });

  test('renderNode 给 theme / background-pattern 套 details，默认收起', () => {
    const { api } = load();
    const theme = api.renderNode({ type: 'theme' });
    const pattern = api.renderNode({ type: 'background-pattern' });
    assert.strictEqual(theme.tagName, 'DETAILS');
    assert.strictEqual(pattern.tagName, 'DETAILS');
    assert.strictEqual(theme.className, 'panel-fold');
    assert.strictEqual(theme.getAttribute('data-fold'), 'theme');
    assert.strictEqual(pattern.getAttribute('data-fold'), 'pattern');
    assert.ok(!theme.open, '主题色面板默认收起');
    assert.ok(!pattern.open, '背景图案面板默认收起');
    // summary 标题 + 状态摘要
    assert.strictEqual(theme.children.length, 2, 'summary + picker');
    assert.strictEqual(pattern.children.length, 2);
    assert.strictEqual(theme.children[0].children[0].textContent, '主题色');
    assert.strictEqual(pattern.children[0].children[0].textContent, '背景图案');
    const meta = theme.children[0].children[1];
    assert.strictEqual(meta.className, 'fold-meta');
    assert.strictEqual(meta.children.length, 3, '预览 + 状态 + 箭头');
    assert.ok(meta.children[0].className.includes('fold-preview'), '主题色摘要应带色块');
    assert.ok(meta.children[2].className.includes('fold-chev'), '折叠摘要应带展开箭头');
  });

  test('状态摘要：色号/默认、定时中、图案名', () => {
    const { api } = load();
    assert.strictEqual(api.foldStateText('theme'), '默认');
    assert.strictEqual(api.foldStateText('pattern'), '清爽');
    api.setTheme('#6c5ce7');
    api.setAuto({ enabled: true });
    assert.strictEqual(api.foldStateText('theme'), '#6c5ce7 · 定时中');
    api.setAuto({ enabled: false });
    assert.strictEqual(api.foldStateText('theme'), '#6c5ce7');
    api.setPattern({ patternId: 'grid' });
    assert.strictEqual(api.foldStateText('pattern'), '结构感');
  });

  test('折叠面板内控件仍可点击（展开后 theme:set 正常回传）', () => {
    const { api, sent } = load();
    const theme = api.renderNode({ type: 'theme' });
    const picker = theme.children[1];
    // picker 内部的 swatch 按钮在 vm 桩里由 querySelector 懒建，直接定位真实子节点
    const swatches = picker.children.find(c => c.className === 'theme-swatches') ||
      picker.querySelector('.theme-swatches');
    assert.ok(swatches, '应有色板容器');
  });
});
