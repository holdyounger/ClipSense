'use strict';
/**
 * @file empty-item-guard.contract.test.js
 * @brief 空条目守卫（2026-12-04）：入库口「无可见内容不入库」+「仅 HTML」剪贴板的可见文案提取
 * @author Montarius
 * @date 2026-12-04
 *
 * 缺陷（小M 2026-12-04）：浏览器下载相关操作后，列表出现一条空条目。
 * 取证（src/main/clipboard-monitor.ts，修复前行号）：
 *   A. _readClipboard 第 4 步（:410-416）：剪贴板「只有 HTML、没有纯文本」→
 *      { kind:'rich-text', html, plainText:'' } → _buildItem rich-text 分支（:648-660）以空
 *      plainText 入库 → 渲染层 renderer.ts rich-text builder 的 formatPreview('') 画出零高度
 *      正文 → 卡片只剩「时间 · 富文本」meta 行，即空条目。
 *   B. _readClipboard 第 3 步（:397）：`if (text)` 只判真值——纯零宽字符（U+200B 等）文本入库后
 *      渲染成一行空白（渲染层空白可见设计只覆盖 /^\s+$/，零宽字符不在 \s 内）。
 *   C. tick() 是历史条目的唯一生产者（index.ts 没有其他 history 写入口），入口过滤即全覆盖。
 *
 * 口径：空串 / 纯不可见字符 / 空白与不可见字符的混合 / 无可见内容的 HTML 壳 → 不入库；纯空白
 * （空格/换行/Tab）沿用既有设计（有效内容，[空白字符 × N] 可见展示，见
 * clipboard-monitor.behavior.test.js）不误伤——它本来就渲染成可见占位，不是空条目。
 *
 * 方式：TS 源码即时转译（typescript.transpileModule，与 todo-due-date 契约测试同构）+ electron 桩，
 * 不依赖 dist 新鲜度。红检（修复前 ①② 应红；副本放修复前源码）：
 *   CS_MONITOR_TS=/tmp/cs-empty-item-redcheck/clipboard-monitor.ts \
 *     node --test tests/empty-item-guard.contract.test.js
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
/** 被测源：默认仓库 src/main/clipboard-monitor.ts；红检用 CS_MONITOR_TS 指向修复前副本 */
const MONITOR_TS = process.env.CS_MONITOR_TS || 'src/main/clipboard-monitor.ts';
/** 源码树根（相对依赖一律按它解析——红检副本放在 /tmp 也能找到 ./pin-utils） */
const SRC_MAIN = path.join(ROOT, 'src', 'main');
const COMPILER = { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true };

// ---------------- 可编排的假剪贴板 + electron 桩（与 clipboard-monitor.behavior.test.js 同款） ----------------

const clip = {
  formats: [], text: '', html: '', image: null,
  bufs: {},        // readBuffer(fmt) 返回的原始缓冲（FileNameW / public.file-url）
  throwIn: new Set(),
  writes: [],
};

/**
 * @brief 复位假剪贴板为「空」
 * @return {void}
 */
function resetClip() {
  clip.formats = []; clip.text = ''; clip.html = ''; clip.image = null;
  clip.bufs = {}; clip.throwIn = new Set(); clip.writes = [];
}

/**
 * @brief 构造 nativeImage 桩（非空图，固定尺寸）
 * @param {number} [w] 宽
 * @param {number} [h] 高
 * @return {object} 假 nativeImage
 */
function makeImage(w = 640, h = 480) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    toPNG: () => Buffer.from('PNG'),
    toDataURL: () => 'data:image/png;base64,UE5H',
    resize: () => ({ toDataURL: () => 'data:image/png;base64,VEhVTUI=' }),
  };
}

const electronStub = {
  clipboard: {
    availableFormats: () => { maybeThrow('availableFormats'); return clip.formats; },
    readText: () => { maybeThrow('readText'); return clip.text; },
    readHTML: () => { maybeThrow('readHTML'); return clip.html; },
    readImage: () => clip.image,
    readBuffer: (fmt) => { maybeThrow('readBuffer'); return clip.bufs[fmt] || Buffer.alloc(0); },
    writeText: (t) => { clip.writes.push(['writeText', t]); },
    writeHTML: (h) => { clip.writes.push(['writeHTML', h]); },
    writeImage: (img) => { clip.writes.push(['writeImage', img]); },
    writeBuffer: (fmt, buf) => { clip.writes.push(['writeBuffer', fmt, Buffer.from(buf)]); },
  },
  nativeImage: { createFromDataURL: () => makeImage() },
};

/** @brief 故障注入：命中 throwIn 的方法抛错 @param {string} name 方法名 @return {void} */
function maybeThrow(name) { if (clip.throwIn.has(name)) throw new Error('injected:' + name); }

// ---------------- TS 源码即时装载（转译 + 自定义 require，不经 dist） ----------------

const tsCache = new Map();

/**
 * @brief 按源码树解析一个 require 请求（electron → 桩；相对路径 → 转译 .ts；其余交给真 require）
 * @param {string} request 模块请求
 * @param {string} fromDir 请求所在模块的源码目录（源码树内）
 * @return {*} 模块导出
 */
function resolveRequest(request, fromDir) {
  if (request === 'electron') return electronStub;
  if (request === 'koffi') return null; // 本文件全程非 win32 路径（_getClipboardSeq → null）
  if (request.startsWith('.')) {
    const base = path.resolve(fromDir, request);
    const file = [base + '.ts', base + '.js', path.join(base, 'index.ts')].find((p) => fs.existsSync(p));
    if (!file) throw new Error('源码依赖不存在: ' + request + '（from ' + fromDir + '）');
    return loadTsModule(file);
  }
  return require(request);
}

/**
 * @brief 转译并求值一个 TS 模块（缓存；相对依赖继续走 resolveRequest）
 * @param {string} file TS 文件绝对路径
 * @return {*} module.exports
 */
function loadTsModule(file) {
  if (tsCache.has(file)) return tsCache.get(file).exports;
  const m = { exports: {} };
  tsCache.set(file, m);
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: COMPILER }).outputText;
  const req = (request) => resolveRequest(request, path.dirname(file));
  new Function('exports', 'require', 'module', '__filename', '__dirname', out)(
    m.exports, req, m, file, path.dirname(file));
  return m.exports;
}

/**
 * @brief 装载被测 ClipboardMonitor：代码取 MONITOR_TS，依赖按 src/main 解析
 * @return {Function} ClipboardMonitor 类
 */
function loadMonitorClass() {
  const entry = path.isAbsolute(MONITOR_TS) ? MONITOR_TS : path.resolve(ROOT, MONITOR_TS);
  const virtualFile = path.join(SRC_MAIN, 'clipboard-monitor.ts');
  const m = { exports: {} };
  const out = ts.transpileModule(fs.readFileSync(entry, 'utf8'), { compilerOptions: COMPILER }).outputText;
  const req = (request) => resolveRequest(request, path.dirname(virtualFile));
  new Function('exports', 'require', 'module', '__filename', '__dirname', out)(
    m.exports, req, m, virtualFile, path.dirname(virtualFile));
  return m.exports;
}

const ClipboardMonitor = loadMonitorClass();

// ---------------- 用例工具 ----------------

/**
 * @brief 构造 monitor（storage 直记 save；_persist 置空避免遗留防抖定时器）
 * @param {object} [opts] { loadItems }
 * @return {{ m: object, saves: Array }}
 */
function mkMonitor(opts = {}) {
  const saves = [];
  const storage = {
    load: () => opts.loadItems || [],
    save: (h) => saves.push(h.map((x) => ({ ...x }))),
    getTagSchemaVersion: () => 2,
    setTagSchemaVersion: () => {},
  };
  const m = new ClipboardMonitor({ storage, tagOptions: null });
  m._persist = () => {};
  return { m, saves };
}

/** @brief 把假剪贴板设为纯文本 @param {string} text 文本内容 @return {void} */
function setText(text) { clip.formats = ['text/plain']; clip.text = text; }
/** @brief 把假剪贴板设为仅 HTML（无纯文本）@param {string} html HTML 内容 @return {void} */
function setHtmlOnly(html) { clip.formats = ['text/html']; clip.html = html; clip.text = ''; }
/** @brief 驱动一拍 tick（_lastHash 置空强制走完整比对路径）@param {object} m monitor @return {object} TickResult */
function tick(m) { m._lastHash = null; return m.tick(); }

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

// ==================== ① 空文本 / 纯不可见字符文本不入库 ====================

describe('① 空文本 / 纯不可见字符文本不入库', () => {
  test('空字符串（text/plain 在场但无内容）→ empty，不归档', () => {
    const { m } = mkMonitor(); resetClip(); setText('');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
    assert.deepStrictEqual(m.history, []);
    assert.strictEqual(m._buildItem({ kind: 'text', text: '' }), null, '_buildItem 第二道闸：空文本不构造条目');
  });

  test('纯零宽 / 双向控制 / 变体选择符 / 谚文填充文本 → empty、不入库（修复前入库成一行空白）', () => {
    const { m } = mkMonitor(); resetClip();
    const blanks = [
      '\u200B',              // 零宽空格
      '\u200B\u200C\u200D', // ZWSP + ZWNJ + ZWJ（emoji 连接符单独出现同样无字形）
      '\u2060\uFE0F',       // 单词连接符 + 变体选择符
      '\u2066\u2069',       // 双向隔离控制
      '\u{E0031}',           // Tag 字符（体素的字母 v）
      '\u3164',              // 谚文填充（常见「空白昵称」字符）
      '\u200D\u2063\u200B', // 纯不可见组合
    ];
    for (const s of blanks) {
      resetClip(); setText(s);
      assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' }, JSON.stringify(s));
      assert.deepStrictEqual(tick(m), { changed: false, item: null }, JSON.stringify(s));
    }
    assert.deepStrictEqual(m.history, []);
    assert.strictEqual(m._seenHashes.size, 0, '空内容不进去重集合');
  });

  test('纯空白（空格 / 换行 / Tab / NBSP）是既定有效内容：照常入库且 preview 可见（不误伤）', () => {
    const { m } = mkMonitor(); resetClip(); setText(' \n\t ');
    const r = m._readClipboard();
    assert.strictEqual(r.kind, 'text');
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history[0].preview, '[空白字符 × 4]');
    setText('\u00a0\u00a0'); // NBSP
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history[0].preview, '[空白字符 × 2]');
  });

  test('空白 + 不可见字符的混合（去不可见后只剩空白）→ 同样不入库：它会绕过渲染层 /^\\s+$/ 空白可见设计画成空白行', () => {
    const { m } = mkMonitor(); resetClip();
    for (const s of [' \u200B ', '\n\u200B', '\uFEFF\u200B', '\t\u2063\n']) {
      setText(s);
      assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' }, JSON.stringify(s));
      assert.deepStrictEqual(tick(m), { changed: false, item: null }, JSON.stringify(s));
    }
    assert.deepStrictEqual(m.history, []);
  });

  test('含可见字符的文本原样入库，不剥零宽字符（只拦「全是不可见字符」）', () => {
    const { m } = mkMonitor(); resetClip(); setText('\u200Bfoo\u200B');
    const r = tick(m);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.item.text, '\u200Bfoo\u200B', '内容零改动，双击粘贴仍是原文');
    setText(' \u200B '); // 空白 + 零宽：无可见字符 → 不入库（见上一条混合用例）
    assert.strictEqual(tick(m).changed, false);
    assert.strictEqual(m.history.length, 1);
    setText('\u00AD'); // 软连字符行尾显示成「-」，按可见处理
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.history[0].text, '\u00AD');
  });

  test('降级链同口径：availableFormats 抛错后 readText 返回纯零宽 → empty', () => {
    const { m } = mkMonitor(); resetClip(); clip.text = '\u200B';
    clip.throwIn.add('availableFormats');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
  });
});

// ==================== ② 下载链接场景：仅 HTML、无纯文本 ====================

describe('② 下载链接场景：仅 HTML、无纯文本 → 产出有可见文案的条目', () => {
  test('链接带标题 → rich-text 条目 text / preview = 标题，html 原样保留；读取层形状不变', () => {
    const { m } = mkMonitor(); resetClip();
    const html = '<a href="https://example.com/d/setup.zip">点击下载</a>';
    setHtmlOnly(html);
    assert.deepStrictEqual(m._readClipboard(), { kind: 'rich-text', html, plainText: '' },
      '读取层保持忠实（仅 HTML 时 plainText 就是空串）；文案在构造条目时提取');
    const r = tick(m);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.item.type, 'rich-text');
    assert.strictEqual(r.item.text, '点击下载', '修复前 text 为空串 → 渲染成空卡片');
    assert.strictEqual(r.item.plainText, '点击下载');
    assert.strictEqual(r.item.preview, '点击下载', '主进程日志 onChange 打印 item.preview，不得为空');
    assert.strictEqual(r.item.length, 4);
    assert.strictEqual(r.item.html, html, 'html 原样保留，回写与去重不受影响');
  });

  test('链接无标题 → 回落 URL（标题缺失也不丢链接）', () => {
    const { m } = mkMonitor(); resetClip();
    setHtmlOnly('<div><a href="https://example.com/d/setup.zip"></a></div>');
    assert.strictEqual(tick(m).item.text, 'https://example.com/d/setup.zip');
    setHtmlOnly("<p class='btn'><a data-x='1' href='https://example.com/d/x.zip'> </a></p>");
    assert.strictEqual(tick(m).item.text, 'https://example.com/d/x.zip', '单引号属性 + 标题纯空白 → URL');
  });

  test('复杂 HTML：实体解码、块级折行、去空行，不出现标签碎片', () => {
    const { m } = mkMonitor(); resetClip();
    setHtmlOnly('<div><p>Setup&nbsp;<b>64</b> &amp; more &lt;x&gt;</p>\n\n'
      + '<p>第二行 &#20013;&#x6587;</p><!--StartFragment--></div>');
    assert.strictEqual(tick(m).item.text, 'Setup 64 & more <x>\n第二行 中文');
    setHtmlOnly('<script>var a = "</p>";</script><style>.a{}</style>可见文本');
    assert.strictEqual(tick(m).item.text, '可见文本', '脚本 / 样式内容不算可见文案');
  });

  test('纯标签壳（<br> / &nbsp; / 空 div / 仅注释）→ 不归档，去重集合与基线不被污染', () => {
    const { m } = mkMonitor(); resetClip();
    for (const h of ['<br>', '&nbsp;', '<div></div>', '<div>\n  \n</div>', '<!--StartFragment--><!--EndFragment-->']) {
      setHtmlOnly(h);
      assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' }, JSON.stringify(h));
      assert.deepStrictEqual(tick(m), { changed: false, item: null }, JSON.stringify(h));
    }
    assert.deepStrictEqual(m.history, []);
    assert.strictEqual(m._seenHashes.size, 0);
    assert.strictEqual(m._lastHash, null, '空内容在探测阶段就返回，不进入 hash 比对');
    assert.strictEqual(m._buildItem({ kind: 'rich-text', html: '<br>', plainText: '' }), null, '_buildItem 第二道闸');
  });

  test('仅图片的 HTML → alt / 非 data: 地址 / [图片] 占位（合法内容不丢弃）', () => {
    const { m } = mkMonitor(); resetClip();
    setHtmlOnly('<img src="https://example.com/d/shot.png" alt="安装包截图">');
    assert.strictEqual(tick(m).item.text, '安装包截图');
    setHtmlOnly('<img src="https://example.com/d/shot.png">');
    assert.strictEqual(tick(m).item.text, 'https://example.com/d/shot.png');
    setHtmlOnly('<img src="data:image/png;base64,AAAA">');
    assert.strictEqual(tick(m).item.text, '[图片]', '内嵌图地址不进文案');
    assert.strictEqual(m.history.length, 3);
  });

  test('同一 HTML 再次复制 → 按 html 去重，不产生第二条', () => {
    const { m } = mkMonitor(); resetClip();
    const html = '<a href="https://example.com/d/setup.zip">下载</a>';
    setHtmlOnly(html);
    assert.strictEqual(tick(m).changed, true);
    assert.strictEqual(m.tick().changed, false, '同 HTML（_lastHash 未变）不重复归档');
    // 基线被重置（如抑制窗口重建）后同内容再来：走去重集合 bump，仍不产生第二条
    m._lastHash = null;
    const again = m.tick();
    assert.strictEqual(again.changed, true, 'bump 语义：刷新时间戳 + 计数');
    assert.strictEqual(again.item.count, 2);
    assert.strictEqual(m.history.length, 1);
  });

  test('回写不受影响：rich-text 仍 writeHTML 原 html', () => {
    const { m } = mkMonitor(); resetClip();
    setHtmlOnly('<a href="https://example.com/d/setup.zip">下载</a>');
    const item = tick(m).item;
    assert.strictEqual(m.copyToClipboard(item), true);
    assert.deepStrictEqual(clip.writes, [['writeHTML', item.html]]);
  });

  test('_buildItem 第二道闸：空白 plainText 配有字 HTML → 取 HTML 文案；两者皆空 → null', () => {
    const { m } = mkMonitor(); resetClip();
    assert.strictEqual(m._buildItem({ kind: 'rich-text', html: '<i>x</i>', plainText: '  ' }).text, 'x',
      '纯空白 plainText 渲染层 formatPreview 会 trim 成空，不能当文案');
    assert.strictEqual(m._buildItem({ kind: 'rich-text', html: '<i>x</i>', plainText: 'p' }).text, 'p',
      '有可见纯文本时以纯文本为准（既有口径）');
    assert.strictEqual(m._buildItem({ kind: 'rich-text', html: '<br>', plainText: '' }), null);
  });
});

// ==================== ②b 存量空条目回填（loadFromStorage，只补不删） ====================

describe('②b 存量空条目回填（下次启动自然修正，只补不删）', () => {
  const legacyEmpty = () => ({
    id: 'legacy-empty', type: 'rich-text', timestamp: 3, count: 1,
    html: '<a href="https://example.com/d/setup.zip">旧下载</a>',
    plainText: '', text: '', preview: '', length: 0,
  });

  test('修复前入库的「仅 HTML」空条目 → 启动时补齐 text / plainText / preview，一次性回写', () => {
    const { m, saves } = mkMonitor({ loadItems: [legacyEmpty()] });
    assert.strictEqual(silence(() => m.loadFromStorage()).value, 1, '条目数不变（不清洗）');
    const it = m.history[0];
    assert.strictEqual(it.text, '旧下载');
    assert.strictEqual(it.plainText, '旧下载');
    assert.strictEqual(it.preview, '旧下载');
    assert.strictEqual(it.length, 3);
    assert.strictEqual(saves.length, 1, '回填只回写一次（迁移链同款，严禁逐条 save）');
    assert.strictEqual(saves[0][0].html, legacyEmpty().html, 'html 不动');
  });

  test('二次启动幂等：已有文案的条目不再回填、不回写', () => {
    const first = mkMonitor({ loadItems: [legacyEmpty()] });
    silence(() => first.m.loadFromStorage());
    const second = mkMonitor({ loadItems: first.saves[0] });
    assert.strictEqual(silence(() => second.m.loadFromStorage()).value, 1);
    assert.strictEqual(second.saves.length, 0);
    assert.strictEqual(second.m._backfillRichText(), 0);
  });

  test('提不出文案的存量条目原样保留（不自动清洗）、不回写', () => {
    const dead = { id: 'dead', type: 'rich-text', timestamp: 2, html: '<br>', plainText: '', text: '', preview: '' };
    const { m, saves } = mkMonitor({ loadItems: [dead] });
    silence(() => m.loadFromStorage());
    assert.strictEqual(m.history.length, 1, '不删——由用户手动删除');
    assert.strictEqual(m.history[0].text, '');
    assert.strictEqual(saves.length, 0);
  });

  test('普通 text / image 条目不参与回填', () => {
    const items = [
      { id: 't', type: 'text', text: 'hi', timestamp: 3 },
      { id: 'i', type: 'image', dataUrl: 'data:image/png;base64,UE5H', timestamp: 2 },
    ];
    const { m, saves } = mkMonitor({ loadItems: items });
    silence(() => m.loadFromStorage());
    assert.strictEqual(m._backfillRichText(), 0);
    assert.strictEqual(m.history.length, 2);
    assert.ok(saves.length <= 2, '只可能来自既有 links/tags 迁移，回填自身零回写');
  });
});

// ==================== ③ 文件 uri 解析空列表不产生条目 ====================

describe('③ 文件 uri 解析空列表不产生条目', () => {
  test('text/uri-list 在场但解析不出文件、且无其他内容 → 不归档', () => {
    const { m } = mkMonitor(); resetClip();
    clip.formats = ['text/uri-list']; clip.text = '';
    assert.deepStrictEqual(m._readFileUris(), []);
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
    assert.deepStrictEqual(m.history, []);
  });

  test('uri-list 是 http(s) 下载链接（非 file://）→ 文件解析为空列表，按纯文本入库不丢链接', () => {
    const { m } = mkMonitor(); resetClip();
    clip.formats = ['text/uri-list']; clip.text = 'https://example.com/d/setup.zip';
    assert.deepStrictEqual(m._readFileUris(), []);
    const r = tick(m);
    assert.strictEqual(r.item.type, 'text');
    assert.strictEqual(r.item.text, 'https://example.com/d/setup.zip');
  });

  test('裸 file:// / file:///（无路径）不产生无名文件条目', () => {
    const { m } = mkMonitor(); resetClip();
    assert.deepStrictEqual(m._parseFileUriText('file://'), [], '裸 file://（无路径）不成条目');
    assert.deepStrictEqual(m._parseFileUriText('file://\nfile:///C:/x.txt').map((f) => f.path), ['C:/x.txt'],
      '只保留有路径的那一行');
    // file:/// 是根目录（path '/'，name '/'），不是无名条目——不在本次收紧范围
    assert.deepStrictEqual(m._parseFileUriText('file:///').map((f) => f.path), ['/']);
    setText('file://');
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'file://' }, '退回可见文本，不造空文件条目');
    resetClip();
    clip.formats = ['text/uri-list', 'FileNameW', 'public.file-url']; clip.text = 'file://\n';
    assert.deepStrictEqual(m._readFileUris(), []);
    assert.deepStrictEqual(m._readClipboard(), { kind: 'text', text: 'file://\n' });
  });

  test('FileNameW / public.file-url 在场但为空缓冲 → 空列表、不归档', () => {
    const { m } = mkMonitor(); resetClip();
    clip.formats = ['FileNameW', 'public.file-url'];
    assert.deepStrictEqual(m._readFileUris(), []);
    assert.deepStrictEqual(m._readClipboard(), { kind: 'empty' });
    assert.deepStrictEqual(tick(m), { changed: false, item: null });
  });
});

// ==================== ④ 图片 / 文件条目不受新过滤影响 ====================

describe('④ 图片 / 文件条目不受新过滤影响', () => {
  test('图片优先级不变：图片 + HTML 壳 + 无文本 → 图片条目（图片无文本是合法形态）', () => {
    const { m } = mkMonitor(); resetClip();
    clip.formats = ['image/png', 'text/html']; clip.html = '<br>'; clip.image = makeImage(800, 600);
    const r = tick(m);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.item.type, 'image');
    assert.strictEqual(r.item.preview, '[图片 800×600]');
    assert.strictEqual(r.item.text, undefined);
  });

  test('图片 + 纯零宽文本 / 图片 + 纯空白文本 → 仍是图片条目', () => {
    const { m } = mkMonitor(); resetClip();
    for (const t of ['\u200B', ' \n ']) {
      clip.formats = ['image/png', 'text/plain', 'text/html']; clip.text = t; clip.html = '<b>x</b>';
      clip.image = makeImage(64, 64);
      assert.strictEqual(tick(m).item.type, 'image', JSON.stringify(t));
    }
    assert.strictEqual(m.history.length, 1, '同图不重复归档');
  });

  test('文件条目（FileNameW）无文本照常入库，名称与路径保留', () => {
    const { m } = mkMonitor(); resetClip();
    clip.formats = ['FileNameW', 'text/plain'];
    clip.bufs.FileNameW = Buffer.from('C:\\Users\\me\\Downloads\\setup.zip\0\0', 'utf16le');
    const r = tick(m);
    assert.strictEqual(r.item.type, 'file');
    assert.strictEqual(r.item.name, 'setup.zip');
    assert.strictEqual(r.item.preview, '📄 setup.zip');
    assert.notStrictEqual(m._buildItem({ kind: 'file', files: [], uriList: '' }), null,
      '既有 copy-count 测试口径：空 files 仍返回条目（_readClipboard 已保证不会产出这种条目）');
  });
});

// ==================== 入口唯一性（入口过滤即全覆盖的前提） ====================

describe('入口唯一性：tick() 是历史条目的唯一生产者', () => {
  test('index.ts 没有绕过 monitor 直接写 history 的入口', () => {
    const indexTs = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.ts'), 'utf8');
    assert.ok(!/monitor\.history\.(unshift|push|splice)\s*\(/.test(indexTs), 'index.ts 不得直接向 history 插入条目');
    const monitorTs = fs.readFileSync(path.isAbsolute(MONITOR_TS) ? MONITOR_TS : path.resolve(ROOT, MONITOR_TS), 'utf8');
    assert.strictEqual((monitorTs.match(/this\._buildItem\(result\)/g) || []).length, 1,
      '条目构造只发生在 tick() 的归档路径（_bumpExisting 只搬运既有条目，不构造新条目）');
  });
});
