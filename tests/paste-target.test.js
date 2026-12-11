/**
 * paste-target.test.js - 双击粘贴目标决策结构断言（2026-11-11 修复守护）
 *
 * 背景：双击粘贴失效两处根因（2026-11-11 分析）：
 *  1. index._diagCapture 的 Z 序回退 captureBelow 结果只落日志、随后被无条件清零
 *     → 「唤出时前台=桌面/任务栏」场景 tracked 恒 0 → 双击无目标必失效
 *  2. simulate-input 双 0 时直接 pasteTo(0) 白跑注入；无自附加守卫
 *
 * 本测试锚定 .ts 源结构（同仓既有约定：行为测试跑编译产物，结构断言锚源码）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('paste-target: _diagCapture 抓自身不覆盖 tracked，Z 序兜底只在无记录时跑', () => {
  const src = readSrc('src/main/index.ts');
  const m = src.match(/_diagCapture\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '_diagCapture 方法体可定位');
  const body = m[0];
  // 四修：self-process 分支必须保留已有 tracked，不得用 Z 序下探覆盖它
  assert.match(body, /r\.reason === 'self-process'/, '必须区分 self-process');
  assert.match(body, /if \(ft\._targetHwnd\)/, '已有 tracked 时保留');
  assert.match(body, /this\._diagCaptureZFallback\(ft\)/, '无记录才走兜底');
  // 兜底方法仍在——回写 fb / 清零语义
  const fb = src.match(/_diagCaptureZFallback\(ft: IndexFocusTrackerApi\): void \{[\s\S]*?\n  \}/);
  assert.ok(fb, 'Z 序兜底方法可定位');
  assert.match(fb[0], /_targetHwnd = fb/, 'fb>0 回写 tracked');
  assert.match(fb[0], /_targetHwnd = 0/, 'fb 无效清零');
});

test('paste-target: 切窗场景——前台跟踪轮询持续刷新 tracked，面板自身不覆盖', () => {
  const src = readSrc('src/main/index.ts');
  // 轮询方法存在且在 init 中启动、before-quit 停止
  assert.match(src, /_startForegroundTracking\(\): void/, '轮询启动方法存在');
  assert.match(src, /_stopForegroundTracking\(\): void/, '轮询停止方法存在');
  assert.match(src, /this\._startForegroundTracking\(\)/, 'init 中启动轮询');
  assert.match(src, /spikeApp\._stopForegroundTracking\(\)/, 'before-quit 停表');
  const m = src.match(/_startForegroundTracking\(\): void \{[\s\S]*?\n  \}/);
  assert.ok(m, '轮询方法体可定位');
  const body = m[0];
  assert.match(body, /setInterval\(\(\) => \{/, '定时器周期执行');
  assert.match(body, /captureForeground\(\)/, '抓真实前台（自身/瞬态已被桥过滤）');
  assert.match(body, /hwnd > 0/, '仅有效句柄才写');
  assert.match(body, /_targetHwnd = hwnd/, '刷新 tracked');
});

test('paste-target: simulate-input 双 0 时 Z 序下探兜底且无目标短路', () => {
  const src = readSrc('src/main/index.ts');
  const m = src.match(/ipcMain\.handle\('simulate-input'[\s\S]*?\n    \}\);/);
  assert.ok(m, 'simulate-input handler 可定位');
  const body = m[0];
  assert.ok(body.includes('captureBelow'), '双 0 兜底必须做 Z 序下探');
  assert.ok(body.includes("'no-target'"), '无目标必须短路返回 no-target（不白跑注入）');
  // 下探命中要回写 tracked（同显示周期复用）
  assert.ok(
    /_targetHwnd = below/.test(body),
    '下探命中必须回写 tracked'
  );
});

test('paste-target: pasteTo 补 AttachThreadInput 自附加守卫', () => {
  const src = readSrc('src/main/paste-bridge.ts');
  const m = src.match(/AttachThreadInput\(fgTidVal, selfTid, true\)/);
  assert.ok(m, 'attach 调用存在');
  // 守卫条件：fg 线程不得是自身线程
  assert.ok(
    /fgTidVal !== selfTid\)\s*\{\s*\n\s*attached = !!_user32\.AttachThreadInput/.test(src),
    'attach 前必须守卫 fgTidVal !== selfTid'
  );
});

test('paste-target: 焦点恢复日志仍保留（归因链不退化）', () => {
  const src = readSrc('src/main/index.ts');
  assert.ok(src.includes("[Paste] target fgNow="), '目标决策日志保留');
  const bridge = readSrc('src/main/paste-bridge.ts');
  assert.ok(bridge.includes("restored="), 'pasteTo restored 归因日志保留');
});

// ==================== 双击输入失灵（2026-11-26 性能/体验优化） ====================
// 实机日志高频两类失败：
//  - target-window-closed(hwnd=...)：tracked 目标应用关闭后句柄失效，旧版直接送
//    pasteTo 失败且不再回退 → 双击「一直失灵直到重新唤出面板」；
//  - 修饰键等待同步自旋最长 1500ms 冻结主进程（热键/双击 IPC 全部停摆）。

test('paste-target: tracked 死句柄必须校验存活并回退 Z 序下探', () => {
  const src = readSrc('src/main/index.ts');
  const m = src.match(/ipcMain\.handle\('simulate-input'[\s\S]*?\n    \}\);/);
  assert.ok(m, 'simulate-input handler 可定位');
  const body = m[0];
  assert.ok(body.includes('isAlive'), '目标句柄必须做存活校验');
  assert.ok(
    /if \(restoreHwnd && this\.pasteBridge && !this\.pasteBridge\.isAlive\(restoreHwnd\)\)/.test(body),
    '失效句柄必须清空并交给 Z 序兜底'
  );
  assert.ok(/await this\.pasteBridge!\.pasteTo\(/.test(body), 'pasteTo 已异步化，必须 await');
});

test('paste-bridge: 修饰键等待异步化（不阻塞主线程/全局热键）', () => {
  const bridge = readSrc('src/main/paste-bridge.ts');
  assert.ok(/async pasteTo\(hwnd: number, opts: PasteToOptions = \{\}\): Promise<PasteToResult>/.test(bridge),
    'pasteTo 必须 async（避免长等待冻结主进程）');
  assert.ok(/async _waitForModifiersReleased\(\): Promise<boolean>/.test(bridge),
    'Windows 修饰键等待必须异步');
  assert.ok(/async _waitMacModifiersReleased\(\): Promise<boolean>/.test(bridge),
    'macOS 修饰键等待必须异步');
  assert.ok(/if \(!\(await this\._waitForModifiersReleased\(\)\)\)/.test(bridge),
    'pasteTo 必须 await 修饰键等待');
});
