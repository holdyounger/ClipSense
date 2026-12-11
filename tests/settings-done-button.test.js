/**
 * settings-done-button.test.js - 关窗行为一致性（2026-11-30；2026-12-02 改版）
 *
 * 产品规则（方案 C → 2026-12-02 小M 修订）：
 *   命令项（语言/自动隐藏/显示隐藏/退出等）→ 点完即关，行为不变；
 *   设置类（主题色/背景图案/透明度滑块/定时换色）与 keepOpen 勾选项（checkbox/radio）→
 *   保持浮窗打开以便连续调整，改动即时写回主进程；层底只留一行安静提示
 *   「Esc 关闭 · 改动自动保存」（纯命令层为「Esc 关闭」）。
 *   原「完成」按钮已移除（不符合菜单设计规范）：文件名保留，契约改为「无完成按钮 +
 *   requestClose 是唯一关窗出口（Esc / 失焦 / 再点托盘最终都走它）」。
 *
 * 覆盖：① 静态守卫；②③ 真实脚本执行，设置层/命令层 foot 文案；④⑦ keepOpen 勾选层端到端
 *       （点勾选框不关窗，requestClose 才发 close）；⑤ requestClose 发 close 且不发 resize。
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
        // 记录全部实参：checkbox/radio 点击会带第 3 个参数 checked（2026-12-02）
        send(ch, ...args) { sent.push([ch, ...args]); },
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    script + ';return {render, select, view, nodesHaveSettings, footEl, requestClose};'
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

describe('关窗行为一致性：设置层无「完成」按钮，foot 只留 Esc 提示', () => {
  test('① 静态守卫：源码不再有「完成」按钮；foot 按设置判定分支文案', () => {
    const src = read('src/renderer/tray-menu.html');
    assert.ok(!/makeDoneButton/.test(src), '「完成」按钮工厂 makeDoneButton 应删除（不符合菜单设计规范）');
    assert.ok(!/done-btn|done-bar/.test(src), '「完成」按钮样式 .done-btn / .done-bar 应删除');
    assert.match(src, /function nodesHaveSettings\(nodes\)/, '应有设置类节点判定');
    assert.match(src, /function footEl\(hasSettings\)/, 'foot 按是否设置层分支文案，不再接收 showDone');
    assert.match(src, /footEl\(nodesHaveSettings\(children\)\)/, '分组层应传设置判定');
    assert.match(src, /'Esc 关闭 · 改动自动保存'/, '设置层提示文案');
  });

  test('② 设置层（window）foot 无「完成」按钮，文字含 Esc 关闭 + 自动保存', () => {
    const { api } = loadTrayScript();
    api.render(payload());

    api.select('window', true);
    const settingsFoot = findFoot(api);
    assert.ok(settingsFoot, '含主题色/图案/滑块的界面层应有 foot');
    assert.strictEqual(findDoneBtn(settingsFoot), null, '设置层不应再有「完成」按钮');
    assert.strictEqual(settingsFoot.children.length, 0, 'foot 只有一行文字，不含任何控件');
    assert.match(settingsFoot.textContent, /Esc 关闭/, '保留 Esc 提示');
    assert.match(settingsFoot.textContent, /自动保存/, '设置层提示改动自动保存');
    assert.strictEqual(settingsFoot.textContent, 'Esc 关闭 · 改动自动保存');
  });

  test('③ 纯命令层（menu）foot 文字为「Esc 关闭」，不提自动保存', () => {
    const { api } = loadTrayScript();
    api.render(payload());
    api.select('menu', true);
    const menuFoot = findFoot(api);
    assert.ok(menuFoot, '菜单层应有 foot');
    assert.strictEqual(findDoneBtn(menuFoot), null, '纯命令层不应有「完成」按钮');
    assert.strictEqual(menuFoot.textContent, 'Esc 关闭', '纯命令层只有 Esc 提示');
    assert.ok(!/自动保存/.test(menuFoot.textContent), '纯命令层不提自动保存');
  });

  // 2026-12-02：checkbox/radio 改为 keepOpen（勾选不关窗）后，纯勾选层同属设置层：
  // 点勾选框只回传 action、不发 close；「完成」按钮已移除，关窗出口统一为 requestClose
  //（Esc / 失焦 / 再点托盘最终都走它）。这是「自动打标签点一个勾选框就整窗关闭」缺陷在
  // DOM 层面的端到端守卫。
  test('④⑦ 纯勾选子层：foot 同设置层（无完成按钮）；勾选不关窗，requestClose 才发 close', () => {
    const { api, sent } = loadTrayScript();
    const p = payload();
    // 未归组的标签落「更多」层；父项用序列化后的形态（hasSubmenu + children）
    p.items.push({
      label: '测试勾选组', hasSubmenu: true, children: [
        { label: '测试开关 A', type: 'checkbox', checked: false, keepOpen: true, action: 'a1' },
        { label: '测试开关 B', type: 'checkbox', checked: true, keepOpen: true, action: 'a2' },
      ],
    });
    api.render(p);
    api.select('__rest__', true);
    const parentRow = api.view.children.find((c) => c._menuNode && c._menuNode.label === '测试勾选组');
    assert.ok(parentRow, '「更多」层应渲染出带子菜单的父项');
    parentRow.dispatch('click', { stopPropagation() {} });

    const foot = findFoot(api);
    assert.ok(foot, '纯勾选层应有 foot');
    assert.strictEqual(findDoneBtn(foot), null, '纯勾选层不应再有「完成」按钮');
    assert.strictEqual(foot.textContent, 'Esc 关闭 · 改动自动保存', 'keepOpen 层 foot 同设置层');

    const rowA = api.view.children.find((c) => c._menuNode && c._menuNode.label === '测试开关 A');
    assert.ok(rowA, '子层应渲染出勾选行');
    const before = sent.length;
    rowA.dispatch('click', { stopPropagation() {} });
    const acts = sent.slice(before).filter((c) => c[0] === 'tray-menu:action');
    assert.strictEqual(acts.length, 1, '点击一次回传一次 action');
    assert.strictEqual(acts[0][1], 'a1');
    assert.strictEqual(acts[0][2], true, '未勾选 → 点击回传 checked=true');
    assert.strictEqual(rowA._menuNode.checked, true, '本地选中态即时更新');

    // requestClose 用 120ms 定时器发 close；等一拍确认勾选路径没有发关窗
    return new Promise((resolve) => setTimeout(resolve, 160)).then(() => {
      assert.ok(!sent.slice(before).some((c) => c[0] === 'tray-menu:close'),
        '勾选框点击不得关窗（本缺陷主诉）');
      const b2 = sent.length;
      assert.strictEqual(typeof api.requestClose, 'function', '夹具应暴露 requestClose');
      api.requestClose();
      return new Promise((r) => setTimeout(r, 160)).then(() => {
        assert.ok(sent.slice(b2).some((c) => c[0] === 'tray-menu:close'), 'requestClose 应发关窗 IPC');
      });
    });
  });

  test('⑤ requestClose 发 tray-menu:close，不触发任何 measure/resize', () => {
    const { api, sent } = loadTrayScript();
    api.render(payload());
    api.select('window', true);
    assert.strictEqual(typeof api.requestClose, 'function', '夹具返回值应暴露 requestClose');

    const before = sent.length;
    api.requestClose();
    // requestClose 用 120ms 定时器发 close；测试桩的 setTimeout 为真实定时器，等待一拍
    return new Promise((resolve) => setTimeout(resolve, 160)).then(() => {
      assert.strictEqual(sent.slice(before).filter((c) => c[0] === 'tray-menu:close').length, 1,
        'requestClose 应发且只发一次关窗 IPC');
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
