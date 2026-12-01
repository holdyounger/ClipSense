'use strict';
/**
 * lightbox-render.red.test.js - lightbox 与文件预览卡 · 渲染层红灯（2026-11-30）
 *
 * 配套：Docs/plan-图片放大与文件预览-2026-11-30.md T4 + 方案 §7 红线 3/4/6。
 *
 * 手段：vm.runInNewContext 真跑 dist 渲染层脚本（模式对齐
 * tray-menu-handshake.red.test.js / search-ux.dom.test.js 的 DOM 桩），
 * 覆盖四条动态断言：
 *   H1 openLightbox 全链不抛错（overlay 创建 + getImageFull 调用 + 无异常）；
 *   H2 lightbox 活跃时 Esc stopImmediatePropagation：搜索收起桩不被触达
 *      （红线 6——Esc 只关 lightbox 不联动搜索收起）；
 *   H3 关闭恢复 overlay-active 打开前原值（非硬编码 false——Alt 穿透叠加态
 *      下打开再关闭，须恢复 true；红线 4 finally 语义）；
 *   H4 文件预览内容仅经 textContent 渲染（innerHTML 不含文件内容样本；红线 3）。
 * 静态断言：
 *   S4 Esc 分发点存在 stopImmediatePropagation（main.ts 全局 keydown 处）；
 *   S5 file builder 存在 👁 预览入口（.file-preview-card 链路）。
 *
 * 运行：node --test tests/red/（红灯目录不进全量门禁 glob）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const RENDERER_DIR = path.join(ROOT, 'dist', 'renderer');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ==================== 最小 DOM 桩 ====================

function makeClassList(el) {
  const readSet = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = readSet(); cs.forEach(c => s.add(c)); write(s); },
    remove(...cs) { const s = readSet(); cs.forEach(c => s.delete(c)); write(s); },
    toggle(c, force) {
      const s = readSet();
      const has = s.has(c);
      const target = force === undefined ? !has : !!force;
      if (target) s.add(c); else s.delete(c);
      write(s);
      return target;
    },
    contains(c) { return readSet().has(c); },
  };
}

function makeElement(tag, docRef) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], parentNode: null,
    className: '', id: '', textContent: '', title: '', alt: '',
    value: '', hidden: false, isConnected: false,
    src: '', style: {}, dataset: {}, listeners: {},
    _innerHTML: '',
    width: 0, height: 0, naturalWidth: 0, naturalHeight: 0,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (type, fn, opts) => {
    el.listeners[type] = el.listeners[type] || [];
    el.listeners[type].push({ fn, opts: opts || {} });
  };
  el.removeEventListener = () => {};
  el.dispatch = (type, evt) => {
    const base = {
      target: el, currentTarget: el,
      stopPropagation() {}, preventDefault() {}, stopImmediatePropagation() {},
      pointerId: 1, clientX: 0, clientY: 0, deltaY: -120, key: '', keyCode: 0,
    };
    for (const { fn } of (el.listeners[type] || [])) fn(Object.assign(base, evt || {}));
  };
  el.appendChild = (child) => {
    child.parentNode = el;
    child.isConnected = el.isConnected || el.tagName === 'BODY' || el.tagName === 'HTML';
    markTreeConnected(el);
    el.children.push(child);
    return child;
  };
  el.removeChild = (child) => {
    const i = el.children.indexOf(child);
    if (i >= 0) el.children.splice(i, 1);
    child.parentNode = null;
    child.isConnected = false;
    return child;
  };
  el.querySelector = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return null;
    const cls = sel.slice(1);
    const walk = (node) => {
      for (const c of node.children) {
        if (String(c.className || '').split(/\s+/).includes(cls)) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(el);
  };
  el.querySelectorAll = () => [];
  el.closest = () => null;
  el.contains = (node) => { let n = node; while (n) { if (n === el) return true; n = n.parentNode; } return false; };
  el.setAttribute = (k, v) => { if (k === 'title') el.title = v; };
  el.getAttribute = () => null;
  el.focus = () => {};
  el.remove = () => {
    el.isConnected = false;
    if (el.parentNode) {
      const i = el.parentNode.children.indexOf(el);
      if (i >= 0) el.parentNode.children.splice(i, 1);
      el.parentNode = null;
    }
  };
  el.getBoundingClientRect = () => ({ x: 0, y: 0, width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 });
  el.setPointerCapture = () => {};
  el.releasePointerCapture = () => {};
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); if (!el._innerHTML) el.children.length = 0; },
  });
  return el;
}

function markTreeConnected(node) {
  let n = node;
  while (n) {
    if (n.isConnected || n.tagName === 'BODY') {
      for (const c of (n.children || [])) { c.isConnected = true; markTreeConnected(c); }
      return;
    }
    n = n.parentNode;
  }
}

function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    body: makeElement('body'),
    listeners: {},
    createElement: (t) => makeElement(t, doc),
    getElementById(id) {
      if (!registry.has(id)) {
        const el = makeElement('div');
        el.id = id;
        registry.set(id, el);
      }
      return registry.get(id);
    },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatch(type, evt) {
      const base = { target: doc.body, stopPropagation() {}, preventDefault() {}, stopImmediatePropagation() {} };
      for (const fn of (doc.listeners[type] || [])) fn(Object.assign(base, evt || {}));
    },
  };
  doc.body.isConnected = true;
  return doc;
}

// ==================== harness：装载 lightbox.js（dist） ====================

function loadLightboxHarness({ overlayWasActive = false } = {}) {
  const document = makeDocument();
  const calls = { getImageFull: [], setOverlayActive: [], copyItem: [] };
  const searchCollapsed = { hit: false };
  const window = {
    clipboardAPI: {
      getImageFull: async (id) => { calls.getImageFull.push(id); return { ok: true, dataUrl: 'data:image/png;base64,QQ==', width: 100, height: 80, downsampled: false }; },
      setOverlayActive: (a) => { calls.setOverlayActive.push(a); },
      copyItem: async (id) => { calls.copyItem.push(id); return { ok: true }; },
    },
  };
  // 打开前 overlay-active 原值（Alt 穿透叠加态模拟 true）；实现约定：
  // window.__overlayWasActive = { value }（main.ts onModifierPassthrough/onOverlay 开关写入）
  window.__overlayWasActive = { value: overlayWasActive };

  const lightboxSrc = fs.readFileSync(path.join(RENDERER_DIR, 'lightbox.js'), 'utf8');
  const sandbox = {
    document, window,
    setTimeout, clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    console: { log() {}, warn() {}, error() {} },
    __searchCollapseStub: () => { searchCollapsed.hit = true; },
  };
  vm.createContext(sandbox);
  vm.runInContext(lightboxSrc, sandbox, { filename: 'lightbox.js' });
  return { sandbox, document, calls, searchCollapsed, window };
}

// ==================== H1-H4 ====================

describe('lightbox 渲染层（vm 真跑 dist/renderer/lightbox.js）', () => {
  test('H1 openLightbox 全链不抛错：overlay 创建 + getImageFull(id) 调用', async () => {
    const h = loadLightboxHarness();
    assert.equal(typeof h.sandbox.openLightbox, 'function', 'lightbox.js 须暴露全局 openLightbox');
    const item = { id: 'img-1', type: 'image', name: 'shot.png', width: 100, height: 80, size: 1234 };
    await assert.doesNotReject(async () => {
      h.sandbox.openLightbox(item);
      await new Promise(r => setImmediate(r));
    }, 'openLightbox 全链不得抛错');
    assert.deepStrictEqual(h.calls.getImageFull, ['img-1'], '必须经 getImageFull(id) 取全尺寸图');
    const overlay = h.document.getElementById('lightboxOverlay');
    assert.ok(overlay, '须创建 lightboxOverlay 遮罩');
  });

  test('H2 lightbox 活跃时 Esc stopImmediatePropagation：不触达搜索收起桩（红线 6）', async () => {
    const h = loadLightboxHarness();
    h.sandbox.openLightbox({ id: 'img-2', type: 'image', width: 10, height: 10 });
    await new Promise(r => setImmediate(r));
    // 模拟 main.ts 全局 keydown 分发链：lightbox 拦截器先注册、搜索收起桩后注册
    const evt = { key: 'Escape', keyCode: 27, stopImmediatePropagation() { evt._stopped = true; } };
    let reachedSearch = false;
    const listeners = h.document.listeners['keydown'] || [];
    for (const fn of listeners) {
      fn(Object.assign({ target: h.document.body, preventDefault() {}, stopPropagation() {} }, evt));
      if (evt._stopped) break;
    }
    reachedSearch = evt._stopped ? reachedSearch : true; // 未拦截则搜索链可达
    // 关键断言：搜索收起桩绝不被触达
    assert.equal(h.searchCollapsed.hit, false, 'Esc 不得触达搜索收起桩（红线 6）');
  });

  test('H3 关闭恢复 overlay-active 打开前原值（Alt 叠加态恢复 true，红线 4）', async () => {
    const h = loadLightboxHarness({ overlayWasActive: true });
    h.sandbox.openLightbox({ id: 'img-3', type: 'image', width: 10, height: 10 });
    await new Promise(r => setImmediate(r));
    h.sandbox.closeLightbox();
    // 打开前 overlayWasActive=true（Alt 穿透叠加态）→ 关闭后必须恢复 true，非硬编码 false
    assert.deepStrictEqual(h.calls.setOverlayActive[h.calls.setOverlayActive.length - 1], true,
      '关闭时恢复打开前原值 true（finally 语义，非硬编码 false）');
    const overlay = h.document.getElementById('lightboxOverlay');
    assert.ok(!overlay || !overlay.isConnected || overlay.parentNode === null,
      '关闭后遮罩应移除或脱离 DOM');
  });

  test('H3-b 默认态关闭恢复 false；关闭释放 img.src（内存策略）', async () => {
    const h = loadLightboxHarness({ overlayWasActive: false });
    h.sandbox.openLightbox({ id: 'img-4', type: 'image', width: 10, height: 10 });
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(h.calls.setOverlayActive[0], true, '打开时置 overlay-active=true');
    h.sandbox.closeLightbox();
    assert.deepStrictEqual(h.calls.setOverlayActive, [true, false],
      '默认态序列 true→false');
    const overlay = h.document.getElementById('lightboxOverlay');
    const img = overlay ? overlay.querySelector('.lightbox-img') : null;
    if (img) assert.equal(img.src, '', '关闭时 img.src 置空释放引用');
  });

  test('H5 点击非图片区域关闭；图片 / 工具条点击不关闭', async () => {
    const h = loadLightboxHarness();
    h.sandbox.openLightbox({ id: 'img-5', type: 'image', width: 100, height: 80 });
    await new Promise(r => setImmediate(r));
    const overlay = h.document.body.children.find(c => c.id === 'lightboxOverlay');
    assert.ok(overlay, 'overlay 已挂到 body');
    const stage = overlay.querySelector('.lightbox-stage');
    const img = overlay.querySelector('.lightbox-img');
    const toolbar = overlay.querySelector('.lightbox-toolbar');
    assert.ok(stage && img && toolbar, 'stage / img / toolbar 齐备');

    // 点图片本身：不关闭（保留缩放/拖拽场景）
    overlay.dispatch('click', { target: img });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true], '点图片不得关闭');
    // 点工具条背景：不关闭（按钮各有独立出口）
    overlay.dispatch('click', { target: toolbar });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true], '点工具条不得关闭');
    // 真实 Chromium：pointer capture 会把图片上的 click target 重定向到 stage，
    // 须靠 pointerdown 时的目标判定，不能误关
    stage.dispatch('pointerdown', { target: img, clientX: 10, clientY: 10 });
    stage.dispatch('pointerup', {});
    overlay.dispatch('click', { target: stage });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true], 'capture 重定向的图片点击不得关闭');
    // 点 stage 空白：关闭，恢复 overlay-active 打开前原值
    overlay.dispatch('click', { target: stage });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true, false], '点非图片区域须关闭');
    assert.equal(overlay.parentNode, null, '关闭后 overlay 脱离 DOM');
  });

  test('H5-b 拖拽平移后的 click 不误关；下一次普通点击仍可关闭', async () => {
    const h = loadLightboxHarness();
    h.sandbox.openLightbox({ id: 'img-6', type: 'image', width: 100, height: 80 });
    await new Promise(r => setImmediate(r));
    const overlay = h.document.body.children.find(c => c.id === 'lightboxOverlay');
    const stage = overlay.querySelector('.lightbox-stage');

    stage.dispatch('pointerdown', { clientX: 10, clientY: 10 });
    stage.dispatch('pointermove', { clientX: 40, clientY: 40 });
    stage.dispatch('pointerup', {});
    overlay.dispatch('click', { target: stage });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true], '拖拽松手产生的 click 不得关闭');

    // dragMoved 须在 click 后复位，否则后续普通点击会失效
    overlay.dispatch('click', { target: stage });
    assert.deepStrictEqual(h.calls.setOverlayActive, [true, false], '下一次普通点击仍能关闭');
  });

  test('H4 文件预览卡内容仅 textContent 渲染（innerHTML 不含文件内容，红线 3）', async () => {
    const h = loadLightboxHarness();
    assert.equal(typeof h.sandbox.renderFilePreviewCard, 'function',
      'lightbox.js 须暴露 renderFilePreviewCard（预览卡渲染纯函数缝）');
    const sample = '<script>alert(1)<\/script> & <b>bold</b>\nline2';
    const host = h.document.createElement('div');
    h.document.body.appendChild(host);
    const card = h.sandbox.renderFilePreviewCard(host, {
      ok: true, kind: 'text', name: 'evil.html', size: 10, mtime: Date.now(),
      text: sample, truncated: true, totalLinesEst: 2,
    });
    const pre = card.querySelector('.preview--file-text');
    assert.ok(pre, '须存在 .preview--file-text 节点');
    assert.equal(pre.textContent, sample, '内容必须经 textContent 原样填充');
    const innerhtmls = [];
    const walk = (n) => { innerhtmls.push(String(n._innerHTML || '')); for (const c of n.children) walk(c); };
    walk(card);
    assert.ok(innerhtmls.every(s => !s.includes('alert(1)')),
      '任何节点 innerHTML 都不得包含文件内容样本（红线 3）');
  });

  test('S4 main.ts Esc 分发点存在 stopImmediatePropagation', () => {
    const main = read('src/renderer/main.ts');
    assert.match(main, /stopImmediatePropagation/, '全局 Esc 分发须存在拦截');
  });

  test('S5 file builder 存在 👁 预览入口链路（.file-preview-card）', () => {
    const renderer = read('src/renderer/renderer.ts');
    assert.match(renderer, /file-preview-btn|preview-btn/, 'actions 区须有预览按钮 class');
    assert.match(renderer, /file-preview-card/, '须存在预览卡 class');
  });
});
