/**
 * panel-position-mode-switch.contract.test.js - 固定态切桌宠模式主面板位置保持（2026-12-01）
 *
 * 实机症状：主面板处于「固定窗口」状态（面板可见），托盘隐藏模式切到「桌宠」时，
 * 主面板跳到屏幕中央，随后反馈「还会闪烁一下」。
 *
 * 根因：_applyHideMode 首次进 pet 的分支无条件 forceShow()；EdgeDetector._showWindow
 * 在 _hiddenAtPos 为空时回退 _lastDraggedPos。面板拖拽走 CSS -webkit-app-region
 * 原生通道，从不回写 _lastDraggedPos——它永远是 BrowserWindow 创建时的居中坐标。
 * 可见窗口被 forceShow 重定位 → 跳到屏幕中央；且 forceShow 的 prepare→in 会把
 * 已显示内容变透明再淡入，叠加可见透明窗 setBounds 的 DWM 重分配 → 闪烁。
 *
 * 契约：①面板已在场时不重跑弹出链、几何不变时零 setBounds；②外部隐藏前记住
 * 最后可见位；③窗口隐藏时既有定位优先级保持不变。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const CENTER = { x: 790, y: 265 };          // BrowserWindow 默认居中（1920×1080 / 340×550）
const USER_POS = { x: 1250, y: 90 };        // 用户把面板拖到的位置（原生拖拽，不回写 _lastDraggedPos）

const screenStub = {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    workAreaSize: { width: 1920, height: 1080 },
  }),
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  return id === 'electron' ? { screen: screenStub } : origRequire.apply(this, arguments);
};
const EdgeDetector = require(path.join(__dirname, '..', 'dist', 'main', 'edge-detector.js'));
Module.prototype.require = origRequire;

/** 可见/隐藏两态窗口桩：记录 setBounds 的落点 */
function makePanelStub({ visible, bounds = USER_POS }) {
  let current = { ...bounds, width: 340, height: 550 };
  let shown = visible;
  const placed = [];
  return {
    isDestroyed: () => false,
    isVisible: () => shown,
    setVisible: (v) => { shown = v; },
    isMinimized: () => false,
    restore: () => {},
    show: () => {},
    showInactive: () => {},
    focus: () => {},
    hide: () => {},
    isFocused: () => false,
    setAlwaysOnTop: () => {},
    setMinimumSize: () => {},
    setIgnoreMouseEvents: () => {},
    getBounds: () => ({ ...current }),
    setBounds: (b) => { placed.push({ ...b }); current = { ...b }; },
    webContents: {
      send: () => {},
      executeJavaScript: () => Promise.resolve('paint-ready'),
      sendInputEvent: () => {},
    },
    placed,
    getCurrent: () => ({ ...current }),
  };
}

describe('固定态切桌宠：主面板位置不得跳到屏幕中央', () => {
  test('几何已相同时 forceShow 零 setBounds：可见透明窗不做 DWM 重分配（不闪）', () => {
    const win = makePanelStub({ visible: true });
    const det = new EdgeDetector(win, null);
    // 模拟真实状态：start() 时读到创建期的居中坐标，此后原生拖拽从未回写
    det._lastDraggedPos = { ...CENTER };
    det._hiddenAtPos = null;
    det.isWindowVisible = true;
    det.isPinned = true; // 固定窗口：_hideWindow 不会执行，_hiddenAtPos 不会被刷新

    det.forceShow();

    assert.strictEqual(win.placed.length, 0, '几何与当前一致时不得再 setBounds（透明窗整窗闪烁根因）');
    assert.strictEqual(win.getCurrent().x, USER_POS.x, 'x 保持用户当前位置');
    assert.strictEqual(win.getCurrent().y, USER_POS.y, 'y 保持用户当前位置');
    det.stop();
  });

  test('markVisibleWithoutShow：作废在途弹出链、保持可见、零几何操作', () => {
    const win = makePanelStub({ visible: true });
    const det = new EdgeDetector(win, null);
    det.isWindowVisible = true;
    const gen = det._showGeneration;
    det._showAnimationId = 'pending';

    det.markVisibleWithoutShow();

    assert.strictEqual(det.isWindowVisible, true, '可见标记保持');
    assert.strictEqual(det._showAnimationId, null, '在途弹出链须作废（迟到的 prepare 会再次变透明 = 闪）');
    assert.ok(det._showGeneration > gen, '代际递增使迟到回调失效');
    assert.strictEqual(win.placed.length, 0, '零 setBounds');
    det.stop();
  });

  test('外部 hide（桌宠舞台已存在时切模式）记住最后可见位，下次唤出不回退居中坐标', () => {
    const win = makePanelStub({ visible: true });
    const det = new EdgeDetector(win, null);
    det._lastDraggedPos = { ...CENTER };
    det.isWindowVisible = true;
    det.isPinned = true;

    // _applyHideMode 运行期分支：notifyExternalHide() → mainWindow.hide()
    det.notifyExternalHide();
    win.setVisible(false);
    assert.deepStrictEqual(det._hiddenAtPos, USER_POS, '外部 hide 前须记下最后可见位置');

    det.forceShow(); // Alt+V / 托盘再次唤出
    assert.strictEqual(win.getCurrent().x, USER_POS.x, '唤出应回到用户拖到的位置');
    assert.strictEqual(win.getCurrent().y, USER_POS.y);
    assert.strictEqual(win.placed.length, 0, '隐藏位与当前几何一致时不重复 setBounds');
    det.stop();
  });

  test('面板隐藏时仍按旧优先级定位：先隐藏位，再拖拽位（行为不变）', async () => {
    const win = makePanelStub({ visible: false });
    const det = new EdgeDetector(win, null);
    det._lastDraggedPos = { ...CENTER };
    det._hiddenAtPos = { x: 600, y: 120 };
    det.forceShow();
    assert.strictEqual(win.placed[0].x, 600, '隐藏位优先');
    assert.strictEqual(win.placed[0].y, 120);

    const win2 = makePanelStub({ visible: false });
    const det2 = new EdgeDetector(win2, null);
    det2._lastDraggedPos = { ...CENTER };
    det2._hiddenAtPos = null;
    det2.forceShow();
    assert.strictEqual(win2.placed[0].x, CENTER.x, '隐藏态无隐藏位时仍回退拖拽位');
    assert.strictEqual(win2.placed[0].y, CENTER.y);
    det.stop(); det2.stop();
  });

  test('切桌宠源码锚点：面板已在场时不重跑 forceShow 弹出链（防闪烁）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    const apply = src.slice(src.indexOf('_applyHideMode(): void'), src.indexOf('_createPetStage(): void'));
    const start = apply.indexOf('if (!this._petStageCreatedOnce)');
    const firstPet = apply.slice(start, apply.indexOf('return;', start));
    assert.match(firstPet, /const panelVisible = /, '须先判原生可见态');
    assert.match(firstPet, /if \(panelVisible\)/, '可见面板走原位保持分支');
    assert.match(firstPet, /markVisibleWithoutShow\(\)/, '须作废在途弹出链且保持可见标记，不能只改布尔字段');
    assert.ok(firstPet.indexOf('if (panelVisible)') < firstPet.indexOf('ed.forceShow()'),
      'forceShow 只能在面板不可见（启动首次）时执行，不得对可见面板重播 prepare→in');
  });

  test('源码锚点：可见面板原位重显守卫位于 _showWindow 定位链内', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'edge-detector.ts'), 'utf8');
    const show = src.slice(src.indexOf('_showWindow(display?: EdgeDisplay)'), src.indexOf('_getNearestEdge()'));
    const from = show.indexOf('let targetX');
    const guard = show.indexOf('this.mainWindow.isVisible()', from);
    const fallback = show.indexOf('if (this._hiddenAtPos)', from);
    assert.ok(guard > -1, '须按原生可见态判定，不能依赖可能被外部 hide 污染的 isWindowVisible');
    assert.ok(guard < fallback, '守卫须位于定位链内、先于隐藏位/拖拽位回退（早退分支的 isVisible 不算）');
    assert.match(show, /wb\.x !== nextBounds\.x[\s\S]*?this\.mainWindow\.setBounds\(nextBounds\)/,
      '几何完全相同必须跳过 setBounds（可见透明窗 DWM 重分配 = 闪烁）');
  });
});
