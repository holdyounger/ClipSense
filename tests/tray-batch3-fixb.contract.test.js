'use strict';
/** 契约：托盘批次三·收尾 B（零散项，2026-12-02 小M）
 *
 * 收尾 A 负责 F1（confirm 无条件附带）；本文件守卫收尾 B 的零散项：
 * F2  自定义标签规则项受总开关控制：computeTags 第⑨段 `masterOn && customRules`
 *     （src/common/tag-utils.ts，打标路径 src/main/clipboard-monitor.ts:computeTags 入参
 *     一并传 settings 与 customRules）→ 自定义规则项在 _buildTagSettingsSubmenu 里补
 *     dependsOn:'总开关' / disabled:!masterOn，与 22 个内置标签项同口径。
 * F3  过时注释：_anyDebugDevToolsOpen 覆盖四个窗口（注释「三处」→「四处」）；
 *     tray-menu.html 文件头「点即退出」补充带 confirm 时走菜单层行内确认条的现状。
 * F4  unslop 动效纪律：.tm-seg button / .stop 不再 transition: all（具名表面属性）；
 *     .swatch:hover 去掉 scale(1.12)（改描边）；trayPopIn 缓动无过冲（unslop 统一曲线）。
 * F5  .confirm-msg 10.5px → 11px（全文件唯一档外字号归档）。
 * F6  窄数字输入（.rgb-row / .auto-body）隐藏 Chromium 微调钮（悬停盖数字），不加宽。
 * F7  返回行「← 回到哪一层」（行为用例在 interaction 的 K2 / J-2，这里守卫实现特征）。
 * F10 核对项：退出键 mouseenter 清 previewKey 并回弹；全文件无对 HTMLCollection 直接
 *     forEach 的写法（唯一的 children.forEach 在分组层，操作的是 model 数组，非 DOM 集合）。
 *
 * 本文件全部为静态守卫（读源码文本，不执行渲染脚本）；行为用例见对应交互契约文件。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/renderer/tray-menu.html'), 'utf8');
const MAIN = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8');
const TAG_UTILS = fs.readFileSync(path.join(ROOT, 'src/common/tag-utils.ts'), 'utf8');
const MONITOR = fs.readFileSync(path.join(ROOT, 'src/main/clipboard-monitor.ts'), 'utf8');

const absent = (src, re, msg) => assert.ok(!re.test(src), msg + '（命中 ' + re + '）');
const present = (src, re, msg) => assert.ok(re.test(src), msg + '（未命中 ' + re + '）');
// 去掉 /* */ 注释后的源码：F4/F5 等禁字符串守卫必须在无注释文本上匹配，
// 否则注释里解释「为什么移除 transition: all」会命中自己的红线检查。
const CODE = HTML.replace(/\/\*[\s\S]*?\*\//g, '');

describe('F2 自定义标签规则项受总开关控制', () => {
  test('F2-1 依据：computeTags 的自定义规则入口受 masterOn 门控（受控 → 需补 dependsOn）', () => {
    present(TAG_UTILS, /if \(masterOn && Array\.isArray\(options\.customRules\)\)/,
      'computeTags 第⑨段：自定义规则整体受总开关门控');
    present(TAG_UTILS, /master 开关独立读取（自定义规则也受总开关门控/,
      'masterOn 独立读取的注释明确含自定义规则');
    present(MONITOR, /computeTags\(text, \{ links, enabled: this\._tagOptions, customRules: this\._customRules/,
      'clipboard-monitor 打标路径同时传 settings 与 customRules（同一 master 门控生效）');
  });

  test('F2-2 _buildTagSettingsSubmenu 的自定义规则项补 dependsOn 总开关 + disabled 初始态', () => {
    const block = MAIN.match(/customRules\.map\(r => \(\{[\s\S]{0,900}?click:/);
    assert.ok(block, '应有自定义规则项映射块');
    assert.match(block[0], /dependsOn: '总开关'/, '规则项应带 dependsOn 总开关（与内置 22 项同口径）');
    assert.match(block[0], /disabled: !masterOn/, '初始 disabled 按当前总开关状态');
  });
});

describe('F3 过时注释改为现状', () => {
  test('F3-1 _anyDebugDevToolsOpen 注释「三处」→「四处」（覆盖四个窗口）', () => {
    const i = MAIN.indexOf('_anyDebugDevToolsOpen');
    assert.ok(i >= 0, '应有 _anyDebugDevToolsOpen');
    const doc = MAIN.slice(Math.max(0, i - 600), i);
    assert.match(doc, /四处调试 DevTools 任一存活/, '注释应为「四处」');
    absent(doc, /三处调试 DevTools 任一存活/, '不应再写「三处」');
  });

  test('F3-2 tray-menu.html 文件头：退出唯一入口在段条键（菜单层退出行已移除）', () => {
    const head = HTML.slice(0, HTML.indexOf('<html'));
    // 2026-12-11 退出入口唯一化反转：文件头描述改为「退出入口唯一化到段条键」
    present(head, /退出入口\s*唯一化到段条键/, '文件头应描述退出入口唯一化到段条键');
    present(head, /菜单层退出行已移除/, '文件头应说明菜单层退出行已移除');
    absent(head, /退出唯一入口在「菜单」层底部退出行/, '旧的「菜单层退出行唯一入口」描述应已删除');
  });
});

describe('F4 unslop 动效纪律', () => {
  test('F4-1 全文件无 transition: all；段条键与 stop 用具名表面属性过渡', () => {
    absent(CODE, /transition:\s*all/, '不得再用 transition: all');
    present(CODE, /\.tm-seg button \{[^}]*transition: color \.13s ease, background-color \.13s ease/,
      '段条键：颜色 + 背景');
    present(CODE, /\.stop \{[^}]*transition: color \.15s ease, border-color \.15s ease, background-color \.15s ease/,
      'stop：颜色 + 边框 + 背景');
  });

  test('F4-2 .swatch:hover 无 scale 缩放，改为描边表面变化', () => {
    absent(CODE, /scale\(1\.12\)/, '去掉 scale(1.12)');
    present(CODE, /\.swatch:hover \{ border-color: var\(--sub\); \}/, '悬停改为描边加深');
    present(CODE, /\.swatch \{[^}]*transition: border-color \.12s ease/, '过渡只针对边框色');
  });

  test('F4-3 trayPopIn 入场缓动无过冲（unslop 统一曲线）', () => {
    absent(CODE, /1\.02/, '缓动 y2=1.02 的过冲应移除');
    present(CODE, /animation: trayPopIn \.17s cubic-bezier\(0\.22, 1, 0\.36, 1\)/,
      '换用 unslop 统一无过冲缓动，短时长不变');
  });
});

describe('F5 确认条说明文字归 11px 档', () => {
  test('F5-1 全文件无档外字号 10.5px；.confirm-msg 为 11px', () => {
    absent(CODE, /10\.5px/, '档外字号 10.5px 应清零（字号只 10/11/12）');
    present(CODE, /\.confirm-msg \{[^}]*font-size: 11px/, '.confirm-msg 归 11px');
  });
});

describe('F6 窄数字输入隐藏微调钮', () => {
  test('F6-1 .rgb-row / .auto-body 的 number 输入隐藏 webkit spinner，宽度不动', () => {
    present(HTML, /\.rgb-row input\[type=number\]::-webkit-inner-spin-button,[\s\S]{0,200}-webkit-appearance: none/,
      '隐藏 spinner（悬停不再盖数字）');
    present(HTML, /\.auto-body input\[type=number\]::-webkit-inner-spin-button/,
      '自定义秒数输入同口径');
    present(HTML, /\.rgb-row input\[type=number\] \{[^}]*width: 24px/, 'RGB 输入宽度不变（无横向溢出风险）');
  });
});

describe('F7 返回行「← 回到哪一层」（实现特征守卫）', () => {
  test('F7-1 一级取段名（segments 查表）、二级以上取栈顶 node 的 label', () => {
    const i = HTML.indexOf("back.textContent = '← ' + backTarget");
    assert.ok(i >= 0, '应有 F7 返回行文案实现');
    const block = HTML.slice(i - 900, i);
    assert.match(block, /submenuStack\[submenuStack\.length - 1\]/, '二级以上：返回栈顶 node');
    assert.match(block, /const segs = segments\(model\)/, '一级：按 submenuReturnKey 查 segments 段名');
  });
});

describe('F10 核对项（应为已修 / 零残留）', () => {
  test('F10-1 退出入口唯一化：段条键为唯一入口，mouseenter 清预览、confirm 临时行自包含', () => {
    // 2026-12-11 反转：段条退出键恢复为唯一入口，F10 原守卫「退出键 mouseenter 清预览」重新适用。
    const code = HTML.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.match(code, /className = 'tm-exit'/, '段条退出键须存在');
    assert.doesNotMatch(code, /function appendExit\(el\)/, '菜单层退出行须移除');
    const exitAt = code.indexOf("b.className = 'tm-exit'");
    const block = code.slice(exitAt, code.indexOf('seg.appendChild(b);', exitAt));
    assert.match(block, /mouseenter[\s\S]{0,500}if \(previewKey\) \{[\s\S]{0,80}previewKey = null;\s*select\(pinnedKey, false\);\s*syncSegStates\(\);/,
      '移入退出键清预览并回弹（有预览层才重绘）');
    assert.match(block, /tempRow[\s\S]{0,300}showRowConfirm\(tempRow/, 'confirm 走临时行就地确认条');
  });

  test('F10-2 全文件无对 HTMLCollection 直接 forEach 的写法', () => {
    // 唯一的 children.forEach 在 select() 分组层分支，children 来自 model 数据（数组），
    // 非 DOM HTMLCollection；DOM 集合遍历一律走 Array.prototype / Array.from。
    // （在去注释文本上检查，避免命中解释性注释。）
    const hits = [];
    let idx = 0;
    while ((idx = CODE.indexOf('children.forEach(', idx)) >= 0) {
      hits.push(CODE.slice(Math.max(0, idx - 160), idx));
      idx += 1;
    }
    assert.strictEqual(hits.length, 1, '只允许 model 数组那一处 children.forEach');
    assert.match(hits[0], /const children = g && g\.children \? g\.children : \[\]/,
      '该处的 children 是 model 数组（const 声明），不是 DOM HTMLCollection');
    present(CODE, /Array\.prototype\.(slice|forEach)\.call/, 'DOM 集合遍历走 Array.prototype 借调');
  });
});
