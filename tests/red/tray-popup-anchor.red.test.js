'use strict';
/** 回归红灯：托盘菜单切换设置内容时不漂移锚点。 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('托盘弹窗锚点稳定', () => {
  test('PA-01：显示前按实际内容尺寸测量后首次定位，不先用临时窗口尺寸定位', () => {
    const src = read('src/main/index.ts');
    const start = src.indexOf('_showTrayMenu(): void {');
    const end = src.indexOf('_computeTrayPopupRect(', start);
    const block = src.slice(start, end);
    assert.ok(start >= 0 && end > start);
    assert.match(block, /tray-menu:resize|_resizeTrayPopup/);
    assert.doesNotMatch(block, /_positionTrayPopup\(win\)[\s\S]*?win\.show\(\)/,
      '不得先用临时高度定位并显示，再靠内容测量二次挪动');
  });

  test('PA-02：切层零 setBounds —— 窗口物理尺寸一次定死，可见态忽略 resize（2026-11-30 整窗闪烁根治）', () => {
    const src = read('src/main/index.ts');
    const start = src.indexOf('_resizeTrayPopup(');
    const end = src.indexOf('_positionSkillsWindow(', start);
    const block = src.slice(start, end);
    assert.ok(start >= 0 && end > start);
    // 透明无边框窗在可见态 setBounds 触发 DWM 表面重分配 = 整窗闪一下（同项目边缘
    // 触发条已验证结论）。根治法：窗口高度一次定死为最大层高、切层全程零 resize。
    // 固定尺寸后底边天然恒定（窗口不动），不再需要按层重锚定。
    // ① 固定高度辅助存在且被隐藏态分支调用
    assert.match(block, /this\._trayPopupFixedHeight\(\)/,
      '隐藏态须用固定高度辅助一次定死窗口物理尺寸');
    // ② setBounds 只在 !win.isVisible() 的隐藏态分支发生，可见态分支零 setBounds
    const hiddenBranch = block.slice(block.indexOf('if (!win.isVisible())'), block.indexOf('// 可见态：'));
    assert.match(hiddenBranch, /win\.setBounds\(\{ x, y, width, height \}\)/,
      '隐藏态首次弹出一次性 setBounds 定位');
    const visibleBranch = block.slice(block.indexOf('// 可见态：'));
    assert.doesNotMatch(visibleBranch, /setBounds\(/,
      '可见态切层禁止任何 setBounds（否则透明窗 DWM 重分配 = 整窗闪烁回归）');
  });

  test('PA-03：固定高度取内容上限与工作区可用高较小值，小屏不越屏', () => {
    const src = read('src/main/index.ts');
    const start = src.indexOf('_trayPopupFixedHeight(): number');
    const end = src.indexOf('// -----------------------------------------------------------------------------', start);
    const block = start >= 0 && end > start ? src.slice(start, end) : src.slice(start, start + 900);
    assert.ok(start >= 0, '固定高度辅助 _trayPopupFixedHeight 必须存在');
    assert.match(block, /const CAP = 660/, '内容上限 660');
    assert.match(block, /usable\s*=\s*Math\.floor\(wa\.height\)\s*-\s*\d+/,
      '按显示器工作区可用高收敛（小屏不越屏）');
    assert.match(block, /Math\.max\(160, Math\.min\(CAP, usable\)\)/, '高度 clamp 到 [160, CAP]');
  });
});
