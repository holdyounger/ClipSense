'use strict';
/** 契约：托盘菜单设计缺陷修复批次三·主进程侧（2026-12-02 小M）
 *
 * 背景：批次二（二级返回 / forceShow / system 分组）修完后，设计缺陷巡检挑出主进程侧
 * 八项（M1~M8），修法唯一、不涉及产品决策。渲染层（tray-menu.html）由并行子代理负责，
 * 两边只靠协议字段/通道名对接：P-1 dependsOn/disabled/danger、P-2 tray-menu:state-patch、
 * P-3 tray-menu:hold-blur、P-4 带确认 checkbox 回传 (actionId, 新选中态, true)。
 *
 * 契约：
 * M1 存量开关关闭前确认：AI 智能识别 / AI 语义标签 / 总开关 无条件附 confirm（2026-12-02
 *    收尾 F1：菜单点完不关窗，同一次打开内关→开→关时第二次点击会落在打开时快照的无
 *    confirm 节点上，方向裁剪下沉渲染层按新选中态执行）；序列化器通用 confirm 透传 +
 *    _trayConfirmActions 登记对其生效；文案范围与各开关真实清除范围一致（真执行 click 核对）。
 * M2 依赖置灰数据：标签项 dependsOn「总开关」、「AI 语义标签」dependsOn「AI 智能识别」，
 *    disabled 跟随上级开关；序列化透传 dependsOn / disabled（双感叹号归一）。
 * M3 危险标记：仅「清空历史」序列化节点 node.danger = true。
 * M4 动作失败回滚：click 抛错不再静默——console.warn 记 label + 错误；checked 为 boolean
 *    且浮窗存活时发 tray-menu:state-patch [{ label, checked: 取反 }]。
 * M5 DevTools 直接关窗复位：主面板窗 / 桌宠舞台补 devtools-closed（复位 + 落盘 + 日志，
 *    不隐藏窗口），并推送 state-patch 纠正托盘勾选；舞台销毁连带关闭不误复位。
 * M6 取色器期间 blur 让位：hold-blur 置位时 blur 只复位穿透不收起；重开 / 隐藏 / 关窗
 *    复位；120s 兜底定时器。
 * M7 透明度滑块不再每步重建托盘：_setPassthroughOpacity 去掉 initTray()（托盘模板不依赖该值）。
 * M8 Linux 穿透守卫：tray-menu:ignore-mouse 在 linux 上一律不处理。
 *
 * 做法：直接读 src/main/index.ts（不依赖 dist 是否同步），按方法名抽取方法体真执行
 * （同 tray-toggle-checked.test.js / tray-checkkeep-open.contract.test.js），行号漂移不影响。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const main = read('src/main/index.ts');

/** 抽取方法体：签名正则定位方法，体取到首个 2 空格缩进的 `}`（方法结尾）；this → ctx；
 *  strip = [[正则, 替换]] 逐条剥掉体内的 TS 类型标注。 */
function methodBody(signatureRe, strip) {
  const m = main.match(signatureRe);
  assert.ok(m, '未找到方法体：' + signatureRe);
  let body = m[1].replace(/this\./g, 'ctx.');
  for (const [re, rep] of strip || []) body = body.replace(re, rep);
  return body;
}
const byLabel = (list, label) => list.find((n) => n && n.label === label);
const quietConsole = { warn() {}, log() {} };

/** 托盘浮窗桩：记录 webContents.send；destroyed / sendThrows 模拟销毁竞态 */
function fakeTrayWin(opts = {}) {
  const sent = [];
  return {
    sent,
    isDestroyed: () => !!opts.destroyed,
    webContents: {
      send(ch, payload) {
        if (opts.sendThrows) throw new Error('Object has been destroyed');
        sent.push([ch, payload]);
      },
    },
  };
}

// ---------- 方法体抽取（模块加载期一次） ----------
const runSerialize = new Function('ctx', methodBody(
  /\n  _serializeTrayTemplate\(\): Record<string, unknown>\[\] \{([\s\S]*?)\n  \}/,
  [[/\(items: any\[\]\)/g, '(items)'], [/: Record<string, unknown>\[\]/g, ''], [/: Record<string, unknown>/g, '']]));
const runDispatch = new Function('ctx', 'id', 'checked', 'confirmed', 'console', methodBody(
  /\n  _dispatchTrayAction\(id: unknown, checked\?: unknown, confirmed\?: unknown\): void \{([\s\S]*?)\n  \}/));
const runPatch = new Function('ctx', 'patches', methodBody(
  /\n  _patchTrayMenuState\(patches: Array<\{ label: string; checked: boolean \}>\): void \{([\s\S]*?)\n  \}/));

/** 序列化真执行；ctx 补上回滚要用的 _patchTrayMenuState（真方法体）与浮窗桩位 */
function serializeWith(template, win) {
  const ctx = { _trayActions: {}, _trayConfirmActions: new Set(), _trayTemplate: () => template };
  const out = runSerialize(ctx);
  ctx._patchTrayMenuState = (p) => runPatch(ctx, p);
  ctx.trayMenuWindow = win === undefined ? null : win;
  return { out, ctx };
}

const runTagOptions = new Function('ctx', methodBody(/\n  _semanticTagOptions\(\) \{([\s\S]*?)\n  \}/));
const runApplySemantic = new Function('ctx', 'semanticEngine', 'console', 'enabled', methodBody(
  /\n  _applySemanticEnabled\(enabled: boolean\): void \{([\s\S]*?)\n  \}/));
const runApplySemanticTags = new Function('ctx', 'semanticEngine', 'console', 'enabled', methodBody(
  /\n  _applySemanticTagsEnabled\(enabled: boolean\): void \{([\s\S]*?)\n  \}/));
const tagMenuBody = methodBody(/\n  _buildTagSettingsSubmenu\(\) \{([\s\S]*?)\n  \}/, [
  [/\(next: IndexTagSettings\): void =>/g, '(next) =>'],
  [/ as Record<string, boolean>/g, ''],
  [/: Array<Record<string, unknown>>/g, ''],
  [/\(menuItem: \{ checked: boolean \}\)/g, '(menuItem)'],
]);

/** _buildTagSettingsSubmenu 真执行：storage/monitor/engine 用可记录的桩；
 *  两个 _applySemantic* 用真方法体，以便核对「文案 ↔ 实际清除范围」。 */
function buildTagMenu(over = {}) {
  const state = {
    semanticEnabled: true, semanticTagsEnabled: true,
    tagSettings: { enabled: true, tags: { link: true, meeting: false } },
    customRules: [], ...over,
  };
  const calls = { clearSemanticResults: 0, clearSemanticTags: [], setTagSettings: [] };
  const engine = { setEnabled() {}, setTagOptions() {} };
  const ctx = {
    calls,
    storage: {
      getTagSettings: () => state.tagSettings,
      setTagSettings: (next) => { state.tagSettings = next; calls.setTagSettings.push(next); },
      getSemanticEnabled: () => state.semanticEnabled,
      setSemanticEnabled: (v) => { state.semanticEnabled = v; },
      getSemanticTagsEnabled: () => state.semanticTagsEnabled,
      setSemanticTagsEnabled: (v) => { state.semanticTagsEnabled = v; },
      getCustomRules: () => state.customRules,
    },
    monitor: {
      setTagOptions() {},
      clearSemanticTags: (...ids) => { calls.clearSemanticTags.push(ids); },
      clearSemanticResults: () => { calls.clearSemanticResults++; },
    },
    mainWindow: null,
    pushHistory() {},
  };
  ctx._semanticTagOptions = () => runTagOptions(ctx);
  ctx._applySemanticEnabled = (en) => runApplySemantic(ctx, engine, quietConsole, en);
  ctx._applySemanticTagsEnabled = (en) => runApplySemanticTags(ctx, engine, quietConsole, en);
  return { items: new Function('ctx', 'semanticEngine', tagMenuBody)(ctx, engine), ctx, state, calls };
}
const serializeTagMenu = (built, win) => serializeWith([{ label: '自动打标签', submenu: built.items }], win);

const L_SEM = 'AI 智能识别', L_TAGS = 'AI 语义标签', L_MASTER = '总开关';
const SWITCHES = [L_SEM, L_TAGS, L_MASTER];
const ALL_OFF = { semanticEnabled: false, semanticTagsEnabled: false, tagSettings: { enabled: false, tags: {} } };

describe('M1 存量开关关闭前确认（_buildTagSettingsSubmenu + 序列化 + 分发 真执行）', () => {
  // [label, title, 文案须说明的清除范围, 文案须说明重新开启不恢复]
  const EXPECT = [
    [L_SEM, '关闭 AI 智能识别？', /语义标签[\s\S]*Todo 打分/],
    [L_TAGS, '关闭 AI 语义标签？', /Todo 打分保留/],
    [L_MASTER, '关闭自动打标签总开关？', /语义标签[\s\S]*勾选设置保留/],
  ];

  test('M1-1 三个开关无条件附 confirm，title / okText / cancelText 与文案范围符合约定', () => {
    const { items } = buildTagMenu();
    for (const [label, title, scopeRe] of EXPECT) {
      const c = byLabel(items, label).confirm;
      assert.ok(c, `「${label}」开启态应附 confirm`);
      assert.strictEqual(c.title, title);
      assert.strictEqual(c.okText, '确认关闭');
      assert.strictEqual(c.cancelText, '取消');
      assert.match(c.message, scopeRe, `「${label}」文案须说明实际清除范围`);
      assert.match(c.message, /不会恢复/, `「${label}」文案须说明重新开启不恢复`);
    }
    // 范围不得夸大：总开关只清语义标签，文案不得声称动 Todo 打分
    assert.doesNotMatch(byLabel(items, L_MASTER).confirm.message, /Todo 打分/,
      '总开关关闭不碰 Todo 打分（apply → clearSemanticTags 不动 semanticScore）');
    assert.match(byLabel(items, L_SEM).confirm.message, /只对新复制的内容生效/);
  });

  test('M1-2 无条件附带：全关 / 混开态三个开关均附 confirm（方向裁剪下沉渲染层，F1）', () => {
    const off = buildTagMenu(ALL_OFF);
    for (const label of SWITCHES) {
      const it = byLabel(off.items, label);
      assert.strictEqual(it.checked, false);
      assert.ok(it.confirm, `「${label}」关闭态（开启方向）也须无条件附 confirm`);
      assert.strictEqual(it.confirm.title, EXPECT.find((e) => e[0] === label)[1], '文案不变');
    }
    const mix = buildTagMenu({ semanticTagsEnabled: false, tagSettings: { enabled: false, tags: {} } });
    for (const label of SWITCHES) assert.ok(byLabel(mix.items, label).confirm, `混开态「${label}」仍附 confirm`);
  });

  test('M1-3 文案 ↔ 实际清除范围：确认关闭后真实调用的清除函数与文案一致（P-4 回传 (id, false, true)）', () => {
    const fire = (label) => {
      const b = buildTagMenu();
      const s = serializeTagMenu(b);
      const node = byLabel(s.out[0].children, label);
      runDispatch(s.ctx, node.action, false, undefined, quietConsole); // 无确认令牌
      const before = [b.calls.clearSemanticResults, b.calls.clearSemanticTags.length, b.calls.setTagSettings.length];
      runDispatch(s.ctx, node.action, false, true, quietConsole);     // 渲染层就地确认后带令牌
      return { b, before };
    };
    let r = fire(L_SEM);
    assert.deepStrictEqual(r.before, [0, 0, 0], '无令牌不得执行任何清除');
    assert.strictEqual(r.b.calls.clearSemanticResults, 1, 'AI 智能识别关闭 → clearSemanticResults（语义标签 + Todo 打分）');
    assert.strictEqual(r.b.calls.clearSemanticTags.length, 0);
    assert.strictEqual(r.b.state.semanticEnabled, false);

    r = fire(L_TAGS);
    assert.deepStrictEqual(r.before, [0, 0, 0]);
    assert.strictEqual(r.b.calls.clearSemanticTags.length, 1);
    assert.strictEqual(r.b.calls.clearSemanticTags[0].length, 0, 'AI 语义标签关闭 → clearSemanticTags 不带 ids（全部语义标签）');
    assert.strictEqual(r.b.calls.clearSemanticResults, 0, 'Todo 打分不动（不调 clearSemanticResults）');
    assert.strictEqual(r.b.state.semanticTagsEnabled, false);

    r = fire(L_MASTER);
    assert.deepStrictEqual(r.before, [0, 0, 0]);
    assert.strictEqual(r.b.calls.clearSemanticTags.length, 1);
    assert.strictEqual(r.b.calls.clearSemanticTags[0].length, 0, '总开关关闭 → 清全部语义标签');
    assert.strictEqual(r.b.state.tagSettings.enabled, false);
    assert.deepStrictEqual(r.b.state.tagSettings.tags, { link: true, meeting: false }, '各标签的勾选设置保留');
  });

  test('M1-4 序列化透传：node.confirm 原样下发且登记 _trayConfirmActions（开/关态均无条件）', () => {
    const on = buildTagMenu();
    const s1 = serializeTagMenu(on);
    for (const label of SWITCHES) {
      const n = byLabel(s1.out[0].children, label);
      assert.deepStrictEqual(n.confirm, byLabel(on.items, label).confirm, `「${label}」confirm 须原样下发`);
      assert.strictEqual(typeof n.action, 'string');
      assert.ok(s1.ctx._trayConfirmActions.has(n.action), `「${label}」须登记为需确认动作（主进程兜底拦截）`);
    }
    const offBuilt = buildTagMenu(ALL_OFF);
    const s2 = serializeTagMenu(offBuilt);
    for (const label of SWITCHES) {
      const n = byLabel(s2.out[0].children, label);
      assert.deepStrictEqual(n.confirm, byLabel(offBuilt.items, label).confirm, `「${label}」全关态 confirm 仍原样下发`);
      assert.ok(s2.ctx._trayConfirmActions.has(n.action), `「${label}」全关态同样登记（无条件附带）`);
    }
    for (const n of s2.out[0].children) {
      if (n.type !== 'checkbox' || SWITCHES.includes(n.label)) continue;
      assert.ok(!('confirm' in n), `「${n.label}」普通标签项不得带 confirm`);
      assert.ok(!s2.ctx._trayConfirmActions.has(n.action));
    }
  });
});

describe('M2 依赖置灰数据（dependsOn / disabled）', () => {
  const tagItemsOf = (items) => items.filter((n) => n.type === 'checkbox' && !SWITCHES.includes(n.label));

  test('M2-1 各标签项 dependsOn「总开关」、「AI 语义标签」dependsOn「AI 智能识别」；上级开着 → disabled=false', () => {
    const { items } = buildTagMenu();
    const tags = tagItemsOf(items);
    assert.ok(tags.length >= 22, `标签项数量异常：${tags.length}`);
    for (const t of tags) {
      assert.strictEqual(t.dependsOn, L_MASTER, `「${t.label}」`);
      assert.strictEqual(t.disabled, false, `「${t.label}」`);
    }
    const aiTags = byLabel(items, L_TAGS);
    assert.strictEqual(aiTags.dependsOn, L_SEM);
    assert.strictEqual(aiTags.disabled, false);
    for (const label of [L_SEM, L_MASTER]) {
      assert.ok(!('dependsOn' in byLabel(items, label)), `「${label}」是顶层开关，不依赖别项`);
      assert.ok(!('disabled' in byLabel(items, label)), `「${label}」不被置灰`);
    }
  });

  test('M2-2 上级关闭 → 下级 disabled=true（总开关关 → 全部标签项；AI 智能识别关 → AI 语义标签）', () => {
    const masterOff = buildTagMenu({ tagSettings: { enabled: false, tags: {} } });
    for (const t of tagItemsOf(masterOff.items)) assert.strictEqual(t.disabled, true, `总开关关：「${t.label}」应置灰`);
    assert.strictEqual(byLabel(masterOff.items, L_TAGS).disabled, false, 'AI 智能识别仍开：AI 语义标签不置灰');
    const semOff = buildTagMenu({ semanticEnabled: false });
    assert.strictEqual(byLabel(semOff.items, L_TAGS).disabled, true);
    for (const t of tagItemsOf(semOff.items)) assert.strictEqual(t.disabled, false, '总开关仍开：标签项不置灰');
  });

  test('M2-3 序列化透传：节点带 dependsOn / disabled（boolean），dependsOn 能按 label 在同层定位到控制它的勾选框', () => {
    const s = serializeTagMenu(buildTagMenu({ semanticEnabled: false, tagSettings: { enabled: false, tags: {} } }));
    const kids = s.out[0].children;
    for (const label of SWITCHES) assert.strictEqual(typeof byLabel(kids, label).action, 'string', '动作照常登记');
    const aiTags = byLabel(kids, L_TAGS);
    assert.strictEqual(aiTags.dependsOn, L_SEM);
    assert.strictEqual(aiTags.disabled, true);
    assert.strictEqual(aiTags.keepOpen, true, '带依赖的仍是 checkbox：keepOpen 语义不丢');
    const dep = byLabel(kids, aiTags.dependsOn);
    assert.ok(dep && dep.type === 'checkbox', 'dependsOn 必须能按 label 在同层定位到控制它的勾选框');
    const dependents = kids.filter((k) => k.dependsOn === L_MASTER);
    assert.ok(dependents.length >= 22);
    for (const n of dependents) {
      assert.strictEqual(n.disabled, true);
      assert.strictEqual(byLabel(kids, n.dependsOn).type, 'checkbox');
    }
  });

  test('M2-4 disabled 双感叹号归一；未声明不带字段；dependsOn 非空字符串才透传', () => {
    const { out } = serializeWith([
      { label: 'a', type: 'checkbox', checked: false, disabled: 1, dependsOn: 'X', click() {} },
      { label: 'b', type: 'checkbox', checked: false, disabled: 0, click() {} },
      { label: 'c', type: 'checkbox', checked: false, disabled: 'yes', dependsOn: '', click() {} },
      { label: 'd', type: 'checkbox', checked: false, click() {} },
      { label: 'e', type: 'checkbox', checked: false, dependsOn: 42, click() {} },
    ]);
    const a = byLabel(out, 'a');
    assert.strictEqual(a.disabled, true);
    assert.strictEqual(a.dependsOn, 'X');
    assert.strictEqual(byLabel(out, 'b').disabled, false);
    const c = byLabel(out, 'c');
    assert.strictEqual(c.disabled, true);
    assert.ok(!('dependsOn' in c), '空串不透传');
    assert.ok(!('disabled' in byLabel(out, 'd')));
    assert.ok(!('dependsOn' in byLabel(out, 'd')));
    assert.ok(!('dependsOn' in byLabel(out, 'e')), '非字符串不透传');
  });
});

describe('M3 危险标记：仅「清空历史」节点 node.danger = true', () => {
  test('M3-1 序列化真执行：清空历史标红，其余项（带 confirm 的退出、checkbox、内嵌节点、分隔线）一律不标', () => {
    const click = () => {};
    const { out } = serializeWith([
      { label: '清空历史', click },
      { label: '撤销清空', click },
      { label: '退出', click },
      { label: '显示/隐藏', click },
      { label: '固定窗口', type: 'checkbox', checked: false, click },
      { label: '语言 / Language', submenu: [{ label: '中文', type: 'radio', checked: true, click }] },
      { type: 'separator' }, { label: '主题色…' }, { label: '背景图案…' },
      { label: '固定透明度…' }, { label: '穿透透明度…' },
    ]);
    const flat = [...out, ...byLabel(out, '语言 / Language').children];
    assert.strictEqual(flat.length, 12);
    const danger = byLabel(out, '清空历史');
    assert.strictEqual(danger.danger, true);
    assert.strictEqual(danger.confirm.title, '清空全部历史？', '既有确认配置不回归');
    for (const n of flat) {
      if (n.label === '清空历史') continue;
      assert.ok(!('danger' in n), `「${n.label || n.type}」不得带 danger`);
    }
  });

  test('M3-2 自动打标签子菜单序列化后无任何 danger（带 confirm 的开关 ≠ 危险项）', () => {
    const s = serializeTagMenu(buildTagMenu());
    assert.ok(s.out[0].children.every((n) => !('danger' in n)));
  });
});

describe('M4 动作失败回滚（_dispatchTrayAction 真执行）', () => {
  const META_A = { a: { label: '固定窗口', type: 'checkbox' } };
  const mkCtx = (fn, meta, win) => {
    const ctx = { _trayActions: { a: fn }, _trayConfirmActions: new Set(), _trayActionMeta: meta, trayMenuWindow: win };
    ctx._patchTrayMenuState = (p) => runPatch(ctx, p);
    return ctx;
  };
  const mkConsole = () => {
    const c = { warns: [] };
    c.warn = (...a) => c.warns.push(a);
    c.log = () => {};
    return c;
  };
  const boom = () => { throw new Error('boom'); };

  test('M4-1 click 抛错 + checked=true：告警带 label 与错误；state-patch 把勾选态翻回 false（翻转前之值）', () => {
    const win = fakeTrayWin(), con = mkConsole();
    assert.doesNotThrow(() => runDispatch(mkCtx(boom, META_A, win), 'a', true, undefined, con));
    assert.strictEqual(con.warns.length, 1, '不再静默');
    assert.match(String(con.warns[0][0]), /固定窗口/);
    assert.strictEqual(con.warns[0][1].message, 'boom');
    assert.deepStrictEqual(win.sent, [['tray-menu:state-patch', [{ label: '固定窗口', checked: false }]]]);
  });

  test('M4-2 checked=false 抛错 → 翻回 true', () => {
    const win = fakeTrayWin();
    runDispatch(mkCtx(boom, META_A, win), 'a', false, undefined, mkConsole());
    assert.deepStrictEqual(win.sent[0][1], [{ label: '固定窗口', checked: true }]);
  });

  test('M4-3 普通命令项（checked 非 boolean）抛错：只告警，不发 state-patch', () => {
    const win = fakeTrayWin(), con = mkConsole();
    const ctx = mkCtx(boom, { a: { label: '显示/隐藏', type: 'normal' } }, win);
    runDispatch(ctx, 'a', undefined, undefined, con);
    runDispatch(ctx, 'a', 'true', undefined, con);
    assert.strictEqual(con.warns.length, 2);
    assert.strictEqual(win.sent.length, 0);
  });

  test('M4-4 浮窗不在 / 已销毁 / send 抛错：告警照发，不外抛不崩', () => {
    const con = mkConsole();
    assert.doesNotThrow(() => runDispatch(mkCtx(boom, META_A, null), 'a', true, undefined, con));
    assert.doesNotThrow(() => runDispatch(mkCtx(boom, META_A, fakeTrayWin({ destroyed: true })), 'a', true, undefined, con));
    assert.doesNotThrow(() => runDispatch(mkCtx(boom, META_A, fakeTrayWin({ sendThrows: true })), 'a', true, undefined, con));
    assert.strictEqual(con.warns.length, 3);
  });

  test('M4-5 动作成功：不告警、不推送（回滚只在失败时发生）', () => {
    const win = fakeTrayWin(), con = mkConsole();
    let got;
    runDispatch(mkCtx((mi) => { got = mi; }, META_A, win), 'a', true, undefined, con);
    assert.deepStrictEqual(got, { checked: true });
    assert.strictEqual(con.warns.length, 0);
    assert.strictEqual(win.sent.length, 0);
  });

  test('M4-6 元数据缺失时兜底用 action id 作 label', () => {
    const win = fakeTrayWin();
    runDispatch(mkCtx(boom, {}, win), 'a', true, undefined, mkConsole());
    assert.deepStrictEqual(win.sent[0][1], [{ label: 'a', checked: false }]);
  });

  test('M4-7 序列化登记 _trayActionMeta：每个 action 都有 { label, type }；每次序列化重置不残留', () => {
    const { out, ctx } = serializeWith([
      { label: '甲', click() {} },
      { label: '乙', type: 'checkbox', checked: true, click() {} },
      { type: 'separator' },
    ]);
    assert.deepStrictEqual(ctx._trayActionMeta, { act_0: { label: '甲', type: 'normal' }, act_1: { label: '乙', type: 'checkbox' } });
    assert.deepStrictEqual(Object.keys(ctx._trayActionMeta), Object.keys(ctx._trayActions), '与动作表一一对应');
    assert.strictEqual(ctx._trayActionMeta[byLabel(out, '乙').action].label, '乙');
    ctx._trayTemplate = () => [{ label: '丙', click() {} }];
    runSerialize(ctx);
    assert.deepStrictEqual(Object.keys(ctx._trayActionMeta), ['act_0'], '重新序列化后旧元数据不得残留');
    assert.strictEqual(ctx._trayActionMeta.act_0.label, '丙');
  });
});

describe('P-2 tray-menu:state-patch 通道（_patchTrayMenuState 真执行）', () => {
  test('负载原样透传 Array<{ label, checked }>；通道名一字不差且只此一处发送', () => {
    const win = fakeTrayWin();
    const p = [{ label: '甲', checked: false }, { label: '乙', checked: true }];
    runPatch({ trayMenuWindow: win }, p);
    assert.deepStrictEqual(win.sent, [['tray-menu:state-patch', p]]);
    assert.strictEqual(win.sent[0][1], p);
    assert.strictEqual((main.match(/'tray-menu:state-patch'/g) || []).length, 1, 'state-patch 只在 _patchTrayMenuState 一处发送');
  });

  test('空数组 / 非数组 / 窗不在 / 已销毁：不发', () => {
    const win = fakeTrayWin();
    runPatch({ trayMenuWindow: win }, []);
    runPatch({ trayMenuWindow: win }, null);
    runPatch({ trayMenuWindow: null }, [{ label: 'x', checked: true }]);
    runPatch({ trayMenuWindow: fakeTrayWin({ destroyed: true }) }, [{ label: 'x', checked: true }]);
    assert.strictEqual(win.sent.length, 0);
  });
});

describe('M5 DevTools 直接关窗复位（主面板窗 / 桌宠舞台）', () => {
  const createRaw = main.match(/\n  _createPetStage\(\): void \{([\s\S]*?)\n  \}/);
  const petM = createRaw && createRaw[1].replace(/this\./g, 'ctx.').match(/win\.webContents\.on\('devtools-closed', \(\) => \{([\s\S]*?)\n    \}\);/);
  const mainM = main.match(/this\.mainWindow!\.webContents\.on\('devtools-closed', \(\) => \{([\s\S]*?)\n    \}\);/);
  // 补丁用的 label 常量：以托盘模板里的调试项字面量为准注入（M5-6 另行断言常量定义与之一字不差）
  const TPL_MAIN = "调试模式（主面板 DevTools）";
  const TPL_PET = "调试模式（桌宠 DevTools）";
  const mkCtx = (on) => {
    const ctx = { _mainPanelDebugMode: on, _petDebugMode: on, writes: [], patches: [], diags: [] };
    ctx.storage = { _writeConfig: (c) => ctx.writes.push(c) };
    ctx._patchTrayMenuState = (p) => ctx.patches.push(p);
    return ctx;
  };
  const runPetClosed = (ctx, win, setImmediate) =>
    new Function('ctx', 'win', 'setImmediate', '_modDiag', 'TRAY_DEBUG_LABEL_PET', petM[1])(ctx, win, setImmediate, (m) => ctx.diags.push(m), TPL_PET);
  const runMainClosed = (ctx) =>
    new Function('ctx', '_modDiag', 'TRAY_DEBUG_LABEL_MAIN_PANEL', mainM[1].replace(/this\./g, 'ctx.'))(ctx, (m) => ctx.diags.push(m), TPL_MAIN);

  test('M5-1 主面板：DevTools 直接关窗 → 复位标志 + 落盘 false + 日志 + 纠正托盘勾选', () => {
    assert.ok(mainM, '主面板窗应有 devtools-closed 监听');
    const ctx = mkCtx(true);
    runMainClosed(ctx);
    assert.strictEqual(ctx._mainPanelDebugMode, false);
    assert.deepStrictEqual(ctx.writes, [{ mainPanelDebugMode: false }]);
    assert.deepStrictEqual(ctx.patches, [[{ label: '调试模式（主面板 DevTools）', checked: false }]]);
    assert.strictEqual(ctx.diags.length, 1);
    assert.doesNotMatch(mainM[1], /_petDebugMode|_trayMenuDebugMode|_updateWindowDebugMode/, '不得串用别处调试标志');
  });

  test('M5-2 经托盘取消勾选触发的关闭（标志已是 false）：不重复落盘、不推送', () => {
    assert.ok(mainM);
    const ctx = mkCtx(false);
    runMainClosed(ctx);
    assert.strictEqual(ctx.writes.length, 0);
    assert.strictEqual(ctx.patches.length, 0);
    assert.strictEqual(ctx.diags.length, 0);
  });

  test('M5-3 桌宠舞台：监听挂在 _createPetStage 内（随形象切换重建照常生效），行为同主面板', () => {
    assert.ok(petM, '桌宠舞台应有 devtools-closed 监听');
    assert.ok(createRaw[1].includes("win.webContents.on('devtools-closed'"), '监听须挂在 _createPetStage 内');
    assert.strictEqual((createRaw[1].match(/win\.webContents\.on\('devtools-closed'/g) || []).length, 1, '桌宠舞台监听只此一处');
    const win = { isDestroyed: () => false };
    const ctx = mkCtx(true);
    ctx.petStage = win;
    runPetClosed(ctx, win, (fn) => fn());
    assert.strictEqual(ctx._petDebugMode, false);
    assert.deepStrictEqual(ctx.writes, [{ petDebugMode: false }]);
    assert.deepStrictEqual(ctx.patches, [[{ label: '调试模式（桌宠 DevTools）', checked: false }]]);
    assert.strictEqual(ctx.diags.length, 1);
    assert.doesNotMatch(petM[1], /_mainPanelDebugMode|_trayMenuDebugMode|_updateWindowDebugMode/, '不得串用别处调试标志');
  });

  test('M5-4 舞台已销毁 / 已被新舞台替换（切形象、切隐藏模式）连带关 DevTools：不误复位', () => {
    assert.ok(petM);
    let ctx = mkCtx(true);
    runPetClosed(ctx, { isDestroyed: () => true }, (fn) => fn());
    assert.strictEqual(ctx._petDebugMode, true, '舞台销毁触发的关闭不算「用户直接关」');
    assert.strictEqual(ctx.writes.length, 0);
    assert.strictEqual(ctx.patches.length, 0);
    ctx = mkCtx(true);
    runPetClosed(ctx, { isDestroyed: () => false }, (fn) => fn()); // ctx.petStage 已指向新舞台
    assert.strictEqual(ctx._petDebugMode, true, '被新舞台替换后旧舞台的事件不得复位开关');
    ctx = mkCtx(false);
    ctx.petStage = { isDestroyed: () => false };
    runPetClosed(ctx, ctx.petStage, (fn) => fn()); // 经托盘取消勾选触发
    assert.strictEqual(ctx.writes.length, 0);
    assert.strictEqual(ctx.patches.length, 0);
  });

  test('M5-5 延后一拍判定：同步瞬间不复位（躲过销毁期同步触发的 devtools-closed）', () => {
    assert.ok(petM);
    const win = { isDestroyed: () => false };
    const ctx = mkCtx(true);
    ctx.petStage = win;
    let queued = null;
    runPetClosed(ctx, win, (fn) => { queued = fn; });
    assert.strictEqual(typeof queued, 'function', '判定须经 setImmediate 延后');
    assert.strictEqual(ctx._petDebugMode, true, '同步瞬间不得复位');
    ctx.petStage = null;
    win.isDestroyed = () => true; // 延后期间舞台被销毁
    queued();
    assert.strictEqual(ctx._petDebugMode, true);
    assert.strictEqual(ctx.writes.length, 0);
  });

  test('M5-6 不隐藏任何窗口；四处 devtools-closed 订阅齐全；推送 label 与托盘调试项一字不差', () => {
    assert.ok(mainM && petM);
    for (const b of [mainM[1], petM[1]]) {
      assert.doesNotMatch(b, /\.hide\(|\.close\(|closeDevTools|\.destroy\(/, '复位不得隐藏/关闭窗口');
    }
    assert.strictEqual((main.match(/webContents\.on\('devtools-closed'/g) || []).length, 4,
      '托盘菜单窗 + 更新窗口 + 主面板 + 桌宠舞台');
    const defined = Array.from(main.matchAll(/label: '(调试模式（[^']+）)'/g), (m) => m[1]);
    assert.strictEqual(defined.length, 4, "调试项字面量 `label: '调试模式（…）'` 只应出现在托盘模板（4 个）");
    for (const label of ['调试模式（主面板 DevTools）', '调试模式（桌宠 DevTools）']) {
      assert.ok(defined.includes(label), `「${label}」须是 _trayTemplate 里定义的调试项`);
    }
    // 补丁用的常量与模板字面量一字不差；补丁行不得再写字面量——既有守卫
    // （debug-modes-split DBG-S1 / tray-design-fixes DS-Q）按该字面量定位托盘模板项，
    // createWindow 位于模板之前，补丁行会抢走首个命中（本次实测踩过）。
    assert.strictEqual(main.match(/\nconst TRAY_DEBUG_LABEL_MAIN_PANEL = '([^']+)';/)[1], '调试模式（主面板 DevTools）');
    assert.strictEqual(main.match(/\nconst TRAY_DEBUG_LABEL_PET = '([^']+)';/)[1], '调试模式（桌宠 DevTools）');
    for (const label of ['调试模式（主面板 DevTools）', '调试模式（桌宠 DevTools）']) {
      assert.strictEqual(main.indexOf("label: '" + label + "'"), main.lastIndexOf("label: '" + label + "'"),
        `「${label}」的 label 字面量在源码中只应出现一次（托盘模板）`);
    }
  });
});

describe('M6 取色器期间 blur 让位（tray-menu:hold-blur）', () => {
  const holdBody = methodBody(/\n  _setTrayMenuHoldBlur\(on: boolean\): void \{([\s\S]*?)\n  \}/);
  const showBody = methodBody(/\n  _showTrayMenu\(\): void \{([\s\S]*?)\n  \}/);
  const blurM = showBody.match(/win\.on\('blur', \(\) => \{([\s\S]*?)\n      \}\);/);
  const hideM = showBody.match(/win\.on\('hide', \(\) => \{([\s\S]*?)\n      \}\);/);
  const closedM = showBody.match(/win\.on\('closed', \(\) => \{([\s\S]*?)\n      \}\);/);
  const holdIpcM = main.match(/ipcMain\.on\('tray-menu:hold-blur', \(_event: unknown, hold: unknown\) => \{([\s\S]*?)\n    \}\);/);

  const fakeTimers = () => {
    let seq = 0;
    const pending = new Map(); const cleared = [];
    return {
      pending, cleared,
      setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { cleared.push(id); pending.delete(id); },
    };
  };
  const mkHoldCtx = () => ({ _trayMenuHoldBlur: false, _trayMenuHoldBlurTimer: null, diags: [] });
  const runHold = (ctx, timers, on) => new Function('ctx', 'setTimeout', 'clearTimeout', '_modDiag', 'on', holdBody)(
    ctx, timers.setTimeout, timers.clearTimeout, (m) => ctx.diags.push(m), on);

  test('M6-1 字段声明 _trayMenuHoldBlur = false', () => {
    assert.match(main, /\n  _trayMenuHoldBlur: boolean = false;/);
  });

  test('M6-2 置位时 blur：穿透照常复位、不 hide；清位后 blur：hide', () => {
    assert.ok(blurM, '托盘菜单窗应有 blur 处理器');
    const run = (hold) => {
      const win = { ignore: [], hides: 0, isDestroyed: () => false, setIgnoreMouseEvents(...a) { win.ignore.push(a); }, hide() { win.hides++; } };
      new Function('ctx', 'win', blurM[1])({ _trayMenuHoldBlur: hold, _anyDebugDevToolsOpen: () => false }, win);
      return win;
    };
    let w = run(true);
    assert.deepStrictEqual(w.ignore, [[false, { forward: true }]], '让位前仍须复位穿透（残留 ignore=true 会让下次弹窗点不动）');
    assert.strictEqual(w.hides, 0, '取色器打开期间 blur 不收起');
    w = run(false);
    assert.strictEqual(w.hides, 1, '释放后恢复「失焦即收」');
  });

  test('M6-3 blur 体内顺序：穿透复位 → hold 判定 → 调试判定 → hide', () => {
    assert.ok(blurM);
    const b = blurM[1];
    const iReset = b.indexOf('setIgnoreMouseEvents(false, { forward: true })');
    const iHold = b.indexOf('if (ctx._trayMenuHoldBlur) return;');
    const iDbg = b.indexOf('_anyDebugDevToolsOpen()');
    const iHide = b.indexOf('win.hide();');
    assert.ok(iReset >= 0 && iHold >= 0 && iDbg >= 0 && iHide >= 0);
    assert.ok(iReset < iHold && iHold < iHide, 'hold 判定须在穿透复位之后、hide 之前');
    assert.ok(iDbg < iHide, '既有调试让位不回归');
  });

  test('M6-4 显式重开 / 浮窗 hide / closed 一律复位', () => {
    assert.match(main, /\n    this\._trayMenuShowSuppressed = false;\n    this\._setTrayMenuHoldBlur\(false\);/,
      '_showTrayMenu 开头须复位（与 _trayMenuShowSuppressed 解锁同处）');
    assert.ok(hideM && closedM, '托盘菜单窗应有 hide / closed 处理器');
    const run = (body) => {
      const seen = [];
      const ctx = { _trayMenuShowSuppressed: false, _stopTrayMenuTopKeep() {}, _setTrayMenuHoldBlur: (v) => seen.push(v) };
      new Function('ctx', 'win', body)(ctx, {});
      return seen;
    };
    assert.deepStrictEqual(run(hideM[1]), [false], 'hide 处理器须复位');
    assert.deepStrictEqual(run(closedM[1]), [false], 'closed 处理器须复位');
  });

  test('M6-5 IPC：tray-menu:hold-blur 紧邻 tray-menu:action 注册；负载 boolean（非布尔按 false）', () => {
    const iAction = main.indexOf("ipcMain.on('tray-menu:action'");
    const iHold = main.indexOf("ipcMain.on('tray-menu:hold-blur'");
    assert.ok(iAction >= 0 && iHold > iAction, '须注册 tray-menu:hold-blur');
    assert.ok(iHold - iAction < 900, '应放在 tray-menu:action 旁边');
    assert.ok(!main.slice(iAction + 1, iHold).includes('ipcMain.on('), '两者之间不夹其他处理器');
    assert.ok(holdIpcM, 'hold-blur 处理器形态可识别');
    const seen = [];
    const run = new Function('ctx', 'hold', holdIpcM[1].replace(/this\./g, 'ctx.'));
    for (const v of [true, false, 'true', 1, undefined, null]) run({ _setTrayMenuHoldBlur: (v) => seen.push(v) }, v);
    assert.deepStrictEqual(seen, [true, false, false, false, false, false]);
  });

  test('M6-6 120s 兜底定时器：置 true 起表、到点自动清位；置 false 清表；重复置位不叠加', () => {
    const timers = fakeTimers();
    const ctx = mkHoldCtx();
    runHold(ctx, timers, true);
    assert.strictEqual(ctx._trayMenuHoldBlur, true);
    assert.strictEqual(timers.pending.size, 1);
    assert.strictEqual(timers.pending.get(ctx._trayMenuHoldBlurTimer).ms, 120000);
    runHold(ctx, timers, true); // 重复置位：旧表清掉，只留一张
    assert.strictEqual(timers.pending.size, 1);
    assert.deepStrictEqual(timers.cleared, [1]);
    runHold(ctx, timers, false); // 置 false：清表 + 清位
    assert.strictEqual(ctx._trayMenuHoldBlur, false);
    assert.strictEqual(ctx._trayMenuHoldBlurTimer, null);
    assert.deepStrictEqual(timers.cleared, [1, 2]);
    assert.strictEqual(timers.pending.size, 0);
    assert.strictEqual(ctx.diags.length, 0, '正常释放不记兜底日志');
    runHold(ctx, timers, true); // 到点：自动清位 + 兜底日志
    const fired = ctx._trayMenuHoldBlurTimer;
    const t = timers.pending.get(fired);
    assert.strictEqual(t.ms, 120000);
    timers.pending.delete(fired); // 定时器到点即出队，再执行回调
    t.fn();
    assert.strictEqual(ctx._trayMenuHoldBlur, false);
    assert.strictEqual(ctx._trayMenuHoldBlurTimer, null);
    assert.strictEqual(ctx.diags.length, 1);
    runHold(ctx, timers, 1); // 非布尔 true 不置位
    assert.strictEqual(ctx._trayMenuHoldBlur, false);
    assert.strictEqual(timers.pending.size, 0);
  });
});

describe('M7 透明度滑块不再每步重建托盘', () => {
  const passthroughBody = methodBody(/\n  _setPassthroughOpacity\(v: number \| null\): void \{([\s\S]*?)\n  \}/);
  const pinnedBody = methodBody(/\n  _setPinnedOpacity\(v: number \| null\): void \{([\s\S]*?)\n  \}/);

  test('M7-1 _setPassthroughOpacity 真执行：写盘 + edgeDetector 照常，initTray 调用 0 次', () => {
    const writes = [], applied = [];
    let tray = 0;
    const ctx = {
      storage: { _writeConfig: (c) => writes.push(c) },
      edgeDetector: { setPassthroughOpacity: (v) => applied.push(v) },
      initTray: () => { tray++; },
    };
    for (const v of [0.7, 0.6, 0.5, null]) new Function('ctx', 'v', passthroughBody)(ctx, v);
    assert.strictEqual(tray, 0, '滑块每个 input 事件都会调到这里，不得再 initTray()');
    assert.deepStrictEqual(applied, [0.7, 0.6, 0.5, null]);
    assert.deepStrictEqual(writes, [0.7, 0.6, 0.5, null].map((v) => ({ passthroughOpacity: v })));
  });

  test('M7-2 _setPinnedOpacity 同样不重建托盘', () => {
    let tray = 0, got;
    const ctx = { storage: { _writeConfig() {} }, edgeDetector: { setPinnedOpacity: (v) => { got = v; } }, initTray: () => { tray++; } };
    new Function('ctx', 'v', pinnedBody)(ctx, 0.8);
    assert.strictEqual(tray, 0);
    assert.strictEqual(got, 0.8);
  });

  test('M7-3 依据：托盘模板及其子菜单构建器 / 序列化器不依赖两个透明度 getter；滑块值仍随 init 负载下发', () => {
    const bodies = [
      /\n  _trayTemplate\(\): any\[\] \{([\s\S]*?)\n  \}/,
      /\n  _buildHideDelaySubmenu\(\) \{([\s\S]*?)\n  \}/,
      /\n  _buildMaxHistorySubmenu\(\) \{([\s\S]*?)\n  \}/,
      /\n  _buildTagSettingsSubmenu\(\) \{([\s\S]*?)\n  \}/,
      /\n  _serializeTrayTemplate\(\): Record<string, unknown>\[\] \{([\s\S]*?)\n  \}/,
    ].map((re) => {
      const m = main.match(re);
      assert.ok(m, '未找到方法体：' + re);
      return m[1];
    });
    for (const b of bodies) assert.doesNotMatch(b, /_getPassthroughOpacity|_getPinnedOpacity/);
    assert.match(main, /passthrough: this\._getPassthroughOpacity\(\) \?\? 0\.5/);
    assert.match(main, /pinned: this\._getPinnedOpacity\(\) \?\? 0\.6/);
  });
});

describe('M8 Linux 穿透守卫（tray-menu:ignore-mouse）', () => {
  const ipcM = main.match(/ipcMain\.on\('tray-menu:ignore-mouse', \(_event: unknown, ignore: unknown\) => \{([\s\S]*?)\n    \}\);/);
  const run = (platform, alive, ignore) => {
    assert.ok(ipcM, '应有 tray-menu:ignore-mouse 处理器');
    const win = { calls: [], isDestroyed: () => !alive, setIgnoreMouseEvents(...a) { win.calls.push(a); } };
    new Function('ctx', 'process', 'ignore', ipcM[1].replace(/this\./g, 'ctx.'))({ trayMenuWindow: win }, { platform }, ignore);
    return win.calls;
  };

  test('M8-1 linux：一律不处理（不调 setIgnoreMouseEvents），true / false 都不碰', () => {
    assert.deepStrictEqual(run('linux', true, true), [], 'forward 在 Linux 不生效，整窗穿透后无法恢复');
    assert.deepStrictEqual(run('linux', true, false), []);
  });

  test('M8-2 其他平台照常 setIgnoreMouseEvents(ignore, { forward: true })；既有防呆不回归', () => {
    assert.deepStrictEqual(run('win32', true, true), [[true, { forward: true }]]);
    assert.deepStrictEqual(run('darwin', true, false), [[false, { forward: true }]]);
    assert.deepStrictEqual(run('win32', false, true), [], '窗已销毁不处理');
    assert.deepStrictEqual(run('win32', true, 'true'), [], '非布尔负载不处理');
  });

  test('M8-3 守卫位置：linux 判定在处理器开头、先于任何 setIgnoreMouseEvents', () => {
    assert.ok(ipcM);
    const b = ipcM[1];
    const iGuard = b.indexOf("if (process.platform === 'linux') return;");
    assert.ok(iGuard >= 0, '须有 linux 守卫');
    assert.ok(iGuard < b.indexOf('win.setIgnoreMouseEvents('), '守卫须先于对浮窗的 setIgnoreMouseEvents 调用');
  });
});
