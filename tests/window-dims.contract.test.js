'use strict';
/**
 * @file window-dims.contract.test.js
 * @brief 主窗口尺寸常量（window-dims.ts）直测 + 消费点联动契约（index.ts / edge-detector.ts）
 * @author Montarius
 * @date 2026-12-04
 *
 * 背景（Docs/测试用例矩阵-2026-12-04.md §1 现状取证）：window-dims.ts 零直测——
 * tests/ 下无任何文件引用 window-dims / WINDOW_*；既有测试里的 340×550 全是夹具里
 * 手写的字面量（edge-detector.test.js:36、pet-manager.test.js:96 等），常量漂移不会被
 * 任何测试发现。本文件补三层：① dist 常量面直测；② src↔dist 一致 + 消费点静态守卫
 * （window-dims.ts:8-13 自述的耦合清单）；③ 经 EdgeDetector 真执行验证常量参与定位与贴边判定。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
/** dist/main 目录：默认仓库产物；红检（变异验证）时用 CS_TEST_DIST_MAIN 指向变异副本 */
const DIST_MAIN = process.env.CS_TEST_DIST_MAIN ? path.resolve(process.env.CS_TEST_DIST_MAIN) : path.join(ROOT, 'dist', 'main');
const DIST_DIMS = path.join(DIST_MAIN, 'window-dims.js');
const DIST_EDGE = path.join(DIST_MAIN, 'edge-detector.js');
for (const p of [DIST_DIMS, DIST_EDGE]) {
  if (!fs.existsSync(p)) throw new Error(`${path.basename(p)} 不存在——先跑 tsc（npm run build:ts）`);
}

/** electron 桩：edge-detector 顶层 require('electron') 只取 screen */
const screenStub = {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    workAreaSize: { width: 1920, height: 1080 },
  }),
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { screen: screenStub };
  return origLoad.call(this, request, ...rest);
};
const dims = require(DIST_DIMS);
const EdgeDetector = require(DIST_EDGE);

/**
 * @brief 静音 console.log 并收集日志
 * @param {Function} fn 同步回调
 * @return {{ value: *, logs: string[] }}
 */
function silence(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => { logs.push(a.map(String).join(' ')); };
  try { return { value: fn(), logs }; } finally { console.log = orig; }
}

/**
 * @brief 构造窗口桩：记录 setBounds 调用并回写 bounds
 * @param {object} [bounds0] 初始 bounds
 * @param {boolean} [visible] isVisible 返回值
 * @return {object} 窗口桩
 */
function makeWindow(bounds0 = { x: 790, y: 265, width: 340, height: 550 }, visible = false) {
  const bounds = { ...bounds0 };
  const setBoundsCalls = [];
  return {
    _bounds: bounds, _setBoundsCalls: setBoundsCalls,
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
    restore() {},
    setMinimumSize() {},
    setIgnoreMouseEvents() {},
    setOpacity() {},
    getBounds: () => ({ ...bounds }),
    setBounds: (b) => { setBoundsCalls.push({ ...b }); Object.assign(bounds, b); },
    setPosition() {},
    show() {}, showInactive() {}, hide() {}, focus() {},
    setAlwaysOnTop() {},
    webContents: { send() {}, sendInputEvent() {}, executeJavaScript: () => new Promise(() => {}) },
  };
}

/**
 * @brief 构造显示器描述
 * @param {number} x 工作区原点 x
 * @param {number} y 工作区原点 y
 * @param {number} width 工作区宽
 * @param {number} height 工作区高
 * @return {object} EdgeDisplay 形态
 */
function display(x, y, width, height) {
  return { workArea: { x, y, width, height }, workAreaSize: { width, height } };
}

/**
 * @brief 对大文本做正则断言（不把整份源码塞进断言失败信息）
 * @param {RegExp} re 期望命中的正则
 * @param {string} text 被检文本
 * @param {string} msg 失败说明
 * @return {void}
 */
function assertHits(re, text, msg) { assert.ok(re.test(text), msg + '（未命中 ' + re + '）'); }

/**
 * @brief 对大文本做「不得命中」断言
 * @param {RegExp} re 不得命中的正则
 * @param {string} text 被检文本
 * @param {string} msg 失败说明
 * @return {void}
 */
function assertNoHit(re, text, msg) { assert.ok(!re.test(text), msg + '（命中 ' + String(re.exec(text) && re.exec(text)[0]) + '）'); }

/** @brief 去掉行尾注释，避免注释里的 340×550 等说明文字误伤硬编码扫描 @param {string} s 源码 @return {string} 去注释后的代码 */
const stripComments = (s) => s.replace(/\/\/.*$/gm, '');

describe('window-dims：常量面（单一来源）', () => {
  test('导出 WINDOW_WIDTH=340 / WINDOW_HEIGHT=550 / WINDOW_HALF_WIDTH=170；半宽恰为宽的一半且为整数', () => {
    assert.strictEqual(dims.WINDOW_WIDTH, 340);
    assert.strictEqual(dims.WINDOW_HEIGHT, 550);
    assert.strictEqual(dims.WINDOW_HALF_WIDTH, dims.WINDOW_WIDTH / 2);
    assert.strictEqual(Number.isInteger(dims.WINDOW_HALF_WIDTH), true, '半宽须为整数像素（贴边左右判定用）');
  });

  test('黄金比例构图：height/width ≈ φ（|比值 − 1.618| ≤ 0.001），且宽度为偶数', () => {
    const ratio = dims.WINDOW_HEIGHT / dims.WINDOW_WIDTH;
    assert.ok(Math.abs(ratio - 1.618) <= 0.001, `高宽比 ${ratio.toFixed(4)} 偏离 φ`);
    assert.strictEqual(dims.WINDOW_WIDTH % 2, 0);
  });

  test('dist 与 src 字面量一致（防陈旧产物假绿）', () => {
    const src = read('src/main/window-dims.ts');
    const w = /export const WINDOW_WIDTH = (\d+);/.exec(src);
    const h = /export const WINDOW_HEIGHT = (\d+);/.exec(src);
    assert.ok(w && h, 'src 常量声明可定位');
    assert.strictEqual(dims.WINDOW_WIDTH, Number(w[1]));
    assert.strictEqual(dims.WINDOW_HEIGHT, Number(h[1]));
    assertHits(/export const WINDOW_HALF_WIDTH = WINDOW_WIDTH \/ 2;/, src, '半宽必须派生，不得另写死数字');
  });
});

describe('window-dims：消费点接线（window-dims.ts:8-13 自述耦合清单）', () => {
  test('index.ts createWindow 的初始宽高来自常量，段内不得出现 340/550/360/560 硬编码', () => {
    const mainTs = read('src/main/index.ts');
    assertHits(/const \{ WINDOW_WIDTH, WINDOW_HEIGHT \} = require\('\.\/window-dims'\)/, mainTs, 'index.ts 须从 window-dims 取宽高常量');
    const start = mainTs.indexOf('  createWindow() {');
    const seg = mainTs.slice(start, mainTs.indexOf('new BrowserWindow({', start) + 400);
    assertHits(/width: windowWidth,/, seg, 'BrowserWindow 宽度须用 windowWidth');
    assertHits(/height: WINDOW_HEIGHT,/, seg, 'BrowserWindow 高度须用 WINDOW_HEIGHT');
    assertHits(/const windowWidth = WINDOW_WIDTH;/, seg, 'windowWidth 须派生自常量');
    assertNoHit(/\b(340|550|360|560)\b/, stripComments(seg), '尺寸只允许来自 window-dims 常量');
  });

  test('edge-detector.ts 经 require 取三常量：弹出定位用 WIDTH/HEIGHT，贴边判定用 HALF_WIDTH；无硬编码', () => {
    const edgeTs = read('src/main/edge-detector.ts');
    assertHits(/const \{ WINDOW_WIDTH, WINDOW_HEIGHT, WINDOW_HALF_WIDTH \} = require\('\.\/window-dims'\)/, edgeTs, 'edge-detector 须取三常量');
    assertHits(/const windowWidth = WINDOW_WIDTH;/, edgeTs, '弹出宽度须用常量');
    assertHits(/const windowHeight = Math\.min\(WINDOW_HEIGHT, height\);/, edgeTs, '弹出高度须用常量并按工作区钳制');
    assertHits(/return \(x \+ WINDOW_HALF_WIDTH - dx\) <= \(\(dx \+ dw\) - \(x \+ WINDOW_HALF_WIDTH\)\) \? 'left' : 'right';/, edgeTs,
      '贴边左右判定须用半宽常量');
    assertNoHit(/\b(340|550|170)\b/, stripComments(edgeTs), '消费点不得回退为硬编码尺寸（改尺寸必须联动）');
  });

  test('dist 产物同样消费常量（require("./window-dims")），而非编译期散落字面量', () => {
    const edgeJs = read('dist/main/edge-detector.js');
    assertHits(/require\(['"]\.\/window-dims['"]\)/, edgeJs, 'dist 须运行期 require 常量模块');
    assertHits(/WINDOW_HALF_WIDTH - dx/, edgeJs, 'dist 的贴边判定必须读常量');
  });
});

describe('window-dims：经 EdgeDetector 真执行的联动行为', () => {
  test('_getNearestEdgeForPoint：窗口中心恰在显示器中线 → left（<= 取左）；中线 ±1px 分别归左右', () => {
    const det = new EdgeDetector(makeWindow(), null);
    const d = display(0, 0, 1920, 1080);
    const mid = 960 - dims.WINDOW_HALF_WIDTH; // 窗口左缘落在该 x 时，窗口中心恰为显示器中线
    assert.strictEqual(mid, 790);
    assert.strictEqual(det._getNearestEdgeForPoint(mid, d), 'left', '恰好等距 → 左');
    assert.strictEqual(det._getNearestEdgeForPoint(mid + 1, d), 'right');
    assert.strictEqual(det._getNearestEdgeForPoint(mid - 1, d), 'left');
    assert.strictEqual(det._getNearestEdgeForPoint(0, d), 'left');
    assert.strictEqual(det._getNearestEdgeForPoint(1920 - dims.WINDOW_WIDTH, d), 'right');
  });

  test('_getNearestEdgeForPoint：负原点副屏（工作区 x=-1280）以工作区中线对称判定', () => {
    const det = new EdgeDetector(makeWindow(), null);
    const d = display(-1280, 200, 1280, 1024);
    const mid = -1280 + 640 - dims.WINDOW_HALF_WIDTH;
    assert.strictEqual(det._getNearestEdgeForPoint(mid, d), 'left');
    assert.strictEqual(det._getNearestEdgeForPoint(mid + 1, d), 'right');
    assert.strictEqual(det._getNearestEdgeForPoint(mid - 1, d), 'left');
  });

  test('_showWindow 默认定位 = 工作区右上角：x = workArea.x + width − 340，y = workArea.y，尺寸 340×550', () => {
    const win = makeWindow({ x: 790, y: 265, width: 340, height: 550 });
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 20;
    silence(() => det._showWindow(display(0, 0, 1920, 1080)));
    assert.deepStrictEqual(win._setBoundsCalls, [{ x: 1920 - dims.WINDOW_WIDTH, y: 0, width: dims.WINDOW_WIDTH, height: dims.WINDOW_HEIGHT }]);
    assert.strictEqual(win._setBoundsCalls[0].x, 1580);
    assert.strictEqual(det._showEdge, 'right', '默认落位贴右');
    silence(() => det._cancelShowAnimation());
  });

  test('_showWindow 小屏钳制：工作区高度 < 550 时窗口高度 = 工作区高度（不出屏），宽度不变', () => {
    const win = makeWindow({ x: 0, y: 0, width: 340, height: 550 });
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 20;
    silence(() => det._showWindow(display(0, 0, 1024, 500)));
    assert.deepStrictEqual(win._setBoundsCalls, [{ x: 1024 - dims.WINDOW_WIDTH, y: 0, width: dims.WINDOW_WIDTH, height: 500 }]);
    silence(() => det._cancelShowAnimation());
  });

  test('_showWindow 多显示器：负原点副屏的默认落位以该屏工作区为准', () => {
    const win = makeWindow({ x: 0, y: 0, width: 340, height: 550 });
    const det = new EdgeDetector(win, null);
    det.prepareFallbackMs = 20;
    silence(() => det._showWindow(display(-1280, 200, 1280, 1024)));
    assert.deepStrictEqual(win._setBoundsCalls, [{ x: -dims.WINDOW_WIDTH, y: 200, width: dims.WINDOW_WIDTH, height: dims.WINDOW_HEIGHT }]);
    silence(() => det._cancelShowAnimation());
  });
});
