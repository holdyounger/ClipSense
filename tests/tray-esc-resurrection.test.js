/**
 * tray-esc-resurrection.test.js - 托盘浮窗 Esc 关窗后被在途测量复活（2026-11-30 小M）
 *
 * 根因链：鼠标停留在浮窗内悬停切层 → select() 启动 measure() 的 400ms 补测；
 * Esc 在补测到期前关窗 → 补测仍发 tray-menu:resize → 主进程隐藏态回
 * tray-menu:measured → 渲染层回发 tray-menu:show-measured → 刚关的窗又弹出。
 *
 * 修复：① 渲染层 requestClose 撤销在途 rAF/120ms/400ms，send() 与 measured 应答
 *        均受 closing 闸门；② 主进程 hide 置 suppression、显式 _showTrayMenu 清零，
 *        measured/show-measured 双点拒绝隐藏期陈旧消息。
 *
 * 覆盖：源码/产物静态守卫 + 渲染层受控定时器真跑 + 主进程显示闸门真跑。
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

/** 载入 dist 渲染层脚本；定时器全部进受控队列，可精确复现「关窗后 400ms 补测」。 */
function loadRenderer() {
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
  let now = 0, seq = 0, rafSeq = 0;
  const timers = new Map();
  const rafs = new Map();

  const sandbox = {
    console,
    require(mod) {
      assert.strictEqual(mod, 'electron');
      return {
        ipcRenderer: {
          on(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
          once(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
          send(ch, a, b) { sent.push([ch, a, b]); },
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
      addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
      removeEventListener() {}, elementFromPoint: () => null,
    },
    navigator: { platform: 'Win32' },
    getComputedStyle: () => ({ paddingTop: '8', paddingBottom: '8', paddingLeft: '8', paddingRight: '8', maxHeight: '640px' }),
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 1, clearInterval() {},
    requestAnimationFrame(fn) { const id = ++rafSeq; rafs.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafs.delete(id); },
    matchMedia: () => ({ matches: false }),
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(
    `${script}\n;globalThis.__probe = { render, select, closing: () => closing, measureTimers: () => measureTimers };`,
    sandbox,
    { filename: 'dist/renderer/tray-menu.html#inline', timeout: 5000 }
  );

  return {
    api: sandbox.__probe, sent, listeners, seg,
    fireRaf() { const cbs = [...rafs.values()]; rafs.clear(); cbs.forEach((fn) => fn()); },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) { timers.delete(id); t.fn(); }
      }
    },
    esc() { for (const fn of (listeners.keydown || [])) fn({ key: 'Escape' }); },
    measured() { for (const fn of (listeners['tray-menu:measured'] || [])) fn(null, {}); },
    pending() { return timers.size + rafs.size; },
  };
}

function payload() {
  return {
    items: [
      { label: '显示/隐藏', type: 'normal', checked: false, hasSubmenu: false, action: 'act_0' },
      { label: '主题色…', type: 'theme' },
    ],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  };
}

/** 从 dist/main/index.js 抠出 show-measured 的 IPC handler 真跑（this 指向伪 app）。 */
function makeShowMeasuredHandler() {
  const src = read('dist/main/index.js');
  const m = src.match(/ipcMain\.on\('tray-menu:show-measured', \(\) => \{([\s\S]*?)\n\s*\}\);/);
  assert.ok(m, 'dist 中应有 tray-menu:show-measured handler');
  return new Function(m[1]);
}

function fakeWin(visible) {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    isVisible: () => visible,
    setAlwaysOnTop: (...a) => calls.push(['setAlwaysOnTop', ...a]),
    show: () => { calls.push(['show']); visible = true; },
    focus: () => calls.push(['focus']),
    moveTop: () => calls.push(['moveTop']),
    _setVisible: (v) => { visible = v; },
  };
  return { win, calls };
}

describe('托盘浮窗 Esc 关窗不得复活', () => {
  test('静态守卫：渲染层取消在途测量 + 主进程隐藏期双闸', () => {
    for (const p of ['src/renderer/tray-menu.html', 'dist/renderer/tray-menu.html']) {
      const html = read(p);
      assert.match(html, /function cancelMeasureTimers\(\)/, p + ' 测量定时器撤销函数');
      assert.match(html, /cancelMeasureTimers\(\);[\s\S]{0,120}classList\.add\('pop-out'\)/, p + ' 关窗时撤销在途测量');
      // measure() 的 send 入口闸门：紧跟 closing 守卫才发 resize
      assert.match(html, /const send = function \(\) \{\s*\/\/ [^\n]*\s*if \(closing\) return;/, p + ' send 受 closing 闸门');
      const measured = html.match(/ipcRenderer\.on\('tray-menu:measured', function \(\) \{([\s\S]*?)\n  \}\);/);
      assert.ok(measured, p + ' measured handler');
      assert.match(measured[1], /if \(closing\) return;/, p + ' measured 受 closing 闸门');
    }
    for (const p of ['src/main/index.ts', 'dist/main/index.js']) {
      const src = read(p);
      assert.match(src, /_trayMenuShowSuppressed/, p + ' 显示抑制标志');
      assert.match(src, /this\._showTrayMenu\(\)/, p + ' 显式弹窗入口');
      // TS 产物把单行 if 拆成两行，守卫用 \s* 兼容源码与 dist
      assert.match(src, /if \(this\._trayMenuShowSuppressed\)\s*return;/, p + ' show-measured 闸门');
      assert.match(src, /if \(!this\._trayMenuShowSuppressed\)\s*win\.webContents\.send\('tray-menu:measured'/, p + ' hidden 态 measured 闸门');
    }
  });

  test('Esc 关窗后 400ms 补测不得回灌 resize，在途 measured 也不得回发 show', () => {
    const h = loadRenderer();
    h.api.render(payload());
    h.fireRaf(); // 首帧测量：隐藏态握手（resize → measured → show-measured）
    h.measured();
    const shown = h.sent.filter((c) => c[0] === 'tray-menu:show-measured').length;
    assert.strictEqual(shown, 1, '正常弹出仍走 show-measured');

    // 鼠标停在浮窗内切层：select() 启动新的 400ms 补测
    h.sent.length = 0;
    h.api.select('界面');
    assert.ok(h.pending() > 0, '切层后存在在途测量');

    // Esc 关窗：120ms 后发 close；补测 400ms 到期时不得再发 resize
    h.esc();
    assert.strictEqual(h.api.closing(), true);
    h.advance(130);
    assert.deepStrictEqual(h.sent.filter((c) => c[0] === 'tray-menu:close').length, 1, 'Esc 只发一次关窗');
    h.advance(400);
    assert.strictEqual(h.sent.some((c) => c[0] === 'tray-menu:resize'), false, '关窗后不得回灌 resize');

    // 即使主进程在途 measured 已抵达，也不得回发 show-measured
    h.sent.length = 0;
    h.measured();
    assert.strictEqual(h.sent.some((c) => c[0] === 'tray-menu:show-measured'), false, '陈旧 measured 不得复活浮窗');
  });

  test('主进程隐藏期拒绝 show-measured，解锁后正常显示', () => {
    const handler = makeShowMeasuredHandler();
    const { win, calls } = fakeWin(false);
    const app = { trayMenuWindow: win, _trayMenuShowSuppressed: true };

    handler.call(app);
    assert.strictEqual(calls.length, 0, '隐藏期抑制：不 show / 不 moveTop');

    app._trayMenuShowSuppressed = false; // 等价于下一次 _showTrayMenu() 解锁
    handler.call(app);
    assert.ok(calls.some((c) => c[0] === 'show'), '解锁后正常弹出');
    assert.ok(calls.some((c) => c[0] === 'moveTop'), '弹出后仍钉 z 序');

    calls.length = 0;
    win._setVisible(true);
    handler.call(app);
    assert.strictEqual(calls.length, 0, '已可见时不重复 show');
  });
});
