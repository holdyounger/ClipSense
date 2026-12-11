'use strict';
/** 契约：托盘 checkbox/radio 勾选不关窗（2026-12-02 小M）
 *
 * 背景：「自动打标签」子菜单里随便点一个勾选框，整个托盘弹窗立即关闭——
 * 序列化只给调试项打 keepOpen 标记，其余 checkbox/radio 走「点完即关」，
 * 用户无法连续勾选 26 个标签开关。勾选/单选是状态切换而非命令，原生菜单
 * 由 OS 维护选中态且不收起菜单，HTML 浮窗应对齐该语义。
 *
 * 契约：
 * TAG-KEEP-1 序列化规则：checkbox/radio 节点一律 keepOpen=true（源码静态守卫）。
 * TAG-KEEP-2 渲染层：keepOpen 项点击后跳过 requestClose（沿用既有判定行）。
 * TAG-KEEP-3 状态回传链不回归：点击仍随 action 回传选中态 checkedArg。
 * TAG-KEEP-4 序列化真执行：嵌套子菜单同样生效；普通项/分隔线不带 keepOpen；
 *            click 抛错不影响序列化；动作表照常登记。
 * TAG-KEEP-5 例外 closeOnClick：菜单项显式 closeOnClick:true 时不打 keepOpen——
 *            「隐藏模式」三单选切模式会重建托盘并改变桌宠段 visible 门控，
 *            打开中的浮窗不刷新，必须维持点完即关。
 * TAG-KEEP-6 keepOpen 层 foot：不含「完成」按钮（2026-12-02 小M：不符合菜单设计规范，已移除），
 *            提示文字含 Esc 关闭；nodesHaveSettings 仍纳入 keepOpen（决定文案带「改动自动保存」）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('托盘 checkbox/radio 勾选不关窗', () => {
  const main = read('src/main/index.ts');
  const html = read('src/renderer/tray-menu.html');
  const byLabel = (list, label) => list.find((n) => n.label === label);

  test('TAG-KEEP-1：序列化节点时 checkbox/radio 一律打 keepOpen=true', () => {
    assert.match(
      main,
      /it\.type\s*===\s*'checkbox'\s*\|\|\s*it\.type\s*===\s*'radio'[^;\n]*node\.keepOpen\s*=\s*true/,
      'serialize 须给所有 checkbox/radio 节点打 keepOpen，否则点勾选框会整窗关闭'
    );
  });

  test('TAG-KEEP-2：渲染层 keepOpen 项点击后跳过 requestClose', () => {
    assert.match(html, /if\s*\(!node\.keepOpen\)\s*requestClose\(\)/,
      '渲染层须按 keepOpen 跳过关窗，保持菜单打开供连续勾选');
  });

  test('TAG-KEEP-3：checkbox/radio 点击仍回传选中态（checkedArg）', () => {
    assert.match(html, /ipcRenderer\.send\('tray-menu:action',\s*node\.action,\s*checkedArg\)/,
      '关窗豁免不得吞掉选中态回传，主进程 click(menuItem) 仍依赖 checked');
  });

  // 抽取 _serializeTrayTemplate 方法体真执行（同 tray-toggle-checked.test.js 的做法）：
  // this → ctx，剥掉 TS 类型标注后用 new Function 跑。
  const m = main.match(/_serializeTrayTemplate\(\): Record<string, unknown>\[\] \{([\s\S]*?)\n  \}/);
  const body = m[1]
    .replace(/this\./g, 'ctx.')
    .replace(/\(items: any\[\]\)/g, '(items)')
    .replace(/: Record<string, unknown>\[\]/g, '')
    .replace(/: Record<string, unknown>/g, '');
  const serializeWith = (template) => {
    const ctx = { _trayActions: {}, _trayConfirmActions: new Set(), _trayTemplate: () => template };
    return { out: new Function('ctx', body)(ctx), ctx };
  };

  test('TAG-KEEP-4：序列化真执行——嵌套子菜单生效、普通项不带、动作表照常登记', () => {
    const click = () => { };
    const boom = () => { throw new Error('click 不在序列化期执行'); };
    const { out, ctx } = serializeWith([
      { label: '显示/隐藏', click },
      { label: '自动打标签', submenu: [
        { type: 'separator' },
        { label: 'AI 智能识别', type: 'checkbox', checked: true, click },
        { label: '隐藏模式', submenu: [
          { label: '贴边', type: 'radio', checked: false, click },
        ] },
      ] },
      { label: '固定窗口', type: 'checkbox', checked: false, click: boom },
      { label: '调试模式（主面板 DevTools）', type: 'checkbox', checked: false, click },
    ]);
    const tagMenu = byLabel(out, '自动打标签');

    assert.strictEqual(byLabel(out, '显示/隐藏').keepOpen, undefined, '普通命令项不带 keepOpen，仍点完即关');
    assert.strictEqual(byLabel(out, '固定窗口').keepOpen, true, '顶层 checkbox 带 keepOpen');
    assert.strictEqual(byLabel(out, '调试模式（主面板 DevTools）').keepOpen, true, '调试项既有豁免不回归');
    assert.strictEqual(tagMenu.keepOpen, undefined, '带子菜单的父项本身不是勾选节点');

    const sub = tagMenu.children;
    assert.strictEqual(sub[0].type, 'separator');
    assert.strictEqual(sub[0].keepOpen, undefined, '分隔线不带 keepOpen');
    assert.strictEqual(byLabel(sub, 'AI 智能识别').keepOpen, true, '「自动打标签」子菜单的勾选框必须带 keepOpen（本缺陷主诉）');
    assert.strictEqual(byLabel(sub, 'AI 智能识别').checked, true, '选中态原样透传');
    assert.strictEqual(byLabel(byLabel(sub, '隐藏模式').children, '贴边').keepOpen, true,
      '二级嵌套子菜单的 radio 同样带 keepOpen');

    assert.strictEqual(typeof byLabel(out, '固定窗口').action, 'string', 'click 抛错不影响节点登记动作');
    assert.strictEqual(Object.keys(ctx._trayActions).length, 5, '每个带 click 的项各登记一个 action id');
  });

  test('TAG-KEEP-5：隐藏模式三单选显式 closeOnClick，不打 keepOpen（点完即关）', () => {
    const click = () => { };
    const { out } = serializeWith([
      { label: '隐藏模式', submenu: [
        { label: '桌宠（实验）', type: 'radio', checked: false, closeOnClick: true, click },
        { label: '贴边', type: 'radio', checked: true, closeOnClick: true, click },
        { label: '纯隐藏', type: 'radio', checked: false, closeOnClick: true, click },
      ] },
      { label: '语言 / Language', submenu: [
        { label: 'English', type: 'radio', checked: true, click },
      ] },
    ]);
    const hide = byLabel(out, '隐藏模式').children;
    for (const n of hide) {
      assert.strictEqual(n.keepOpen, undefined, `「${n.label}」切模式会重建托盘与 visible 门控，须维持点完即关`);
      assert.strictEqual(typeof n.action, 'string', '动作照常登记');
    }
    // closeOnClick 是节点级例外，不得外溢到其他单选组
    assert.strictEqual(byLabel(byLabel(out, '语言 / Language').children, 'English').keepOpen, true,
      '语言单选不受隐藏模式例外影响');

    // 源码守卫：三个隐藏模式项都显式带 closeOnClick
    const hideBlock = main.slice(main.indexOf("label: '隐藏模式'"), main.indexOf("label: '点击桌宠时唤出面板'"));
    assert.strictEqual((hideBlock.match(/closeOnClick:\s*true/g) || []).length, 3,
      '隐藏模式子菜单三项须全部显式 closeOnClick:true');
  });

  test('TAG-KEEP-6：keepOpen 层 foot 不含「完成」按钮、提示文字含 Esc 关闭（nodesHaveSettings 纳入 keepOpen）', () => {
    // 2026-12-02 小M：去掉「完成」按钮（不符合菜单设计规范）。keepOpen 层仍按设置语义判定
    //（foot 提示带「改动自动保存」），但 foot 不再含任何按钮；关窗出口统一为 Esc / 失焦 / 再点托盘。
    assert.match(html, /function nodesHaveSettings\(nodes\)[\s\S]{0,260}?n\.keepOpen\s*===\s*true/,
      'keepOpen 项属设置语义：foot 文案按设置层分支');
    assert.ok(!/makeDoneButton|done-btn|done-bar/.test(html), '「完成」按钮（工厂 + 样式）应已移除');
    const footStart = html.indexOf('function footEl(');
    const foot = html.slice(footStart, html.indexOf('\n  }', footStart));
    assert.match(foot, /Esc 关闭/, 'foot 提示含 Esc 关闭');
    assert.ok(!/button|appendChild/.test(foot), 'foot 工厂不再创建按钮');

    // 真执行：下钻进纯勾选层，foot 文案为设置层口径且无按钮（最小 DOM 桩，同 settings-done-button.test.js）
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const mkEl = () => {
      const listeners = {};
      const el = {
        dataset: {}, value: '', title: '', textContent: '', options: [], style: { setProperty() {} },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, children: [],
        set innerHTML(v) { el.children.length = 0; }, get innerHTML() { return ''; },
        appendChild(c) { el.children.push(c); return c; }, insertBefore(c) { el.children.unshift(c); return c; },
        get childNodes() { return el.children; }, cloneNode: () => mkEl(), remove() {}, scrollTo() {}, focus() {}, setAttribute() {},
        getBoundingClientRect: () => ({ height: 100, width: 300, top: 0, left: 0 }),
        querySelector: () => mkEl(), querySelectorAll: () => [],
        addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
        removeEventListener() {}, dispatch(t, evt) { (listeners[t] || []).forEach((fn) => fn(evt || { stopPropagation() {} })); },
      };
      return el;
    };
    const doc = {
      documentElement: mkEl(), body: mkEl(), getElementById: () => mkEl(), createElement: () => mkEl(),
      addEventListener() {}, querySelector: () => null,
    };
    const electron = { ipcRenderer: { on() {}, send() {}, invoke: () => Promise.resolve(null) } };
    const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
      script + ';return {render, select, view};')((n) => (n === 'electron' ? electron : require(n)), doc,
      () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }), (fn) => fn(), { matchMedia: () => ({ matches: false }) });
    api.render({ items: [{ label: 'ZZ 勾选组', hasSubmenu: true, children: [
      { label: 'ZZ 开关', type: 'checkbox', checked: false, keepOpen: true, action: 'a1' },
    ] }], pinned: 0.6, passthrough: 0.5, themeColor: null });
    api.select('__rest__', true);
    api.view.children.find((c) => c._menuNode && c._menuNode.label === 'ZZ 勾选组').dispatch('click');
    const liveFoot = api.view.children[api.view.children.length - 1];
    assert.strictEqual(liveFoot.className, 'foot', '纯勾选层应有 foot');
    assert.strictEqual(liveFoot.children.length, 0, 'keepOpen 层 foot 不含「完成」按钮（只建容器本身）');
    assert.strictEqual(liveFoot.textContent, 'Esc 关闭 · 改动自动保存', 'keepOpen 层 foot 提示含 Esc 关闭，且按设置层口径');
  });
});
