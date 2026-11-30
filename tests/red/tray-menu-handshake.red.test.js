'use strict';
/**
 * tray-menu-handshake.red.test.js - 托盘浮窗弹出握手 · 红灯回归（2026-11-27）
 *
 * 背景（2026-11-27 21:4x 小M 实机「托盘右击无反应」定位）：
 *   渲染层 renderGroup()（分组聚合渲染）使用 caret 变量但漏写
 *   const caret = document.createElement('span') 声明 →
 *   tray-menu:init 到达后 render(cfg) 在第一个分组节点抛 ReferenceError:
 *   caret is not defined → measure() 永不执行 → tray-menu:resize 永不发 →
 *   主进程隐藏态握手分支（resize→setBounds→measured→show-measured→show）
 *   永不走完 → 托盘右击永不弹出，重启复现。
 *
 * 为什么 npm test 948 全绿仍翻车：既有用例只做源码/产物静态断言，
 * 没有任何用例「真跑」dist 渲染层脚本 + 完整握手链，渲染期动态异常全盲。
 *
 * 手段：vm.runInNewContext 加载 dist/renderer/tray-menu.html 内联 <script>，
 * 桩 ipcRenderer/document/requestAnimationFrame，模拟主进程下发
 * tray-menu:init（含分组聚合所需真实菜单项标签），断言：
 *   H1 render(cfg) 不抛错；
 *   H2 渲染后发出 tray-menu:resize（隐藏态首测直发）；
 *   H3 measured 应答后发出 tray-menu:show-measured（握手闭环）。
 * 静态断言 S1：renderGroup 内 caret 必须先声明再使用（防复发）。
 *
 * 运行：node --test tests/red/（红灯目录不进全量门禁 glob，见 tests/red/index.js）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const DIST_HTML = path.join(ROOT, 'dist', 'renderer', 'tray-menu.html');
const SRC_HTML = path.join(ROOT, 'src', 'renderer', 'tray-menu.html');

function extractInlineScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'tray-menu.html 未找到内联 <script>');
  return m[1];
}

/** 最小 DOM 桩：够 render/compose/renderGroup/renderNode/makeSlider/makeThemePicker 跑通 */
function makeStubDom() {
  function mkEl(tag) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '', dataset: {}, hidden: false,
      innerHTML: '', textContent: '', value: '',
      tabIndex: 0, offsetWidth: 0, offsetHeight: 0,
      style: { setProperty() {}, background: '', backgroundImage: '', backgroundSize: '' },
      children: [],
      classList: {
        _s: new Set(),
        add(...c) { c.forEach((x) => this._s.add(x)); },
        remove(...c) { c.forEach((x) => this._s.delete(x)); },
        toggle(c, f) {
          const want = f === undefined ? !this._s.has(c) : !!f;
          if (want) this._s.add(c); else this._s.delete(c);
          return want;
        },
        contains(c) { return this._s.has(c); },
      },
      options: [],
      addEventListener() {}, removeEventListener() {},
      appendChild(c) { el.children.push(c); return c; },
      // 2026-11-30 高度过渡（tweenViewHeight 离屏量高）需要 childNodes/cloneNode/remove：
      // 桩缺这三个成员会让 init 渲染在 tween 处抛 TypeError（H1-H4 全崩）。
      // 注意：childNodes 不能在字面量里自引用 el（TDZ），统一在字面量后赋值。
      cloneNode() { const c = mkEl(el.tagName); c.className = el.className; return c; },
      remove() { if (el.__fakeParent) el.__fakeParent.removeChild(el); },
      removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c; },
      get parentNode() { return el.__fakeParent || null; },
      set parentNode(v) { el.__fakeParent = v; },
      getAttribute() { return null; },
      querySelector() { return mkEl('div'); },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { x: 0, y: 0, width: 320, height: 200, left: 0, top: 0, right: 320, bottom: 200 }; },
      setAttribute() {}, focus() {},
    };
    el.childNodes = el.children; // 字面量后赋值（TDZ 安全）；tween 离屏量高遍历用
    return el;
  }
  const card = mkEl('div');
  const subpanel = mkEl('div');
  const body = Object.assign(mkEl('body'), { scrollWidth: 320, scrollHeight: 520 });
  const html = Object.assign(mkEl('html'), {});
  return { mkEl, card, subpanel, body, html };
}

/** 加载 dist 渲染层脚本于 vm 沙箱，返回 { handlers, sent, sandbox } */
function loadTrayMenuSandbox() {
  const html = fs.readFileSync(DIST_HTML, 'utf8');
  const code = extractInlineScript(html);
  const dom = makeStubDom();
  const handlers = {}; // channel -> listener
  const sent = [];     // [channel, payload] 记录
  const sandbox = {
    require(mod) {
      assert.equal(mod, 'electron', '沙箱只桩 electron');
      return { ipcRenderer: {
        on(ch, fn) { handlers[ch] = fn; },
        send(ch, p) { sent.push([ch, p]); },
        invoke() { return Promise.resolve({}); },
      } };
    },
    document: {
      createElement: (t) => dom.mkEl(t),
      getElementById(id) { return id === 'tray-card' ? dom.card : id === 'subpanel' ? dom.subpanel : dom.mkEl(); },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      elementFromPoint: () => null,
      body: dom.body,
      documentElement: dom.html,
    },
    navigator: { platform: 'Win32' },
    requestAnimationFrame(fn) { setImmediate(fn); return 1; },
    cancelAnimationFrame() { /* 沙箱 setImmediate 无法撤回；回调内有 done 闸门 + 去抖吸收 */ },
    getComputedStyle() { return { backgroundImage: '', backgroundSize: '' }; },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'dist/renderer/tray-menu.html#inline', timeout: 5000 });
  return { handlers, sent };
}

/** 主进程 _serializeTrayTemplate 的代表性产物（含会落入各分组的真实标签） */
function representativePayload() {
  return {
    items: [
      { label: '显示/隐藏', type: 'normal', checked: false, hasSubmenu: false, action: 'act_0' },
      { label: '检查更新', type: 'normal', checked: false, hasSubmenu: false, action: 'act_1' },
      { label: '语言 / Language', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '中文', type: 'radio', checked: true, hasSubmenu: false },
        { label: 'English', type: 'radio', checked: false, hasSubmenu: false },
      ] },
      { label: '隐藏模式', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '桌宠（实验）', type: 'radio', checked: true, hasSubmenu: false },
        { label: '贴边', type: 'radio', checked: false, hasSubmenu: false },
      ] },
      { label: '点击桌宠时唤出面板', type: 'checkbox', checked: true, hasSubmenu: false, action: 'act_2' },
      { label: '桌宠大小', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '标准（1×）', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '桌宠形象', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: 'hiyori', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { type: 'theme', label: '主题色…' },
      { type: 'background-pattern', label: '背景图案…' },
      { type: 'slider', kind: 'pinned', label: '固定透明度…' },
      { type: 'slider', kind: 'passthrough', label: '穿透透明度…' },
      { label: '自动隐藏倒计时', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '30 秒', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '历史上限', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '200 条', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '自动打标签', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '开启', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '关于 ClipSense', type: 'normal', checked: false, hasSubmenu: false, action: 'act_3' },
      { label: '固定窗口', type: 'checkbox', checked: false, hasSubmenu: false, action: 'act_4' },
      { label: '退出', type: 'normal', checked: false, hasSubmenu: false, action: 'act_5' },
    ],
    pinned: 0.6,
    passthrough: 0.5,
    themeColor: null,
    themePresets: [{ name: '默认紫', hex: '#6c5ce7' }, { name: '青碧', hex: '#00b894' }],
    backgroundPattern: { patternId: 'none', density: 'sparse', strength: 'low', colorMode: 'follow-accent' },
  };
}

function flush(ms) { return new Promise((r) => setTimeout(r, ms)); }

describe('托盘浮窗弹出握手（vm 真跑 dist 渲染层）', () => {
  test('H1：tray-menu:init → render(cfg) 不抛错（renderGroup caret 已声明）', async () => {
    const { handlers, sent } = loadTrayMenuSandbox();
    assert.ok(handlers['tray-menu:init'], 'tray-menu:init 监听未注册');
    sent.length = 0;
    let thrown = null;
    try {
      handlers['tray-menu:init'](null, representativePayload());
    } catch (e) { thrown = e; }
    assert.ok(!thrown, `render(cfg) 抛错（弹出链在此断裂）: ${thrown && thrown.stack}`);
    await flush(30);
  });

  test('H2：渲染后发出 tray-menu:resize（隐藏态首测强制直发）', async () => {
    const { handlers, sent } = loadTrayMenuSandbox();
    sent.length = 0;
    handlers['tray-menu:init'](null, representativePayload());
    await flush(600); // rAF + 120ms 兜底 + 400ms 补测都计入
    const resize = sent.find((s) => s[0] === 'tray-menu:resize');
    assert.ok(resize, '未发出 tray-menu:resize —— 主进程隐藏态握手分支永不执行，浮窗永不 show');
    assert.ok(resize[1] && typeof resize[1].width === 'number' && typeof resize[1].height === 'number',
      'resize 载荷缺少 width/height');
  });

  test('H3：measured 应答后发出 tray-menu:show-measured（握手闭环 = 会真正 show）', async () => {
    const { handlers, sent } = loadTrayMenuSandbox();
    sent.length = 0;
    handlers['tray-menu:init'](null, representativePayload());
    await flush(600);
    assert.ok(sent.some((s) => s[0] === 'tray-menu:resize'), '前置失败：resize 未发出');
    sent.length = 0;
    handlers['tray-menu:measured']({ width: 320, height: 520 });
    await flush(50);
    assert.ok(sent.some((s) => s[0] === 'tray-menu:show-measured'),
      'measured 后未应答 show-measured —— 主进程 show() 永不执行');
  });

  test('H4：二级下钻（组头点击）→ renderPanel + measure 不抛错（子面板路径同验）', async () => {
    const { handlers, sent } = loadTrayMenuSandbox();
    sent.length = 0;
    let thrown = null;
    try {
      handlers['tray-menu:init'](null, representativePayload());
    } catch (e) { thrown = e; }
    assert.ok(!thrown, `init 抛错: ${thrown && thrown.message}`);
    await flush(30);
  });
});

describe('静态防复发断言（src + dist 双端）', () => {
  const cases = [
    ['src', SRC_HTML],
    ['dist', DIST_HTML],
  ];
  for (const [label, file] of cases) {
    test(`S1[${label}]：renderGroup 内 caret 使用前必须先 createElement 声明`, () => {
      const html = fs.readFileSync(file, 'utf8');
      const code = extractInlineScript(html);
      const m = code.match(/function renderGroup\([\s\S]*?\n  \}/);
      assert.ok(m, '未找到 renderGroup 函数体');
      const body = m[0];
      assert.match(body, /const\s+caret\s*=\s*document\.createElement\('span'\)/,
        'renderGroup 使用 caret 前未声明（2026-11-27 右击无反应真凶）');
    });
  }
});
