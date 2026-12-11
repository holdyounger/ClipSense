'use strict';
/**
 * @file clipboard-monitor.behavior.test.js
 * @brief ClipboardMonitor 行为级直测：格式探测 / 路径解析 / 条目构造 / 回写抑制 / 归档路径 / 迁移
 * @author Montarius
 * @date 2026-12-04
 *
 * 背景（Docs/测试用例矩阵-2026-12-04.md §1 现状取证）：clipboard-monitor.ts 此前只有
 * 「间接/局部」覆盖——copy-count（bump 计数）、history-undo（清空撤销）、
 * max-history-confirm（上限裁剪）、tag-meta-source（语义标签合并）、persist-debounce（防抖）。
 * 零直测的面：_readClipboard 格式探测优先级、_readFileUris/_parseFileUriText 路径变体、
 * _buildItem 四类型构造、copyToClipboard 回写、抑制窗口基线重建、tick 的 LRU 兜底与
 * 启动同步、Win32 剪贴板序号快速路径、loadFromStorage 迁移链、todo/pin 条目操作。
 *
 * 方式：electron 桩（Module._load 钩子，与 persist-debounce.test.js 同款）+ 可编排的
 * 假剪贴板状态 clip；真执行 dist/main/clipboard-monitor.js。全部为特征固化测试
 * （对当前实现全绿）；发现的真实缺陷只在矩阵文档登记，不在此改写期望。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
/** dist/main 目录：默认仓库产物；红检（变异验证）时用 CS_TEST_DIST_MAIN 指向变异副本 */
const DIST_MAIN = process.env.CS_TEST_DIST_MAIN ? path.resolve(process.env.CS_TEST_DIST_MAIN) : path.join(ROOT, 'dist', 'main');
const DIST = path.join(DIST_MAIN, 'clipboard-monitor.js');
if (!fs.existsSync(DIST)) throw new Error('dist/main/clipboard-monitor.js 不存在——先跑 tsc（npm run build:ts）');

// ---------------- 可编排的假剪贴板 + electron 桩 ----------------

/** 假剪贴板状态（每个用例用 resetClip() 复位后再编排） */
const clip = {
  formats: [], text: '', html: '', image: null,
  fileNameW: null, publicFileUrl: null,
  throwIn: new Set(),      // 让指定 clipboard 方法抛错（故障注入）
  reads: {},               // 读方法调用计数（availableFormats/readText/readHTML/readImage/readBuffer）
  writes: [],              // 写方法记录：[方法, 参数...]
};

/**
 * @brief 复位假剪贴板为「空」并清空读写记录
 * @return {void}
 */
function resetClip() {
  clip.formats = []; clip.text = ''; clip.html = ''; clip.image = null;
  clip.fileNameW = null; clip.publicFileUrl = null;
  clip.throwIn = new Set(); clip.reads = {}; clip.writes = [];
}

/**
 * @brief 构造 nativeImage 桩实例（isEmpty / getSize / toPNG / toDataURL / resize）
 * @param {object} [spec] { empty, width, height, png, dataUrl }
 * @return {object} 假 nativeImage
 */
function makeImage(spec = {}) {
  const img = {
    isEmpty: () => !!spec.empty,
    getSize: () => ({ width: spec.width || 0, height: spec.height || 0 }),
    toPNG: () => (spec.png || Buffer.alloc(0)),
    toDataURL: () => spec.dataUrl || '',
    resize: () => ({ toDataURL: () => 'data:image/png;base64,VEhVTUI=' }),
  };
  return img;
}

const electronStub = {
  clipboard: {
    availableFormats: () => { countRead('availableFormats'); maybeThrow('availableFormats'); return clip.formats; },
    readText: () => { countRead('readText'); maybeThrow('readText'); return clip.text; },
    readHTML: () => { countRead('readHTML'); maybeThrow('readHTML'); return clip.html; },
    readImage: () => { countRead('readImage'); maybeThrow('readImage'); return clip.image; },
    readBuffer: (fmt) => {
      countRead('readBuffer');
      maybeThrow('readBuffer');
      if (fmt === 'FileNameW') return clip.fileNameW || Buffer.alloc(0);
      if (fmt === 'public.file-url') return clip.publicFileUrl || Buffer.alloc(0);
      throw new Error('no such format: ' + fmt);
    },
    writeText: (t) => { clip.writes.push(['writeText', t]); },
    writeHTML: (h) => { clip.writes.push(['writeHTML', h]); },
    writeImage: (img) => { clip.writes.push(['writeImage', img]); },
    writeBuffer: (fmt, buf) => { clip.writes.push(['writeBuffer', fmt, Buffer.from(buf)]); },
  },
  nativeImage: {
    createFromDataURL: (dataUrl) => makeImage({
      empty: !/^data:image\/[a-z]+;base64,[A-Za-z0-9+/]+=*$/i.test(String(dataUrl)),
      dataUrl: String(dataUrl),
    }),
  },
};

/** @brief 读方法计数 @param {string} name 方法名 @return {void} */
function countRead(name) { clip.reads[name] = (clip.reads[name] || 0) + 1; }
/** @brief 故障注入：命中 throwIn 的方法抛错 @param {string} name 方法名 @return {void} */
function maybeThrow(name) { if (clip.throwIn.has(name)) throw new Error('injected:' + name); }

// clipboard-monitor 顶部 require('electron')：node:test 无 electron，用 Module._load 注入桩
const origLoad = Module._load;
let currentKoffi = null; // _getClipboardSeq 在 win32 下 require('koffi')（clipboard-monitor.ts:240）
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  if (request === 'koffi') return currentKoffi;
  return origLoad.call(this, request, ...rest);
};
const ClipboardMonitor = require(DIST);

/**
 * @brief 临时覆盖 process.platform 执行 fn（process.platform 不可写，须 defineProperty）
 * @param {string} value 平台标识
 * @param {Function} fn 同步回调
 * @return {*} fn 的返回值
 */
function withPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true, enumerable: desc.enumerable });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

/**
 * @brief 静音 console.log/warn/error 并收集日志
 * @param {Function} fn 同步回调
 * @return {{ value: *, logs: string[] }} fn 返回值 + 捕获的日志行
 */
function silence(fn) {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const cap = (lvl) => (...a) => { logs.push(lvl + ' ' + a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); };
  console.log = cap('log'); console.warn = cap('warn'); console.error = cap('error');
  try { return { value: fn(), logs }; } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
}

/**
 * @brief 构造 monitor + 计数 storage（save 记录每次落盘的全量快照）
 * @param {object} t node:test 用例上下文（注册 after 钩子收尾定时器）
 * @param {object} [opts] ClipboardMonitor 构造参数之外的扩展：{ loadItems, loadThrows, version }
 * @return {{ m: object, saves: Array, storage: object, version: object }}
 */
function mkMonitor(t, opts = {}) {
  const saves = [];
  const version = { value: opts.version === undefined ? 2 : opts.version, sets: 0 };
  const storage = {
    load: () => { if (opts.loadThrows) throw new Error('disk read error'); return opts.loadItems || []; },
    save: (h) => { saves.push(h.map((x) => ({ ...x }))); },
    getTagSchemaVersion: () => version.value,
    setTagSchemaVersion: (v) => { version.sets += 1; version.value = v; },
  };
  const m = new ClipboardMonitor({ intervalMs: 5, maxHistory: opts.maxHistory || 100, storage,
    tagOptions: opts.tagOptions || null });
  m._lastClipSeq = -1;
  if (t && t.after) t.after(() => { m.finalizeClear(); m.stop(); });
  return { m, saves, storage, version };
}

/**
 * @brief 把假剪贴板设为纯文本
 * @param {string} text 文本内容
 * @return {void}
 */
function setText(text) { clip.formats = ['text/plain']; clip.text = text; }

/**
 * @brief 驱动一拍 tick（_lastHash 置空强制走完整比对路径，与既有测试 pushText 同口径）
 * @param {object} m monitor 实例
 * @param {boolean} [allowBump] 是否允许已存在内容置顶
 * @return {object} TickResult
 */
function tick(m, allowBump = true) { m._lastHash = null; return m.tick(allowBump); }

// ==================== _readClipboard：格式探测优先级（clipboard-monitor.ts:250） ====================

describe('ClipboardMonitor._readClipboard 格式探测优先级：图片 > 文件 > 纯文本 > 富文本', () => {
  test('空剪贴板 → { kind: empty }', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
  });

  test('纯文本 → { kind: text, text }', (t) => {
    const { m } = mkMonitor(t); resetClip(); setText('hello world');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'hello world' });
  });

  test('formats 同时含 图片/文件/文本 → 图片优先，带 dataUrl/size/width/height', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['image/png', 'text/uri-list', 'text/plain']; clip.text = 'file:///C:/x.txt';
    clip.image = makeImage({ width: 640, height: 480, png: Buffer.from('PNGDATA'), dataUrl: 'data:image/png;base64,QUE=' });
    assert.deepStrictEqual(m._readClipboard(), { kind: 'image', dataUrl: 'data:image/png;base64,QUE=', size: 7, width: 640, height: 480 });
  });

  test('图片格式在场但图片为空 → 落到纯文本', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['image/png', 'text/plain']; clip.text = 'plain'; clip.image = makeImage({ empty: true });
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'plain' });
  });

  test('文件（uri-list）优先于纯文本：files + uriList（换行连接）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['text/uri-list', 'text/plain'];
    clip.text = 'file:///C:/a.txt\r\nfile:///C:/b.txt';
    const r = m._readClipboard();
    assert.strictEqual(r.kind, 'file');
    assert.deepStrictEqual(r.files.map((f) => f.path), ['C:/a.txt', 'C:/b.txt']);
    assert.strictEqual(r.uriList, 'file:///C:/a.txt\nfile:///C:/b.txt');
  });

  test('有纯文本时不取富文本（text/plain 最干净）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['text/html', 'text/plain']; clip.text = 'plain'; clip.html = '<b>plain</b>';
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'plain' });
  });

  test('仅 HTML（无纯文本）→ rich-text，plainText 为空串', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['text/html']; clip.html = '<b>rich</b>';
    assert.deepStrictEqual(m._readClipboard(), { kind: 'rich-text', html: '<b>rich</b>', plainText: '' });
  });

  test('HTML 全空白 → empty；availableFormats 为空数组但 readText 有值 → text 兜底', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.formats = ['text/html']; clip.html = '   \n  ';
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
    resetClip(); clip.text = 'fallback';
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'fallback' });
  });

  test('availableFormats 抛错 → 降级 readText；readText 也抛错 → empty（不向上抛）', (t) => {
    const { m } = mkMonitor(t); resetClip(); clip.text = 'degraded';
    clip.throwIn.add('availableFormats');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'degraded' });
    clip.throwIn.add('readText');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
  });

  test('纯文本整体是 file:// → 识别为文件（首次启动格式已冲刷的残留）；混有普通文本行 → 仍是文本', (t) => {
    const { m } = mkMonitor(t); resetClip();
    setText('file:///C:/a.txt\nfile:///D:/b.txt');
    const r = m._readClipboard();
    assert.strictEqual(r.kind, 'file');
    assert.deepStrictEqual(r.files.map((f) => f.name), ['a.txt', 'b.txt']);
    setText('看这个 file:///C:/a.txt 路径');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: '看这个 file:///C:/a.txt 路径' });
  });

  test('图片快速指纹：同一 PNG 第二拍复用缓存（零编码）；PNG 变化才重新 toDataURL', (t) => {
    const { m } = mkMonitor(t); resetClip();
    let encodes = 0; let png = Buffer.from('PNG-A');
    clip.formats = ['image/png'];
    clip.image = makeImage({ width: 3, height: 2, png, dataUrl: '' });
    clip.image.toDataURL = () => { encodes += 1; return 'data:image/png;base64,' + png.toString('base64'); };
    clip.image.toPNG = () => png;
    const r1 = m._readClipboard();
    const r2 = m._readClipboard();
    assert.strictEqual(encodes, 1);
    assert.strictEqual(r2, r1, '指纹命中应返回同一缓存对象');
    assert.strictEqual(r1.size, 5);
    png = Buffer.from('PNG-B-LONGER');
    clip.image.toPNG = () => png;
    const r3 = m._readClipboard();
    assert.strictEqual(encodes, 2);
    assert.notStrictEqual(r3, r1);
    assert.strictEqual(r3.size, 12);
  });
});

// ==================== 文件路径变体（_readFileUris :342 / _fileEntryFromPath :398 / _parseFileUriText :412） ====================

describe('ClipboardMonitor 文件路径解析变体', () => {
  test('FileNameW：UTF-16LE、\\0 分隔、结尾双 \\0、首尾空白 → path 保留反斜杠原样，uri 统一正斜杠', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.fileNameW = Buffer.from('C:\\dir\\a b.txt\0D:\\y.txt\0\0', 'utf16le');
    assert.deepStrictEqual(m._readFileUris(), [
      { uri: 'file:///C:/dir/a b.txt', path: 'C:\\dir\\a b.txt', name: 'a b.txt' },
      { uri: 'file:///D:/y.txt', path: 'D:\\y.txt', name: 'y.txt' },
    ]);
  });

  test('UNC 路径：path 原样（供回写）；uri 为 file:/// + //server/…（仅作去重键，非 RFC 8089 规范形式，见矩阵 X-04）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.deepStrictEqual(m._fileEntryFromPath('\\\\server\\share\\a.txt'),
      { uri: 'file://///server/share/a.txt', path: '\\\\server\\share\\a.txt', name: 'a.txt' });
  });

  test('text/uri-list：百分号编码 + CRLF + /C:/ 前导斜杠规范化', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.text = 'file:///C:/Users/me/a%20b.txt\r\nfile:///C:/x.txt\r\n';
    assert.deepStrictEqual(m._readFileUris().map((f) => f.path), ['C:/Users/me/a b.txt', 'C:/x.txt']);
  });

  test('非法百分号编码 → 原样回落不抛错；非 file:// 行被忽略；无有效行 → []', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.text = 'file:///C:/a%ZZ.txt';
    assert.deepStrictEqual(m._readFileUris().map((f) => f.path), ['C:/a%ZZ.txt']);
    clip.text = 'hello\nfile:///C:/x.txt';
    assert.deepStrictEqual(m._readFileUris().map((f) => f.path), ['C:/x.txt']);
    clip.text = 'https://example.com/x';
    assert.deepStrictEqual(m._readFileUris(), []);
    assert.deepStrictEqual(m._parseFileUriText(''), []);
    assert.deepStrictEqual(m._parseFileUriText('  \n  '), []);
  });

  test('读取降级链：FileNameW 抛错 / 空缓冲 → 落到 public.file-url → 落到 uri-list 文本', (t) => {
    const { m } = mkMonitor(t); resetClip();
    clip.throwIn.add('readBuffer'); clip.text = 'file:///C:/x.txt';
    assert.deepStrictEqual(m._readFileUris().map((f) => f.path), ['C:/x.txt']);
    clip.throwIn.clear();
    clip.publicFileUrl = Buffer.from('file:///Users/me/a%20b.txt', 'utf8');
    assert.deepStrictEqual(m._readFileUris().map((f) => f.path), ['/Users/me/a b.txt']);
  });
});

// ==================== _buildItem 四类型条目构造（:580） ====================

describe('ClipboardMonitor._buildItem 条目构造', () => {
  test('text：preview ≤80 字原样；超长截 80 字加省略号；length=字符数；count=1；id 形态', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const short = m._buildItem({ kind: 'text', text: 'a'.repeat(80) });
    assert.strictEqual(short.type, 'text');
    assert.strictEqual(short.preview, 'a'.repeat(80));
    assert.strictEqual(short.length, 80);
    const long = m._buildItem({ kind: 'text', text: 'b'.repeat(81) + 'TAIL' });
    assert.strictEqual(long.preview, 'b'.repeat(80) + '…');
    assert.strictEqual(long.length, 85, 'length 记录完整长度，不随 preview 截断');
    assert.strictEqual(long.count, 1);
    assert.match(long.id, /^\d{13}-[a-z0-9]{1,8}$/);
    assert.strictEqual(short.text, 'a'.repeat(80));
  });

  test('纯空白文本 preview = [空白字符 × N]（空格/换行是有效内容，不能显示成空白）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(m._buildItem({ kind: 'text', text: ' \n\t ' }).preview, '[空白字符 × 4]');
    assert.strictEqual(m._buildItem({ kind: 'text', text: ' \n\t ' }).length, 4);
  });

  test('links 入库时算一次；标签总开关关闭 → tags 显式 null、无 tagMeta；换行不做扁平化', (t) => {
    resetClip();
    const off = new ClipboardMonitor({ tagOptions: { enabled: false, tags: {} } });
    const it = off._buildItem({ kind: 'text', text: 'https://example.com\n第二行' });
    assert.deepStrictEqual(it.links, ['https://example.com']);
    assert.ok(Object.prototype.hasOwnProperty.call(it, 'tags'), 'tags 字段必须存在（幂等迁移标记）');
    assert.strictEqual(it.tags, null);
    assert.strictEqual(it.tagMeta, undefined);
    assert.strictEqual(it.preview, 'https://example.com\n第二行');
    const on = new ClipboardMonitor({});
    const it2 = on._buildItem({ kind: 'text', text: '普通文本' });
    // 当前实现（X-04，矩阵文档）：无链接的新条目不带 links 字段（undefined），而非迁移链路的
    // 「显式 null = 已识别」口径 → 下次启动 _migrateLinks 会对其补算一次并回写
    assert.strictEqual(Object.prototype.hasOwnProperty.call(it2, 'links'), false, '无链接时 links 字段省略（非显式 null）');
    assert.strictEqual(it2.tags, null, '无命中 → 显式 null');
    assert.strictEqual(it2.tagMeta, undefined);
    // 后果取证：这样的条目落盘重启后，links 迁移会多做一次并触发回写
    const reboot = new ClipboardMonitor({});
    reboot.history = [JSON.parse(JSON.stringify(it2))];
    const saved = [];
    reboot.storage = { save: (h) => saved.push(h) };
    assert.strictEqual(reboot._migrateLinks(), 1, '新条目重启后被当作「未迁移」补算');
    assert.strictEqual(saved.length, 1, '并因此多一次全量回写');
    assert.strictEqual(reboot.history[0].links, null);
    assert.strictEqual(reboot._migrateLinks(), 0, '补算后幂等');
  });

  test('image：thumbnail 经 resize({height:96})，mime 取自 dataUrl，preview = [图片 W×H]', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const it = m._buildItem({ kind: 'image', dataUrl: 'data:image/jpeg;base64,/9j/QUJD', size: 1234, width: 800, height: 600 });
    assert.strictEqual(it.type, 'image');
    assert.strictEqual(it.thumbnail, 'data:image/png;base64,VEhVTUI=');
    assert.strictEqual(it.mimeType, 'image/jpeg');
    assert.strictEqual(it.preview, '[图片 800×600]');
    assert.strictEqual(it.size, 1234);
    // nativeImage 不可用/抛错 → thumbnail 回落全尺寸 dataUrl（降级不丢图）
    const real = electronStub.nativeImage.createFromDataURL;
    electronStub.nativeImage.createFromDataURL = () => { throw new Error('native down'); };
    try {
      const it2 = m._buildItem({ kind: 'image', dataUrl: 'data:image/png;base64,QUJD', size: 1, width: 1, height: 1 });
      assert.strictEqual(it2.thumbnail, 'data:image/png;base64,QUJD');
    } finally { electronStub.nativeImage.createFromDataURL = real; }
  });

  test('file：单文件 / 多文件 preview、name 逗号连接、path=首个文件', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const one = m._buildItem({ kind: 'file', files: [{ uri: 'file:///C:/a.txt', path: 'C:/a.txt', name: 'a.txt' }], uriList: 'file:///C:/a.txt' });
    assert.strictEqual(one.preview, '📄 a.txt');
    assert.strictEqual(one.name, 'a.txt');
    assert.strictEqual(one.path, 'C:/a.txt');
    const two = m._buildItem({ kind: 'file', files: [
      { uri: 'file:///C:/a.txt', path: 'C:/a.txt', name: 'a.txt' },
      { uri: 'file:///C:/b.txt', path: 'C:/b.txt', name: 'b.txt' },
    ], uriList: 'file:///C:/a.txt\nfile:///C:/b.txt' });
    assert.strictEqual(two.preview, '📄 a.txt 等 2 个文件');
    assert.strictEqual(two.name, 'a.txt, b.txt');
  });

  test('rich-text：text=plainText、length、preview；未知 kind → null；_mimeFromDataUrl 三态', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const it = m._buildItem({ kind: 'rich-text', html: '<i>x</i>', plainText: 'x' });
    assert.strictEqual(it.type, 'rich-text');
    assert.strictEqual(it.text, 'x');
    assert.strictEqual(it.length, 1);
    assert.strictEqual(m._buildItem({ kind: 'empty' }), null);
    assert.strictEqual(m._mimeFromDataUrl(''), 'image/png');
    assert.strictEqual(m._mimeFromDataUrl('data:image/webp;base64,AAAA'), 'image/webp');
    assert.strictEqual(m._mimeFromDataUrl('not-a-data-url'), 'image/png');
  });
});

// ==================== copyToClipboard 回写（:677）与回写抑制 ====================

describe('ClipboardMonitor.copyToClipboard 回写（点击条目）', () => {
  test('text → writeText(原文)；未知类型按 text 兜底', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(m.copyToClipboard({ type: 'text', text: 'hello' }), true);
    assert.strictEqual(m.copyToClipboard({ type: 'strange', text: 'fallback' }), true);
    assert.strictEqual(m.copyToClipboard({}), true, '无 text 也写空串（不抛）');
    assert.deepStrictEqual(clip.writes, [['writeText', 'hello'], ['writeText', 'fallback'], ['writeText', '']]);
  });

  test('rich-text：有 html → writeHTML；无 html → 降级写纯文本（plainText 优先于 text）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(m.copyToClipboard({ type: 'rich-text', html: '<b>a</b>', plainText: 'a' }), true);
    assert.strictEqual(m.copyToClipboard({ type: 'rich-text', plainText: 'p', text: 't' }), true);
    assert.strictEqual(m.copyToClipboard({ type: 'rich-text' }), true);
    assert.deepStrictEqual(clip.writes, [['writeHTML', '<b>a</b>'], ['writeText', 'p'], ['writeText', '']]);
  });

  test('image：有效 dataUrl → writeImage；无效/空 dataUrl → false 且不写', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(m.copyToClipboard({ type: 'image', dataUrl: 'data:image/png;base64,QUJD' }), true);
    assert.strictEqual(m.copyToClipboard({ type: 'image', dataUrl: 'data:image/png;base64,' }), false, '空图体');
    assert.strictEqual(m.copyToClipboard({ type: 'image', dataUrl: 'garbage' }), false);
    assert.strictEqual(m.copyToClipboard({ type: 'image' }), false);
    assert.strictEqual(clip.writes.length, 1);
    assert.strictEqual(clip.writes[0][0], 'writeImage');
  });

  test('file（Windows）：FileNameW = 路径 \\0 连接 + 双 \\0 结尾的 UTF-16LE；files 空回落 item.path；无路径 → false', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const files = [{ path: 'C:\\a b\\x.txt' }, { path: 'D:\\y.txt' }];
    assert.strictEqual(m.copyToClipboard({ type: 'file', files, uriList: 'x' }), true);
    assert.deepStrictEqual(clip.writes[0].slice(0, 2), ['writeBuffer', 'FileNameW']);
    assert.strictEqual(clip.writes[0][2].toString('utf16le'), 'C:\\a b\\x.txt\0D:\\y.txt\0\0');
    assert.strictEqual(clip.writes[0][2].length, 2 * 'C:\\a b\\x.txt\0D:\\y.txt\0\0'.length, 'UTF-16LE 每字符 2 字节');
    m.copyToClipboard({ type: 'file', files: [], path: 'E:\\only.txt' });
    assert.strictEqual(clip.writes[1][2].toString('utf16le'), 'E:\\only.txt\0\0');
    assert.strictEqual(m.copyToClipboard({ type: 'file', files: [{ name: 'no-path' }] }), false);
    assert.strictEqual(clip.writes.length, 2, '无路径不得写空 FileNameW');
  });

  test('file（macOS）：单文件写 public.file-url；多文件写 NSFilenamesPboardType plist（XML 转义）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    withPlatform('darwin', () => m.copyToClipboard({ type: 'file', files: [{ path: '/Users/me/a b.txt' }] }));
    assert.deepStrictEqual(clip.writes[0].slice(0, 2), ['writeBuffer', 'public.file-url']);
    assert.strictEqual(clip.writes[0][2].toString('utf8'), 'file:///Users/me/a%20b.txt');
    withPlatform('darwin', () => m.copyToClipboard({ type: 'file', files: [{ path: '/a&b<c>.txt' }, { path: '/d.txt' }] }));
    assert.deepStrictEqual(clip.writes[1].slice(0, 2), ['writeBuffer', 'NSFilenamesPboardType']);
    const plist = clip.writes[1][2].toString('utf8');
    assert.ok(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), plist.slice(0, 60));
    assert.ok(plist.includes('<string>/a&amp;b&lt;c&gt;.txt</string><string>/d.txt</string>'), '路径须做 XML 转义');
    assert.ok(plist.endsWith('</array></plist>'));
  });

  test('写入抛错 → 返回 false 不向上抛', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const orig = electronStub.clipboard.writeText;
    electronStub.clipboard.writeText = () => { throw new Error('clipboard busy'); };
    try {
      assert.strictEqual(m.copyToClipboard({ type: 'text', text: 'x' }), false);
    } finally { electronStub.clipboard.writeText = orig; }
  });

  test('回写抑制：回写后 1500ms 内 tick 不归档自写内容；抑制到期后的第一拍只重建基线；之后新内容正常入库', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const item = { id: 'i1', type: 'text', text: 'SELF-WRITTEN' };
    m.history = [item];
    m.copyToClipboard(item);
    assert.ok(m._suppressUntil - Date.now() > 1000 && m._suppressUntil - Date.now() <= 1500, '抑制窗口 1500ms');
    setText('SELF-WRITTEN'); // 桩剪贴板真实反映 writeText
    assert.strictEqual(tick(m).changed, false);
    assert.strictEqual(m.history.length, 1);
    m._suppressUntil = Date.now() - 1; // 模拟抑制到期（不实等 1.5s）
    assert.strictEqual(tick(m).changed, false, '到期第一拍只重建基线，不归档回写残留');
    assert.strictEqual(m._suppressUntil, 0);
    assert.strictEqual(m._lastHash, m._hash('SELF-WRITTEN'), '基线 = 当前剪贴板内容');
    setText('USER-COPY-AFTER');
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history[0].text, 'USER-COPY-AFTER');
  });

  test('rebaseAfterPaste：粘贴后开启抑制；窗口内重复调用不延长', (t) => {
    const { m } = mkMonitor(t); resetClip();
    m.rebaseAfterPaste();
    const first = m._suppressUntil;
    assert.ok(first > Date.now());
    m.rebaseAfterPaste();
    assert.strictEqual(m._suppressUntil, first, '已在抑制窗口内，无需重复');
  });
});

// ==================== tick 归档路径（:453） ====================

describe('ClipboardMonitor.tick 归档路径：去重 / 启动同步 / LRU 兜底 / 裁剪', () => {
  test('同一内容重复复制 → bump 置顶（不新增）；富文本按 html 去重', (t) => {
    const { m } = mkMonitor(t); resetClip();
    setText('A'); assert.strictEqual(tick(m).changed, true);
    setText('B'); assert.strictEqual(tick(m).changed, true);
    setText('A'); const r = tick(m);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.item.text, 'A');
    assert.strictEqual(r.item.count, 2);
    assert.deepStrictEqual(m.history.map((x) => x.text), ['A', 'B']);
    resetClip();
    clip.formats = ['text/html']; clip.html = '<b>x</b>';
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.tick().changed, false, '同 HTML（_lastHash 未变）不重复归档');
  });

  test('LRU 兜底：hash 在去重集合但 history 已无该条目 → 重新按新内容归档（本会话内容可再现）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    m._seenHashes.add(m._hash('ghost'));
    setText('ghost');
    const r = silence(() => tick(m));
    assert.strictEqual(r.value.changed, true);
    assert.strictEqual(m.history.length, 1);
    assert.strictEqual(m.history[0].count, 1, '按新内容入库，count 从 1 起');
    assert.ok(r.logs.some((l) => l.includes('bump 定位失败')), '须留 warn 便于归因');
  });

  test('启动同步 tick(false)：已有内容不置顶、不计数，保持恢复顺序；新内容才入库', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const a = m._buildItem({ kind: 'text', text: 'dup' });
    m.history = [a]; m._seenHashes.add(m._hash('dup'));
    setText('dup');
    assert.strictEqual(tick(m, false).changed, false);
    assert.strictEqual(m.history[0], a);
    assert.strictEqual(a.count, 1);
    setText('fresh-at-boot');
    assert.strictEqual(tick(m, false).changed, true);
    assert.deepStrictEqual(m.history.map((x) => x.text), ['fresh-at-boot', 'dup']);
  });

  test('maxHistory 裁剪：超限淘汰最旧；置顶条目豁免（淘汰次旧的普通条目）', (t) => {
    const { m } = mkMonitor(t, { maxHistory: 3 }); resetClip();
    for (const s of ['t0', 't1', 't2', 't3']) { setText(s); tick(m); }
    assert.deepStrictEqual(m.history.map((x) => x.text), ['t3', 't2', 't1'], '最旧的 t0 被淘汰');
    const { m: m2 } = mkMonitor(t, { maxHistory: 3 }); resetClip();
    for (const s of ['t0']) { setText(s); tick(m2); }
    assert.strictEqual(m2.togglePin(m2.history[0].id).ok, true);
    for (const s of ['t1', 't2', 't3']) { setText(s); tick(m2); }
    const texts = m2.history.map((x) => x.text);
    assert.ok(texts.includes('t0'), '置顶条目不得被裁');
    assert.deepStrictEqual(texts.slice().sort(), ['t0', 't2', 't3'], '裁掉最旧的普通条目 t1');
  });

  test('空集合/单元素：空剪贴板不归档；首条入库后 onChange 语义由 start/syncNow 驱动', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(tick(m).changed, false);
    assert.deepStrictEqual(m.history, []);
    setText('only');
    assert.strictEqual(m.syncNow().changed, true);
    assert.strictEqual(m.history.length, 1);
  });
});

// ==================== Win32 剪贴板序号快速路径（_getClipboardSeq :235） ====================

describe('ClipboardMonitor Win32 剪贴板序号快速路径', () => {
  /**
   * @brief 构造带 koffi 桩的 monitor，并在 win32 平台下完成序号函数绑定
   * @param {object} t 用例上下文
   * @param {object} [opts] { loadThrows }
   * @return {{ m: object, seq: object }}
   */
  const seqMonitor = (t, opts = {}) => {
    const r = mkMonitor(t);
    const seq = { value: 1 };
    currentKoffi = {
      load(name) {
        if (opts.loadThrows) throw new Error('koffi.node missing');
        assert.strictEqual(name, 'user32.dll');
        return { func: (sig) => (/GetClipboardSequenceNumber\(/.test(sig) ? () => seq.value : (() => 0)) };
      },
    };
    withPlatform('win32', () => r.m._getClipboardSeq());
    return { ...r, seq };
  };

  test('非 win32 → null（退回全读路径），不触发 koffi', (t) => {
    const { m } = mkMonitor(t); resetClip();
    currentKoffi = { load: () => { throw new Error('must not load'); } };
    assert.strictEqual(m._getClipboardSeq(), null);
    assert.strictEqual(m._getClipboardSeq(), null, '初始化只做一次，结果缓存');
  });

  test('序号未变 → 早退不读剪贴板内容；序号变化 → 正常读内容归档', (t) => {
    const { m, seq } = seqMonitor(t); resetClip(); setText('first');
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(seq.value, 1);
    clip.reads = {};
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
    assert.deepStrictEqual(clip.reads, {}, '序号未变 = 内容必未变：零 clipboard 读调用');
    seq.value = 2; setText('second');
    assert.strictEqual(tick(m).changed, true);
    assert.deepStrictEqual(m.history.map((x) => x.text), ['second', 'first']);
  });

  test('抑制到期后的第一拍不走快速路径：即使序号未变也必须读一次重建基线（否则回写去重失效）', (t) => {
    const { m } = seqMonitor(t); resetClip(); setText('BASE');
    assert.strictEqual(tick(m).changed, true);
    m._suppressUntil = Date.now() - 1; // 抑制已到期（非 0），序号保持不变
    clip.reads = {};
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
    assert.ok((clip.reads.readText || 0) >= 1, '到期第一拍须真实读剪贴板重建基线');
    assert.strictEqual(m._suppressUntil, 0);
  });

  test('抑制窗口内不启用快速路径、不推进已见序号', (t) => {
    const { m, seq } = seqMonitor(t); resetClip(); setText('BASE');
    tick(m);
    m._suppressUntil = Date.now() + 1500;
    seq.value = 7;
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
    assert.strictEqual(m._lastClipSeq, 1, '抑制期间不推进 _lastClipSeq（否则到期帧被误判「序号未变」）');
  });

  test('koffi 加载失败 → null，退回全读路径照常归档', (t) => {
    const { m } = seqMonitor(t, { loadThrows: true }); resetClip(); setText('no-seq');
    assert.strictEqual(m._getClipboardSeq(), null);
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history[0].text, 'no-seq');
  });
});

// ==================== loadFromStorage 与迁移链（:1134 / :1174 / :1205 / :1244） ====================

describe('ClipboardMonitor.loadFromStorage 与历史迁移', () => {
  /** 迁移前的 v1 存量数据：无 links / 无 tags / 无 tagSchemaVersion */
  const legacy = () => [
    { id: 'a', type: 'text', text: 'https://example.com', timestamp: 3 },
    { id: 'b', type: 'text', text: '普通文本，什么都不是', timestamp: 2 },
    { id: 'c', type: 'image', dataUrl: 'data:image/png;base64,QUJD', timestamp: 1 },
  ];

  test('首启迁移：links/tags 补算 → v2 全量重算 → 写版本 2；去重集合按内容重建', (t) => {
    const items = legacy();
    const { m, saves, version } = mkMonitor(t, { loadItems: items, version: 1 });
    const r = silence(() => m.loadFromStorage());
    assert.strictEqual(r.value, 3);
    assert.deepStrictEqual(items[0].links, ['https://example.com']);
    assert.strictEqual(items[1].links, null, '无链接 → 显式 null');
    assert.deepStrictEqual(items[0].tags, ['link']);
    assert.strictEqual(items[1].tags, null);
    assert.strictEqual(saves.length, 3, 'links 迁移 / tags 迁移 / v2 迁移各一次性回写（严禁逐条 save）');
    assert.deepStrictEqual(saves[0].map((x) => x.id), ['a', 'b', 'c'], '回写全量快照');
    assert.strictEqual(version.sets, 1);
    assert.strictEqual(version.value, 2);
    assert.strictEqual(m._seenHashes.size, 3, 'text 与 image 条目均可哈希，全部进入去重集合');
    assert.ok(m._seenHashes.has(m._hash('https://example.com')));
    assert.strictEqual(m._lastHash, null, '首次轮询比对基准保持 null：启动立即 tick 能同步系统剪贴板新内容');
    assert.ok(r.logs.some((l) => l.includes('从存储恢复了 3 条历史')));
  });

  test('二次启动零迁移：版本=2 且 links/tags 齐全 → 不重算、不回写', (t) => {
    const items = legacy();
    const { m, saves, version } = mkMonitor(t, { loadItems: items, version: 1 });
    silence(() => m.loadFromStorage());
    const items2 = saves[2].map((x) => ({ ...x }));
    const second = mkMonitor(t, { loadItems: items2, version: version.value });
    assert.strictEqual(silence(() => second.m.loadFromStorage()).value, 3);
    assert.strictEqual(second.saves.length, 0, '验收 5：二次启动不重算不回写');
    assert.strictEqual(second.version.sets, 0);
  });

  test('恢复后再次复制已有内容 → bump 而非新增；损坏/非数组/读取抛错 → 空历史不抛', (t) => {
    const items = legacy();
    const { m } = mkMonitor(t, { loadItems: items, version: 2 }); // 直接给已迁移形态
    items[0].links = ['https://example.com']; items[0].tags = ['link']; items[1].links = null; items[1].tags = null;
    silence(() => m.loadFromStorage());
    resetClip(); setText('https://example.com');
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history.length, 3, 'bump 复用原条目');
    assert.strictEqual(m.history[0].id, 'a');
    assert.strictEqual(m.history[0].count, 2);
    const bad = mkMonitor(t, { loadItems: { not: 'array' } });
    assert.strictEqual(silence(() => bad.m.loadFromStorage()).value, 0);
    assert.deepStrictEqual(bad.m.history, []);
    const broken = mkMonitor(t, { loadThrows: true });
    assert.strictEqual(silence(() => broken.m.loadFromStorage()).value, 0);
    const none = new ClipboardMonitor({});
    assert.strictEqual(none.loadFromStorage(), 0);
  });

  test('启动同步新内容置顶、已同步内容原位（syncNow 语义）', (t) => {
    const items = legacy();
    const { m } = mkMonitor(t, { loadItems: items, version: 2 });
    silence(() => m.loadFromStorage());
    resetClip(); setText('https://example.com');
    assert.strictEqual(m.syncNow().changed, false, '系统剪贴板里是已同步内容 → 不动');
    assert.deepStrictEqual(m.history.map((x) => x.id), ['a', 'b', 'c']);
    setText('clipboard-at-boot');
    assert.strictEqual(m.syncNow().changed, true);
    assert.strictEqual(m.history.length, 4);
    assert.strictEqual(m.history[0].text, 'clipboard-at-boot');
  });
});

// ==================== 条目操作与生命周期 ====================

describe('ClipboardMonitor 条目操作与生命周期', () => {
  test('togglePin：成功落盘 / 第 11 个拒绝 pin-limit / 未知 id not-found', (t) => {
    const { m, saves } = mkMonitor(t); resetClip();
    for (let i = 0; i < 11; i += 1) { setText('item-' + i); tick(m); }
    m.flushSync();
    const base = saves.length;
    assert.deepStrictEqual(m.togglePin('nope'), { ok: false, error: 'not-found', count: 0 });
    for (let i = 0; i < 10; i += 1) assert.strictEqual(m.togglePin(m.history[i].id).ok, true);
    const r = m.togglePin(m.history[10].id);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'pin-limit');
    assert.strictEqual(r.count, 10);
    m.flushSync();
    assert.strictEqual(saves.length, base + 1, '10 次成功操作经 500ms 防抖合并为一次落盘，快照含置顶标记');
    assert.strictEqual(saves[saves.length - 1].filter((x) => x.pinned).length, 10);
    const un = m.togglePin(m.history[0].id);
    assert.strictEqual(un.ok, true);
    assert.strictEqual(un.pinned, false);
  });

  test('todo 三件套：写入 / 撤销 / 完成态翻转，非法输入与未知 id 的结构化错误', (t) => {
    const { m } = mkMonitor(t); resetClip(); setText('明天下午3点交报告'); tick(m);
    const id = m.history[0].id;
    assert.deepStrictEqual(m.setItemTodo(id, { title: '交报告' }), { ok: true });
    assert.strictEqual(m.history[0].todo.title, '交报告');
    assert.strictEqual(m.toggleTodoComplete(id).completed, true);
    assert.strictEqual(m.toggleTodoComplete(id).completed, false);
    assert.strictEqual(m.removeItemTodo(id).ok, true);
    assert.strictEqual(m.history[0].todo, undefined);
    assert.deepStrictEqual(m.setItemTodo(id, { due: 'x' }), { ok: false, error: '待办数据非法' });
    assert.deepStrictEqual(m.setItemTodo(id, null), { ok: false, error: '待办数据非法' });
    assert.deepStrictEqual(m.setItemTodo('ghost', { title: 't' }), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(m.removeItemTodo('ghost'), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(m.toggleTodoComplete('ghost'), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(m.toggleTodoComplete(id), { ok: false, error: '该条目不是待办' });
  });

  test('remove：删除目标并落盘；未知 id 不改变历史', (t) => {
    const { m, saves } = mkMonitor(t); resetClip();
    for (const s of ['x', 'y']) { setText(s); tick(m); }
    m.flushSync();
    const base = saves.length;
    const target = m.history.find((x) => x.text === 'x').id;
    m.remove(target);
    assert.deepStrictEqual(m.history.map((x) => x.text), ['y']);
    m.remove('no-such-id');
    assert.deepStrictEqual(m.history.map((x) => x.text), ['y'], '未知 id 不改变历史');
    m.flushSync();
    assert.strictEqual(saves.length, base + 1);
    assert.deepStrictEqual(saves[saves.length - 1].map((x) => x.text), ['y']);
  });

  test('start/stop：变化时 onChange(item, history)；stop 后不再触发且 stop 即 flush', async (t) => {
    const { m, saves } = mkMonitor(t); resetClip();
    const seen = [];
    m.setOnChange((item, history) => seen.push([item && item.text, history.length]));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    setText('live-1');
    m.start(); m.start(); // 幂等：重复 start 不双开
    await sleep(40);
    assert.deepStrictEqual(seen.map((s) => s[0]), ['live-1'], '同一内容只通知一次（intervalId 守卫）');
    m.stop();
    const savesAtStop = saves.length;
    assert.ok(savesAtStop >= 1, 'stop 即 flush：防抖窗口未到期也要同步落盘');
    setText('live-2');
    await sleep(30);
    assert.strictEqual(seen.length, 1, 'stop 后不再轮询归档');
    m.stop(); // 幂等
  });

  test('syncNow 触发 onChange', (t) => {
    const { m } = mkMonitor(t); resetClip();
    const seen = [];
    m.setOnChange((item) => seen.push(item && item.text));
    setText('now');
    assert.strictEqual(m.syncNow().changed, true);
    assert.deepStrictEqual(seen, ['now']);
  });

  test('undoClear 合并超上限 → 裁剪且保留置顶', (t) => {
    const { m } = mkMonitor(t, { maxHistory: 2 }); resetClip();
    setText('a'); tick(m);
    assert.strictEqual(m.togglePin(m.history[0].id).ok, true);
    setText('b'); tick(m);
    m.clear();
    setText('c'); tick(m);
    assert.strictEqual(m.undoClear(), true);
    assert.deepStrictEqual(m.history.map((x) => x.text), ['c', 'a'], '合并 [c,b,a] 超上限 2 → 裁掉普通条目 b，置顶 a 保留');
  });

  test('setCustomRules([]) → null；非数组 → null；setTagOptions 原样保存', (t) => {
    const { m } = mkMonitor(t); resetClip();
    m.setCustomRules([]);
    assert.strictEqual(m._customRules, null);
    m.setCustomRules('nope');
    assert.strictEqual(m._customRules, null);
    m.setCustomRules([{ id: 'x', pattern: 'TKT', enabled: true }]);
    assert.strictEqual(m._customRules.length, 1);
    const opts = { enabled: true, tags: { link: false } };
    m.setTagOptions(opts);
    assert.strictEqual(m._tagOptions, opts);
  });

  test('_hashSourceOfItem 四类型 + _hash（md5 十六进制）', (t) => {
    const { m } = mkMonitor(t); resetClip();
    assert.strictEqual(m._hash('abc'), '900150983cd24fb0d6963f7d28e17f72');
    assert.strictEqual(m._hash(Buffer.from('abc')), m._hash('abc'));
    assert.strictEqual(m._hashSourceOfItem({ type: 'image', dataUrl: 'D' }), 'D');
    assert.strictEqual(m._hashSourceOfItem({ type: 'file', uriList: 'U' }), 'U');
    assert.strictEqual(m._hashSourceOfItem({ type: 'rich-text', html: 'H', plainText: 'P' }), 'H');
    assert.strictEqual(m._hashSourceOfItem({ type: 'rich-text', plainText: 'P' }), 'P');
    assert.strictEqual(m._hashSourceOfItem({ type: 'text', text: 'T' }), 'T');
    assert.strictEqual(m._hashSourceOfItem({ type: 'text' }), undefined);
  });
});
