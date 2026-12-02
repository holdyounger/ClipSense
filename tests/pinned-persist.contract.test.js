'use strict';
/** 契约：主窗口「固定窗口」状态跨重启持久化（2026-12-02 小M）
 *
 * 背景：托盘勾「固定窗口」后重启回退为自动隐藏——edgeDetector.setPinned 是纯内存态，
 * 无任何落盘；托盘 checkbox 初值读内存，启动也没有恢复链路。
 *
 * 契约：
 * ① 托盘「固定窗口」checkbox 真执行 click：勾选写 config.windowPinned=true 并应用，
 *    取消写 false（false 也要落盘，取消固定同样要记忆）；仍经 edgeDetector.setPinned 应用。
 * ② 启动恢复：init() 读 _getWindowPinned() 以 restoreStateOnly 应用到 edgeDetector
 *    （只落内存态不弹窗——启动时面板保持隐藏，首次唤出即固定语义）；restore 分支真执行：
 *    不调 showInactive，普通分支行为不变（固定仍 showInactive）。
 * ③ 托盘 checkbox checked 初值读 edgeDetector.isPinned（由持久值在启动时恢复）；
 *    _getWindowPinned 未设置/读失败默认 false（老用户体验不变）；渲染层 IPC set-pinned
 *    与托盘同口径持久化。
 *
 * 做法：直接读 src/main/index.ts / src/main/edge-detector.ts 源码（不依赖 dist 同步），
 * 按方法名/锚点抽取方法体真执行（同 tray-batch3-main.contract.test.js 模式）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8');
const edge = fs.readFileSync(path.join(ROOT, 'src/main/edge-detector.ts'), 'utf8');

/** 抽取方法体：签名正则定位，体到首个 2 空格缩进的 `}`；this → ctx */
function methodBody(src, signatureRe) {
  const m = src.match(signatureRe);
  assert.ok(m, '未找到方法体：' + signatureRe);
  return m[1].replace(/this\./g, 'ctx.');
}

// ---------- 抽取（模块加载期一次） ----------
// 托盘「固定窗口」checkbox 项的 click 回调体（label 锚点定位，非贪婪到 click 闭合）
const CLICK_RE = /label: '固定窗口',[\s\S]*?click: \(menuItem: \{ checked: boolean \}\) => \{([\s\S]*?)\n        \},/;
// 「固定窗口」整项块（checked 初值断言用，截取 label 后 400 字符）
const ITEM_BLOCK_RE = /label: '固定窗口'[\s\S]{0,400}/;
const GET_PINNED_RE = /\n  _getWindowPinned\(\): boolean \{([\s\S]*?)\n  \}/;
const SET_PINNED_RE = /\n  _setWindowPinned\(pinned: boolean\): void \{([\s\S]*?)\n  \}/;
const INIT_RE = /\n  async init\(\) \{([\s\S]*?)\n  \}/;
const IPC_SET_PINNED_RE = /ipcMain\.handle\('set-pinned', \(event, pinned\) => \{([\s\S]*?)\n    \}\);/;
const EDGE_SET_PINNED_RE = /\n  setPinned\(pinned: boolean, opts\?: \{ restoreStateOnly\?: boolean \}\): void \{([\s\S]*?)\n  \}/;

const runGetWindowPinned = new Function('ctx', methodBody(main, GET_PINNED_RE));
const runSetWindowPinned = new Function('ctx', 'pinned', methodBody(main, SET_PINNED_RE));
const runEdgeSetPinned = new Function('ctx', 'pinned', 'opts', 'console',
  methodBody(edge, EDGE_SET_PINNED_RE).replace(/ as never/g, '').replace(/const pinnedLevel: string =/g, 'const pinnedLevel ='));

const runTrayClick = (() => {
  const m = main.match(CLICK_RE);
  assert.ok(m, '未找到托盘「固定窗口」click 回调体');
  return new Function('ctx', 'menuItem', m[1].replace(/this\./g, 'ctx.'));
})();

/** 主进程侧桩：storage 记录写入；edgeDetector 记录 setPinned 调用 */
function mkMainCtx() {
  const ctx = {
    storage: {
      _cfg: {}, writes: [],
      _readConfig() { return this._cfg; },
      _writeConfig(p) { this.writes.push(p); Object.assign(this._cfg, p); },
    },
    edgeDetector: { calls: [], setPinned(p, o) { this.calls.push([p, o]); } },
  };
  ctx._setWindowPinned = (p) => runSetWindowPinned(ctx, p);
  return ctx;
}

/** EdgeDetector 桩：覆盖 setPinned 体触达的全部成员 */
function mkEdgeCtx() {
  const ctx = {
    isPinned: false, _appliedOpacity: null, synced: 0, showCalls: 0, hideTimerStarted: 0,
    _syncWindowOpacity() { this.synced++; },
    _cancelHideTimer() {}, _cancelHideAnimation() {},
    _startHideTimer() { this.hideTimerStarted++; },
    _hiddenEdge: 'right', isWindowVisible: false, _lastIsOverPanel: false,
    mainWindow: {
      isDestroyed: () => false, isVisible: () => false,
      showInactive() { ctx.showCalls++; },
      setAlwaysOnTop() {},
      webContents: { executeJavaScript: () => Promise.resolve() },
    },
  };
  return ctx;
}

describe('固定窗口状态持久化（2026-12-02）', () => {
  test('① 托盘勾选→写 windowPinned=true；取消→写 false（真执行 click）', () => {
    const ctx = mkMainCtx();
    runTrayClick(ctx, { checked: true });
    assert.equal(ctx.storage._cfg.windowPinned, true, '勾选后应写 windowPinned=true');
    assert.deepEqual(ctx.edgeDetector.calls, [[true, undefined]], '仍应经 edgeDetector.setPinned 应用');
    runTrayClick(ctx, { checked: false });
    assert.equal(ctx.storage._cfg.windowPinned, false, '取消固定也要写 windowPinned=false');
    assert.deepEqual(ctx.edgeDetector.calls, [[true, undefined], [false, undefined]]);
  });

  test('② 启动恢复：init 读持久值 restoreStateOnly 应用；restore 不弹窗', () => {
    const initBody = main.match(INIT_RE);
    assert.ok(initBody, '未找到 init 方法体');
    assert.ok(
      initBody[1].includes('this.edgeDetector.setPinned(this._getWindowPinned(), { restoreStateOnly: true })'),
      'init 应把持久化 windowPinned 以 restoreStateOnly 应用到 edgeDetector'
    );
    const ctx = mkEdgeCtx();
    runEdgeSetPinned(ctx, true, { restoreStateOnly: true }, { log() {} });
    assert.equal(ctx.isPinned, true, 'restore 应落内存态');
    assert.equal(ctx.showCalls, 0, 'restore 不得弹窗（启动时面板保持隐藏）');
    assert.ok(ctx.synced > 0, 'restore 应同步透明度口径');
    const ctx2 = mkEdgeCtx();
    runEdgeSetPinned(ctx2, true, undefined, { log() {} });
    assert.equal(ctx2.showCalls, 1, '普通分支（托盘/IPC 路径）固定仍弹窗，行为不变');
  });

  test('③ checkbox 初值读内存态（由持久值恢复）；默认 false；IPC set-pinned 同口径', () => {
    const block = main.match(ITEM_BLOCK_RE);
    assert.ok(block, '未找到「固定窗口」菜单项块');
    assert.match(block[0], /type: 'checkbox'/);
    assert.match(block[0], /checked: this\.edgeDetector \? this\.edgeDetector\.isPinned : false/,
      'checkbox checked 初值读 edgeDetector.isPinned（启动已由持久值恢复）');
    const c1 = mkMainCtx(); c1.storage._cfg = { windowPinned: true };
    assert.equal(runGetWindowPinned(c1), true);
    const c2 = mkMainCtx(); c2.storage._cfg = { windowPinned: false };
    assert.equal(runGetWindowPinned(c2), false, 'false 也读回 false');
    const c3 = mkMainCtx();
    assert.equal(runGetWindowPinned(c3), false, '未设置（老用户）默认 false');
    const c4 = mkMainCtx(); c4.storage._readConfig = () => { throw new Error('boom'); };
    assert.equal(runGetWindowPinned(c4), false, '读失败回落 false');
    const ipc = main.match(IPC_SET_PINNED_RE);
    assert.ok(ipc, '未找到 set-pinned IPC handler');
    assert.match(ipc[1], /this\._setWindowPinned\(pinned\)/, '渲染层固定入口与托盘同口径持久化');
  });
});
