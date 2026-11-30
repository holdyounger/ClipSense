'use strict';
/**
 * preview-ipc.red.test.js - 图片放大与文件预览 · IPC 层静态契约红灯（2026-11-30）
 *
 * 配套：Docs/产品方案-图片放大与文件预览-2026-11-30.md §7 六条红线 +
 *       Docs/plan-图片放大与文件预览-2026-11-30.md T1c。
 *
 * 目的（方案红线 1/2 的静态锁）：
 *   S1 载荷瘦身契约：get-history 与 pushHistory 两处 thumbnail 替换必须存在
 *      （全尺寸 dataUrl 无任何路径出主进程——2026-10-22 契约不得回归）；
 *   S2 新 handler id-only：get-image-full / get-file-preview 的注册片段只收
 *      条目 id，不得出现 filePath/rawPath 形参消费；
 *   S3 preload 桥签名 id-only：getImageFull/getFilePreview 函数签名只含 id，
 *      invoke 通道不得携带 path 语义参数。
 *
 * 运行：node --test tests/red/（红灯目录显式入口 tests/red/index.js 加载，
 * 不进全量门禁 glob tests/*.test.js——隔离纪律见 tests/red/index.js 头注释）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** 从 src 提取「handler 注册片段」：从 ipcMain.handle('CHANNEL' 起到平衡括号闭合 */
function extractHandler(src, channel) {
  const anchor = src.indexOf(`ipcMain.handle('${channel}'`);
  assert.ok(anchor >= 0, `未找到 ${channel} handler 注册`);
  const open = src.indexOf('(', anchor);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') {
      depth--;
      if (depth === 0) return src.slice(anchor, i + 1);
    }
  }
  assert.fail(`${channel} handler 片段括号不平衡`);
}

describe('S1 · IPC 载荷瘦身契约（方案红线 1，2026-10-22）', () => {
  const main = read('src/main/index.ts');

  test('S1-1 get-history：图片条目 thumbnail 替换 dataUrl 后下发', () => {
    const block = extractHandler(main, 'get-history');
    assert.match(block, /thumbnail\s*\?\s*\{\s*\.\.\.it,\s*dataUrl:\s*it\.thumbnail\s*\}/,
      'get-history 必须用 thumbnail 替换 dataUrl 再下发（全尺寸图不得出主进程）');
  });

  test('S1-2 pushHistory：history-updated 广播同款替换存在', () => {
    // 锚 pushHistory 方法定义（history-updated 通道字样在文件多处出现，如新 handler 注释）
    const anchor = main.indexOf('  pushHistory() {');
    assert.ok(anchor >= 0, '未找到 pushHistory 方法定义');
    const body = main.slice(anchor, anchor + 800);
    assert.match(body, /it\.type === 'image' && it\.thumbnail\s*\?\s*\{\s*\.\.\.it,\s*dataUrl:\s*it\.thumbnail\s*\}\s*:\s*it/,
      'pushHistory 广播必须同款 thumbnail 替换（与 get-history 同契约）');
  });
});

describe('S2 · 新 handler id-only（方案红线 2）', () => {
  const main = read('src/main/index.ts');

  test('S2-1 get-image-full 注册存在且 handler 体无路径形参消费', () => {
    const block = extractHandler(main, 'get-image-full');
    assert.ok(block.length > 0);
    // 只收 id：形参位不得是 filePath/rawPath 等路径语义名
    assert.doesNotMatch(block, /\b(filePath|rawPath|path)\b\s*\)/,
      'get-image-full 不得出现路径形参（id-only 契约）');
    assert.match(block, /type === 'image'/, '必须 find type===\'image\' 条目');
  });

  test('S2-2 get-file-preview 注册存在：主进程自查 path，渲染层不传路径', () => {
    const block = extractHandler(main, 'get-file-preview');
    assert.ok(block.length > 0);
    assert.match(block, /type === 'file'/, '必须 find type===\'file\' 条目');
    // path 只能取自条目对象内部（item.files/条目字段），不得消费第二个入参
    assert.doesNotMatch(block, /\(\s*event\s*,\s*[^)]*\b(filePath|rawPath)\b/,
      'handler 形参不得含 filePath/rawPath（路径必须主进程自查）');
  });

  test('S2-3 file-preview.ts 纯函数模块存在且无执行语义', () => {
    const p = path.join(ROOT, 'src', 'main', 'file-preview.ts');
    assert.ok(fs.existsSync(p), 'src/main/file-preview.ts 必须存在');
    const src = fs.readFileSync(p, 'utf8');
    assert.doesNotMatch(src, /\b(child_process|shell\.(open|exec|openPath|showItemInFolder)|eval\(|Function\()/,
      '预览模块严禁任何执行语义（红线 3）');
  });
});

describe('S3 · preload 桥签名 id-only（方案红线 2）', () => {
  const preload = read('src/renderer/preload.ts');

  test('S3-1 getImageFull 存在，签名只含 id', () => {
    assert.match(preload, /getImageFull:\s*\(id:\s*string\)/,
      'getImageFull(id: string) 签名只含 id');
    assert.match(preload, /invoke\('get-image-full',\s*id\)/,
      '通道只传 id');
  });

  test('S3-2 getFilePreview 存在，签名只含 id', () => {
    assert.match(preload, /getFilePreview:\s*\(id:\s*string\)/,
      'getFilePreview(id: string) 签名只含 id');
    assert.match(preload, /invoke\('get-file-preview',\s*id\)/,
      '通道只传 id');
  });
});
