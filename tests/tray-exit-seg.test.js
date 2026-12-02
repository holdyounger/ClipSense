/**
 * tray-exit-seg.test.js - 退出键常驻段条 #seg（2026-11-30 小M）
 *
 * 背景：段位形态下「退出」曾是独立导航段，点段条换页后还要再点内容区退出行，
 * 两步操作违反直觉。现改为 #seg 末端的直接动作键：无 confirm 时点一下回传原 action 并关窗，
 * 不参与 ←→ 导航与 active/preview 两态；菜单层退出行保留为第二入口。
 * 2026-12-02 退出确认统一：带 confirm 时点退出键不再「首次变红、二次退出」，而是切到菜单层，
 * 把退出行换成就地确认条（显示主进程下发的完整告警），确认后才回传令牌并关窗。
 *
 * 覆盖：① 源码/产物静态守卫；② vm 真跑 dist 渲染层脚本，验证段条装配与点击链路。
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

describe('退出键常驻 #seg', () => {
  test('源码与产物静态守卫：动作键 + 原 action + 关窗 + 导航隔离', () => {
    for (const p of ['src/renderer/tray-menu.html', 'dist/renderer/tray-menu.html']) {
      const html = read(p);
      assert.match(html, /className = 'tm-exit'/, p + ' 应有独立退出键');
      assert.match(html, /ipcRenderer\.send\('tray-menu:action', exitNode\.action, undefined, true\)/, p + ' 复用原 action 且带确认令牌');
      // 2026-12-02 退出确认统一：段条键不再自带「再点一次」确认，带 confirm 时切到菜单层走退出行 的就地确认条
      assert.match(html, /if \(exitNode\.confirm\) \{[\s\S]{0,600}?select\('menu', true\);[\s\S]{0,500}?showRowConfirm\(exitRow/,
        p + ' 退出键带 confirm 时走菜单层就地确认条');
      assert.doesNotMatch(html, /exitArmed|exitArmTimer|tm-exit\.confirm-armed/, p + ' 段条键的 armed 待确认态应删除');
      assert.match(html, /seg\.classList\.add\('has-exit'\)/, p + ' 六键布局适配');
      // 退出键不进 segBtns：buildSegBar 的导航 push 在 exitNode 分支之前，且分支内无 push
      const block = html.match(/const exitNode = \(m\.tail \|\| \[\]\)\[0\];[\s\S]*?syncSegStates\(\);/);
      assert.ok(block, p + ' 退出键分支存在');
      assert.ok(!/segBtns\.push/.test(block[0]), p + ' 退出键不得进入 ←→ 导航表');
    }
  });

  test('init 后在 #seg 末端装配退出键：label/icon/class/布局标记', () => {
    const { api, seg } = load();
    api.render(payload(true));
    const buttons = seg.children;
    assert.strictEqual(buttons.length, 3, '菜单段 + 界面段 + 退出键');
    const exit = buttons[buttons.length - 1];
    assert.strictEqual(exit.className, 'tm-exit');
    assert.strictEqual(exit.title, '退出');
    assert.ok(exit.children[0].innerHTML.includes('<path d="M18.36'), 'power 图标');
    assert.strictEqual(exit.children[1].textContent, '退出');
    assert.strictEqual(seg.classList.contains('has-exit'), true);
    assert.strictEqual(api.segBtns().length, 2, '退出键不参与导航状态');
  });

  test('点击退出键（带 confirm）：切到菜单层，退出行进入就地确认；确认才带令牌回传并关窗', () => {
    // 2026-12-02 退出确认统一：不再「首次变红、二次退出」，改走菜单层退出行 的就地确认条
    //（显示主进程下发的完整告警）
    const { api, sent, seg, view } = load();
    api.render(payload(true, true));
    api.select('window', true); // 先离开菜单层，验证退出键会把视图带回菜单层
    const exit = seg.children[seg.children.length - 1];
    exit.dispatch('click', { stopPropagation() {} });
    assert.strictEqual(sent.filter((c) => c[0] === 'tray-menu:action').length, 0, '点击退出键不得直接退出');
    assert.strictEqual(exit.classList.contains('confirm-armed'), false, '退出键不再有待确认态');
    assert.strictEqual(exit.children[1].textContent, '退出', '退出键文案不变');
    assert.strictEqual(api.pinnedKey(), 'menu', '应切到菜单层');
    const row = view.children.find((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.ok(row, '菜单层应有退出行');
    assert.strictEqual(row.classList.contains('confirming'), true, '退出行应已换成确认条');
    assert.deepStrictEqual(row.children[0].children.slice(0, 2).map((c) => c.textContent), ['退出？', '将退出'],
      '确认条显示主进程下发的标题与告警');
    row.children[0].children[2].children[1].dispatch('click', { stopPropagation() {} }); // 确认退出
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined, true]);
  });

  test('点击退出键（无 confirm 精简载荷）：单击直接回传，兼容旧载荷', () => {
    const { api, sent, seg } = load();
    api.render(payload(true, false));
    const exit = seg.children[seg.children.length - 1];
    exit.dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined, true]);
  });

  test('无退出项时不装配动作键（兼容精简载荷/门控隐藏）', () => {
    const { api, seg } = load();
    api.render(payload(false));
    assert.strictEqual(seg.children.length, 2);
    assert.strictEqual(seg.children.some((c) => c.className === 'tm-exit'), false);
    assert.strictEqual(seg.classList.contains('has-exit'), false);
  });
});
