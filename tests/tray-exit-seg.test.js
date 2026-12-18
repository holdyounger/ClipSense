/**
 * tray-exit-seg.test.js - 退出入口唯一化（2026-12-11 反转：保留段条键）
 *
 * 背景演变：
 *   - 11-30 小M：退出从独立导航段改为段条末端动作键，菜单层退出行保留为第二入口 →
 *     打开托盘菜单即见两个「退出」（段条常驻键 + 菜单层退出行）。
 *   - 2026-12-10：先拍板只留菜单层退出行、删掉段条键。
 *   - 2026-12-11：用户反馈「改错了，入口保留另外一个」→ 反转为保留段条键、
 *     移除菜单层退出行。段条键是唯一退出入口；confirm 时临时造一行承载完整告警
 *     就地确认条，取消则连临时行一起移除，绝不留第二个「退出」。
 *
 * 覆盖：① 源码/产物静态守卫（有 tm-exit / has-exit，无 appendExit + 保留 confirm 链）；
 *      ② vm 真跑 dist 渲染层脚本，验证段条有唯一退出键、菜单层无退出行、
 *         带 confirm 点击弹确认条（取消清理临时行 / 确认带令牌回传）、无 confirm 直接回传。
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
    removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); c.parentNode = null; return c; },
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

describe('退出入口唯一化：只在段条保留退出键', () => {
  test('源码与产物静态守卫：有段条退出键/has-exit，无菜单层 appendExit，confirm 链自包含', () => {
    for (const p of ['src/renderer/tray-menu.html', 'dist/renderer/tray-menu.html']) {
      const html = read(p);
      // 剥离注释再断言代码层引用（注释里会说明历史演变，不算代码残留）
      const code = html.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      // 段条退出键恢复
      assert.match(code, /className = 'tm-exit'/, p + ' 须有段条退出键');
      assert.match(code, /has-exit/, p + ' 须有 has-exit 布局类');
      assert.match(code, /const exitNode = \(m\.tail \|\| \[\]\)\[0\]/, p + ' 段条键须从 tail 取退出节点');
      assert.doesNotMatch(code, /exitArmed|exitArmTimer/, p + ' 不得有旧 armed 待确认态');
      // 菜单层退出行已移除
      assert.doesNotMatch(code, /function appendExit\(el\)/, p + ' 不得再有菜单层 appendExit 函数');
      assert.doesNotMatch(code, /appendExit\(view\)/, p + ' 不得再调用 appendExit');
      // confirm 链自包含（临时行 + onCancel 清理 + 带令牌回传）
      assert.match(html, /function showRowConfirm\(row, node, restoreNodes, checkedArg, onCancel\)/, p + ' 确认条须支持 onCancel 回调');
      assert.match(code, /typeof onCancel === 'function'\) onCancel\(\)/, p + ' 取消时须回调 onCancel');
      assert.match(html, /ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg, true\)/, p + ' 确认后须带令牌回传');
    }
  });

  test('render 后 #seg 有唯一 tm-exit 退出键；菜单层无退出行', () => {
    const { api, seg, view } = load();
    api.render(payload(true, true));
    const exitBtns = seg.children.filter((c) => c.className === 'tm-exit');
    assert.equal(exitBtns.length, 1, '段条应有且仅有一个 tm-exit 退出键');
    assert.equal(seg.classList.contains('has-exit'), true, '段条应带 has-exit');
    assert.equal(exitBtns[0].children[1].textContent, '退出', '退出键文案');
    // 菜单层默认锁定，不得有常驻退出行（否则又成两个「退出」）
    const exitRows = view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.equal(exitRows.length, 0, '菜单层不得有常驻退出行');
  });

  test('段条退出键（带 confirm）：点击切菜单层弹临时确认行；取消后临时行清理干净', () => {
    const { api, sent, seg, view } = load();
    api.render(payload(true, true));
    const btn = seg.children.find((c) => c.className === 'tm-exit');
    btn.dispatch('click', { stopPropagation() {} });
    assert.equal(sent.filter((c) => c[0] === 'tray-menu:action').length, 0, '点击退出键不得直接退出');
    // 切到菜单层后临时造一行承载确认条
    const rows = view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit');
    assert.equal(rows.length, 1, '应临时造且仅造一行确认行');
    const row = rows[0];
    assert.equal(row.classList.contains('confirming'), true, '临时行应已换成确认条');
    assert.deepStrictEqual(row.children[0].children.slice(0, 2).map((c) => c.textContent), ['退出？', '将退出'],
      '确认条显示主进程下发的标题与告警');
    // 点取消：确认条还原后临时行须被移除，菜单层回到无退出行（只有一个段条键入口）
    row.children[0].children[2].children[0].dispatch('click', { stopPropagation() {} }); // 取消
    assert.equal(view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit').length, 0,
      '取消后不得残留临时退出行');
    assert.equal(sent.filter((c) => c[0] === 'tray-menu:action').length, 0, '取消不得回传 action');
  });

  test('段条退出键（带 confirm）：确认后带令牌回传并关窗', () => {
    const { api, sent, seg, view } = load();
    api.render(payload(true, true));
    const btn = seg.children.find((c) => c.className === 'tm-exit');
    btn.dispatch('click', { stopPropagation() {} });
    const row = view.children.find((c) => c._menuNode && c._menuNode.action === 'act_exit');
    row.children[0].children[2].children[1].dispatch('click', { stopPropagation() {} }); // 确认退出
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined, true]);
  });

  test('段条退出键（无 confirm 精简载荷）：单击直接回传并关窗', () => {
    const { api, sent, seg, view } = load();
    api.render(payload(true, false));
    const btn = seg.children.find((c) => c.className === 'tm-exit');
    btn.dispatch('click', { stopPropagation() {} });
    // 段条键无论有无 confirm 都带令牌（closeFromTray=true），与主进程退出动作约定一致
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'), ['tray-menu:action', 'act_exit', undefined, true]);
    assert.equal(view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit').length, 0, '无 confirm 不造退出行');
  });

  test('无退出项时段条不渲染退出键、菜单层也无退出行（兼容精简载荷/门控隐藏）', () => {
    const { api, seg, view } = load();
    api.render(payload(false));
    assert.equal(seg.children.some((c) => c.className === 'tm-exit'), false, '无退出项时不得有段条退出键');
    assert.equal(view.children.filter((c) => c._menuNode && c._menuNode.action === 'act_exit').length, 0, '菜单层不得有退出行');
  });
});
