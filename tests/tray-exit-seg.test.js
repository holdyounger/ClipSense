/**
 * tray-exit-seg.test.js - 退出入口唯一化（2026-12-10）
 *
 * 背景演变：
 *   - 11-30 小M：退出从独立导航段改为段条末端动作键，菜单层退出行保留为第二入口 →
 *     打开托盘菜单即见两个「退出」（段条常驻键 + 菜单层退出行）。
 *   - 2026-12-10：用户反馈「托盘菜单有两个退出」，拍板只留菜单层退出行。
 *     段条退出键及其 has-exit 布局/CSS 全部移除；段条回归纯导航；
 *     菜单层退出行是唯一入口，confirm 由该行的就地确认条承载。
 *
 * 覆盖：① 源码/产物静态守卫（无 tm-exit / has-exit，保留 appendExit + confirm 链）；
 *      ② vm 真跑 dist 渲染层脚本，验证段条无退出键、菜单层有唯一退出行、
 *         点击退出行走就地确认并带令牌回传。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function mkEl(tag, id) {
  const listeners = {};
  const children = [];
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '', className: '', type: '', title: '', value: '', textContent: '',
    offsetWidth: 254, offsetHeight: 200, clientWidth: 238, clientHeight: 180,
    dataset: {},
    style: { _props: {}, setProperty(k, v) { this._props[k] = v; }, getPropertyValue(k) { return this._props[k] || ''; } },
    children, childNodes: children,
    classList: {
      _set: new Set(),
      add(...cs) { cs.forEach((c) => this._set.add(c)); },
      remove(...cs) { cs.forEach((c) => this._set.delete(c)); },
      toggle(c, f) { const want = f === undefined ? !this._set.has(c) : !!f; want ? this._set.add(c) : this._set.delete(c); return want; },
      contains(c) { return this._set.has(c); },
    },
    get innerHTML() { return el._html || ''; },
    set innerHTML(v) { el._html = String(v); children.length = 0; },
    appendChild(c) { children.push(c); c.parentNode = el; return c; },
    remove() { if (el.parentNode) { const i = el.parentNode.children.indexOf(el); if (i >= 0) el.parentNode.children.splice(i, 1); el.parentNode = null; } },
    cloneNode() { const c = mkEl(el.tagName); c.className = el.className; c.innerHTML = el.innerHTML; c.textContent = el.textContent; return c; },
    querySelector() { return mkEl('div'); },
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { const l = listeners[t] || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); },
    dispatch(t, evt) { for (const fn of (listeners[t] || []).slice()) fn(evt || { stopPropagation() {}, target: el }); },
    getBoundingClientRect() { return { x: 0, y: 0, width: 254, height: 180, top: 0, left: 0, right: 254, bottom: 180 }; },
    scrollTo() {}, focus() {}, setAttribute() {}, getAttribute() { return null; },
    _listeners: listeners,
  };
  return el;
}

function load() {
  const html = read('dist/renderer/tray-menu.html');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.ok(script, 'dist 渲染层应有内联脚本');

  const seg = mkEl('div', 'seg');
  const view = mkEl('div', 'view');
  const card = mkEl('div', 'card');
  const body = mkEl('body');
  const docEl = mkEl('html');
  card.appendChild(view); card.appendChild(seg); body.appendChild(card); docEl.appendChild(body);

  const sent = [];
  const listeners = {};
  const sandbox = {
    console,
    require(mod) {
      assert.strictEqual(mod, 'electron');
      return {
        ipcRenderer: {
          on(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
          once(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
          send(ch, ...args) { sent.push([ch, ...args]); },
          invoke() { return Promise.resolve(null); },
          removeAllListeners() {},
        },
      };
    },
    document: {
      body, documentElement: docEl,
      getElementById(id) { return id === 'seg' ? seg : id === 'view' ? view : id === 'card' ? card : mkEl('div', id); },
      createElement: (t) => mkEl(t),
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}, elementFromPoint: () => null,
    },
    navigator: { platform: 'Win32' },
    getComputedStyle: () => ({ paddingTop: '8', paddingBottom: '8', paddingLeft: '8', paddingRight: '8', maxHeight: '640px' }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(
    `${script}\n;globalThis.__probe = { render, select, segBtns: () => segBtns, pinnedKey: () => pinnedKey };`,
    sandbox,
    { filename: 'dist/renderer/tray-menu.html#inline', timeout: 5000 }
  );
  return { api: sandbox.__probe, sent, listeners, seg, view };
}

function payload(withExit, withConfirm) {
  const items = [
    { label: '显示/隐藏', type: 'normal', checked: false, hasSubmenu: false, action: 'act_0' },
    { label: '主题色…', type: 'theme' },
  ];
  if (withExit) {
    const exit = { label: '退出', type: 'normal', checked: false, hasSubmenu: false, action: 'act_exit' };
    if (withConfirm) exit.confirm = { title: '退出？', message: '将退出', okText: '确认退出', cancelText: '取消' };
    items.push(exit);
  }
  return { items, pinned: 0.6, passthrough: 0.5, themeColor: null };
}

describe('退出入口唯一化：只在菜单层保留退出行', () => {
  test('源码与产物静态守卫：无段条退出键/has-exit，保留菜单层退出行与 confirm 链', () => {
    for (const p of ['src/renderer/tray-menu.html', 'dist/renderer/tray-menu.html']) {
      const html = read(p);
      // 剥离注释再断言代码层引用（注释里会说明「已移除 has-exit」等历史，不能算残留）
      const code = html.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      // 段条退出键彻底移除
      assert.doesNotMatch(code, /className = 'tm-exit'/, p + ' 不得再有段条退出键');
      assert.doesNotMatch(code, /has-exit/, p + ' 不得再有 has-exit 布局类');
      assert.doesNotMatch(code, /exitNode/, p + ' 不得再有 exitNode 段条分支');
      assert.doesNotMatch(code, /exitArmed|exitArmTimer/, p + ' 不得有旧 armed 待确认态');
      // 菜单层退出行仍在
      assert.match(html, /function appendExit\(el\)/, p + ' 须保留菜单层退出行');
      assert.match(html, /model\.tail\.forEach/, p + ' 退出行须从 tail 渲染');
      // confirm 链仍在（就地确认条 + 带令牌回传）
      assert.match(html, /function showRowConfirm\(row, node, restoreNodes, checkedArg\)/, p + ' 须保留就地确认条');
      assert.match(html, /ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg, true\)/, p + ' 确认后须带令牌回传');
    }
  });

  test('render 后 #seg 只有导航段，无退出键；菜单层有唯一退出行', () => {
    const { api, seg, view } = load();
    api.render(payload(true, true));
    const exitBtns = seg.children.filter((c) => c.className === 'tm-exit');
    assert.equal(exitBtns.length, 0, '段条不得有 tm-exit 退出键');
    assert.equal(seg.classList.contains('has-exit'), false, '段条不得带 has-exit');
    // 菜单层默认锁定，退出行应恰好一条
    const exitRows = view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.equal(exitRows.length, 1, '菜单层应有且仅有一条退出行');
    assert.equal(exitRows[0].children[1].textContent, '退出', '退出行文案');
  });

  test('菜单层退出行（带 confirm）：点击进就地确认；确认才带令牌回传并关窗', () => {
    const { api, sent, view } = load();
    api.render(payload(true, true));
    const row = view.children.find((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.ok(row, '菜单层应有退出行');
    row.dispatch('click', { stopPropagation() {} });
    assert.equal(sent.filter((c) => c[0] === 'tray-menu:action').length, 0, '点击退出行不得直接退出');
    assert.equal(row.classList.contains('confirming'), true, '退出行应已换成确认条');
    assert.deepStrictEqual(row.children[0].children.slice(0, 2).map((c) => c.textContent), ['退出？', '将退出'],
      '确认条显示主进程下发的标题与告警');
    row.children[0].children[2].children[1].dispatch('click', { stopPropagation() {} }); // 确认退出
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined, true]);
  });

  test('菜单层退出行（无 confirm 精简载荷）：单击直接回传并关窗', () => {
    const { api, sent, view } = load();
    api.render(payload(true, false));
    const row = view.children.find((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.ok(row, '菜单层应有退出行');
    row.dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined]);
  });

  test('无退出项时菜单层不渲染退出行（兼容精简载荷/门控隐藏）', () => {
    const { api, seg, view } = load();
    api.render(payload(false));
    assert.equal(seg.children.some((c) => c.className === 'tm-exit'), false);
    const exitRows = view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.equal(exitRows.length, 0, '无退出项时菜单层不得有退出行');
  });
});
