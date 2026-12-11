'use strict';

/**
 * dblclick-preview-conflict.contract.test.js - 双击粘贴与预览入口冲突（2026-12-10）
 *
 * 根因：图片 lightbox / 文件 Explorer 定位都用「单击延迟 250ms + dblclick 取消」模式。
 * 双击的 DOM 事件序列是 click(detail=1) → click(detail=2) → dblclick：
 * 旧实现第二次 click 直接把新 timer 赋给 _lightboxTimer/_openFileTimer，覆盖了第一击的
 * 引用却没 clearTimeout，dblclick 只清得到最后一个 → 第一击的孤儿 timer 250ms 后照样
 * 触发 openLightbox / openFileLocation，表现为「双击输入时弹出了预览」。
 *
 * 手段：vm 真跑 dist/renderer/renderer.js，用可控假定时器精确模拟双击序列，断言：
 *   D1 图片：click×2 后无残留 timer；推进 300ms 不打开 lightbox；
 *   D2 文件：click×2 后无残留 timer；推进 300ms 不弹 Explorer；
 *   D3 单击回归：单击一次 + 250ms 仍正常打开 lightbox / Explorer（没被误杀）；
 *   D4 慢速双击补关：第一击已开 lightbox 后第二击 detail>=2 触发补关；
 *   S1 静态断言：三处 click handler 均在设新 timer 前先清旧 timer，且 detail>=2 早退。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RENDERER_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'renderer.ts'), 'utf8');
const RENDERER_JS = fs.readFileSync(path.join(ROOT, 'dist', 'renderer', 'renderer.js'), 'utf8');

// ==================== 可控假定时器 ====================

function makeFakeTimers() {
  let seq = 0;
  let clock = 0;
  const pending = new Map();
  const setTimeout = (fn, ms) => {
    const id = ++seq;
    pending.set(id, { fn, at: clock + (ms || 0) });
    return id;
  };
  const clearTimeout = (id) => { pending.delete(id); };
  const advance = (ms) => {
    clock += ms;
    const due = [...pending.entries()]
      .filter(([, v]) => v.at <= clock)
      .sort((a, b) => a[1].at - b[1].at);
    for (const [id, v] of due) {
      if (!pending.has(id)) continue;
      pending.delete(id);
      v.fn();
    }
  };
  return {
    setTimeout, clearTimeout, advance,
    size: () => pending.size,
  };
}

// ==================== 最小 DOM 桩（对齐 lightbox-render.red.test.js） ====================

function makeClassList(el) {
  const readSet = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = readSet(); cs.forEach(c => s.add(c)); write(s); },
    remove(...cs) { const s = readSet(); cs.forEach(c => s.delete(c)); write(s); },
    contains(c) { return readSet().has(c); },
  };
}

function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], parentNode: null,
    className: '', id: '', textContent: '', title: '', alt: '',
    src: '', style: {}, dataset: {}, listeners: {}, _attrs: {},
    isConnected: true,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (type, fn) => {
    (el.listeners[type] = el.listeners[type] || []).push({ fn });
  };
  el.removeEventListener = () => {};
  el.dispatch = (type, evt) => {
    const base = {
      target: el, currentTarget: el, detail: 0,
      stopPropagation() {}, preventDefault() {}, stopImmediatePropagation() {},
    };
    for (const { fn } of (el.listeners[type] || [])) fn(Object.assign(base, evt || {}));
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.closest = () => null;
  el.querySelector = () => null;
  el.querySelectorAll = () => [];
  el.setAttribute = (k, v) => { el._attrs[k] = String(v); if (k === 'title') el.title = v; };
  el.getAttribute = () => null;
  el.remove = () => {};
  el.replaceWith = () => {};
  el.focus = () => {};
  return el;
}

/**
 * 装载 renderer.js，注入假定时器与公开调用，返回 ItemBuilders + 调用记录。
 */
function loadHarness() {
  const timers = makeFakeTimers();
  const calls = { openLightbox: [], closeLightbox: [], openFileLocation: [] };
  const document = {
    createElement: (t) => makeElement(t),
    createTextNode: (s) => ({ textContent: String(s) }),
    getElementById: () => null,
    body: makeElement('body'),
    addEventListener() {}, removeEventListener() {},
  };
  const window = {
    setTimeout: timers.setTimeout,
    openLightbox: (item) => { calls.openLightbox.push(item && item.id); },
    closeLightbox: () => { calls.closeLightbox.push(true); },
    clipboardAPI: {
      openFileLocation: async (p) => { calls.openFileLocation.push(p); return { ok: true }; },
      getFileIcon: async () => null,
    },
  };
  const sandbox = {
    window, document,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    module: { exports: {} },
    Date, Math, String, Number, Array, Object, Set, Map, Promise, Boolean, RegExp, JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(RENDERER_JS, sandbox, { filename: 'renderer.js' });
  const { ItemBuilders } = sandbox.module.exports;
  assert.ok(ItemBuilders && typeof ItemBuilders.image === 'function', 'ItemBuilders.image 须可用');
  assert.equal(typeof ItemBuilders.file, 'function', 'ItemBuilders.file 须可用');
  return { ItemBuilders, timers, calls };
}

const IMG_CTX = { t: (k) => k, timeStr: () => 'now' };
const imageItem = () => ({
  id: 'img-dbl', type: 'image', dataUrl: 'data:image/png;base64,AA==',
  timestamp: Date.now(), width: 100, height: 80,
});
const fileItem = () => ({
  id: 'file-dbl', type: 'file', name: 'a.txt', path: 'C:\\a.txt',
  files: [{ path: 'C:\\a.txt' }], timestamp: Date.now(),
});

// ==================== D1/D2 双击序列 ====================

describe('双击粘贴不触发预览（vm 真跑 dist/renderer/renderer.js + 假定时器）', () => {
  test('D1 图片：click×2 无残留 timer，推进 300ms 不打开 lightbox', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.image(imageItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    assert.equal(h.timers.size(), 1, '第一击安排了 1 个 lightbox timer');
    preview.dispatch('click', { detail: 2 });
    assert.equal(h.timers.size(), 0, '第二击须清掉第一击的孤儿 timer 且不再排新 timer');
    h.timers.advance(300);
    assert.deepEqual(h.calls.openLightbox, [], '双击后不得弹出 lightbox');
  });

  test('D1-b 图片：click×2 + dblclick 委托清理后仍无残留', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.image(imageItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    preview.dispatch('click', { detail: 2 });
    // 逐元素 dblclick 清理（真实 DOM 委托同样会清 _lightboxTimer，此处断言幂等）
    preview.dispatch('dblclick', {});
    assert.equal(h.timers.size(), 0, 'dblclick 后无残留 timer');
    h.timers.advance(300);
    assert.deepEqual(h.calls.openLightbox, [], 'dblclick 后推进时间不得弹预览');
  });

  test('D2 文件：click×2 无残留 timer，推进 300ms 不弹 Explorer', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.file(fileItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    assert.equal(h.timers.size(), 1, '第一击安排了 1 个 openFileLocation timer');
    preview.dispatch('click', { detail: 2 });
    assert.equal(h.timers.size(), 0, '第二击须清掉第一击的孤儿 timer');
    h.timers.advance(300);
    assert.deepEqual(h.calls.openFileLocation, [], '双击后不得弹 Explorer');
  });

  // ==================== D3 单击回归 ====================

  test('D3-a 图片单击仍正常：250ms 后打开 lightbox', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.image(imageItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    assert.equal(h.timers.size(), 1, '单击安排 1 个 timer');
    h.timers.advance(260);
    assert.deepEqual(h.calls.openLightbox, ['img-dbl'], '单击 250ms 后须弹出 lightbox（入口未被误杀）');
  });

  test('D3-b 文件单击仍正常：250ms 后打开 Explorer', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.file(fileItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    h.timers.advance(260);
    assert.deepEqual(h.calls.openFileLocation, ['C:\\a.txt'], '单击 250ms 后须打开 Explorer');
  });

  // ==================== D4 慢速双击补关 ====================

  test('D4 慢速双击：第一击已开 lightbox，第二击 detail>=2 触发补关', () => {
    const h = loadHarness();
    const preview = h.ItemBuilders.image(imageItem(), IMG_CTX).previewEl;
    preview.dispatch('click', { detail: 1 });
    h.timers.advance(260); // 第一击 timer 已触发，lightbox 已开
    assert.deepEqual(h.calls.openLightbox, ['img-dbl'], '第一击已打开 lightbox');
    preview.dispatch('click', { detail: 2 });
    assert.deepEqual(h.calls.closeLightbox, [true], '第二击须补关刚打开的 lightbox');
  });
});

// ==================== S1 静态契约 ====================

describe('防回归静态契约', () => {
  test('S1 三处 click handler 设新 timer 前先清旧 timer，且 detail>=2 早退', () => {
    // 图片：清 _lightboxTimer + _lightboxOpenedAt 补关 + detail>=2
    assert.match(RENDERER_SRC, /if \(link\._lightboxTimer\) \{ clearTimeout\(link\._lightboxTimer\); link\._lightboxTimer = null; \}/,
      '图片 click handler 须先清旧 lightbox timer');
    assert.match(RENDERER_SRC, /if \(detail >= 2\) \{/, '图片 click handler 须对第二击早退');
    assert.match(RENDERER_SRC, /_lightboxOpenedAt && Date\.now\(\) - link\._lightboxOpenedAt < 800/,
      '图片须有慢速双击补关逻辑');
    // 文件两处：清 _openFileTimer + detail>=2（出现两次）
    const fileClear = RENDERER_SRC.match(/if \(link\._openFileTimer\) \{ clearTimeout\(link\._openFileTimer\); link\._openFileTimer = null; \}/g) || [];
    assert.equal(fileClear.length, 2, '多文件/单文件两处 click handler 均须先清旧 timer');
    const fileDetail = RENDERER_SRC.match(/if \(\(e as MouseEvent\)\.detail >= 2\) return;/g) || [];
    assert.equal(fileDetail.length, 2, '两处文件 click handler 均须对第二击早退');

    // 编译产物同步包含修复
    assert.match(RENDERER_JS, /if \(link\._lightboxTimer\)/, 'dist 须含图片修复');
    // tsc 会把单行 if (x) return; 折成两行，用 \s+ 兼容
    const distDetail = RENDERER_JS.match(/if \(e\.detail >= 2\)\s+return;/g) || [];
    assert.equal(distDetail.length, 2, 'dist 须含两处文件 detail 早退');
  });
});
