'use strict';
/**
 * 内置界面背景图案 MVP · L3 第 2 站红灯测试（2026-11-27）
 * 目标实现缺失时本文件应红；不修改 src，不进入 tests/*.test.js 全量 glob。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const src = (p) => read(`src/${p}`);
const has = (text, re, message) => assert.match(text, re, message);

function loadPatternModule() {
  const candidates = [
    'dist/main/background-pattern.js',
    'dist/common/background-pattern.js',
    'dist/main/backgroundPattern.js',
    'dist/common/backgroundPattern.js',
  ];
  const found = candidates.find((p) => fs.existsSync(path.join(ROOT, p)));
  assert.ok(found, '红灯[BP-01] 缺少背景图案配置模块');
  return require(path.join(ROOT, found));
}

function expectFn(mod, names, label) {
  const name = names.find((n) => typeof mod[n] === 'function');
  assert.ok(name, `红灯[${label}] 缺少可调用函数：${names.join('/')}`);
  return mod[name];
}

describe('BP-01~03：配置模型、枚举、非法回退与设置隔离', () => {
  test('BP-01：六种图案、三档密度/强度和两种颜色模式均为安全枚举，默认无图案', () => {
    const mod = loadPatternModule();
    const patterns = mod.PATTERN_IDS || mod.PATTERN_ALLOWLIST;
    const densities = mod.DENSITIES || mod.DENSITY_ALLOWLIST;
    const strengths = mod.STRENGTHS || mod.STRENGTH_ALLOWLIST;
    const modes = mod.COLOR_MODES || mod.COLOR_MODE_ALLOWLIST;
    for (const [name, expected] of [
      ['patterns', ['none', 'dots', 'grid', 'stripes', 'rings', 'waves']],
      ['densities', ['sparse', 'normal', 'dense']],
      ['strengths', ['low', 'medium', 'noticeable']],
      ['modes', ['follow-accent', 'neutral']],
    ]) assert.deepEqual(mod[name === 'patterns' ? 'PATTERN_IDS' : name === 'densities' ? 'DENSITIES' : name === 'strengths' ? 'STRENGTHS' : 'COLOR_MODES'] || [], expected, `红灯[BP-01] ${name} 枚举不完整`);
    assert.ok(patterns && densities && strengths && modes);
    const defaults = mod.DEFAULT_BACKGROUND_PATTERN || mod.DEFAULT_PATTERN;
    assert.equal(defaults.patternId, 'none', '红灯[BP-01] 默认必须无图案');
  });

  test('BP-02：非法值及不允许组合安全回退，不透传任意 CSS/SVG 字符串', () => {
    const mod = loadPatternModule();
    const normalize = expectFn(mod, ['normalizeBackgroundPattern', 'normalizePattern', 'sanitizeBackgroundPattern'], 'BP-02');
    const result = normalize({ patternId: '<svg onload=alert(1)>', density: 'dense', strength: 'noticeable', colorMode: 'url(x)' });
    assert.equal(result.patternId, 'none');
    assert.match(String(result.density), /^(sparse|normal|dense)$/);
    assert.match(String(result.strength), /^(low|medium|noticeable)$/);
    assert.match(String(result.colorMode), /^(follow-accent|neutral)$/);
  });

  test('BP-03：更新背景图案不污染主题色、边框/标题栏色及透明度', () => {
    const mod = loadPatternModule();
    const update = expectFn(mod, ['updateBackgroundPattern', 'mergeBackgroundPattern', 'setBackgroundPattern'], 'BP-03');
    const base = { themeColor: '#3b82f6', themeBorderColor: '#111111', themeTitleColor: '#222222', pinnedOpacity: .6, passthroughOpacity: .5, backgroundPattern: { patternId: 'none' } };
    const result = update(base, { patternId: 'dots', density: 'sparse', strength: 'low', colorMode: 'follow-accent' });
    for (const key of ['themeColor', 'themeBorderColor', 'themeTitleColor', 'pinnedOpacity', 'passthroughOpacity']) assert.equal(result[key], base[key], `红灯[BP-03] 不得改写 ${key}`);
    assert.equal(result.backgroundPattern.patternId, 'dots');
  });
});

describe('BP-04~05：CSS/SVG 图案层命中与透明度隔离', () => {
  test('BP-04：存在独立图案层且 pointer-events:none，不读取外部资源', () => {
    const css = src('renderer/main.css');
    const html = src('renderer/index.html');
    assert.match(`${css}\n${html}`, /background-pattern|pattern-layer|data-background-pattern/i, '红灯[BP-04] 缺少背景图案层');
    assert.match(css, /background-(?:pattern|decoration)[\s\S]{0,500}pointer-events:\s*none|pointer-events:\s*none[\s\S]{0,500}background-(?:pattern|decoration)/i);
    assert.doesNotMatch(`${css}\n${html}`, /url\s*\(\s*https?:|background-image\s*:\s*url\s*\(/i, '红灯[BP-04] 禁止外部图片背景');
  });

  test('BP-05：图案强度不复用 --win-alpha，且弱档仍有可见对比', () => {
    const css = src('renderer/main.css');
    assert.match(css, /--bg\s*:/);
    assert.match(css, /--win-alpha\s*:/);
    assert.match(css, /background-pattern|pattern-layer|data-background-pattern/i);
    assert.doesNotMatch(css, /pattern[^\n]{0,100}var\(--win-alpha|var\(--win-alpha[^\n]{0,100}pattern/i);
    assert.match(css, /--pattern-color:\s*color-mix\(in srgb, var\(--accent(?:-hover)?\) (?:[3-9]\d)%/,
      '基础色量需足以在主面板深色背景上辨识（≥30%，用提亮档拉开亮度差；2026-11-27 实测纯 accent 低 alpha 点阵与背景几乎同亮度、肉眼不可见）');
    assert.match(css, /data-pattern-strength="low"\]\s*\{\s*--pattern-opacity:\s*\.(?:[5-9])/,
      '弱强度图层 opacity 不应低于 .5（有效可见度 = 基础色 alpha × 图层 opacity）');
  });
});

describe('BP-06~07：IPC、持久化及启动/新窗口注入', () => {
  test('BP-06：preload 与主进程双侧注册 get/set/changed', () => {
    const main = src('main/index.ts');
    const preload = src('renderer/preload.ts');
    for (const channel of ['background-pattern:get', 'background-pattern:set', 'background-pattern:changed']) {
      assert.match(`${main}\n${preload}`, new RegExp(channel.replace(':', '\\:')), `红灯[BP-06] 缺少 ${channel}`);
    }
    assert.match(main, /_setBackgroundPattern[\s\S]{0,500}(_writeConfig|writeConfig)/);
    assert.match(main, /_setBackgroundPattern[\s\S]{0,1500}background-pattern:changed/);
  });

  test('BP-07：启动恢复和 browser-window-created/did-finish-load 新窗注入背景状态', () => {
    const main = src('main/index.ts');
    assert.match(main, /background-pattern|getBackgroundPattern|applyBackgroundPattern/i);
    assert.match(main, /browser-window-created/);
    assert.match(main, /did-finish-load/);
    assert.match(main, /getAllWindows\(\)/);
  });
});

describe('BP-08~11：预览同源、可访问降级、默认行为与资源边界', () => {
  test('BP-08：预览与主渲染共用图案规则，并包含真实 UI 多/少内容态', () => {
    const tray = src('renderer/tray-menu.html');
    const main = src('renderer/main.ts');
    assert.match(tray, /background pattern|背景图案|background-pattern/i);
    assert.match(tray, /renderBackgroundPattern|backgroundPatternRenderer|patternId/);
    assert.match(`${tray}\n${main}`, /title|标题/);
    assert.match(`${tray}\n${main}`, /search|搜索/);
    assert.match(`${tray}\n${main}`, /list|列表|text|文字/);
    assert.match(tray, /empty|少|多|content/i);
  });

  test('BP-09：键盘选择、非颜色选中提示及高对比降级', () => {
    const tray = src('renderer/tray-menu.html');
    const css = src('renderer/main.css');
    assert.match(tray, /keydown|tabindex|aria-|role=/i);
    assert.match(tray, /selected|checked|aria-selected|aria-checked/i);
    assert.match(css, /prefers-contrast\s*:\s*more|high-contrast|forced-colors/i);
    assert.match(css, /background-(?:pattern|decoration)[\s\S]{0,500}(none|opacity)/i);
  });

  test('BP-10：默认无图案且装饰层不阻挡交互/窗口状态机', () => {
    const css = src('renderer/main.css');
    const main = src('main/index.ts');
    const patternModule = read('src/main/background-pattern.ts');
    assert.match(patternModule, /DEFAULT_BACKGROUND_PATTERN[\s\S]{0,150}patternId:\s*'none'/);
    assert.match(css, /pointer-events:\s*none/);
    for (const token of ['setBounds', 'focus', 'setAlwaysOnTop', 'setIgnoreMouseEvents']) assert.match(main, new RegExp(token));
  });

  test('BP-11：不允许图片、网络、动态视频或用户任意 CSS/SVG 持久化', () => {
    const all = [src('main/index.ts'), src('renderer/preload.ts'), src('renderer/tray-menu.html')].join('\n');
    assert.doesNotMatch(all, /user.*(image|picture)|imagePath|backgroundImagePath|https?:\/\/.*background/i);
    assert.doesNotMatch(all, /video.*background|background.*video/i);
    assert.doesNotMatch(all, /(?:backgroundPattern|patternId)\s*:\s*[^,}]*\b(?:innerHTML|outerHTML)\b/i);
  });
});
