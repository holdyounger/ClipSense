/**
 * focus-tracker-expiry.contract.test.js - 双击粘贴目标 5 分钟过期回归（2026-12-01）
 *
 * 实机日志铁证：10:02:14 抓到 hwnd=657804，10:02–10:04 双击全部 OK；
 * 10:15:56 起（相隔 13 分钟）全部 no-target。根因是 getHwnd() 的 5 分钟过期，
 * 而续期路径（setOnShown 重抓 / focusSearch.refresh）在「点击不夺焦」改造后
 * 对「面板长时间可见」场景都不再触发。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('双击目标过期回归（静态契约）', () => {
  test('getHwnd 不再按 5 分钟时间过期', () => {
    const src = read('src/main/focus-tracker.ts');
    const at = src.indexOf('  getHwnd(): number {');
    assert.ok(at > 0, '应存在 getHwnd');
    const body = src.slice(at, at + 1600);
    assert.ok(!/Date\.now\(\)\s*-\s*this\._trackedAt\s*>\s*5\s*\*\s*60/.test(body),
      '不得保留 5 分钟过期判断');
    assert.match(body, /return this\._targetHwnd/, '句柄存在即返回');
  });

  test('死句柄由 isAlive 校验兜底，失效后走 Z 序下探', () => {
    const src = read('src/main/index.ts');
    const at = src.indexOf("ipcMain.handle('simulate-input'");
    const end = src.indexOf("ipcMain.handle('remove-item'", at);
    const body = src.slice(at, end > 0 ? end : at + 9000);
    assert.match(body, /pasteBridge\.isAlive\(restoreHwnd\)/, '粘贴前必须校验句柄仍有效');
    assert.match(body, /captureBelow\(Number\(hb\.readBigUInt64LE\(0\)\)\)/, '失效后必须 Z 序下探兜底');
  });

  test('目标优先级：fgNow > tracked > Z 序下探兜底（2026-12-01 四修回滚）', () => {
    const src = read('src/main/index.ts');
    const at = src.indexOf("ipcMain.handle('simulate-input'");
    const end = src.indexOf("ipcMain.handle('remove-item'", at);
    const body = src.slice(at, end > 0 ? end : at + 9000);
    // 三修把 Z 序下探提到 tracked 之前引入回归：fgNow=0 时抓到面板正下方
    // 的 DevTools/终端宿主（133562）而非 tracked 里的 WorkBuddy（657804），
    // 用户看到「粘不到 WorkBuddy」。四修回滚：fgNow > tracked > Z 序兜底。
    assert.match(body, /let restoreHwnd = fgNow > 0 \? fgNow : trackedHwnd/,
      'fgNow 失效必须回退 tracked（唤出面板前抓的用户窗口）');
    // Z 序下探必须在 tracked 回退之后（代码位置靠后），且仅在 restoreHwnd=0 时跑
    const trackedUse = body.indexOf('let restoreHwnd = fgNow > 0 ? fgNow : trackedHwnd');
    const zGuard = body.indexOf('if (!restoreHwnd && this.mainWindow');
    const zProbe = body.indexOf('const below = this.pasteBridge.captureBelow');
    assert.ok(trackedUse > 0, 'tracked 为第二顺位');
    assert.ok(zGuard > trackedUse && zProbe > zGuard,
      'Z 序下探必须是最后兜底，不得压过 tracked');
    assert.ok(/restoreHwnd = below/.test(body), 'Z 序命中仍采用下探窗口');
  });

  test('captureBelow 用 GW_HWNDNEXT(2) 而非 GW_OWNER(4)', () => {
    const src = read('src/main/paste-bridge.ts');
    const at = src.indexOf('captureBelow(panelHwnd: number)');
    const body = src.slice(at, at + 1400);
    assert.match(body, /GW_HWNDNEXT\s*=\s*2/, '必须定义 GW_HWNDNEXT=2');
    assert.match(body, /GetWindow\(cur, GW_HWNDNEXT\)/, 'Z 序下探必须沿 NEXT 方向');
    assert.ok(!/GetWindow\(cur, 4/.test(body), '不得回退到 GW_OWNER(4)');
  });

  test('编译产物同步移除时间过期', () => {
    const dist = read('dist/main/focus-tracker.js');
    assert.ok(!/5 \* 60 \* 1000/.test(dist), 'dist 不应再含 5 分钟过期常量');
  });
});
