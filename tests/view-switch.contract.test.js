/**
 * view-switch.contract.test.js - 剪贴板/待办单按钮胶囊 + 左右滑动 + 单容器契约（2026-12-01）
 *
 * 需求：一个胶囊按钮，点主体切到下一个视图、点状态点直达；共用同一 #list 容器，
 * 切换时旧内容 ghost 滑出、新内容反向滑入（左右转场）。
 * 核心风险：十几处数据刷新路径（轮询/搜索/筛选/置顶）若仍直写 #list，
 * 待办视图会被剪贴板渲染冲掉——必须统一走 renderActiveList 按当前视图分流。
 */
'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const html = read('src/renderer/index.html');
const css = read('src/renderer/main.css');
const mainTs = read('src/renderer/main.ts');

describe('胶囊 + 状态点 + 单容器 DOM', () => {
  test('胶囊按钮含动态状态点容器 + 视图名 + 待办角标，无旧分段/toggle 结构', () => {
    assert.match(html, /class="view-switch" id="viewSwitch" type="button"/);
    assert.match(html, /id="viewDots"/);
    assert.match(html, /id="viewSwitchLabel"/);
    assert.match(html, /id="todoTabCount"/);
    assert.doesNotMatch(html,
      /role="tablist"|role="switch"|role="tab"|id="tabClipboard"|id="tabTodo"|id="viewIndicator"|class="view-switch-tab"|class="view-switch-track"/,
      '旧分段 tab / toggle 结构须移除');
  });

  test('只有一个列表容器，旧双 <main> 已移除', () => {
    const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
    assert.equal((noComments.match(/<main\b/g) || []).length, 1);
    assert.doesNotMatch(noComments, /id="todoList"|id="panelTabs"/);
  });

  test('CSS 胶囊弹跳 + 状态点指示块滑动 + 左右滑动转场 + reduced-motion 降级', () => {
    assert.match(css, /\.view-switch\.tapped\s*\{[^}]*animation:\s*view-switch-pop/);
    // 2026-12-02 抖动优化：transform 只由 tapped animation 独占，transition 不含 transform
    const swBlock = css.slice(css.indexOf('.view-switch {'), css.indexOf('.view-switch:hover')).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(swBlock, /transition:\s*transform/, 'transition 不得再叠加 transform（与 animation 抢属性致二次回弹）');
    const popKf = css.slice(css.indexOf('@keyframes view-switch-pop'), css.indexOf('@keyframes view-switch-pop') + 220);
    assert.match(popKf, /scale\(1\.04\)/, '弹跳峰值收敛到 1.04（原 1.08+过冲抖动）');
    assert.match(css, /\.view-switch\.tapped\s*\{[^}]*cubic-bezier\(0\.22,\s*0\.8,\s*0\.28,\s*1\)/, '弹跳用无过冲 ease-out（原 y2=1.5 强过冲）');
    assert.match(css, /\.view-switch:active\s*\{\s*filter:\s*brightness/, '按压反馈用亮度，避免 scale 与 tapped 动画打架');
    assert.match(css, /\.view-dot-ink\s*\{[^}]*transition:\s*transform/);
    assert.match(css, /@keyframes\s+view-slide-out-left/);
    assert.match(css, /@keyframes\s+view-slide-out-right/);
    assert.match(css, /@keyframes\s+view-ghost-in-right/);
    assert.match(css, /@keyframes\s+view-ghost-in-left/);
    assert.match(css, /\.view-ghost\s*\{[^}]*position:\s*absolute/);
    const rmAnchor = css.indexOf('.view-switch, .view-switch.tapped, .view-dot, .view-dot-ink');
    assert.ok(rmAnchor > 0, '应有切换专属 reduced-motion 块');
    assert.match(css.slice(rmAnchor, rmAnchor + 420), /animation:\s*none\s*!important/);
    assert.doesNotMatch(css, /\.panel-tabs|\.panel-tab\b|\.view-switch-tab|\.view-switch-indicator|\.view-switch-track|\.view-switch-thumb/);
  });

  test('2026-12-02 首切修复：ghost 半透明起步 + 新内容首帧即见，不再「切了仍是剪贴板」', () => {
    // 根因：旧 ghost 用 opacity:1 快照盖住 #list，实测前 100ms 待办仅 0.05 → 用户看到剪贴板。
    const ghostOut = css.slice(css.indexOf('@keyframes view-slide-out-left'), css.indexOf('@keyframes view-slide-out-left') + 200);
    assert.match(ghostOut, /opacity:\s*0\.4/, 'ghost 半透明起步（原 1.0 不透明快照盖住新视图）');
    assert.doesNotMatch(ghostOut, /from\s*\{[^}]*opacity:\s*1/, 'ghost 不得从完全不透明起步');
    // 新内容关键帧不含 opacity 渐变：首帧就完全可见
    const inRight = css.slice(css.indexOf('@keyframes view-ghost-in-right'), css.indexOf('@keyframes view-ghost-in-right') + 160);
    const inLeft = css.slice(css.indexOf('@keyframes view-ghost-in-left'), css.indexOf('@keyframes view-ghost-in-left') + 160);
    assert.doesNotMatch(inRight, /opacity/, '新内容滑入不依赖 opacity 渐显（首帧即可读）');
    assert.doesNotMatch(inLeft, /opacity/, '新内容滑入不依赖 opacity 渐显（首帧即可读）');
    // ghost 淡出时长缩短，残留窗口更小
    assert.match(css, /\.view-ghost\.out-left\s*\{[^}]*animation:\s*view-slide-out-left\s+0\.2s/, 'ghost 0.2s 加速淡出（原 0.34s）');
    // reduced-motion：ghost 必须显式隐藏，否则 animation:none 让它停在 opacity 默认 1 全程遮挡
    const rmGhostStart = css.indexOf('.view-ghost.out-left, .view-ghost.out-right', css.indexOf('prefers-reduced-motion'));
    assert.ok(rmGhostStart > 0, '减弱动效块内应有 ghost 专属规则');
    assert.match(css.slice(rmGhostStart, rmGhostStart + 200), /opacity:\s*0\s*!important/, '减弱动效下 ghost 直接隐藏，不遮挡新视图');
  });
});

describe('VIEWS 配置驱动（可扩展多视图）', () => {
  test('VIEWS 配置数组 + ViewId 类型，新增视图只需加一项', () => {
    // 2026-12-16 手边面板 + 回收站（原「常用」）：ViewId 扩为四视图（clipboard / todo / frequent / trash）
    assert.match(mainTs, /type\s+ViewId\s*=\s*'clipboard'\s*\|\s*'todo'\s*\|\s*'frequent'\s*\|\s*'trash'/);
    assert.match(mainTs, /const\s+VIEWS:\s*ReadonlyArray<\{\s*id:\s*ViewId;\s*label:\s*string\s*\}>/);
    assert.match(mainTs, /\{ id: 'clipboard', label: '剪贴板' \}/);
    assert.match(mainTs, /\{ id: 'todo', label: '待办' \}/);
    assert.match(mainTs, /\{ id: 'frequent', label: '手边' \}/);
    assert.match(mainTs, /\{ id: 'trash', label: '回收站' \}/);
  });

  test('状态点与指示块由 JS 按 VIEWS.length 生成，数量可扩展', () => {
    const loop = mainTs.slice(mainTs.indexOf('VIEWS.forEach((view, i)'), mainTs.indexOf('VIEWS.forEach((view, i)') + 620);
    assert.match(loop, /document\.createElement\('i'\)/, '每个视图生成一个点');
    assert.match(loop, /dot\.setAttribute\('data-view-index'/);
    assert.match(loop, /viewDotsEl\.appendChild\(dot\)/, '点插入状态点容器');
    assert.match(loop, /viewDotEls\.push\(dot\)/);
    assert.match(mainTs, /viewDotsEl\.appendChild\(viewDotInkEl\)/, '指示块追加在最后');
  });

  test('点状态点直达：闭包捕获 view.id，按索引差算滑动方向', () => {
    const loop = mainTs.slice(mainTs.indexOf("dot.addEventListener('click'"), mainTs.indexOf("dot.addEventListener('click'") + 320);
    assert.match(loop, /switchPanel\(view\.id,/);
    assert.match(loop, /i > VIEWS\.findIndex\(v => v\.id === activePanel\) \? 1 : -1/, '右侧点=向右滑，左侧点=向左滑');
    assert.match(loop, /e\.stopPropagation\(\)/, '状态点点击不冒泡触发胶囊切下一个');
  });

  test('点胶囊主体切下一个（循环取模，恒向右滑）', () => {
    const listener = mainTs.slice(mainTs.indexOf("viewSwitchEl.addEventListener('click'"), mainTs.indexOf("viewSwitchEl.addEventListener('click'") + 320);
    assert.match(listener, /VIEWS\[\(idx \+ 1\) % VIEWS\.length\]/, '循环取模支持任意数量视图');
    assert.match(listener, /switchPanel\(next\.id, 1\)/);
  });
});

describe('左右滑动转场 + 统一渲染入口', () => {
  test('switchPanel 支持方向参数，幂等 + 胶囊状态点同步', () => {
    const fn = mainTs.slice(mainTs.indexOf('function switchPanel'), mainTs.indexOf('function switchPanel') + 1200);
    assert.match(fn, /dir:\s*1 \| -1 = 1/, '方向参数：1 下一视图、-1 上一视图');
    assert.match(fn, /if \(panel === activePanel\) return/, '点当前视图状态点幂等');
    assert.match(fn, /viewSwitchLabelEl\.textContent = view\.label/);
    assert.match(fn, /viewDotEls\.forEach\(\(dot, i\) => dot\.classList\.toggle\('on', i === idx\)\)/);
    assert.match(fn, /viewDotInkEl\.style\.transform = `translateX\(\$\{idx \* 12\}px\)`/);
  });

  test('左右滑动：旧内容快照 ghost 滑出 + 新内容反向滑入 + 动画后清理', () => {
    // 2026-12-16：switchPanel 增加常用视图拉取逻辑，截取窗口相应放宽
    const fn = mainTs.slice(mainTs.indexOf('function switchPanel'), mainTs.indexOf('function switchPanel') + 2800);
    assert.match(fn, /const oldHtml = listEl\.innerHTML/, '切换前快照旧内容');
    assert.match(fn, /renderActiveList\(filterHistory\(fullHistory\)\)/, '先渲染新内容');
    assert.match(fn, /ghost\.className = 'view-ghost ' \+ \(dir > 0 \? 'out-left' : 'out-right'\)/, '旧内容 ghost 按方向滑出（下一视图向左）');
    assert.match(fn, /ghost\.innerHTML = oldHtml/);
    assert.match(fn, /listEl\.appendChild\(ghost\)/);
    assert.match(fn, /listEl\.classList\.add\(dir > 0 \? 'view-enter-right' : 'view-enter-left'\)/, '新内容从反方向滑入');
    assert.match(fn, /setTimeout\(\(\) => \{[\s\S]*ghost\.remove\(\)[\s\S]*\}, 400\)/, '动画结束清理 ghost');
  });

  test('定义 renderActiveList：按 activePanel 分流 todo / 剪贴板', () => {
    // 2026-12-16：renderActiveList 增加 frequent 分支，截取窗口相应放宽
    const fn = mainTs.slice(mainTs.indexOf('function renderActiveList'), mainTs.indexOf('function renderActiveList') + 700);
    assert.match(fn, /activePanel === 'todo'/);
    assert.match(fn, /renderTodoList\(\)/);
    assert.match(fn, /paint\(listEl, shown, renderHandlers, renderCtx\)/,
      '剪贴板分支写同一 #list（内部用别名避免批量替换成递归）');
  });

  test('所有数据刷新路径都走 renderActiveList，不再直写 renderHistory(listEl,…)', () => {
    const historyDirect = mainTs.match(/renderHistory\(listEl/g) || [];
    assert.equal(historyDirect.length, 0,
      '不应再有 renderHistory(listEl,…) 直写：轮询/搜索会冲掉待办视图');
    const activeCalls = mainTs.match(/renderActiveList\(/g) || [];
    assert.ok(activeCalls.length >= 9, `应有多处统一入口调用（实际 ${activeCalls.length}）`);
  });

  test('renderTodoList 写同一 #list，待办两组仍保留', () => {
    const fn = mainTs.slice(mainTs.indexOf('function renderTodoList'), mainTs.indexOf('function renderTodoList') + 1600);
    assert.match(fn, /listEl\.innerHTML = ''/);
    assert.match(fn, /待完成|pending/);
    assert.match(fn, /已完成|done/);
    assert.doesNotMatch(fn, /todoListEl/);
  });
});
