/**
 * panel-ding.contract.test.js - 固定态 Alt+V「叮一下」唤回契约（2026-12-11）
 *
 * 需求（小M）：固定模式下面板常驻可见，按 Alt+V 原走 toggle → forceHide，
 * 但 _hideWindow 被 isPinned 守卫拒绝 → 体感「按了没反应」。改为 ding 响应：
 *   ① 主进程把整窗夹紧回当前 workArea（面板可能被拖到贴边/高 DPI 挤出可视区）；
 *   ② 重申 screen-saver 置顶 + moveTop（被其他程序遮挡时压回最前）；
 *   ③ 推 panel:ding 频道，渲染层播一次性「光晕呼吸 + 顶栏聚光扫过」动效，帮用户快速定位。
 *
 * 契约：
 *  A. EdgeDetector.dingFixedPanel() 运行时——非固定态/销毁态早退；越界才 setPosition
 *     （只改位置、绝不 setBounds 回写宽高，防反复按 Alt+V 窗口膨胀）且回写 _lastDraggedPos；
 *     置顶级别 + moveTop 重申；panel:ding 推送。
 *  B. index.ts Alt+V 回调——固定态优先走 dingFixedPanel 并 return，非固定态仍 toggle(true)。
 *  C. preload.ts 暴露 onPanelDing → 'panel:ding' 订阅。
 *  D. main.ts 挂 onPanelDing handler——重排重启动画 + 定时移除 panel-ding 类。
 *  E. main.css 定义 #app.panel-ding::after 光晕呼吸（inset 阴影，避免外发光被窗口裁掉）
 *     + #app.panel-ding .header::after 顶栏聚光扫过（含 forwards 收尾，避免残留高亮）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.join(__dirname, '..');

// ==================== A. EdgeDetector 运行时 ====================
const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
const screenStub = {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => ({ workArea, workAreaSize: { width: 1920, height: 1040 } }),
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  return id === 'electron' ? { screen: screenStub } : origRequire.apply(this, arguments);
};
const EdgeDetector = require(path.join(root, 'dist', 'main', 'edge-detector.js'));
Module.prototype.require = origRequire;

/**
 * 可配置的窗口桩：记录 setPosition / setBounds / setAlwaysOnTop / moveTop / send 调用。
 * withSetPosition=false 模拟无 setPosition 的老桩（走 setBounds 降级分支）。
 * inflateOnSetBounds=true 模拟 Windows 透明窗「读回→写回」的 DWM 边框膨胀副作用，
 * 用于验证 ding 反复触发不得借尺寸回写把窗口越撑越大。
 */
function makePanelStub({
  bounds = { x: 1500, y: 700, width: 340, height: 550 },
  destroyed = false,
  withSetPosition = true,
  inflateOnSetBounds = false,
} = {}) {
  let cur = { ...bounds };
  const calls = { setPosition: [], setBounds: [], setAlwaysOnTop: [], moveTop: 0, send: [] };
  return {
    isDestroyed: () => destroyed,
    getBounds: () => ({ ...cur }),
    setX: (x) => { cur.x = x; }, // 测试用：把面板推回越界位，模拟反复贴边
    setBounds: (b) => {
      calls.setBounds.push({ ...b });
      cur = { ...b };
      if (inflateOnSetBounds) { cur.width += 2; cur.height += 2; } // 模拟 DWM 膨胀
    },
    isVisible: () => true,
    setAlwaysOnTop: (flag, level) => calls.setAlwaysOnTop.push([flag, level]),
    moveTop: () => { calls.moveTop++; },
    ...(withSetPosition
      ? { setPosition: (x, y) => { calls.setPosition.push([x, y]); cur.x = x; cur.y = y; } }
      : {}),
    webContents: { send: (ch) => calls.send.push(ch), executeJavaScript: () => Promise.resolve(0) },
    calls,
  };
}

describe('A. EdgeDetector.dingFixedPanel 运行时（固定态唤回）', () => {
  test('非固定态早退：零位置写入 / 置顶 / 推送', () => {
    const win = makePanelStub();
    const det = new EdgeDetector(win, null);
    det.isPinned = false;
    det.dingFixedPanel();
    assert.deepStrictEqual(win.calls.setPosition, []);
    assert.deepStrictEqual(win.calls.setBounds, []);
    assert.deepStrictEqual(win.calls.setAlwaysOnTop, []);
    assert.strictEqual(win.calls.moveTop, 0);
    assert.deepStrictEqual(win.calls.send, []);
  });

  test('窗口已销毁早退：不触碰任何窗口方法', () => {
    const win = makePanelStub({ destroyed: true });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    assert.doesNotThrow(() => det.dingFixedPanel());
    assert.deepStrictEqual(win.calls.setPosition, []);
    assert.deepStrictEqual(win.calls.setBounds, []);
    assert.deepStrictEqual(win.calls.send, []);
  });

  test('越界面板（下缘/右缘超出 workArea）被夹紧回工作区内', () => {
    // x=1500+340=1840<1920 未右越界；y=700+550=1250>1040 下缘越界 → y 应夹到 1040-550=490
    const win = makePanelStub({ bounds: { x: 1500, y: 700, width: 340, height: 550 } });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    det.dingFixedPanel();
    assert.strictEqual(win.calls.setPosition.length, 1, '越界时必须 setPosition 一次');
    const placed = win.calls.setPosition[0];
    assert.strictEqual(placed[1], 490, '下缘夹紧到 workArea 底部');
    assert.strictEqual(placed[0], 1500, '未越界的轴保持原位');
    assert.deepStrictEqual(win.calls.setBounds, [], '只动位置，绝不 setBounds（防尺寸膨胀）');
    assert.deepStrictEqual(det._lastDraggedPos, { x: 1500, y: 490 }, '回写夹紧位供下次唤出使用');
  });

  test('右缘越界面板被夹回（x + width 超出 workArea）', () => {
    // x=1700+340=2040>1920 → x 夹到 1920-340=1580；y=100 合法
    const win = makePanelStub({ bounds: { x: 1700, y: 100, width: 340, height: 550 } });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    det.dingFixedPanel();
    assert.strictEqual(win.calls.setPosition.length, 1);
    assert.strictEqual(win.calls.setPosition[0][0], 1580);
    assert.strictEqual(win.calls.setPosition[0][1], 100, '未越界的 y 不动');
    assert.deepStrictEqual(win.calls.setBounds, []);
  });

  test('完全在界内的面板零几何变更（避免透明窗 DWM 闪烁）', () => {
    const win = makePanelStub({ bounds: { x: 100, y: 100, width: 340, height: 550 } });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    det.dingFixedPanel();
    assert.deepStrictEqual(win.calls.setPosition, [], '界内面板不得 setPosition');
    assert.deepStrictEqual(win.calls.setBounds, [], '界内面板不得 setBounds');
  });

  test('反复按 Alt+V 不撑大窗口（setPosition 路径尺寸零写入）', () => {
    // 面板停在右缘外，每次 ding 都需夹紧；桩的 setBounds 带 +2 膨胀副作用模拟 DWM 补偿。
    // 修复后走 setPosition（只改 x/y），连按 20 次宽高必须恒定。
    const win = makePanelStub({
      bounds: { x: 2000, y: 100, width: 340, height: 550 },
      inflateOnSetBounds: true,
    });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    for (let i = 0; i < 20; i++) { win.setX(2000); det.dingFixedPanel(); }
    assert.strictEqual(win.calls.setPosition.length, 20, '每次都走纯位置修正');
    assert.deepStrictEqual(win.calls.setBounds, [], '20 次 ding 零 setBounds → 零尺寸回写');
    assert.strictEqual(win.getBounds().width, 340, '宽度恒定不膨胀');
    assert.strictEqual(win.getBounds().height, 550, '高度恒定不膨胀');
  });

  test('无 setPosition 的老桩降级到 setBounds（仍只改 x/y + 原尺寸）', () => {
    const win = makePanelStub({
      bounds: { x: 1700, y: 100, width: 340, height: 550 },
      withSetPosition: false,
    });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    assert.doesNotThrow(() => det.dingFixedPanel());
    assert.strictEqual(win.calls.setBounds.length, 1, '降级路径走一次 setBounds');
    assert.strictEqual(win.calls.setBounds[0].x, 1580);
    assert.strictEqual(win.calls.setBounds[0].width, 340, '降级也保持原尺寸不改宽高');
    assert.strictEqual(win.calls.setBounds[0].height, 550);
  });

  test('固定态重申 screen-saver 置顶 + moveTop（压过遮挡窗口）', () => {
    const win = makePanelStub({ bounds: { x: 100, y: 100, width: 340, height: 550 } });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    det.dingFixedPanel();
    assert.strictEqual(win.calls.setAlwaysOnTop.length, 1);
    assert.strictEqual(win.calls.setAlwaysOnTop[0][0], true);
    const expectedLevel = process.platform === 'win32' ? 'screen-saver' : 'floating';
    assert.strictEqual(win.calls.setAlwaysOnTop[0][1], expectedLevel);
    assert.strictEqual(win.calls.moveTop, 1, 'moveTop 恰调一次');
  });

  test('固定态推送 panel:ding 频道（渲染层动效触发）', () => {
    const win = makePanelStub({ bounds: { x: 100, y: 100, width: 340, height: 550 } });
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    det.dingFixedPanel();
    assert.deepStrictEqual(win.calls.send, ['panel:ding']);
  });

  test('webContents.send 抛错时静默降级（销毁竞态不崩主进程）', () => {
    const win = makePanelStub({ bounds: { x: 100, y: 100, width: 340, height: 550 } });
    win.webContents.send = () => { throw new Error('Object has been destroyed'); };
    const det = new EdgeDetector(win, null);
    det.isPinned = true;
    assert.doesNotThrow(() => det.dingFixedPanel());
  });
});

// ==================== B~E. 静态接线契约 ====================
const mainTs = fs.readFileSync(path.join(root, 'src', 'main', 'index.ts'), 'utf8');
const preloadTs = fs.readFileSync(path.join(root, 'src', 'renderer', 'preload.ts'), 'utf8');
const mainRendererTs = fs.readFileSync(path.join(root, 'src', 'renderer', 'main.ts'), 'utf8');
const mainCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'main.css'), 'utf8');

describe('B. index.ts Alt+V 固定态优先走 ding 分支', () => {
  const regAt = mainTs.indexOf("globalShortcut.register('Alt+V'");
  const reg = mainTs.slice(regAt, mainTs.indexOf('    });', regAt) + '    });'.length);

  test('Alt+V 回调固定态守卫优先于 toggle', () => {
    assert.ok(regAt >= 0, '必须注册 Alt+V');
    assert.match(reg, /this\.edgeDetector\.isPinned/, '必须先判固定态');
    assert.ok(reg.indexOf('isPinned') < reg.indexOf('edgeDetector.toggle'),
      '固定态判定必须在 toggle 之前');
  });

  test('固定态调用 dingFixedPanel 且 return（不走 toggle 隐藏）', () => {
    assert.match(reg, /this\.edgeDetector\.dingFixedPanel\(\)/, '固定态走 ding');
    const dingAt = reg.indexOf('dingFixedPanel()');
    const returnAt = reg.indexOf('return;', dingAt);
    assert.ok(returnAt >= 0 && returnAt - dingAt < 40, 'ding 后立即 return，不落到 toggle');
  });

  test('非固定态仍保留原 toggle(true) 唤出语义', () => {
    assert.match(reg, /this\.edgeDetector\.toggle\(true\)/, '非固定态行为不变');
  });
});

describe('C. preload.ts 暴露 onPanelDing → panel:ding 频道', () => {
  test('onPanelDing 订阅 panel:ding 频道', () => {
    const at = preloadTs.indexOf('onPanelDing');
    assert.ok(at >= 0, 'preload 必须暴露 onPanelDing');
    const block = preloadTs.slice(at, at + 180);
    assert.match(block, /subscribe<undefined>\('panel:ding', callback\)/, '订阅 panel:ding');
  });
});

describe('D. main.ts 挂 onPanelDing handler', () => {
  test('注册 onPanelDing 并对 #app 重排重启 panel-ding 动画', () => {
    assert.match(mainRendererTs, /window\.clipboardAPI\.onPanelDing/, '必须订阅 onPanelDing');
    assert.match(mainRendererTs, /getElementById\('app'\)/, '动效载体为 #app');
    assert.match(mainRendererTs, /classList\.remove\('panel-ding'\)/, '先移除以支持重复触发');
    assert.match(mainRendererTs, /offsetWidth/, '强制重排重启动画');
    assert.match(mainRendererTs, /classList\.add\('panel-ding'\)/, '挂 panel-ding 类');
  });

  test('定时器超时移除 panel-ding 类（动效一次性、不残留）', () => {
    assert.match(mainRendererTs, /setTimeout\(\(\) => \{[\s\S]*?classList\.remove\('panel-ding'\)/,
      '定时移除动效类');
    assert.match(mainRendererTs, /_panelDingTimer/, '重复触发先清旧定时器');
  });

  test('旧版 preload 无 onPanelDing 时静默降级（typeof 守卫）', () => {
    assert.match(mainRendererTs,
      /if \(window\.clipboardAPI && typeof window\.clipboardAPI\.onPanelDing === 'function'\) \{/,
      '缺方法时不得调用');
  });
});

describe('E. main.css panel-ding 光晕呼吸 + 顶栏聚光扫过样式', () => {
  test('#app.panel-ding::after 定义且用 panel-ding-glow 1.4s forwards 收尾', () => {
    assert.match(mainCss, /#app\.panel-ding::after/, '光晕伪元素定义');
    const kfAt = mainCss.indexOf('@keyframes panel-ding-glow');
    assert.ok(kfAt >= 0, '必须定义光晕 keyframes');
    const anim = mainCss.slice(mainCss.indexOf('#app.panel-ding::after'), kfAt);
    assert.match(anim, /animation:\s*panel-ding-glow\s+1\.4s/, '光晕呼吸 1.4s');
    assert.match(anim, /forwards/, 'forwards 保证结束不残留高亮');
    assert.match(anim, /pointer-events:\s*none/, '动效层不吃鼠标事件');
  });

  test('光晕首尾 inset 阴影透明（外发光会被窗口边界裁掉）且有两次呼吸峰值', () => {
    const kfAt = mainCss.indexOf('@keyframes panel-ding-glow');
    const kf = mainCss.slice(kfAt, kfAt + 700);
    assert.match(kf, /@keyframes panel-ding-glow/, '光晕关键帧存在');
    assert.match(kf, /0%,\s*100%\s*\{[\s\S]*?inset 0 0 0 0 rgba\([^)]*,\s*0\)/, '首尾共用透明帧');
    assert.match(kf, /25%,\s*75%\s*\{[\s\S]*?inset 0 0 26px/, '两次呼吸峰值帧');
  });

  test('顶栏聚光扫过 #app.panel-ding .header::after 已接线', () => {
    assert.match(mainCss, /#app\.panel-ding \.header::after/, '顶栏扫光伪元素定义');
    const sweepAt = mainCss.indexOf('#app.panel-ding .header::after');
    const kfAt = mainCss.indexOf('@keyframes panel-ding-sweep');
    assert.ok(kfAt > sweepAt, '必须定义扫光 keyframes');
    const block = mainCss.slice(sweepAt, kfAt);
    assert.match(block, /animation:\s*panel-ding-sweep\s+1\.2s/, '扫光 1.2s');
    assert.match(block, /linear-gradient\(90deg,\s*transparent,\s*rgba\(255,\s*255,\s*255,\s*0\.6\),\s*transparent\)/, '斜向白光渐变');
    assert.match(block, /skewX\(-22deg\)/, '斜向光带');
    assert.match(block, /pointer-events:\s*none/, '扫光不吃鼠标事件');
  });

  test('扫光关键帧从左侧外滑到右侧外且首尾透明', () => {
    const kfAt = mainCss.indexOf('@keyframes panel-ding-sweep');
    const kf = mainCss.slice(kfAt, kfAt + 350);
    assert.match(kf, /0%\s*\{\s*left:\s*-70%;\s*opacity:\s*0/, '起点在左侧外且透明');
    assert.match(kf, /100%\s*\{\s*left:\s*125%;\s*opacity:\s*0/, '终点在右侧外且透明');
  });

  test('.header 具备扫光所需的定位基准与溢出裁剪', () => {
    const headerBlock = mainCss.match(/\.header\s*\{[^}]*\}/);
    assert.ok(headerBlock, '.header 基础样式存在');
    assert.match(headerBlock[0], /position:\s*relative/, '伪元素定位基准');
    assert.match(headerBlock[0], /overflow:\s*hidden/, '裁剪光带，防止溢出到列表区');
  });
});
