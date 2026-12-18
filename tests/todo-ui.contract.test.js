/**
 * todo-ui.contract.test.js - 剪贴板转 Todo 的跨层契约测试（2026-12-01）
 *
 * 锁死三层对齐：IPC 频道（preload ↔ main）、tab/确认卡片 DOM（html）、
 * 样式锚点（css），并守住工作区避让（不误改用户既有 lightbox 样式）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const preload = read('src/renderer/preload.ts');
const mainIpcs = read('src/main/index.ts');
const html = read('src/renderer/index.html');
const css = read('src/renderer/main.css');
const mainTs = read('src/renderer/main.ts');
const rendererTs = read('src/renderer/renderer.ts');

describe('IPC 频道契约（preload ↔ main）', () => {
  for (const ch of ['set-item-todo', 'remove-item-todo', 'toggle-todo-complete']) {
    test(`频道 ${ch} 两端对齐`, () => {
      assert.match(preload, new RegExp(`invoke\\('${ch}'`), `preload 应 invoke ${ch}`);
      assert.match(mainIpcs, new RegExp(`ipcMain\\.handle\\('${ch}'`), `main 应 handle ${ch}`);
    });
  }

  test('三条 handler 只收 id / 纯数据（零路径、零出网）', () => {
    const block = mainIpcs.slice(mainIpcs.indexOf("ipcMain.handle('set-item-todo'"), mainIpcs.indexOf("ipcMain.handle('set-item-todo'") + 500);
    assert.doesNotMatch(block, /path|fetch|http|https/, 'handler 不应出现路径或网络调用');
  });
});

describe('视图胶囊切换与确认卡片 DOM', () => {
  test('胶囊按钮含状态点容器 + 视图名 + 待办计数角标', () => {
    assert.match(html, /id="viewSwitch"[^>]*type="button"/);
    assert.match(html, /id="viewDots"/);
    assert.match(html, /id="viewSwitchLabel"/);
    assert.match(html, /id="todoTabCount"/);
    // 旧分段 / 开关 / 双 main 结构须移除
    assert.doesNotMatch(html, /role="tablist"|role="switch"|role="tab"|id="panelTabs"|id="tabClipboard"|id="tabTodo"|id="viewIndicator"|id="todoList"/);
  });

  test('胶囊切换位于搜索区之后、列表之前', () => {
    const switchIdx = html.indexOf('id="viewSwitch"');
    const searchIdx = html.indexOf('class="search-bar"');
    const listIdx = html.indexOf('<main class="list" id="list">');
    assert.ok(searchIdx < switchIdx && switchIdx < listIdx, '顺序应为搜索区 → 胶囊切换 → 列表');
  });

  test('剪贴板/待办共用单一列表容器，无第二个 <main>', () => {
    // 去掉 HTML 注释再数，避免注释里的「<main>」字样误计
    const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
    const mains = noComments.match(/<main\b/g) || [];
    assert.equal(mains.length, 1, '只保留一个 <main id="list">，待办不再用独立容器');
    assert.match(noComments, /<main class="list" id="list">/);
    assert.doesNotMatch(noComments, /id="todoList"/);
  });

  test('确认卡片为同窗口 overlay，含标题输入/日期清除/优先级/取消确认', () => {
    assert.match(html, /id="todoConfirmOverlay" hidden/);
    assert.match(html, /id="todoTitleInput"/);
    assert.match(html, /id="todoDueClear"/);
    assert.match(html, /id="todoPriorityPicks"/);
    assert.match(html, /id="todoConfirmOk"/);
    assert.match(html, /id="todoConfirmCancel"/);
  });

  test('todo-utils.js 在 renderer.js / main.js 之前加载', () => {
    const todoIdx = html.indexOf('script src="todo-utils.js"');
    const rendererIdx = html.indexOf('script src="renderer.js"');
    const mainIdx = html.indexOf('script src="main.js"');
    assert.ok(todoIdx > 0 && rendererIdx > todoIdx && mainIdx > todoIdx, '加载顺序应为 todo-utils → renderer → main');
  });
});

describe('渲染层接线', () => {
  test('renderer.ts 三个委托入口与 main.ts 三个 handler 对齐', () => {
    for (const key of ['data-todo-add', 'data-todo-ignore', 'data-todo-check']) {
      assert.match(rendererTs, new RegExp(key), `renderer.ts 应含 ${key}`);
    }
    for (const key of ['onAutoTodo', 'onIgnoreTodo', 'onToggleTodo']) {
      assert.match(mainTs, new RegExp(key), `main.ts 应含 ${key}`);
    }
  });

  test('忽略集合逐条生效（不做全局轮转）', () => {
    assert.match(mainTs, /const ignoredTodoIds = new Set<string>\(\)/);
    assert.match(mainTs, /ignoredTodoIds\.add\(item\.id\)/);
  });

  test('todo 控件双击不误触「双击粘贴」主手势', () => {
    // 2026-12-16 追加 data-note-btn / data-restore-btn 两个排除项（备注编辑/回收站恢复按钮）
    assert.match(rendererTs, /closest\('\[data-todo-add\], \[data-todo-ignore\], \[data-todo-check\], \.auto-todo-hint, \.manual-todo-btn, \.todo-sensitive-confirm, \[data-note-btn\], \[data-restore-btn\]'\)/);
  });

  test('双入口：自动识别徽标/询问条 + actions 区手动按钮并存', () => {
    assert.match(rendererTs, /const badge = document\.createElement\('button'\)/, '自动入口：徽标');
    assert.match(rendererTs, /hint\.className = 'auto-todo-hint'/, '自动入口：询问条');
    assert.match(rendererTs, /manualTodoBtn\.className = 'manual-todo-btn'/, '手动入口：actions 常驻按钮');
    assert.match(rendererTs, /if \(!item\.todo\)[\s\S]*manualTodoBtn/, '手动按钮对所有非 todo 条目显示');
    assert.match(rendererTs, /manualTodoBtn\.setAttribute\('data-todo-add', ''\)/, '手动按钮复用自动入口 handler');
  });

  test('敏感条目手动按钮走行内二次确认，不自动识别', () => {
    assert.match(rendererTs, /isSensitiveTags\?:\s*\(tags: string\[\]\) => boolean/, '手动入口读取敏感门控');
    assert.match(rendererTs, /todo-sensitive-confirm/, '敏感条目行内确认条');
    assert.match(rendererTs, /if \(sensitive\) \{[\s\S]*manualTodoBtn\.addEventListener\('click'/, '敏感命中时改走确认条');
  });
});

describe('样式锚点与避让', () => {
  test('关键样式类存在', () => {
    for (const cls of ['.view-switch', '.view-dots', '.view-dot-ink', '.view-ghost', '.view-enter-left', '.view-enter-right', '.auto-todo-badge', '.auto-todo-hint', '.manual-todo-btn', '.todo-sensitive-confirm', '.todo-confirm-overlay', '.todo-row', '.app-toast--action']) {
      assert.ok(css.includes(cls), `CSS 应含 ${cls}`);
    }
  });

  test('视图切换为胶囊 + 状态点 + 左右滑动转场（非 toggle、非分段 tab）', () => {
    assert.match(css, /\.view-switch\.tapped\s*\{[^}]*animation:\s*view-switch-pop/, '胶囊点击弹跳');
    assert.match(css, /\.view-dot-ink\s*\{[^}]*transition:\s*transform/, '状态点指示块滑动');
    assert.match(css, /@keyframes\s+view-slide-out-left/);
    assert.match(css, /@keyframes\s+view-ghost-in-right/);
    assert.doesNotMatch(css, /\.panel-tab\.active::after|\.view-switch-track|\.view-switch-thumb|\.view-switch-indicator/, '旧下划线/轨道/分段指示块须移除');
  });

  test('角标 0 时灰色（zero 类）而非隐藏', () => {
    assert.match(css, /\.todo-tab-count\.zero/);
    assert.match(mainTs, /classList\.toggle\('zero'/);
  });

  test('新增样式位于文件末尾，未改动用户既有 lightbox 修复', () => {
    const idx = css.indexOf('剪贴板转 Todo（2026-12-01，视觉对齐 demo V2.2）');
    assert.ok(idx > 0, '应有追加段标记');
    const head = css.slice(0, idx);
    assert.match(head, /width:\s*max-content/, '上方既有 lightbox 竖排修复（width:max-content）必须保留');
    assert.match(head, /white-space:\s*nowrap/, '上方既有按钮不折行修复必须保留');
  });
});
