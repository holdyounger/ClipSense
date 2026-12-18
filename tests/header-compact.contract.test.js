/**
 * 头部紧凑命令带（2026-12-01 B 方案）契约测试。
 * 锁定：DOM 锚点、折叠搜索 class 驱动、筛选浮层零 layout shift、collapseSearch 本身不清词（清词由调用方决定）、Esc 与点 ✕ 关闭退出即清词。
 * 纯静态断言（与仓库既有 contract 测试同款），不依赖浏览器。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'src/renderer/main.css'), 'utf8');
const mainTs = fs.readFileSync(path.join(ROOT, 'src/renderer/main.ts'), 'utf8');

describe('头部紧凑命令带 DOM', () => {
  test('cmd-row 容器含胶囊切换 / 折叠搜索 / 筛选触发器，源顺序 search-bar 在 viewSwitch 前（契约锚点）', () => {
    assert.match(html, /id="cmdRow"/);
    const searchIdx = html.indexOf('class="search-bar"');
    const switchIdx = html.indexOf('id="viewSwitch"');
    const filterIdx = html.indexOf('id="filterTrigger"');
    const listIdx = html.indexOf('<main class="list" id="list">');
    assert.ok(searchIdx < switchIdx && switchIdx < filterIdx && filterIdx < listIdx,
      '源顺序应为 search-bar → viewSwitch → filterTrigger → list');
  });

  test('折叠搜索三控件齐全：⌕ toggle / 收起 ✕ / aria-expanded', () => {
    assert.match(html, /id="searchToggle"[^>]*aria-expanded="false"/);
    assert.match(html, /id="searchCollapse"/);
    assert.match(html, /id="cmdSearch"/);
    assert.match(html, /id="searchInput"/);
  });

  test('筛选浮层独立于命令带，复用 tagFilter 与 role=dialog', () => {
    assert.match(html, /class="filter-popover" id="filterPopover" hidden/);
    // 2026-12-07 类型快捷筛选（spec R12）：aria-label 不再写死中文，改由 applyStaticText 经 i18n 接管。
    // 语义不变——浮层仍是带可访问名称的 dialog；并追加守卫：不得回退为写死文案。
    assert.match(html, /role="dialog" aria-label="[^"]+"/);
    assert.doesNotMatch(html, /aria-label="标签筛选"/, '筛选文案应走 i18n，不得写死中文');
    assert.match(html, /id="tagFilter"/);
    assert.match(html, /id="filterBadge"/);
  });

  test('header 32/40px 常量未被改动（FLIP 与边缘触发条依赖）', () => {
    const headerBlock = css.match(/\.header\s*\{[^}]*\}/);
    assert.ok(headerBlock, '存在 .header 规则');
    assert.match(headerBlock[0], /height:\s*32px/);
    assert.ok(css.includes('.header--hover') || css.includes('.header:hover'), 'hover 展开态规则仍在');
  });
});

describe('折叠搜索交互语义', () => {
  test('展开由 class 驱动，同组 DOM 切换（不新建覆盖层遮挡 header 固定按钮）', () => {
    assert.match(css, /\.cmd-row\.search-expanded \.search-bar\s*\{\s*display:\s*flex/);
    assert.match(css, /\.cmd-row\.search-expanded \.search-toggle\s*\{\s*display:\s*none/);
    assert.match(mainTs, /classList\.add\('search-expanded'\)/);
    assert.match(mainTs, /classList\.remove\('search-expanded'\)/);
  });

  test('收起不清词：collapseSearch 不写 searchQuery=\'\'，词保留仅切 class', () => {
    // 截到下一个函数定义为止，避免误含 clearSearchQuery 的清词语句
    const start = mainTs.indexOf('function collapseSearch()');
    const end = mainTs.indexOf('/** 清词', start);
    const block = mainTs.slice(start, end);
    assert.doesNotMatch(block, /searchQuery\s*=\s*''/, 'collapseSearch 不得清词');
    assert.doesNotMatch(block, /searchInput\.value\s*=\s*''/, 'collapseSearch 不得清空输入框');
  });

  test('Esc 优先级：浮层 → 收起并清词（同一分支）→ 已收起清词，且双监听 defaultPrevented 去重', () => {
    const block = mainTs.slice(mainTs.indexOf('function handleSearchEscape'), mainTs.indexOf('function handleSearchEscape') + 900);
    assert.match(block, /e\.defaultPrevented/, '双监听去重');
    assert.ok(block.indexOf('closeFilterPopover()') < block.indexOf('collapseSearch()'), '浮层优先于搜索');
    assert.match(block, /if \(searchExpanded\) \{[\s\S]{0,160}?collapseSearch\(\);[\s\S]{0,160}?clearSearchQuery\(\);/,
      'Esc 退出搜索时同步收起并清空词');
  });

  test('点 ✕ 关闭搜索：收起同时清词并恢复未过滤列表', () => {
    const start = mainTs.indexOf('if (searchCollapseEl)');
    assert.ok(start >= 0, '存在 ✕ 按钮 handler');
    const block = mainTs.slice(start, start + 400);
    assert.match(block, /addEventListener\('click'/, '✕ 绑定 click');
    assert.ok(block.indexOf('collapseSearch()') < block.indexOf('clearSearchQuery()'),
      '✕ 收起后同步清词（清空输入 + 恢复未过滤列表）');
  });

  test('无 has-query 死机制：退出即清词，收起态不会有词，小圆点无需常驻', () => {
    // 2026-12-16 D2 修复：所有收起路径（Esc / ✕ / 切视图）均清词，小圆点永不点亮，移除死代码
    assert.doesNotMatch(css, /\.search-toggle\.has-query::after/, 'CSS 已移除 has-query 小圆点');
    assert.doesNotMatch(mainTs, /syncSearchToggleDot/, 'TS 已移除 syncSearchToggleDot 及调用');
  });

  test('Ctrl+F 走 openSearch 展开而非直接 focus 隐藏输入框', () => {
    const block = mainTs.slice(mainTs.indexOf("e.code === 'KeyF'"), mainTs.indexOf("e.code === 'KeyF'") + 180);
    assert.match(block, /openSearch\(\)/);
  });
});

describe('筛选浮层语义', () => {
  test('浮层 absolute 定位 + hidden 机制（零 layout shift）', () => {
    const block = css.slice(css.indexOf('.filter-popover {'), css.indexOf('.filter-popover {') + 220);
    assert.match(block, /position:\s*absolute/);
    assert.match(block, /z-index/);
    assert.match(css, /\.filter-popover\[hidden\]\s*\{\s*display:\s*none/);
  });

  test('点击外部 pointerdown capture 关闭浮层', () => {
    assert.match(mainTs, /document\.addEventListener\('pointerdown'/);
    assert.match(mainTs, /closeFilterPopover\(\);[\s\S]{0,120}\}, true\)/, 'capture 阶段关闭');
  });

  test('筛选徽标同步当前筛选态', () => {
    assert.match(mainTs, /filterBadgeEl\.textContent/);
    assert.match(mainTs, /classList\.toggle\('has-filter'/);
  });

  test('浮层层级压过 #app 统一 z-index:1，打开时不被 item 遮住', () => {
    // 截图实机回归：#app > :not(...) 特异性 (1,1,0) 曾盖掉 .filter-popover 的 z-index:40
    assert.match(css, /#app > \.filter-popover\.filter-popover\s*\{\s*z-index:\s*60/);
    assert.match(css, /\.filter-popover\s*\{\s*background:\s*rgba\(36,\s*32,\s*52,\s*0\.96\)/);
  });
});

describe('列表 item 视觉对齐 demo', () => {
  test('actions 归入 meta 行右侧，不额外占一行、不压正文', () => {
    const start = css.indexOf('.list .item .actions {');
    const block = css.slice(start, css.indexOf('}', start));
    assert.match(block, /margin-left:\s*auto/);
    assert.match(block, /opacity:\s*0/);
    assert.match(block, /pointer-events:\s*none/);
    assert.match(css, /\.list \.item:hover \.actions/);
  });

  test('文件与富文本正文也走 demo 等宽字体口径', () => {
    const block = css.slice(css.indexOf('.list .item .preview--file,'), css.indexOf('.list .item .preview--file,') + 260);
    assert.match(block, /font-family:\s*'Cascadia Mono'/);
    assert.match(block, /font-size:\s*12px/);
    assert.match(block, /line-height:\s*1\.6/);
  });

  test('卡片底色回到 demo 的低对比通透底', () => {
    const block = css.slice(css.indexOf('.list .item {', css.indexOf('item 视觉二次对齐')), css.indexOf('.list .item {', css.indexOf('item 视觉二次对齐')) + 200);
    assert.match(block, /background:\s*rgba\(255,\s*255,\s*255,\s*0\.045\)/);
    assert.match(block, /border-color:\s*var\(--fd-stroke-card\)/);
  });
});
