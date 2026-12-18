/**
 * clear-history-confirm.test.js - 清空历史二次确认（2026-11-30）
 *
 * 覆盖两层：
 *   ① 主进程序列化给「清空历史」下发 confirm 配置，并登记 confirmed 令牌白名单；
 *      _dispatchTrayAction 无令牌时拒绝执行（静态守卫）。
 *   ② 托盘浮窗真实执行：首次点击只展开就地确认条，不回传 action；
 *      取消恢复原行；再点「确认清空」才带 confirmed=true 回传一次。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

// ---------------- ① 主进程接线 ----------------

describe('清空历史二次确认 · 主进程接线', () => {
  test('序列化下发 confirm 配置，并用 confirmed 令牌兜底拦截', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /_trayConfirmActions:\s*Set<string>/, '应有破坏性动作白名单');
    assert.match(src, /if \(it\.label === '清空历史'\)/, '应在序列化时识别清空历史');
    const block = src.slice(src.indexOf("if (it.label === '清空历史')"));
    assert.match(block.slice(0, 500), /node\.confirm = \{/, '应下发确认配置');
    assert.match(block.slice(0, 500), /撤销/, '文案应说明 60 秒可撤销、超时不可恢复');
    assert.match(src, /it\.label === '退出'/, '退出也应纳入破坏性动作确认');
    assert.match(src, /this\._trayConfirmActions\.has\(id\) && confirmed !== true/,
      '主进程必须拒绝没带令牌的动作');
    assert.match(src, /ipcMain\.on\('tray-menu:action'[\s\S]{0,300}confirmed\?: unknown/,
      'IPC 监听需要透传第三参');
  });

  test('编译产物包含令牌守卫', () => {
    const dist = read('dist/main/index.js');
    assert.match(dist, /_trayConfirmActions/, 'dist 应包含白名单');
    assert.match(dist, /confirmed !== true/, 'dist 应包含令牌校验');
    assert.match(dist, /退出 ClipSense/, 'dist 应含退出确认文案');
  });

  test('退出确认文案随撤销窗口动态告警', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /this\.monitor\.canUndoClear\(\)/, '文案应读取撤销窗口状态');
    assert.match(src, /永久删除 60 秒撤销窗口内待恢复的历史/, '撤销窗口内应明确告警');
  });
});

// ---------------- ② 托盘浮窗真实执行 ----------------

function mkEl(tag) {
  const listeners = {};
  const children = [];
  const queried = {};
  let html = '';
  return {
    tagName: tag || 'div', dataset: {}, value: '', title: '', textContent: '', options: [],
    checked: false, disabled: false, type: '',
    style: { display: '', background: '', setProperty() {} },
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
    remove() {}, focus() {}, scrollTo() {},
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
  // 2026-12-11：退出入口改为段条键，harness 需暴露稳定的 #seg / #view 供断言
  const segEl = mkEl('div');
  const viewEl = mkEl('div');
  const byId = { seg: segEl, view: viewEl };
  const doc = {
    documentElement: mkEl('html'),
    body: mkEl('body'),
    getElementById: (id) => byId[id] || mkEl('div'),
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
        send(ch, ...args) { sent.push([ch, ...args]); },
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    script + ';return {render, select, view, seg};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), { matchMedia: () => ({ matches: false }) });
  return { api, sent, listeners, docQueries };
}

function findClearRow(api) {
  return api.view.children.find((c) => c._menuNode && c._menuNode.label === '清空历史');
}

// 与主进程 _serializeTrayTemplate() 下发的节点保持一致
function clearHistoryNode() {
  return {
    label: '清空历史', action: 'act_clear',
    confirm: {
      title: '清空全部历史？',
      message: '当前所有剪贴板记录都会被删除，此操作不可撤销。',
      okText: '确认清空', cancelText: '取消',
    },
  };
}

describe('清空历史二次确认 · 托盘浮窗', () => {
  test('首次点击只展开确认条，取消恢复原行且零 action', () => {
    const { api, sent } = loadTrayScript();
    api.render({ items: [clearHistoryNode()] });
    api.select('menu', true);
    const row = findClearRow(api);
    assert.ok(row, '2026-12-01 菜单与系统合并后，清空历史归入菜单层渲染');

    row.dispatch('click');
    assert.strictEqual(sent.filter((c) => c[0] === 'tray-menu:action').length, 0,
      '首次点击绝不能清空历史');
    assert.ok(row.classList.contains('confirming'), '应就地展开确认条');
    assert.strictEqual(row.children.length, 1, '确认态替换行内容');

    const box = row.children[0];
    assert.strictEqual(box.children[0].textContent, '清空全部历史？');
    assert.match(box.children[1].textContent, /不可撤销/);
    const actions = box.children[2];
    assert.deepStrictEqual(actions.children.map((b) => b.textContent), ['取消', '确认清空']);

    actions.children[0].dispatch('click');
    assert.ok(!row.classList.contains('confirming'), '取消应收起确认条');
    assert.ok(row.children.some((c) => c.textContent === '清空历史'), '取消应恢复原标签');
    assert.strictEqual(sent.filter((c) => c[0] === 'tray-menu:action').length, 0,
      '取消后仍不应回传 action');
  });

  test('确认按钮才回传一次带令牌的 action；连点不会重复提交', () => {
    const { api, sent } = loadTrayScript();
    api.render({ items: [clearHistoryNode()] });
    api.select('menu', true);
    const row = findClearRow(api);

    row.dispatch('click');
    const ok = row.children[0].children[2].children[1];
    ok.dispatch('click');
    ok.dispatch('click'); // 连点第二次：_confirming 已置 done，必须无新 action
    const actions = sent.filter((c) => c[0] === 'tray-menu:action');
    assert.strictEqual(actions.length, 1, '确认只提交一次');
    assert.deepStrictEqual(actions[0], ['tray-menu:action', 'act_clear', undefined, true],
      '必须带 confirmed=true，主进程才放行');
    assert.ok(sent.some((c) => c[0] === 'tray-menu:close') === false,
      'close 走 120ms 延时，确认瞬间不应直接发（避免抢在 action 前关窗）');
  });

  test('普通菜单项不受影响：单击直接回传，无确认令牌', () => {
    const { api, sent } = loadTrayScript();
    api.render({ items: [{ label: '显示/隐藏', action: 'act_toggle' }] });
    api.select('menu', true);
    const row = api.view.children.find((c) => c._menuNode && c._menuNode.label === '显示/隐藏');
    assert.ok(row);
    row.dispatch('click');
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'),
      ['tray-menu:action', 'act_toggle', undefined]);
  });

  test('退出：段条退出键首次点击只出确认条，确认才带令牌回传', () => {
    const { api, sent } = loadTrayScript();
    api.render({ items: [{
      label: '退出', action: 'act_quit',
      confirm: { title: '退出 ClipSense？', message: '退出会永久删除待恢复历史。', okText: '确认退出', cancelText: '取消' },
    }] });
    api.select('menu', true);
    // 2026-12-11：退出唯一入口是段条键，点击后临时造确认行挂在 view
    const exitKey = api.seg.children.find((c) => c.className === 'tm-exit');
    assert.ok(exitKey, '段条应渲染唯一退出键');
    exitKey.dispatch('click');
    assert.strictEqual(sent.filter((c) => c[0] === 'tray-menu:action').length, 0,
      '首次点击不得直接退出');
    const row = api.view.children.find((c) => c._menuNode && c._menuNode.action === 'act_quit');
    assert.ok(row, '应临时造一行承载确认条');
    const box = row.children[0];
    assert.strictEqual(box.className, 'confirm-box', '应就地展开确认条');
    box.children[2].children[1].dispatch('click'); // 确认按钮
    assert.deepStrictEqual(sent.find((c) => c[0] === 'tray-menu:action'),
      ['tray-menu:action', 'act_quit', undefined, true], '确认退出须带令牌');
  });
});
