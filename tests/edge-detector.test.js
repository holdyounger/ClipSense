/**
 * edge-detector.test.js - EdgeDetector 销毁防护回归
 *
 * 背景（2026-10-10 实机报错）：托盘应用关窗后 mainWindow 已销毁、应用驻留托盘，
 * 100ms 轮询继续跑——_checkMousePosition 入口无 isDestroyed 早退时，
 * 每拍在 getBounds() 抛 "Object has been destroyed"，控制台被
 * [EdgeDetector] 检测错误 刷屏。
 * 本文件锚定：销毁后轮询早退空转（不触碰窗口对象）；存活路径不受影响。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Module = require('node:module');

// ---------------- electron 桩（edge-detector 顶层 require screen） ----------------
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

/** 窗口桩：记录 getBounds 触达次数；destroyed 控制销毁态 */
function makeWindowStub(destroyed) {
  let boundsCalls = 0;
  return {
    isDestroyed: () => destroyed,
    getBounds: () => { boundsCalls++; return { x: 100, y: 100, width: 340, height: 550 }; },
    get boundsCalls() { return boundsCalls; },
    webContents: { send: () => {}, executeJavaScript: () => Promise.resolve(0) },
  };
}

describe('EdgeDetector 销毁防护（2026-10-10 报错修复）', () => {
  test('mainWindow 已销毁：轮询早退空转，不触碰 getBounds', () => {
    const det = new EdgeDetector(makeWindowStub(true), null);
    assert.doesNotThrow(() => det._checkMousePosition());
    assert.strictEqual(det.mainWindow.boundsCalls, 0, '销毁后不得触碰 getBounds');
  });

  test('mainWindow 存活：轮询照常执行（getBounds 被触达）', () => {
    const det = new EdgeDetector(makeWindowStub(false), null);
    assert.doesNotThrow(() => det._checkMousePosition());
    assert.ok(det.mainWindow.boundsCalls >= 1, '存活窗口轮询行为不变');
  });

  test('mainWindow 为 null：轮询早退不抛错', () => {
    const det = new EdgeDetector(null, null);
    assert.doesNotThrow(() => det._checkMousePosition());
  });

  test('销毁后 stop() 复位路径不抛错（before-quit 清理安全）', () => {
    const det = new EdgeDetector(makeWindowStub(true), null);
    det.start();
    assert.doesNotThrow(() => det.stop());
  });
});

// ==================== setOverlayActive（关于/欢迎页挂起，2026-10-11 BUG1） ====================

describe('setOverlayActive：模态 overlay 挂起自动隐藏', () => {
  test('active 时 _startHideTimer 不创建定时器', () => {
    const det = new EdgeDetector(makeWindowStub(false), null);
    det.isWindowVisible = true;
    det.setOverlayActive(true);
    det._startHideTimer();
    assert.strictEqual(det.hideTimerId, null);
  });

  test('active 取消已在跑的倒计时；关闭且鼠标在外恢复', () => {
    const det = new EdgeDetector(makeWindowStub(false), null);
    det.isWindowVisible = true;
    det._lastIsOverPanel = false;
    det._startHideTimer();
    assert.ok(det.hideTimerId, '前置：倒计时已启动');
    det.setOverlayActive(true);
    assert.strictEqual(det.hideTimerId, null, 'overlay 打开取消倒计时');
    det.setOverlayActive(false);
    assert.ok(det.hideTimerId, '关闭且鼠标在外恢复倒计时');
    det._cancelHideTimer(); // 清理句柄，避免 node:test 挂在定时器上
  });

  test('关闭且鼠标在面板上：不恢复倒计时', () => {
    const det = new EdgeDetector(makeWindowStub(false), null);
    det.isWindowVisible = true;
    det._lastIsOverPanel = true;
    det.setOverlayActive(true);
    det.setOverlayActive(false);
    assert.strictEqual(det.hideTimerId, null);
  });
});

// ==================== prepare 硬超时（2026-11-22 启动面板不弹出回归） ====================
// 实机证据：macOS 27.2 上 _showWindow 的 prepare 双 rAF 确认间歇性冻结 9s~146s
//（正常 0.79s），_showAnimationId 恒为 'pending' → 窗口永不 show + 轮询冻结
// →「启动后主面板不主动弹出」。prepare Promise 只处理 reject 不处理"永不 resolve"，
// 本组测试锚定：prepare 不确认时弹出链必须有界兜底，窗口必被显示。

function makeShowChainStub() {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    restore: () => calls.push('restore'),
    setMinimumSize: () => {},
    setIgnoreMouseEvents: () => {},
    setBounds: () => {},
    getBounds: () => ({ x: 100, y: 100, width: 340, height: 550 }),
    show: () => calls.push('show'),
    showInactive: () => calls.push('showInactive'),
    focus: () => calls.push('focus'),
    hide: () => {},
    webContents: {
      send: () => {},
      executeJavaScript: () => new Promise(() => {}), // 永不 resolve = prepare 卡死
    },
  };
  return { win, calls };
}

describe('prepare 硬超时：渲染层确认冻结时弹出链必须有界兜底（2026-11-22 回归）', () => {
  test('prepare 永不 resolve：show 链 ~800ms 内完成 showInactive + 过渡锁解除', async () => {
    const { win, calls } = makeShowChainStub();
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 80; // 测试加速；生产默认 900
    det.forceShow();
    // 最坏路径：80ms prepare 兜底 → +50ms → showInactive(~130ms) → 'in' 400ms 硬
    // 超时 → startIn 立 320ms 过渡锁 → ~850ms 解除。等 950ms 断言整条链有界完成。
    await new Promise((r) => setTimeout(r, 950));
    assert.ok(calls.includes('showInactive'), 'prepare 冻结时必须兜底 show 窗口（实际调用: ' + JSON.stringify(calls) + '）');
    assert.strictEqual(det._showAnimationId, null, '过渡锁须解除（轮询恢复）');
  });

  test('prepare 正常 resolve：走原链路，不受超时兜底影响', async () => {
    const { win, calls } = makeShowChainStub();
    win.webContents.executeJavaScript = () => Promise.resolve('paint-ready');
    const det = new EdgeDetector(win, null);
    det.forceShow();
    await new Promise((r) => setTimeout(r, 450)); // 等 320ms 过渡锁到期
    assert.ok(calls.includes('showInactive'), '正常确认路径照常显示');
    assert.strictEqual(det._showAnimationId, null, '过渡锁正常解除');
  });

  test('forceHide 在 prepare 冻结中：作废在途兜底，不误显示', async () => {
    const { win, calls } = makeShowChainStub();
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 80;
    det.forceShow();
    await new Promise((r) => setTimeout(r, 20));
    det.forceHide(); // 用户显式收起：代际递增后兜底不得再 show
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(!calls.includes('showInactive'), 'forceHide 后在途兜底必须作废');
  });
});

// ==================== Alt+V 唤出可靠性（2026-11-26 性能/体验优化） ====================
// 实机症状：① Alt+V 经常「按了没反应」；② 唤出后双击条目失灵。
// 根因链：
//  - toggle() 在 hide 动画期 / prepare 冻结期静默 return，热键空转；
//  - 显式唤出的 focus() 会把 Windows 前台从目标窗口（WorkBuddy 输入框）抢走：
//    NOACTIVATE 只挡用户点击激活，挡不住程序化激活 → 双击注入落空。
//    2026-12-01 二次修复：显式唤出也统一 showInactive()，只抓目标不抢焦。

describe('Alt+V 唤出可靠性（2026-11-26 / 12-01 焦点修正）', () => {
  test('显式唤出：showInactive 不抢焦（目标窗口前台保留）', async () => {
    const { win, calls } = makeShowChainStub();
    win.webContents.executeJavaScript = () => Promise.resolve('paint-ready');
    const det = new EdgeDetector(win, null);
    det.toggle(true); // index.ts 的 Alt+V 入口
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(calls.includes('showInactive'), '显式唤出必须不激活窗口');
    assert.ok(!calls.includes('show'), 'show() 会激活窗口，抢走目标输入框焦点');
    assert.ok(!calls.includes('focus'), '程序化 focus() 同样会夺焦（NOACTIVATE 挡不住）');
    det._cancelShowAnimation();
  });

  test('面板已可见时再次 Alt+V：只重抓粘贴目标，不抢焦', () => {
    const { win, calls } = makeShowChainStub();
    const det = new EdgeDetector(win, null);
    det.isWindowVisible = true; // 走早退分支：不重播动画，只重抓目标
    det._showAnimationId = null;
    det.setOnShown(() => calls.push('capture')); // index.ts 里挂的是 _diagCapture
    det.forceShow(null, true); // focusOnShow=true = Alt+V 显式唤出

    assert.ok(calls.includes('capture'), '重复显式唤出也必须重抓目标（否则 tracked 被清后双击无目标）');
    assert.ok(!calls.includes('focus'), '重复唤出不得抢焦（目标输入框焦点必须保留）');
  });

  test('隐藏动画中再次按下：取消滑出并回弹（不再丢弃）', () => {
    const { win } = makeShowChainStub();
    const execs = [];
    win.webContents.executeJavaScript = (code) => {
      execs.push(String(code));
      return Promise.resolve('paint-ready');
    };
    const det = new EdgeDetector(win, null);
    det.isWindowVisible = true;
    det._isHiding = true;
    det.toggle();
    assert.strictEqual(det._isHiding, false, '隐藏动画必须被取消');
    assert.strictEqual(det.isWindowVisible, true);
    assert.ok(execs.some((c) => c.includes("'in'")), '必须回放 slide in 取消滑出');
  });

  test('prepare 冻结期再按一次：立即兜底显示，不空等到 900ms', async () => {
    const { win, calls } = makeShowChainStub(); // executeJavaScript 永不 resolve
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 5000; // 确保硬超时不会先到（证明是 hotkey 触发的兜底）
    det.toggle(true);
    assert.strictEqual(det._showAnimationId, 'pending', '前置：prepare 在途');
    det.toggle(true); // 用户认为「没弹出」再按一次
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(calls.includes('showInactive'), '重复按键必须立即兜底显示（不等 prepare 超时）');
    det._cancelShowAnimation();
  });

  test('非显式唤出（桌宠/托盘）仍走 showInactive，不抢焦点', async () => {
    const { win, calls } = makeShowChainStub();
    win.webContents.executeJavaScript = () => Promise.resolve('paint-ready');
    const det = new EdgeDetector(win, null);
    det.forceShow();
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(calls.includes('showInactive'));
    assert.ok(!calls.includes('focus'), '自动唤出不抢焦点');
    det._cancelShowAnimation();
  });
});

// ==================== Alt 穿透仅在面板内响应（2026-11-26） ====================
// 实机症状：鼠标在别的应用上按 Alt（Alt+Tab / 应用快捷键），面板仍降透明/点击穿透。
// 规则：光标不在面板内时探针不推进；已生效的穿透在光标移出瞬间立即解除。

describe('Alt 穿透仅响应面板内（2026-11-26）', () => {
  const PANEL = { x: 100, y: 100, width: 340, height: 550 };
  const origCursor = screenStub.getCursorScreenPoint;

  function makeModStub() {
    const ignoreCalls = [];
    return {
      ignoreCalls,
      win: {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        getBounds: () => ({ ...PANEL }),
        setIgnoreMouseEvents: (v) => ignoreCalls.push(v),
        setMinimumSize: () => {},
        setBounds: () => {},
        show: () => {},
        showInactive: () => {},
        focus: () => {},
        hide: () => {},
        webContents: {
          send: () => {},
          executeJavaScript: () => Promise.resolve(0),
          sendInputEvent: () => {},
        },
      },
    };
  }

  function cleanup(det) {
    if (det._mouseLeaveDebounceId) {
      clearTimeout(det._mouseLeaveDebounceId);
      det._mouseLeaveDebounceId = null;
    }
    det._cancelHideTimer();
    screenStub.getCursorScreenPoint = origCursor;
  }

  test('光标在面板外按住 Alt：不触发穿透/降透明', () => {
    const { win, ignoreCalls } = makeModStub();
    const det = new EdgeDetector(win, null);
    try {
      screenStub.getCursorScreenPoint = () => ({ x: 0, y: 0 }); // 面板外
      det.isWindowVisible = true;
      det.setModifierProbe(() => true);
      det._checkMousePosition();
      det._checkMousePosition();
      det._checkMousePosition();
      assert.strictEqual(det._modPass.isActive(), false, '面板外不得确认穿透');
      assert.ok(!ignoreCalls.includes(true), '面板外不得 setIgnoreMouseEvents(true)');
    } finally { cleanup(det); }
  });

  test('光标在面板内按住 Alt 开启穿透；移出面板立即解除', () => {
    const { win, ignoreCalls } = makeModStub();
    const det = new EdgeDetector(win, null);
    try {
      screenStub.getCursorScreenPoint = () => ({ x: 200, y: 200 }); // 面板内
      det.isWindowVisible = true;
      det.setModifierProbe(() => true);
      det._checkMousePosition();
      det._checkMousePosition(); // 2 拍防抖确认
      assert.strictEqual(det._modPass.isActive(), true, '面板内按住 Alt 应开启穿透');
      assert.strictEqual(ignoreCalls[ignoreCalls.length - 1], true);

      screenStub.getCursorScreenPoint = () => ({ x: 0, y: 0 }); // 按住 Alt 移到面板外
      det._checkMousePosition();
      assert.strictEqual(det._modPass.isActive(), false, '移出面板必须立即解除穿透');
      assert.strictEqual(ignoreCalls[ignoreCalls.length - 1], false);
    } finally { cleanup(det); }
  });

  test('面板隐藏（贴边模式）：探针不推进', () => {
    const { win, ignoreCalls } = makeModStub();
    const det = new EdgeDetector(win, null);
    try {
      screenStub.getCursorScreenPoint = () => ({ x: 200, y: 200 });
      det.isWindowVisible = false;
      det.setMode('edge');
      det.setModifierProbe(() => true);
      det._checkMousePosition();
      det._checkMousePosition();
      assert.strictEqual(det._modPass.isActive(), false);
      assert.ok(!ignoreCalls.includes(true));
    } finally { cleanup(det); }
  });
});

// ==================== clampToWorkArea（2026-12-10 高 DPI 唤出修复） ====================

describe('clampToWorkArea：整窗落在工作区内', () => {
  const wa = { x: 0, y: 0, width: 1463, height: 914 };
  const w = 340;
  const h = 550;

  test('拖到屏幕下缘的面板位置 → y 被夹紧到 workArea 底部之上', () => {
    const got = EdgeDetector.clampToWorkArea(1031, 752, wa, w, h);
    assert.deepStrictEqual(got, { x: 1031, y: 364 });
  });

  test('负坐标/左上角越界 → 夹紧到工作区原点', () => {
    const got = EdgeDetector.clampToWorkArea(-30, -80, wa, w, h);
    assert.deepStrictEqual(got, { x: 0, y: 0 });
  });

  test('工作区比面板还小 → 不产生负坐标', () => {
    const tiny = { x: 10, y: 20, width: 200, height: 300 };
    const got = EdgeDetector.clampToWorkArea(500, 500, tiny, w, h);
    assert.deepStrictEqual(got, { x: 10, y: 20 });
  });

  test('正常位置原样保留（右/下边界恰好贴合不算越界）', () => {
    const got = EdgeDetector.clampToWorkArea(1123, 364, wa, w, h);
    assert.deepStrictEqual(got, { x: 1123, y: 364 });
  });
});
