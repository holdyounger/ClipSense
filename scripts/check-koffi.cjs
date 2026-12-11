/**
 * koffi 原生绑定自检（prestart / prestart:dev）
 *
 * 2026-12-01 双击粘贴三轮失效根因：@koromix/koffi-win32-x64 是 optionalDependency，
 * 其原生二进制 win32_x64/koffi.node 可能因 npm ci --omit=optional / 中断的 install /
 * 误跑架构清理脚本而缺失。缺失时 NOACTIVATE（点击不夺焦）、前台目标捕获、Ctrl+V
 * 注入全部静默降级，而 console.warn 在打包版完全不可见——用户只看到"双击没反应"。
 *
 * 这里在启动前显式探测，失败即中止并给出修复命令，避免再次静默数日。
 */
if (process.platform !== 'win32') {
  console.log('[check-koffi] 非 Windows 平台，跳过（mac 走 CGEvent）');
  process.exit(0);
}

try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  user32.func('intptr_t __stdcall GetForegroundWindow()');
  console.log('[check-koffi] ✓ koffi/user32 原生绑定正常——双击粘贴、点击不夺焦均可用');
} catch (err) {
  console.error('');
  console.error('[check-koffi] ✗ koffi 原生绑定缺失！');
  console.error('  影响：点击列表夺焦、双击粘贴永远失败（pasteTo=not-bound）');
  console.error('  修复：npm rebuild koffi && npm install，然后重新启动');
  console.error('  检查：node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node 是否存在');
  console.error('  原始错误：' + (err && err.message ? err.message : String(err)));
  console.error('');
  process.exit(1);
}
