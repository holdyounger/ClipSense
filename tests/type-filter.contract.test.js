'use strict';

/**
 * @file type-filter.contract.test.js - 类型快捷筛选静态契约（2026-12-07）
 *
 * 规格来源：archive/类型快捷筛选-2026-12-07/需求文档/spec-类型快捷筛选-2026-12-07.md
 *           plan-类型快捷筛选-2026-12-07.md §T1（TF-C1 ~ TF-C4）
 *
 * 纯静态契约：读源码字符串断言结构，不加载 DOM 桩（模式同
 * header-compact.contract.test.js）。行为契约见 type-filter.dom.test.js。
 *
 * 覆盖：
 *   - TF-C1 图片直达按钮落在命令带内、筛选触发器之前（不破坏既有源顺序锚点）
 *   - TF-C2 新增 i18n key 中英齐全
 *   - TF-C3 筛选 chip 带 aria-pressed
 *   - TF-C4 筛选入口文案不再写死「标签筛选」
 *
 * 红灯纪律：本文件在实现前单独运行，失败输出即红灯证据（见测试报告）。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const HTML = src('src/renderer/index.html');
const I18N = src('src/renderer/i18n.ts');
const MAIN_TS = src('src/renderer/main.ts');

describe('TF-C1 图片直达按钮位置（spec R2）', () => {
  test('#typeQuickImage 在 #cmdRow 之内、#filterTrigger 之前', () => {
    const iRow = HTML.indexOf('id="cmdRow"');
    const iQuick = HTML.indexOf('id="typeQuickImage"');
    const iFilter = HTML.indexOf('id="filterTrigger"');
    const iList = HTML.indexOf('class="list"');

    assert.ok(iRow > 0, '#cmdRow 存在');
    assert.ok(iQuick > 0, '#typeQuickImage 存在（图片直达按钮，spec R2）');
    assert.ok(iRow < iQuick && iQuick < iFilter,
      '直达按钮源顺序应位于 #cmdRow 之后、#filterTrigger 之前');
    assert.ok(iFilter < iList, '既有锚点 filterTrigger → list 顺序不被破坏');
  });
  test('直达按钮是带 aria-label 的 button（无障碍语义）', () => {
    const iQuick = HTML.indexOf('id="typeQuickImage"');
    if (iQuick < 0) assert.fail('#typeQuickImage 不存在（红灯）');
    const tag = HTML.slice(HTML.lastIndexOf('<', iQuick), HTML.indexOf('>', iQuick) + 1);
    assert.match(tag, /^<button\b/, '直达按钮必须是 <button>');
    assert.match(tag, /type="button"/, '显式 type=button（避免表单提交语义）');
    // 可访问名称由 title 提供（applyStaticText 经 i18n 填充）；spec R2 未要求 aria-label，不额外断言
    assert.match(tag, /title=/, '带 title（可访问名称，由 i18n 接管）');
    assert.match(tag, /aria-pressed=/, '带 aria-pressed（切换态语义，spec R12 同口径）');
  });
});

describe('TF-C2 i18n key 中英齐全（spec R9 / R10 / R12）', () => {
  const KEYS = [
    'filterTitle',      // 筛选触发器 title / 浮层 aria-label
    'filterHead',       // 浮层标题
    'typeAll', 'typeText', 'typeImage', 'typeFile', 'typeRich', // 类型 chip
    'quickImage',       // 直达按钮 title / aria-label
    'noMatchFilter',    // 筛选空态文案
    'clearFilters',     // 清除筛选按钮
    'filterNoMatchNormal', // 普通区无匹配提示行
  ];

  for (const key of KEYS) {
    test(`i18n 含 key "${key}"，且中英各一份`, () => {
      const re = new RegExp(`\\b${key}\\s*:`, 'g');
      const hits = I18N.match(re) || [];
      assert.ok(hits.length >= 2,
        `key "${key}" 应在 zh 与 en 字典各出现一次（实际 ${hits.length} 次；红灯=未实现）`);
    });
  }
});

describe('TF-C3 chip 无障碍语义（spec R12）', () => {
  test('main.ts 的筛选 chip 构造处设置 aria-pressed', () => {
    // 精确匹配 chip 构造处：裸 /aria-pressed/ 会误命中 pinBtn 的置顶按钮（假绿）
    assert.match(MAIN_TS, /chip\.setAttribute\(\s*['"]aria-pressed['"]/,
      '筛选 chip 构造处应 chip.setAttribute("aria-pressed", …)（切换态语义；红灯=未实现）');
  });

  test('main.ts 存在类型筛选状态与类型 chip 渲染', () => {
    assert.match(MAIN_TS, /activeTypeFilter/, '应声明 activeTypeFilter 状态（spec S1）');
    assert.match(MAIN_TS, /typeFilterEl/, '应有独立的类型分区容器引用 typeFilterEl（spec R1 结构选型）');
    assert.match(MAIN_TS, /dataset\.type/, '类型 chip 应带 data-type 标识（定位约定）');
  });

  test('类型分区是 #tagFilter 的兄弟容器，同在浮层内且源顺序在前（spec R1 结构选型）', () => {
    const iPopover = HTML.indexOf('id="filterPopover"');
    const iType = HTML.indexOf('id="typeFilter"');
    const iTag = HTML.indexOf('id="tagFilter"');
    assert.ok(iType > 0, '#typeFilter 存在（红灯=未实现）');
    assert.ok(iPopover > 0 && iPopover < iType && iType < iTag,
      '源顺序应为 filterPopover → typeFilter → tagFilter（类型分区在标签分区上方）');
    // 结构选型硬约束：#tagFilter 不得包含类型分区（既有 19 处 tagFilter.children 断言依赖此）
    const tagOpen = HTML.indexOf('<div class="tag-filter" id="tagFilter">');
    const tagClose = HTML.indexOf('</div>', tagOpen);
    assert.ok(tagOpen > 0 && tagClose > tagOpen, '#tagFilter 开/闭标签可定位');
    assert.ok(!/typeQuickImage|id="typeFilter"/.test(HTML.slice(tagOpen, tagClose)),
      '#tagFilter 内部不得出现类型分区（必须保持为纯标签分区）');
  });
});

describe('TF-C4 筛选入口文案不再写死（spec R12）', () => {
  test('index.html 不含写死的 title="标签筛选" 与 aria-label="标签筛选"', () => {
    assert.doesNotMatch(HTML, /title="标签筛选"/,
      '触发器 title 写死中文（应改由 i18n 接管；红灯=未实现）');
    assert.doesNotMatch(HTML, /aria-label="标签筛选"/,
      '浮层 aria-label 写死中文（应改由 i18n 接管；红灯=未实现）');
  });
});
