/**
 * theme-auto.test.js - 主题色定时自动切换（2026-11-30）
 *
 * 覆盖四层：
 *   ① 纯函数（dist/main/theme-auto.js）：配置净化、内置方案取色、随机柔和色、游标；
 *   ② 调度器：启停幂等、tick 回调、nextAt、立即切换；
 *   ③ 托盘浮窗真实执行：开关/间隔/模式/色表编辑均回传 theme:auto:set，
 *      主进程广播 theme:auto:changed 能同步 UI；
 *   ④ wiring 静态守卫：主进程 IPC + 持久化 + 手动改色停表 + 退出清理。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const auto = require(path.join(ROOT, 'dist', 'main', 'theme-auto.js'));
const theme = require(path.join(ROOT, 'dist', 'main', 'theme.js'));

// ---------------- ① 纯函数 ----------------

describe('定时换色纯函数（main/theme-auto.ts）', () => {
  test('内置方案齐全、色号合法且每套 >=3 色', () => {
    assert.ok(auto.AUTO_SCHEMES.length >= 3);
    for (const s of auto.AUTO_SCHEMES) {
      assert.ok(s.id && s.name, '方案需有 id/name');
      assert.ok(s.colors.length >= 3, s.id + ' 至少 3 色');
      for (const hex of s.colors) assert.strictEqual(theme.normalizeHex(hex), hex, s.id + ' 脏色号 ' + hex);
    }
    assert.strictEqual(new Set(auto.AUTO_SCHEMES.map((s) => s.id)).size, auto.AUTO_SCHEMES.length);
  });

  test('间隔档位包含默认 60 秒且都在合法区间', () => {
    const vals = auto.INTERVAL_PRESETS.map((i) => i.seconds);
    assert.ok(vals.includes(60));
    for (const v of vals) assert.ok(v >= auto.MIN_INTERVAL_SEC && v <= auto.MAX_INTERVAL_SEC);
  });

  test('normalizeAutoConfig：空/脏输入回落默认，异常色号丢弃', () => {
    for (const bad of [null, undefined, 'x', 42, []]) {
      assert.deepStrictEqual(auto.normalizeAutoConfig(bad), auto.DEFAULT_AUTO_CONFIG);
    }
    const cfg = auto.normalizeAutoConfig({
      enabled: 1, mode: 'evil', intervalSec: -5, source: 'custom',
      schemeId: 'not-exist', colors: ['#fff', 'red', '#123456', null, '#abcdef', '#000000'],
      cursor: -3,
    });
    assert.strictEqual(cfg.enabled, false, '只有 true 才开启');
    assert.strictEqual(cfg.mode, 'list');
    assert.strictEqual(cfg.intervalSec, auto.MIN_INTERVAL_SEC);
    assert.strictEqual(cfg.source, 'custom');
    assert.strictEqual(cfg.schemeId, auto.DEFAULT_AUTO_CONFIG.schemeId);
    assert.deepStrictEqual(cfg.colors, ['#ffffff', '#123456', '#abcdef', '#000000']);
    assert.strictEqual(cfg.cursor, 0);
  });

  test('normalizeAutoConfig：间隔上钳制 + 自定义色表最多 24 色', () => {
    assert.strictEqual(auto.normalizeAutoConfig({ intervalSec: 999999 }).intervalSec, auto.MAX_INTERVAL_SEC);
    assert.strictEqual(auto.normalizeAutoConfig({ intervalSec: 3.7 }).intervalSec, 10);
    const colors = Array.from({ length: 40 }, (_, i) => '#' + i.toString(16).padStart(6, '0'));
    assert.strictEqual(auto.normalizeAutoConfig({ colors }).colors.length, auto.MAX_CUSTOM_COLORS);
  });

  test('resolveAutoColors：内置按 id 取，自定义为空回落内置', () => {
    const builtin = auto.normalizeAutoConfig({ schemeId: 'warm' });
    assert.deepStrictEqual(auto.resolveAutoColors(builtin), auto.AUTO_SCHEMES.find((s) => s.id === 'warm').colors);
    const custom = auto.normalizeAutoConfig({ source: 'custom', colors: ['#111111', '#222222'] });
    assert.deepStrictEqual(auto.resolveAutoColors(custom), ['#111111', '#222222']);
    const empty = auto.normalizeAutoConfig({ source: 'custom', colors: [] });
    assert.deepStrictEqual(auto.resolveAutoColors(empty), auto.AUTO_SCHEMES[0].colors);
  });

  test('hslToHex 与随机色：输出合法且落在可读明度区间', () => {
    assert.strictEqual(auto.hslToHex(0, 100, 50), '#ff0000');
    assert.strictEqual(auto.hslToHex(120, 100, 50), '#00ff00');
    assert.strictEqual(auto.hslToHex(240, 100, 50), '#0000ff');
    // 固定 rng 序列 → 可复现
    let i = 0;
    const rng = () => [0, 0.25, 0.5, 0.75][i++ % 4];
    const c = auto.randomPleasantColor(null, rng);
    assert.strictEqual(theme.normalizeHex(c), c);
    const [r, g, b] = theme.rgbOf(c).map((v) => v / 255);
    const lightness = (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
    assert.ok(lightness >= 0.45 && lightness <= 0.75, '明度应在可读区间: ' + c);
  });

  test('pickNextColor：色表顺序轮换并回绕，随机模式游标归零', () => {
    const cfg = auto.normalizeAutoConfig({
      source: 'custom', colors: ['#111111', '#222222', '#333333'], cursor: 2,
    });
    assert.deepStrictEqual(auto.pickNextColor(cfg), { color: '#333333', cursor: 0 });
    const rnd = auto.pickNextColor(cfg, null, () => 0);
    assert.strictEqual(rnd.cursor, 0);
    assert.strictEqual(theme.normalizeHex(rnd.color), rnd.color, '随机色必须是规范色号');
    assert.strictEqual(cfg.cursor, 2, '不得修改入参');
  });
});

// ---------------- ② 调度器 ----------------

describe('ThemeAutoScheduler', () => {
  test('未启用不启动、不 tick；configure 启停幂等', () => {
    const colors = [];
    const s = new auto.ThemeAutoScheduler((c) => colors.push(c));
    s.configure(auto.normalizeAutoConfig({ enabled: false }));
    assert.strictEqual(s.isRunning, false);
    assert.strictEqual(s.tick(), null);
    assert.strictEqual(s.nextAt(), null);
    s.configure(auto.normalizeAutoConfig({ enabled: true, intervalSec: 60 }));
    assert.strictEqual(s.isRunning, true);
    s.start();
    assert.strictEqual(s.isRunning, true, '重复 start 不应产生第二个 interval');
    s.stop();
    assert.strictEqual(s.isRunning, false);
    s.dispose();
  });

  test('interval 到点自动取色；nextAt 按周期推算', () => {
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    let captured = null;
    global.setInterval = (fn, ms) => { captured = { fn, ms }; return 1; };
    global.clearInterval = () => { captured = null; };
    try {
      const ticks = [];
      const s = new auto.ThemeAutoScheduler((c, cursor) => ticks.push([c, cursor]));
      s.configure(auto.normalizeAutoConfig({ enabled: true, intervalSec: 30, source: 'custom', colors: ['#111111', '#222222'] }));
      assert.strictEqual(captured.ms, 30000);
      assert.strictEqual(s.nextAt(1000), 31000);
      captured.fn();
      captured.fn();
      assert.deepStrictEqual(ticks, [['#111111', 1], ['#222222', 0]]);
      s.dispose();
      assert.strictEqual(captured, null);
    } finally {
      global.setInterval = realSet;
      global.clearInterval = realClear;
    }
  });
});

// ---------------- ③ 托盘浮窗真实执行 ----------------

function mkEl(tag) {
  const listeners = {};
  const children = [];
  const queried = {};
  let html = '';
  return {
    tagName: tag || 'div', dataset: {}, value: '', title: '', textContent: '', options: [],
    checked: false, style: { display: '', background: '', setProperty() {} },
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
    children,     appendChild(c) { children.push(c); return c; },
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
    script + ';return {makeThemePicker, makeThemeAutoPanel, makeBackgroundPatternPicker, normalizeHex, applyAutoPayload, updateAutoStatus, render, select, view, card, getSelectFallbackCount: function(){ return selectFallbacks.length; }};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), { matchMedia: () => ({ matches: false }) });
  return { api, sent, listeners, docQueries };
}

describe('托盘定时换色面板（tray-menu.html 真实执行）', () => {
  test('面板嵌入主题色选择器，含开关/间隔/模式/内置方案/自定义色表', () => {
    const { api } = loadTrayScript();
    const picker = api.makeThemePicker();
    assert.ok(picker._listeners || picker.children.length > 0);
    const panel = picker.children[picker.children.length - 1]; // DOM 末尾，CSS order 置顶
    assert.strictEqual(panel.open, true, '默认展开，否则用户看不到开关');
    const html = panel.innerHTML;
    for (const token of ['auto-enabled', 'auto-interval', 'auto-custom', 'auto-mode-list',
      'auto-mode-random', 'auto-scheme', 'auto-custom-swatches', 'auto-next', 'auto-status']) {
      assert.ok(html.includes(token), '应包含控件 ' + token);
    }
  });

  test('页内下拉：三个原生 select 均由 DOM 下拉接管，点击触发器可展开/收起', () => {
    const { api } = loadTrayScript();
    const panel = api.makeThemeAutoPanel();
    for (const token of ['data-fallback="interval"', 'data-fallback="source"',
      'data-fallback="scheme"', 'select-fallback-trigger', 'select-fallback-menu']) {
      assert.ok(panel.innerHTML.includes(token), '应包含页内下拉结构 ' + token);
    }
    assert.strictEqual(panel._selectFallbacks.length, 3, '间隔/色表来源/内置方案三个下拉都要接管');

    const wrapper = panel.querySelector('[data-fallback="interval"]');
    const trigger = wrapper.querySelector('.select-fallback-trigger');
    assert.strictEqual(trigger.textContent, '60', '触发器显示当前值');
    trigger.dispatch('click', { stopPropagation() {} });
    assert.ok(wrapper.classList.contains('open'), '点击触发器应展开列表');
    trigger.dispatch('click', { stopPropagation() {} });
    assert.ok(!wrapper.classList.contains('open'), '再次点击应收起列表');

    api.applyAutoPayload({ config: { intervalSec: 300 } });
    assert.strictEqual(trigger.textContent, '300', '配置广播后触发器跟随刷新');
  });

  test('背景图案三个原生 select 均由页内下拉接管（密度/强度/图案颜色）', () => {
    const { api, sent } = loadTrayScript();
    const panel = api.makeBackgroundPatternPicker();
    for (const token of ['data-fallback="density"', 'data-fallback="strength"',
      'data-fallback="color-mode"']) {
      assert.ok(panel.innerHTML.includes(token), '应包含页内下拉结构 ' + token);
    }
    assert.strictEqual(panel._selectFallbacks.length, 3, '三个下拉都要接管');
    const densityWrap = panel.querySelector('[data-fallback="density"]');
    const trigger = densityWrap.querySelector('.select-fallback-trigger');
    trigger.dispatch('click', { stopPropagation() {} });
    assert.ok(densityWrap.classList.contains('open'), '点击触发器应展开列表');
    trigger.dispatch('click', { stopPropagation() {} });
    assert.ok(!densityWrap.classList.contains('open'), '再次点击应收起列表');
  });

  test('切层清空 selectFallbacks 引用，避免旧下拉节点累积泄漏', () => {
    const { api } = loadTrayScript();
    api.makeThemeAutoPanel(); // 3 个
    api.makeBackgroundPatternPicker(); // 又 3 个
    assert.strictEqual(api.getSelectFallbackCount(), 6);
    api.render({ items: [] });
    api.select('menu', true);
    assert.strictEqual(api.getSelectFallbackCount(), 0, '切层后应清空旧下拉引用');
  });

  test('开关与间隔：回传 theme:auto:set，自定义秒数钳制在 10..86400', () => {
    const { api, sent } = loadTrayScript();
    const panel = api.makeThemeAutoPanel();
    const enabled = panel.querySelector('.auto-enabled');
    enabled.checked = true; enabled.dispatch('change');
    assert.deepStrictEqual(sent.find((c) => c[0] === 'theme:auto:set')[1], { enabled: true });

    const interval = panel.querySelector('.auto-interval');
    interval.value = '300'; interval.dispatch('change');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1], { intervalSec: 300 });

    const custom = panel.querySelector('.auto-custom');
    custom.value = '3'; custom.dispatch('change');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1], { intervalSec: 10 });
    custom.value = '999999'; custom.dispatch('change');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1], { intervalSec: 86400 });
  });

  test('模式/方案/自定义色表：切随机、加色、移除都回传正确 patch', () => {
    const { api, sent } = loadTrayScript();
    const panel = api.makeThemeAutoPanel();
    const random = panel.querySelector('.auto-mode-random');
    random.checked = true; random.dispatch('change');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1], { mode: 'random' });

    const scheme = panel.querySelector('.auto-scheme');
    scheme.value = 'warm'; scheme.dispatch('change');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1], { schemeId: 'warm', source: 'builtin' });

    const source = panel.querySelector('.auto-source');
    source.value = 'custom'; source.dispatch('change');
    const seeded = sent.filter((c) => c[0] === 'theme:auto:set').pop()[1];
    assert.strictEqual(seeded.source, 'custom');
    assert.strictEqual(seeded.colors.length, 1, '首次切自定义表用当前主题色起头');

    panel.querySelector('.auto-add-color').value = '#ff0088';
    panel.querySelector('.auto-add-btn').dispatch('click');
    const added = sent.filter((c) => c[0] === 'theme:auto:set').pop()[1];
    assert.deepStrictEqual(added.colors, ['#6c5ce7', '#ff0088']);
    const swatch = panel.querySelector('.auto-custom-swatches').children[0];
    swatch.dispatch('click');
    assert.deepStrictEqual(sent.filter((c) => c[0] === 'theme:auto:set').pop()[1].colors, ['#ff0088']);
  });

  test('主进程广播 theme:auto:changed 同步浮窗状态与倒计时', () => {
    const { api, listeners, docQueries } = loadTrayScript();
    const panel = api.makeThemeAutoPanel();
    const cfg = auto.normalizeAutoConfig({ enabled: true, intervalSec: 120, mode: 'random' });
    listeners['theme:auto:changed'][0](null, { config: cfg, nextAt: Date.now() + 120000 });
    assert.strictEqual(docQueries['.auto-status'].textContent.startsWith('下次'), true);
    assert.match(panel.querySelector('.auto-summary-state').textContent, /随机色 · 已开启/);
    listeners['theme:auto:changed'][0](null, { config: auto.DEFAULT_AUTO_CONFIG, nextAt: null });
    assert.strictEqual(docQueries['.auto-status'].textContent, '未开启');
  });

  test('「立即换一个」只发命令不开关定时器', () => {
    const { api, sent } = loadTrayScript();
    api.makeThemeAutoPanel();
    api.applyAutoPayload({ config: auto.normalizeAutoConfig({ enabled: true }) });
    const panel = api.makeThemeAutoPanel();
    panel.querySelector('.auto-next').dispatch('click');
    assert.ok(sent.some((c) => c[0] === 'theme:auto:next'));
    assert.ok(!sent.some((c) => c[0] === 'theme:auto:set' && c[1] && c[1].enabled === false));
  });

  test('界面层卡片式分组：显示与语言 / 外观 / 数据 三组完整收纳所有项', () => {
    const { api } = loadTrayScript();
    api.render({
      items: [
        { label: '语言 / Language', hasSubmenu: true, children: [{ label: '中文' }] },
        { label: '隐藏模式', hasSubmenu: true, children: [{ label: '边缘' }] },
        { label: '自动隐藏倒计时', hasSubmenu: true, children: [{ label: '3 秒' }] },
        { label: '主题色…', type: 'theme' },
        { label: '背景图案…', type: 'background-pattern' },
        { label: '历史上限', hasSubmenu: true, children: [{ label: '100' }] },
        { label: '自动打标签', hasSubmenu: true, children: [{ label: '开' }] },
      ],
    });
    api.select('window', true);
    const view = api.view;
    const cards = view.children.filter((c) => c.className === 'menu-group-card');
    assert.strictEqual(cards.length, 3, '界面层应渲染三张分组卡片');
    // 第三组标题 2026-12-02 由「数据」改为「历史与标签」（托盘批次三视觉与文案打磨 V7c）
    assert.deepStrictEqual(cards.map((c) => c.children[0].textContent),
      ['显示与语言', '外观', '历史与标签']);
    const appearance = cards[1];
    assert.ok(appearance.children.slice(1).some((c) => c.getAttribute('data-fold') === 'theme'),
      '主题色折叠面板应归入外观卡');
    assert.ok(appearance.children.slice(1).some((c) => c.getAttribute('data-fold') === 'pattern'),
      '背景图案折叠面板应归入外观卡');
    assert.strictEqual(cards.reduce((n, c) => n + c.children.length - 1, 0), 7,
      '7 个界面项应全部落入三张卡片');
  });

  test('子菜单下钻：点语言/自动隐藏父项展示子项，子项点击回传 action', () => {
    const { api, sent } = loadTrayScript();
    api.render({
      items: [
        { label: '显示/隐藏', action: 'toggle' },
        { label: '语言 / Language', hasSubmenu: true, children: [
          { label: '中文', type: 'radio', checked: true, action: 'lang_zh' },
          { label: 'English', type: 'radio', checked: false, action: 'lang_en' },
        ] },
        { label: '自动隐藏倒计时', hasSubmenu: true, children: [
          { label: '3 秒', type: 'radio', action: 'hide_3' },
        ] },
        { label: '退出', action: 'quit' },
      ],
    });
    api.select('window', true);
    const view = api.view;
    // 界面层改卡片式分组后，普通行嵌在 .menu-group-card 内；下钻层仍是平铺行。
    const rows = view.children.reduce((acc, c) =>
      acc.concat(c.className === 'menu-group-card' ? c.children.slice(1) : [c]), []);
    const parent = rows.find((c) => c._menuNode && c._menuNode.label === '语言 / Language');
    assert.ok(parent, '界面层应渲染语言父项');
    parent.dispatch('click');
    assert.ok(view.children.some((c) => c.className === 'item submenu-back'), '下钻层应有返回行');
    const zh = view.children.find((c) => c._menuNode && c._menuNode.label === '中文');
    assert.ok(zh, '下钻层应渲染中文子项');
    zh.dispatch('click');
    assert.ok(sent.some((c) => c[0] === 'tray-menu:action' && c[1] === 'lang_zh'),
      '子项点击必须回传 action，不能是纯标签');
  });
});

// ---------------- ④ wiring 静态守卫 ----------------

describe('wiring 静态守卫', () => {
  test('index.ts：配置持久化 + 三个 IPC + 启动时恢复 + 退出清理', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /require\('\.\/theme-auto'\)/);
    assert.match(src, /_readConfig\(\)\.themeAuto/);
    assert.match(src, /_writeConfig\(\{ themeAuto: next \}\)/);
    assert.match(src, /ipcMain\.handle\('theme:auto:get'/);
    assert.match(src, /ipcMain\.on\('theme:auto:set'/);
    assert.match(src, /ipcMain\.on\('theme:auto:next'/);
    assert.match(src, /this\._initThemeAuto\(\)/);
    assert.match(src, /themeAutoScheduler\.dispose\(\)/);
    assert.match(src, /themeAuto: this\._getThemeAutoConfig\(\)/);
    assert.match(src, /w\.webContents\.send\('theme:auto:changed', broadcast\)/);
  });

  test('index.ts：手动改主色自动停表，定时换色广播保留 byAuto 标记', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /if \(kind === 'accent' && !byAuto\) this\._stopThemeAutoByManualChange\(\)/);
    assert.match(src, /const state = \{ \.\.\.this\._getThemeOverrides\(\), byAuto \}/);
    assert.match(src, /_setThemeOverride\('accent', color, true\)/);
  });

  test('tray-menu.html：面板挂载 + 广播监听 + 主动对账', () => {
    const html = read('src/renderer/tray-menu.html');
    assert.match(html, /ipcRenderer\.on\('theme:auto:changed'/);
    assert.match(html, /ipcRenderer\.invoke\('theme:auto:get'\)/);
    assert.match(html, /ipcRenderer\.send\('theme:auto:next'\)/);
    assert.match(html, /box\.className = 'auto-details'/);
    assert.match(html, /box\.open = true/);
    assert.match(html, /box\.appendChild\(makeThemeAutoPanel\(\)\)/);
    assert.match(html, /\.auto-details \{ order: -1/);
  });

  test('tray-menu.html：子菜单父项可下钻，子项 action 不被吞', () => {
    const html = read('src/renderer/tray-menu.html');
    assert.match(html, /node\.hasSubmenu && Array\.isArray\(node\.children\)/);
    assert.match(html, /key === '__submenu__'/);
    assert.match(html, /item submenu-back/);
    assert.match(html, /ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg\)/);
  });
});
