'use strict';
/** 契约：托盘菜单设计缺陷修复批次二（2026-12-02 小M）
 *
 * 背景：修复「点勾选框整窗关闭」后做设计缺陷巡检，子代理审计 + 主会话逐条核实，
 * 挑出三项修法唯一、不涉及产品决策的缺陷先行修复：
 *
 * 契约：
 * DS-A 二级下钻可逐级返回：返回键改用返回栈。此前 submenuReturnKey 只有单槽，
 *      自动打标签 → 自定义标签 再下钻时把一级返回点覆盖成 '__submenu__'，
 *      ← 返回落进只剩一个失灵返回行的空层。（tray-menu.html 真执行）
 * DS-D 「打开管理面板」先 forceShow 再发 IPC：同 _showAboutDialog 的 BUG1
 *      （2026-10-11），面板贴边收起/隐藏时只发 IPC 等于「点了没反应」。（index.ts 静态守卫）
 * DS-Q 「调试模式（更新窗口 DevTools）」登记进 system 分组：否则 start:dev 下
 *      落到兜底「更多」段，段条多出只含一项的一段。（两文件标签一致）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---- 最小 DOM 桩（与 settings-done-button.test.js 同构；直接读 src，不依赖 dist 是否同步）----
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
  };
}

function loadTrayScript() {
  // 直接取 src：夹具若读 dist，忘记 build 时跑的是旧副本（2026-12-02 实际踩过）
  const script = read('src/renderer/tray-menu.html').match(/<script>([\s\S]*?)<\/script>/)[1];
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
        send() {},
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    script + ';return {render, select, view};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), { matchMedia: () => ({ matches: false }) });
  return { api };
}

/** 当前 view 里的菜单行标签序列（不含返回行与 foot），用于断言「回到了哪一层」 */
function layerLabels(api) {
  return api.view.children
    .filter((c) => c._menuNode)
    .map((c) => c._menuNode.label);
}
const findRow = (api, label) => api.view.children.find((c) => c._menuNode && c._menuNode.label === label);
const clickBack = (api) => {
  const back = api.view.children.find((c) => c.className === 'item submenu-back');
  assert.ok(back, '下钻层应有「← 返回」行');
  back.dispatch('click', { stopPropagation() {} });
};

describe('DS-A 二级下钻可逐级返回（tray-menu.html 真执行）', () => {
  const payload = () => ({
    items: [
      { label: '显示/隐藏', action: 'act_toggle' },
      {
        // 未归组标签落「更多」层；节点用序列化后的形态（hasSubmenu + children）
        label: 'ZZ 一级组', hasSubmenu: true, children: [
          { label: 'ZZ 二级组', hasSubmenu: true, children: [
            { label: '二级开关', type: 'checkbox', checked: false, keepOpen: true, action: 'b1' },
          ] },
          { label: '一级开关', type: 'checkbox', checked: true, keepOpen: true, action: 'a1' },
        ],
      },
    ],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  });

  test('一级 → 二级 → 返回 → 再返回：逐级弹回，不落空层', () => {
    const { api } = loadTrayScript();
    api.render(payload());
    api.select('__rest__', true);
    assert.deepStrictEqual(layerLabels(api), ['ZZ 一级组'], '起点：「更多」层只有一级父项');

    findRow(api, 'ZZ 一级组').dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(layerLabels(api), ['ZZ 二级组', '一级开关'], '下钻一级：展示一级 children');

    findRow(api, 'ZZ 二级组').dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(layerLabels(api), ['二级开关'], '下钻二级：展示二级 children');

    clickBack(api);
    assert.deepStrictEqual(layerLabels(api), ['ZZ 二级组', '一级开关'],
      '二级返回须回到一级下钻层（此前落进空层）');

    clickBack(api);
    assert.deepStrictEqual(layerLabels(api), ['ZZ 一级组'], '一级返回须回到原段');
    assert.strictEqual(api.view.children.some((c) => c.className === 'item submenu-back'), false,
      '回到常规层后不再有返回行');
  });

  test('离开下钻层（切段）后返回栈清空，再次下钻仍从一级开始', () => {
    const { api } = loadTrayScript();
    api.render(payload());
    api.select('__rest__', true);
    findRow(api, 'ZZ 一级组').dispatch('click', { stopPropagation() {} });
    findRow(api, 'ZZ 二级组').dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(layerLabels(api), ['二级开关']);

    api.select('menu', true); // 用户直接点段条离开（不经返回键）
    api.select('__rest__', true);
    findRow(api, 'ZZ 一级组').dispatch('click', { stopPropagation() {} });
    assert.deepStrictEqual(layerLabels(api), ['ZZ 二级组', '一级开关'], '重新下钻应是一级内容');

    clickBack(api);
    assert.deepStrictEqual(layerLabels(api), ['ZZ 一级组'],
      '栈已清空：一级返回直接回原段，不会弹回陈旧的二级');
  });
});

describe('DS-D 「打开管理面板」先唤出主界面再发 IPC', () => {
  test('click 处理里 forceShow 先于 tag-rules-manager:open', () => {
    const main = read('src/main/index.ts');
    const i = main.indexOf("label: '打开管理面板'");
    assert.ok(i >= 0, '应有「打开管理面板」菜单项');
    const block = main.slice(i, i + 700);
    const show = block.indexOf('this.edgeDetector.forceShow()');
    const send = block.indexOf("send('tag-rules-manager:open')");
    assert.ok(show >= 0, '面板可能贴边收起/隐藏：须先 forceShow（同 _showAboutDialog 的 BUG1 修复）');
    assert.ok(send >= 0, '须保留打开管理面板的 IPC');
    assert.ok(show < send, 'forceShow 必须在发 IPC 之前');
  });
});

describe('DS-Q 更新窗口调试项归入 system 分组', () => {
  test('四个调试项标签两文件一致，且都在 system labels 里', () => {
    const main = read('src/main/index.ts');
    const html = read('src/renderer/tray-menu.html');
    const defined = Array.from(main.matchAll(/label:\s*'(调试模式（[^']+）)'/g), (m) => m[1]);
    assert.strictEqual(defined.length, 4, '主进程应定义四个调试项');
    const sysStart = html.indexOf("key: 'system'");
    assert.ok(sysStart >= 0, '渲染层应有 system 分组');
    const sysBlock = html.slice(sysStart, html.indexOf('] },', sysStart));
    for (const label of defined) {
      assert.ok(sysBlock.includes("'" + label + "'"),
        `「${label}」须登记进 system labels，否则 start:dev 下会多出单项「更多」段`);
    }
  });
});
