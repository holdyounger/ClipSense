/**
 * koffi 原生绑定守护契约（2026-12-01 双击粘贴三轮失效根因）
 *
 * 现象：面板点击夺焦 + 双击永远失效，三轮"焦点切换"修复全部无效。
 * 真因：@koromix/koffi-win32-x64/win32_x64/koffi.node 缺失（optionalDependency），
 * 所有 FFI 能力静默降级。本契约确保启动链有显式自检，不再静默数日。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('prestart 启动链包含 koffi 原生绑定自检', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.prestart, /check-koffi\.cjs/, 'prestart 必须先验 koffi');
  assert.match(pkg.scripts['prestart:dev'], /check-koffi\.cjs/, 'dev 启动同样要验');
});

test('check-koffi 脚本显式 require koffi 并在失败时中止', () => {
  const script = read('scripts/check-koffi.cjs');
  assert.match(script, /require\(['"]koffi['"]\)/, '脚本真实加载 koffi（触发 .node 解析）');
  assert.match(script, /process\.exit\(1\)/, '失败即中止启动，避免静默降级');
  assert.match(script, /user32\.func|koffi\.load/, '验证 user32 函数绑定而非仅模块加载');
});

test('主进程启动阶段有 FFI 自检并写入 _modDiag', () => {
  const main = read('src/main/index.ts');
  assert.match(main, /function _diagnoseFfiBinding\(\)/, '自检函数存在');
  assert.match(main, /_diagnoseFfiBinding\(\)[\s\S]{0,80}this\.createWindow\(\)/, 'init() 开头调用自检');
  const fn = main.slice(main.indexOf('function _diagnoseFfiBinding()'), main.indexOf('// 尽早启动 Crashpad'));
  assert.match(fn, /_modDiag\('\[FFI\]/, '自检结论写入持久化诊断通道');
  assert.match(fn, /require\('koffi'\)/, '自检真实触发 koffi 加载');
});
