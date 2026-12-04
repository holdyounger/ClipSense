'use strict';
/**
 * @file storage-roundtrip.contract.test.js
 * @brief HistoryStorage 落盘/加载往返、损坏与故障注入、图片分离、配置 read-modify-write 契约
 * @author Montarius
 * @date 2026-12-04
 *
 * 背景（Docs/测试用例矩阵-2026-12-04.md §1 现状取证）：storage.ts 此前只有
 * encodeCipher/decodeCipher 两个静态纯函数直测（tests/storage-cipher-encoding.test.js，
 * 注释自述「加解密本体在 load/save 链路已有行为覆盖」——实际链路层零直测）。
 * 本文件用 electron 桩（app.getPath 指向每个用例独立的 os.tmpdir() 临时目录，
 * safeStorage 用确定性 XOR 假实现）真执行 dist/main/storage.js 的 save/load/配置读写。
 *
 * 全部为特征固化测试（对当前实现全绿）；观察到的实现偏差只在矩阵文档登记。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
/** dist/main 目录：默认仓库产物；红检（变异验证）时用 CS_TEST_DIST_MAIN 指向变异副本 */
const DIST_MAIN = process.env.CS_TEST_DIST_MAIN ? path.resolve(process.env.CS_TEST_DIST_MAIN) : path.join(ROOT, 'dist', 'main');
const DIST_STORAGE = path.join(DIST_MAIN, 'storage.js');
const DIST_MONITOR = path.join(DIST_MAIN, 'clipboard-monitor.js');
for (const p of [DIST_STORAGE, DIST_MONITOR]) {
  if (!fs.existsSync(p)) throw new Error(`${path.basename(p)} 不存在——先跑 tsc（npm run build:ts）`);
}

// ---------------- electron 桩：userData 指向临时目录；safeStorage = 确定性 XOR ----------------

/** 当前用例的 userData 目录（mkDir 更新） */
let userDataDir = '/nonexistent/cs-storage-test';
/** XOR 假密钥：改它等价于「换了钥匙串/换机器」 */
const keyState = {
  byte: 0x5a, failDecrypt: false, calls: { enc: 0, dec: 0 },
  /** 第 N 次 decrypt 调用抛错 / 第 N 次调用后换密钥（构造「主文件正常、图片文件异常」） */
  failDecryptOnCall: 0, byteAfterCall: {},
};

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString(plain) {
    keyState.calls.enc += 1;
    return Buffer.from(Buffer.from(String(plain), 'utf8').map((b) => b ^ keyState.byte));
  },
  decryptString(buf) {
    const n = ++keyState.calls.dec;
    if (keyState.failDecrypt || n === keyState.failDecryptOnCall) {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
    }
    const out = Buffer.from(buf).map((b) => b ^ keyState.byte).toString('utf8');
    if (keyState.byteAfterCall && keyState.byteAfterCall[n] !== undefined) keyState.byte = keyState.byteAfterCall[n];
    return out;
  },
};

const electronStub = {
  app: { getPath: (name) => { if (name !== 'userData') throw new Error('unexpected path: ' + name); return userDataDir; } },
  safeStorage,
  clipboard: {
    availableFormats: () => [], readText: () => '', writeText: () => {}, writeHTML: () => {},
    readImage: () => ({ isEmpty: () => true }), writeImage: () => {}, writeBuffer: () => {},
    readBuffer: () => Buffer.alloc(0), readHTML: () => '',
  },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }) },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, ...rest);
};
const HistoryStorage = require(DIST_STORAGE);
const ClipboardMonitor = require(DIST_MONITOR);

const META = 'clipboard-history.json';
const CONFIG = 'clip-history-config.json';

/**
 * @brief 新建临时 userData 目录并复位密钥状态
 * @param {object} t 用例上下文（注册 after 清理）
 * @return {string} 目录路径
 */
function mkDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-storage-'));
  userDataDir = dir;
  keyState.byte = 0x5a; keyState.failDecrypt = false; keyState.calls = { enc: 0, dec: 0 };
  keyState.failDecryptOnCall = 0; keyState.byteAfterCall = {};
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

/**
 * @brief 静音 console.log/warn/error 并收集日志（降级路径须「日志可诊断」）
 * @param {Function} fn 同步回调
 * @return {{ value: *, logs: string[] }}
 */
function silence(fn) {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const cap = (lvl) => (...a) => { logs.push(lvl + ' ' + a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); };
  console.log = cap('log'); console.warn = cap('warn'); console.error = cap('error');
  try { return { value: fn(), logs }; } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
}

/** @brief 读主历史文件原始文本 @return {string} */
const readMeta = () => fs.readFileSync(path.join(userDataDir, META), 'utf8');
/** @brief 读配置 JSON @return {object} */
const readConfig = () => JSON.parse(fs.readFileSync(path.join(userDataDir, CONFIG), 'utf8'));
/** @brief 直接写配置 JSON @param {object} cfg 配置对象 @return {void} */
const writeConfig = (cfg) => fs.writeFileSync(path.join(userDataDir, CONFIG), JSON.stringify(cfg));
/** @brief 图片目录 @return {string} */
const imgDir = () => path.join(userDataDir, 'clip-images');

/**
 * @brief 构造一条带全部持久化字段的文本条目（往返保真用）
 * @param {string} id 条目 id
 * @return {object} 条目
 */
function fullItem(id = 't1') {
  return {
    id, type: 'text', timestamp: 1760000000000, count: 3, text: 'secret-plain-' + id, length: 15,
    preview: 'p', links: ['https://example.com'], tags: ['link'],
    pinned: true, pinnedAt: 1760000000001,
    todo: { title: '交报告', dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: 1760000000002,
      priority: 'high', tags: [], completed: false, createdAt: 1760000000000, sourceLine: 0 },
    tagMeta: { link: { source: 'rule' } }, semanticScore: 41,
  };
}

// ==================== save/load 往返与密文兼容（storage.ts:215 / :282） ====================

describe('HistoryStorage save/load：加密往返与密文格式兼容', () => {
  test('加密往返：条目字段（pinned/todo/tagMeta/count）逐一保真；磁盘为 b64: 密文且不含明文', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    const items = [fullItem('t1'), { id: 't2', type: 'file', timestamp: 1, files: [{ uri: 'file:///C:/a.txt', path: 'C:/a.txt', name: 'a.txt' }], uriList: 'file:///C:/a.txt', name: 'a.txt', path: 'C:/a.txt' }];
    s.save(items);
    const raw = readMeta();
    assert.ok(raw.startsWith('b64:'), '新密文必须带 b64: 前缀');
    assert.ok(!raw.includes('secret-plain-t1'), '密文不得含明文');
    assert.ok(keyState.calls.enc >= 1, 'safeStorage.encryptString 必须被真实调用');
    const back = s.load();
    assert.deepStrictEqual(back, items);
  });

  test('明文模式（safeStorage 不可用）：文件即 JSON 数组，不调用加解密', (t) => {
    mkDir(t);
    const real = safeStorage.isEncryptionAvailable;
    safeStorage.isEncryptionAvailable = () => false;
    try {
      const s = new HistoryStorage();
      s.save([fullItem()]);
      assert.deepStrictEqual(JSON.parse(readMeta()), [fullItem()]);
      assert.deepStrictEqual(s.load(), [fullItem()]);
      assert.strictEqual(keyState.calls.enc, 0);
      assert.strictEqual(keyState.calls.dec, 0);
      assert.strictEqual(s.isEncryptionAvailable(), false);
      // 显式 enableEncryption=false 同样走明文（即使系统加密可用）
      safeStorage.isEncryptionAvailable = real;
      const off = new HistoryStorage({ enableEncryption: false });
      off.save([{ id: 'x', type: 'text', timestamp: 1, text: 'plain' }]);
      assert.deepStrictEqual(JSON.parse(readMeta()), [{ id: 'x', type: 'text', timestamp: 1, text: 'plain' }]);
      assert.strictEqual(off.isEncryptionAvailable(), false);
    } finally { safeStorage.isEncryptionAvailable = real; }
  });

  test('加密被关闭后遗留的明文文件，在加密恢复可用时按明文回落解析（warn 可诊断）', (t) => {
    mkDir(t);
    fs.writeFileSync(path.join(userDataDir, META), JSON.stringify([{ id: 'legacy', type: 'text', timestamp: 1, text: 'plain legacy' }], null, 2));
    const r = silence(() => new HistoryStorage().load());
    assert.deepStrictEqual(r.value.map((x) => x.id), ['legacy']);
    assert.ok(r.logs.some((l) => l.startsWith('warn') && l.includes('解密失败，尝试按明文解析')), '须留 warn');
  });

  test('存量 hex 密文（2026-11-03 前格式，无 b64: 前缀）兼容读取；再次 save 自然迁移为 b64:', (t) => {
    mkDir(t);
    const json = JSON.stringify([{ id: 'hex1', type: 'text', timestamp: 1, text: 'old hex payload' }], null, 2);
    const hex = safeStorage.encryptString(json).toString('hex');
    fs.writeFileSync(path.join(userDataDir, META), hex);
    const s = new HistoryStorage();
    assert.deepStrictEqual(s.load().map((x) => x.id), ['hex1']);
    s.save([{ id: 'hex1', type: 'text', timestamp: 1, text: 'old hex payload' }]);
    assert.ok(readMeta().startsWith('b64:'), '首次 save 全量重写自然迁移');
  });

  test('换钥匙串/DPAPI 失败（解密得到乱码或抛错）→ 返回 []、不向上抛、error 日志可诊断', (t) => {
    mkDir(t);
    new HistoryStorage().save([fullItem()]);
    keyState.byte = 0x33; // 解密得到乱码
    const r = silence(() => new HistoryStorage().load());
    assert.deepStrictEqual(r.value, []);
    assert.ok(r.logs.some((l) => l.startsWith('error') && l.includes('解析历史 JSON 失败')), '乱码路径：解析失败须 error');
    keyState.byte = 0x5a; keyState.failDecrypt = true; // decryptString 直接抛错（DPAPI 失败形态）
    const r2 = silence(() => new HistoryStorage().load());
    assert.deepStrictEqual(r2.value, []);
    assert.ok(r2.logs.some((l) => l.startsWith('warn') && l.includes('解密失败')), '抛错路径：先 warn 解密失败');
    assert.ok(r2.logs.some((l) => l.startsWith('error') && l.includes('解析历史 JSON 失败')), '再 error 解析失败');
  });

  test('损坏的持久化 JSON：截断 / 非数组（对象、null、字符串）/ 空文件 → []，不向上抛', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    const cases = ['[{"id":"a"},', '{}', 'null', '"str"', '', '   '];
    for (const c of cases) {
      fs.writeFileSync(path.join(userDataDir, META), c);
      const r = silence(() => s.load());
      assert.deepStrictEqual(r.value, [], `内容 ${JSON.stringify(c)} 应回退空历史`);
    }
    fs.writeFileSync(path.join(userDataDir, META), '[{"id":"a"},');
    const r = silence(() => s.load());
    assert.ok(r.logs.some((l) => l.startsWith('error')), '截断 JSON 须 error 可诊断');
  });

  test('无历史文件（首启）→ []；读取异常（路径是目录）→ [] + error', (t) => {
    mkDir(t);
    assert.deepStrictEqual(new HistoryStorage().load(), []);
    fs.mkdirSync(path.join(userDataDir, META));
    const r = silence(() => new HistoryStorage().load());
    assert.deepStrictEqual(r.value, []);
    assert.ok(r.logs.some((l) => l.startsWith('error') && l.includes('读取历史文件失败')));
  });

  test('自定义文件名：metaFile / imageDir 选项生效', (t) => {
    mkDir(t);
    const s = new HistoryStorage({ metaFile: 'custom.json', imageDir: 'imgs' });
    s.save([{ id: 'i', type: 'image', timestamp: 1, dataUrl: 'data:image/png;base64,QUJD' }]);
    assert.ok(fs.existsSync(path.join(userDataDir, 'custom.json')));
    assert.ok(fs.existsSync(path.join(userDataDir, 'imgs', 'i.bin')));
  });
});

// ==================== 图片分离与孤儿清理（:259） ====================

describe('HistoryStorage 图片分离存储与孤儿清理', () => {
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const imageItem = (id = 'img1', mime) => ({ id, type: 'image', timestamp: 1, dataUrl: `data:${mime || 'image/png'};base64,${PNG_B64}`, mimeType: mime, width: 1, height: 1 });

  test('图片条目：dataUrl 抽离为加密 .bin；主 JSON 只留 imageFile；load 按 mimeType 还原 dataUrl', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    s.save([imageItem('img1', 'image/jpeg'), fullItem('t1')]);
    const bin = fs.readFileSync(path.join(imgDir(), 'img1.bin'));
    assert.ok(bin.length > 0);
    assert.ok(!bin.includes(Buffer.from(PNG_B64.slice(0, 24), 'latin1')), '图片文件不得是明文 base64');
    assert.notDeepStrictEqual(bin, Buffer.from(PNG_B64, 'base64'), '图片文件不得是未加密的原始 PNG 字节');
    const meta = JSON.parse(silence(() => s.decryptString(readMeta())).value);
    assert.strictEqual(meta[0].imageFile, 'img1.bin');
    assert.ok(!('dataUrl' in meta[0]), '主 JSON 不塞 base64');
    assert.strictEqual(meta[1].id, 't1');
    const back = s.load();
    assert.ok(back[0].dataUrl.startsWith('data:image/jpeg;base64,'), 'mime 取自条目 mimeType');
    assert.ok(Buffer.from(back[0].dataUrl.split(',')[1], 'base64').equals(Buffer.from(PNG_B64, 'base64')), '图片字节逐一还原');
    assert.ok(!('imageFile' in back[0]), '加载后 imageFile 引用被 dataUrl 替换');
    assert.strictEqual(back[0].mimeType, 'image/jpeg');
  });

  test('孤儿清理：不在历史内的 .bin 被删除；非 .bin 文件不动；历史内图片保留', (t) => {
    mkDir(t);
    fs.mkdirSync(imgDir(), { recursive: true });
    fs.writeFileSync(path.join(imgDir(), 'ghost.bin'), 'x');
    fs.writeFileSync(path.join(imgDir(), 'keep.txt'), 'x');
    const s = new HistoryStorage();
    s.save([imageItem('live')]);
    assert.deepStrictEqual(fs.readdirSync(imgDir()).sort(), ['keep.txt', 'live.bin']);
    // 再存一次不含图片的历史 → live.bin 变孤儿被清
    s.save([fullItem()]);
    assert.deepStrictEqual(fs.readdirSync(imgDir()), ['keep.txt']);
  });

  test('图片文件缺失 → 保留元数据条目（imageFile 仍在、无 dataUrl），不抛', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    s.save([imageItem('gone')]);
    fs.unlinkSync(path.join(imgDir(), 'gone.bin'));
    const back = s.load();
    assert.strictEqual(back.length, 1);
    assert.strictEqual(back[0].id, 'gone');
    assert.strictEqual(back[0].imageFile, 'gone.bin');
    assert.ok(!('dataUrl' in back[0]));
  });

  test('图片解密抛错 → 保留元数据 + error 日志；解密得到乱码 → 静默产出乱码 dataUrl（矩阵 X-07，特征钉死）', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    s.save([imageItem('c1')]);
    keyState.calls.dec = 0; keyState.failDecryptOnCall = 2; // 第 1 次解密=主 JSON（正常），第 2 次=图片文件（抛错）
    const r = silence(() => s.load());
    assert.strictEqual(r.value[0].id, 'c1');
    assert.ok(!('dataUrl' in r.value[0]), '解密失败不得挂 dataUrl');
    assert.strictEqual(r.value[0].imageFile, 'c1.bin');
    assert.ok(r.logs.some((l) => l.startsWith('error') && l.includes('读取图片文件失败')));
    keyState.calls.dec = 0; keyState.failDecryptOnCall = 0;
    keyState.byteAfterCall = { 1: 0x11 }; // 主 JSON 解密后密钥变化：图片文件解密不抛错但内容是乱码
    const r2 = silence(() => s.load());
    assert.ok(typeof r2.value[0].dataUrl === 'string' && r2.value[0].dataUrl.startsWith('data:image/png;base64,'),
      '当前实现：Buffer.from(乱码, base64) 不抛错，图片条目带着不可解码的 dataUrl 继续存在（UI 侧表现为裂图）');
    assert.notStrictEqual(r2.value[0].dataUrl, imageItem('c1').dataUrl);
    assert.ok(!Buffer.from(r2.value[0].dataUrl.split(',')[1], 'base64').equals(Buffer.from(PNG_B64, 'base64')));
    assert.strictEqual(r2.logs.length, 0, '且无任何日志可归因');
  });

  test('无 mimeType 的旧图片条目 → 还原时默认 image/png', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    const it = imageItem('nomime'); delete it.mimeType;
    s.save([it]);
    assert.ok(s.load()[0].dataUrl.startsWith('data:image/png;base64,'));
    assert.ok(Buffer.from(s.load()[0].dataUrl.split(',')[1], 'base64').equals(Buffer.from(PNG_B64, 'base64')));
  });
});

// ==================== 原子写与不可写路径（:203，故障注入） ====================

describe('HistoryStorage 原子写与不可写路径', () => {
  test('原子写：save 后无 .tmp 残留，重复 save 以最新为准', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    s.save([fullItem('a')]);
    s.save([fullItem('b')]);
    assert.deepStrictEqual(fs.readdirSync(userDataDir).filter((f) => f.endsWith('.tmp')), []);
    assert.deepStrictEqual(s.load().map((x) => x.id), ['b']);
  });

  test('userData 不可写（父路径是普通文件）：save/load 同步抛错交上层处理，不被吞成「成功」', (t) => {
    const dir = mkDir(t);
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    userDataDir = path.join(blocker, 'userData');
    const s = new HistoryStorage();
    assert.throws(() => s.save([fullItem()]), (e) => typeof e.code === 'string', 'save 抛系统错误');
    assert.throws(() => s.load(), (e) => typeof e.code === 'string', 'load 抛系统错误');
    const cfg = silence(() => s.setMaxHistory(10));
    assert.strictEqual(cfg.value, undefined, '配置写入失败仅 console.error，不向上抛');
    assert.ok(cfg.logs.some((l) => l.startsWith('error') && l.includes('保存配置失败')));
  });

  test('配置写入失败只记 error 不抛（_writeConfig 的 catch）', (t) => {
    const dir = mkDir(t);
    userDataDir = path.join(dir, 'blocker2', 'ud'); // 父目录不存在且不可建（blocker2 是文件）
    fs.writeFileSync(path.join(dir, 'blocker2'), 'x');
    const s = new HistoryStorage();
    const r = silence(() => s.setMaxHistory(10));
    assert.strictEqual(r.value, undefined);
    assert.ok(r.logs.some((l) => l.startsWith('error') && l.includes('保存配置失败')));
  });

  test('落盘失败对上层（ClipboardMonitor.flushSync）的影响：不抛、记 error，但 dirty 标记被清（矩阵 X-05，特征钉死）', (t) => {
    const saves = { ok: 0 };
    const bad = {
      load: () => [],
      save: () => { throw new Error('ENOSPC: no space left on device'); },
    };
    const m = new ClipboardMonitor({ intervalMs: 5, storage: bad });
    m._lastHash = null;
    m.history = [{ id: 'x', type: 'text', timestamp: 1, text: 'lost-on-disk-full' }];
    m._persist();
    const r = silence(() => m.flushSync());
    assert.strictEqual(r.value, undefined, '退出兜底 flush 不得把异常抛进 before-quit');
    assert.ok(r.logs.some((l) => l.startsWith('error') && l.includes('持久化失败') && l.includes('ENOSPC')), 'error 可诊断');
    assert.strictEqual(m._persistDirty, false, '当前实现：保存失败后 dirty 仍被清零，这批数据在下次变更前不会重试落盘');
    // 下一次变更会重新置 dirty 并再次尝试（恢复路径）
    bad.save = (h) => { saves.ok += 1; saves.len = h.length; };
    m.history.push({ id: 'y', type: 'text', timestamp: 2, text: 'later' });
    m._persist();
    m.flushSync();
    assert.strictEqual(saves.ok, 1, '后续变更触发重试，快照包含之前失败的那批数据');
    assert.strictEqual(saves.len, 2, '重试快照含此前落盘失败的条目 x 与新条目 y');
  });
});

// ==================== 配置 read-modify-write（:355 / :374） ====================

describe('HistoryStorage 配置：read-modify-write 合并与形状防御', () => {
  test('各 set* 合并写入，不覆盖同文件其他键（历史缺陷：整文件覆写清掉别的配置）', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    s.setMaxHistory(300);
    s.setTagSettings({ enabled: false, tags: { link: false } });
    s.setPetScale(1.3);
    s.setSemanticEnabled(false);
    s.setSemanticTagsEnabled(false);
    s.setLastShownVersion('1.0.27');
    s.setAltPassTipShown();
    s.setTagSchemaVersion(2);
    s.setCustomRules([{ id: 'r1', name: 'n', pattern: 'p', enabled: true, createdAt: 1 }]);
    s.setPetPosition({ x: 11, y: 22 });
    const cfg = readConfig();
    assert.deepStrictEqual(cfg, {
      maxHistory: 300, tagSettings: { enabled: false, tags: { link: false } }, petScale: 1.3,
      semanticEnabled: false, semanticTagsEnabled: false, lastShownVersion: '1.0.27',
      altPassTipShown: true, tagSchemaVersion: 2,
      customRules: [{ id: 'r1', name: 'n', pattern: 'p', enabled: true, createdAt: 1 }],
      petPosition: { x: 11, y: 22 },
    });
    assert.strictEqual(s.getMaxHistory(), 300);
    assert.strictEqual(s.getPetPosition().x, 11);
    assert.strictEqual(s.getPetScale(), 1.3);
  });

  test('配置文件损坏（非法 JSON / 数组 / 字符串 / null）→ 各项回落默认且不抛', (t) => {
    mkDir(t);
    const s = new HistoryStorage({ maxHistory: 777 });
    for (const c of ['{broken', '[]', '"x"', 'null']) {
      writeRaw(c);
      const r = silence(() => ({
        max: s.getMaxHistory(), tags: s.getTagSettings(), ver: s.getTagSchemaVersion(),
        sem: s.getSemanticEnabled(), pos: s.getPetPosition(), scale: s.getPetScale(), rules: s.getCustomRules(),
      }));
      assert.strictEqual(r.value.max, 777);
      assert.deepStrictEqual(r.value.tags, { enabled: true, tags: DEFAULT_TAGS });
      assert.strictEqual(r.value.ver, 1);
      assert.strictEqual(r.value.sem, true);
      assert.strictEqual(r.value.pos, null);
      assert.strictEqual(r.value.scale, 1);
      assert.deepStrictEqual(r.value.rules, []);
    }
  });

  const DEFAULT_TAGS = { link: true, email: true, otp: true, snippet: true, sensitive: true, vuln: true, cmd: true, stack: true, config: true, ip: true, hash: true, path: true };

  test('tagSettings 与默认合并：存量 5 键配置自动补齐新键；非法形状回落默认', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    writeConfig({ tagSettings: { enabled: true, tags: { link: true, email: true, otp: true, snippet: true, sensitive: true } } });
    const r = s.getTagSettings();
    assert.strictEqual(r.enabled, true);
    assert.deepStrictEqual(r.tags, DEFAULT_TAGS, '缺省的 7 个新键默认开启');
    writeConfig({ tagSettings: { enabled: false, tags: { email: false } } });
    assert.deepStrictEqual(s.getTagSettings(), { enabled: false, tags: { ...DEFAULT_TAGS, email: false } });
    writeConfig({ tagSettings: 'garbage' });
    assert.deepStrictEqual(s.getTagSettings(), { enabled: true, tags: DEFAULT_TAGS });
    writeConfig({ tagSettings: { enabled: 'no', tags: 'x' } });
    assert.deepStrictEqual(s.getTagSettings(), { enabled: true, tags: DEFAULT_TAGS }, "enabled 仅字面 false 关闭");
    writeConfig({ tagSettings: { enabled: false } });
    assert.strictEqual(s.getTagSettings().enabled, false);
    // setTagSettings 非对象 → 忽略不写
    writeConfig({});
    s.setTagSettings(null); s.setTagSettings('x');
    assert.deepStrictEqual(readConfig(), {});
  });

  test('customRules 形状净化：缺 id/name/pattern 丢弃、name 截 40、enabled 缺省 true、createdAt 缺省 0', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    writeConfig({ customRules: [
      { id: 'ok', name: 'n'.repeat(50), pattern: 'TKT-\\d+', createdAt: 'bad' },
      { id: 1, name: 'bad', pattern: 'p' },
      { id: 'c', name: 'c' },
      null, 'str',
    ] });
    assert.deepStrictEqual(s.getCustomRules(), [{ id: 'ok', name: 'n'.repeat(40), pattern: 'TKT-\\d+', enabled: true, createdAt: 0 }]);
    writeConfig({ customRules: { not: 'array' } });
    assert.deepStrictEqual(s.getCustomRules(), []);
    writeConfig({});
    assert.deepStrictEqual(s.getCustomRules(), []);
    s.setCustomRules('x');
    assert.deepStrictEqual(readConfig(), {}, '非数组不写');
  });

  test('tagSchemaVersion：缺省/非法回落 1；setTagSchemaVersion(<1 或非数字) 忽略', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    assert.strictEqual(s.getTagSchemaVersion(), 1, '无配置文件 → 1');
    writeConfig({});
    assert.strictEqual(s.getTagSchemaVersion(), 1);
    for (const v of ['2', 0, -1, null, 2.5]) {
      writeConfig({ tagSchemaVersion: v });
      assert.strictEqual(s.getTagSchemaVersion(), typeof v === 'number' && v >= 1 ? v : 1, `值 ${String(v)}`);
    }
    writeConfig({});
    s.setTagSchemaVersion(0); s.setTagSchemaVersion('2'); s.setTagSchemaVersion(NaN);
    assert.deepStrictEqual(readConfig(), { tagSchemaVersion: null },
      '0 / "2" 被拒绝；NaN 不是数字比较语义（NaN < 1 为 false）未被拦截，落盘为 null（读取侧按 1 处理，矩阵 X-08）');
    assert.strictEqual(s.getTagSchemaVersion(), 1, '读回时 null 按未迁移（1）处理');
    s.setTagSchemaVersion(2);
    assert.strictEqual(s.getTagSchemaVersion(), 2);
    assert.strictEqual(readConfig().tagSchemaVersion, 2);
  });

  test('petPosition 形状校验；petScale 钳制（0/负/NaN/字符串 → 1，非法 set 忽略）', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    for (const v of [{ x: '1', y: 2 }, [1, 2], 'x', null, { x: 1 }, { y: NaN, x: 1 }]) {
      writeConfig({ petPosition: v });
      assert.strictEqual(s.getPetPosition(), null, `非法形状 ${JSON.stringify(v)}`);
    }
    writeConfig({ petPosition: { x: 1.5, y: -2 } });
    assert.deepStrictEqual(s.getPetPosition(), { x: 1.5, y: -2 });
    writeConfig({});
    s.setPetPosition({ x: 'a' }); s.setPetPosition(null); s.setPetPosition({ x: 1 });
    assert.deepStrictEqual(readConfig(), {}, '非法位置不落盘');
    for (const v of [0, -1, NaN, Infinity, '2', null]) {
      writeConfig({ petScale: v });
      assert.strictEqual(s.getPetScale(), 1, `petScale=${String(v)} 回落 1`);
    }
    writeConfig({ petScale: 1.6 });
    assert.strictEqual(s.getPetScale(), 1.6);
    writeConfig({});
    for (const v of [0, -1, NaN, Infinity, 'x']) s.setPetScale(v);
    assert.deepStrictEqual(readConfig(), {});
  });

  test('开关类配置仅字面 false 关闭（0 / "false" / null 均视为开启）；lastShownVersion 空串忽略', (t) => {
    mkDir(t);
    const s = new HistoryStorage();
    assert.strictEqual(s.getSemanticEnabled(), true, '缺省 true（存量用户保持启用）');
    assert.strictEqual(s.getSemanticTagsEnabled(), true);
    for (const v of [0, 'false', null, undefined, 1]) {
      writeConfig({ semanticEnabled: v, semanticTagsEnabled: v });
      assert.strictEqual(s.getSemanticEnabled(), true, `semanticEnabled=${String(v)} 不算关闭`);
      assert.strictEqual(s.getSemanticTagsEnabled(), true);
    }
    writeConfig({ semanticEnabled: false, semanticTagsEnabled: false });
    assert.strictEqual(s.getSemanticEnabled(), false);
    assert.strictEqual(s.getSemanticTagsEnabled(), false);
    writeConfig({});
    s.setSemanticEnabled(1);
    assert.strictEqual(readConfig().semanticEnabled, true, '写入经 !! 归一');
    s.setSemanticEnabled(0);
    assert.strictEqual(readConfig().semanticEnabled, false, '写入侧经 !! 归一为布尔（与读取侧「仅字面 false 关闭」对称，配置始终存布尔）');
    assert.strictEqual(s.getLastShownVersion(), '');
    writeConfig({ lastShownVersion: 123 });
    assert.strictEqual(s.getLastShownVersion(), '', '非字符串回落空串');
    writeConfig({});
    s.setLastShownVersion('');
    assert.deepStrictEqual(readConfig(), {}, '空版本号不落盘');
    assert.strictEqual(s.getAltPassTipShown(), false);
    writeConfig({ altPassTipShown: 1 });
    assert.strictEqual(s.getAltPassTipShown(), false, '仅 === true');
    s.setAltPassTipShown();
    assert.strictEqual(s.getAltPassTipShown(), true);
  });

  test('maxHistory：无配置回构造默认；配置为非数字回落；构造参数 0 回落 500', (t) => {
    mkDir(t);
    assert.strictEqual(new HistoryStorage().getMaxHistory(), 500);
    assert.strictEqual(new HistoryStorage({ maxHistory: 0 }).maxHistory, 500, '0 为 falsy → 默认');
    assert.strictEqual(new HistoryStorage({ maxHistory: 120 }).maxHistory, 120);
    const s = new HistoryStorage();
    writeConfig({ maxHistory: 'x' });
    assert.strictEqual(s.getMaxHistory(), 500);
    writeConfig({ maxHistory: null });
    assert.strictEqual(s.getMaxHistory(), 500);
    s.setMaxHistory(2000);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(userDataDir, CONFIG), 'utf8')).maxHistory, 2000);
  });
});

/**
 * @brief 直接写配置文件原始文本（构造损坏配置）
 * @param {string} raw 原始内容
 * @return {void}
 */
function writeRaw(raw) { fs.writeFileSync(path.join(userDataDir, CONFIG), raw); }
