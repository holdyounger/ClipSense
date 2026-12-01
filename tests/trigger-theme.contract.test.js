'use strict';

/**
 * trigger-theme.contract.test.js - 贴边触发条主题色适配契约（2026-12-01）
 *
 * 背景：贴边触发条是 data:URL 独立文档（triggerWindow），主题注入会遍历所有
 * BrowserWindow 覆盖 --accent / --accent-hover，但旧实现的装饰色（Windows 辉光条
 * 渐变 + box-shadow、macOS 脉冲/箭头、光珠 cavity 亮光）把强调色写死成默认紫，
 * 换肤时纹丝不动——用户报「贴边模式没有适配主题色」。
 *
 * 本测试固化：贴边条所有装饰色一律消费 var(--accent, ...) / var(--accent-hover, ...)，
 * 默认紫仅允许出现在 fallback 位置（注入竞态时兜底，与 main.css :root 回退同款）。
 *
 * 运行：node --test tests/trigger-theme.contract.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** 提取 [startMark, endMark) 区间的源码文本 */
function section(src, startMark, endMark) {
  const a = src.indexOf(startMark);
  const b = src.indexOf(endMark, a);
  assert.ok(a >= 0 && b > a, `源码区间未找到：${startMark} → ${endMark}`);
  return src.slice(a, b);
}

/** 剥离合法 fallback：var(--accent,#xxx) / var(--accent-hover,#xxx) → 占位符 */
function stripFallback(text) {
  return text.replace(/var\(--accent(?:-hover)?,\s*#[0-9a-f]{6}\)/gi, 'VAR_THEME_COLOR');
}

// 硬编码紫色字面量（与 theme-border-title.red.test.js 的 FORBIDDEN 口径一致）
const HARDCODED_PURPLE = [
  /6c5ce7/i, /a29bfe/i, /c4b5fd/i, /4834d4/i,
  /rgba\(\s*108\s*,\s*92\s*,\s*231/i,
  /rgba\(\s*162\s*,\s*155\s*,\s*254/i,
  /rgba\(\s*94\s*,\s*92\s*,\s*230/i,
];

describe('贴边触发条主题色适配契约', () => {
  const indexSrc = read('src/main/index.ts');
  // 贴边条窗口样式段：从 barCss 定义到 data:URL 的 </style>（含 Windows/mac 两套 barCss +
  // barScriptOverride + #cavity/#bead 样式），不含主题方法注释区的默认紫说明。
  const barStyle = section(indexSrc, 'const barCss = isMacBar', '</style></head>');
  const barStyleStripped = stripFallback(barStyle);

  test('TR-TH-01：贴边条样式段无任何硬编码默认紫（仅允许 var fallback）', () => {
    for (const re of HARDCODED_PURPLE) {
      assert.doesNotMatch(barStyleStripped, re,
        `贴边条样式装饰色写死紫色 ${re}，换肤不会生效——改消费 var(--accent*)`);
    }
  });

  test('TR-TH-02：Windows 辉光条渐变 / box-shadow 消费 --accent', () => {
    assert.match(barStyle, /background:linear-gradient\(180deg,var\(--accent-hover,#a29bfe\),var\(--accent,#6c5ce7\)\)/,
      'Windows #bar 渐变须用 --accent-hover / --accent');
    assert.match(barStyle, /box-shadow:0 0 8px color-mix\(in srgb, var\(--accent,#6c5ce7\) 80%, transparent\)/,
      'Windows #bar 辉光须用 color-mix 消费 --accent');
  });

  test('TR-TH-03：macOS 脉冲光晕 / 箭头强调色消费 --accent', () => {
    assert.match(barStyle, /clipSenseBarPulse[\s\S]*color-mix\(in srgb, var\(--accent,#6c5ce7\) 35%, transparent\)/,
      'macOS 脉冲光晕须消费 --accent');
    assert.match(barStyle, /clipSenseChevPulse[\s\S]*color-mix\(in srgb, var\(--accent,#6c5ce7\) 95%, transparent\)/,
      'macOS 箭头强调色须消费 --accent');
    assert.match(barStyle, /#bar\.hover::after \{ color:color-mix\(in srgb, var\(--accent,#6c5ce7\) 90%, transparent\)/,
      'macOS hover 箭头须消费 --accent');
  });

  test('TR-TH-04：光珠 #bead 渐变消费 --accent-hover', () => {
    assert.match(barStyle, /radial-gradient\(circle, rgba\(255,255,255,\.95\), color-mix\(in srgb, var\(--accent-hover,#a29bfe\) 55%, transparent\)/,
      '光珠渐变须消费 --accent-hover');
  });

  test('TR-TH-05：主题注入仍覆盖全部窗口（换肤即时生效的通道）', () => {
    assert.match(indexSrc, /_applyThemeToWindows\(\)/);
    assert.match(indexSrc, /BrowserWindow\.getAllWindows\(\)[\s\S]{0,200}_hookThemeInjection\(w\)/,
      '启动/换肤时须对全部窗口（含 triggerWindow）注入主题变量');
  });

  describe('trigger-anim 注入脚本（cavity 柜内亮光）', () => {
    let script = '';
    test.before(() => {
      script = require(path.join(ROOT, 'dist', 'main', 'trigger-anim.js')).buildTriggerScript();
    });

    test('TR-TH-06：cavity 左右渐变消费 --accent-hover（源码与生成脚本均无硬编码紫）', () => {
      const src = read('src/main/trigger-anim.ts');
      const stripped = stripFallback(src);
      for (const re of [/rgba\(\s*162\s*,\s*155\s*,\s*254/i]) {
        assert.doesNotMatch(stripped, re, 'cavity 亮光写死紫色，换肤不生效');
      }
      assert.match(src, /linear-gradient\(90deg, color-mix\(in srgb, var\(--accent-hover,#a29bfe\) 85%, transparent\)/);
      assert.match(src, /linear-gradient\(270deg, color-mix\(in srgb, var\(--accent-hover,#a29bfe\) 85%, transparent\)/);
      assert.ok(script.includes('var(--accent-hover'), '生成脚本须携带 --accent-hover 引用');
      assert.ok(!script.includes('rgba(162,155,254'), '生成脚本不得残留硬编码紫');
    });

    test('TR-TH-07：注入脚本未因改造破坏——无模板字面量冲突 / </script> 截断 / 语法错误', () => {
      assert.ok(!script.includes('`'), 'backtick breaks index.js template literal');
      assert.ok(!script.includes('${'), 'dollar-brace breaks template literal');
      assert.ok(!script.includes('</script'), 'script-close tag truncates inline HTML');
      const tmp = path.join(os.tmpdir(), `trigger-theme-inject-${process.pid}.js`);
      fs.writeFileSync(tmp, script);
      try {
        execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    });
  });
});
