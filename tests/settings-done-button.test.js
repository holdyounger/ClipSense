/**
 * settings-done-button.test.js - 关窗行为一致性（2026-11-30）
 *
 * 产品规则（方案 C）：
 *   命令项（语言/自动隐藏/显示隐藏/退出等）→ 点完即关，行为不变；
 *   设置类（主题色/背景图案/透明度滑块/定时换色）→ 保持浮窗打开以便连续调整，
 *   层底部显示统一「完成」按钮，点击才关窗。
 *
 * 覆盖：① 静态守卫；② 真实脚本执行，设置层/命令层 foot 分支；③ 完成按钮点击发 close。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

function mkEl(tag) {
  const listeners = {};
  const children = [];
  const queried = {};
  let html = '';
  return {
    tagName: tag || 'div', dataset: {}, value: '', title: '', textContent: '', options: [],
    type: '', checked: false, style: { display: '', background: '', setProperty() {} },
    classList: (function () {
      const classes = new Set();
      return {
        add(c) { classes.add(c); }, remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : !!force;
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
      };
    }()),
    set innerHTML(v) { html = v; children.length = 0; }, get innerHTML() { return html; },
    children, appendChild(c) { children.push(c); return c; },
    insertBefore(c) { children.unshift(c); return c; },
    get childNodes() { return children; },
    cloneNode() { return mkEl(tag); },
    remove() {},
    scrollTo() {},
    getBoundingClientRect() { return { height: 100, width: 300, top: 0, left: 0 }; },
    querySelector(sel) { if (!queried[sel]) queried[sel] = mkEl('div'); return queried[sel]; },
    querySelectorAll() { return []; },
    setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k] ?? null; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, evt) { for (const fn of (listeners[t] || [])) fn(evt || { stopPropagation() {} }); },
    _listeners: listeners,
  };
}

function loadTrayScript() {
  const script = read('dist/renderer/tray-menu.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const listeners = {};
  const docQueries = {};
  const doc = {
    documentElement: mkEl('html'),
    body: mkEl('body'),
    getElementById: () => mkEl('div'),
    createElement: (tag) => mkEl(tag),
    addEventListener() {},
    querySelector: (sel) => {
      if (!docQueries[sel]) docQueries[sel] = mkEl('div');
      return docQueries[sel];
    },
  };
  const fakeRequire = (n) => n === 'electron'
    ? {
      ipcRenderer: {
        on(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
        send(ch, data) { sent.push([ch, data]); },
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    script + ';return {render, select, view, makeDoneButton, nodesHaveSettings};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), { matchMedia: () => ({ matches: false }) });
  return { api, sent, listeners };
}

function payload() {
  return {
    items: [
      { label: '显示/隐藏', action: 'act_toggle' },
      { label: '主题色…', type: 'theme' },
      { label: '背景图案…', type: 'background-pattern' },
      { label: '固定透明度…', type: 'slider', kind: 'pinned' },
      { label: '退出', type: 'normal', action: 'act_exit' },
    ],
    groups: [{
      key: 'window', label: '窗口与界面',
      children: [
        { label: '主题色…', type: 'theme' },
        { label: '背景图案…', type: 'background-pattern' },
        { label: '固定透明度…', type: 'slider', kind: 'pinned' },
      ],
    }],
    front: [{ label: '显示/隐藏', action: 'act_toggle' }],
    rest: [],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  };
}

function findFoot(api) {
  const last = api.view.children[api.view.children.length - 1];
  return last && last.className === 'foot' ? last : null;
}

function findDoneBtn(foot) {
  if (!foot) return null;
  for (const c of foot.children) {
    if (c.className === 'done-bar') return c.children.find((x) => x.className === 'done-btn') || null;
  }
  return null;
}

describe('关窗行为一致性：设置层「完成」出口', () => {
  test('静态守卫：done-bar / nodesHaveSettings / footEl(showDone) 接线', () => {
    const src = read('src/renderer/tray-menu.html');
    assert.match(src, /\.done-btn\s*\{/, '应有完成按钮样式');
    assert.match(src, /function makeDoneButton\(\)/, '应有完成按钮工厂');
    assert.match(src, /function nodesHaveSettings\(nodes\)/, '应有设置类节点判定');
    assert.match(src, /function footEl\(showDone\)/, 'foot 应按 showDone 分支');
    assert.match(src, /footEl\(nodesHaveSettings\(children\)\)/, '分组层应传设置判定');
    assert.match(src, /btn\.addEventListener\('click'[\s\S]{0,200}requestClose\(\)/, '完成按钮点击应关窗');
  });

  test('设置层（window）底部出现「完成」按钮，命令层（menu）只有 Esc 提示', () => {
    const { api } = loadTrayScript();
    api.render(payload());

    api.select('window', true);
    const settingsFoot = findFoot(api);
    const doneBtn = findDoneBtn(settingsFoot);
    assert.ok(doneBtn, '含主题色/图案/滑块的界面层应出现「完成」按钮');
    assert.strictEqual(doneBtn.textContent, '完成');

    api.select('menu', true);
    const menuFoot = findFoot(api);
    assert.ok(menuFoot, '菜单层应有 foot');
    assert.strictEqual(findDoneBtn(menuFoot), null, '纯命令层不应有「完成」按钮');
    assert.match(menuFoot.textContent, /Esc 关闭/, '命令层保留 Esc 提示');
  });

  test('点击「完成」发 tray-menu:close，不触发任何 measure/resize', () => {
    const { api, sent } = loadTrayScript();
    api.render(payload());
    api.select('window', true);
    const doneBtn = findDoneBtn(findFoot(api));
    assert.ok(doneBtn);

    const before = sent.length;
    doneBtn.dispatch('click', { stopPropagation() {} });
    // requestClose 用 120ms 定时器发 close；测试桩的 setTimeout 为真实定时器，等待一拍
    return new Promise((resolve) => setTimeout(resolve, 160)).then(() => {
      assert.ok(sent.slice(before).some((c) => c[0] === 'tray-menu:close'),
        '完成按钮应通过 requestClose 发关窗 IPC');
      assert.ok(!sent.slice(before).some((c) => c[0] === 'tray-menu:resize'),
        '关窗路径不得触发可见态 resize（防闪策略）');
    });
  });

  test('命令项点击仍自动关窗（行为不变）', () => {
    const src = read('src/renderer/tray-menu.html');
    // 2026-12-01 三调试项拆分：普通项仍点完即关，仅 keepOpen 标记项（调试开关）例外
    assert.match(src, /if\s*\(!node\.keepOpen\)\s*requestClose\(\);/,
      '普通命令项无 keepOpen 标记，点击后仍立即关窗');
  });
});
