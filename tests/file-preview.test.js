'use strict';
/**
 * file-preview.test.js - get-file-preview 纯函数模块单测（2026-11-30）
 *
 * 配套：Docs/plan-图片放大与文件预览-2026-11-30.md T1b/T4。
 * 模式对齐 storage-cipher-encoding.test.js 直测缝：纯函数抽独立模块，
 * node:test 直测（不启 Electron）。
 *
 * 覆盖（plan §2 断言要点表「主进程纯函数」行）：
 *   classifyPreview 四路：白名单命中 → text；>64KB → meta；.exe → meta；
 *   NUL 嗅探命中 → meta（白名单被伪装文本绕过时按二进制处理）；
 *   readTextHead：50 行截断标记正确 / 空文件不抛 / 纯 NUL 返回 null；
 *   formatSize/formatTime 辅助纯函数。
 *
 * 运行：node --test tests/file-preview.test.js（进全量门禁 glob tests/*.test.js）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

let fp;
try {
  fp = require(path.join(__dirname, '..', 'dist', 'main', 'file-preview.js'));
} catch (err) {
  // 红灯兜底：模块尚未编译时给出明确失败（实现后此 describe 自然通过）
  fp = null;
}

describe('classifyPreview：分类纯函数（白名单 + 64KB 双条件）', () => {
  const withFp = (fn) => {
    if (!fp) return fn(); // 红灯阶段：断言本身会失败
    return fn();
  };

  test('T1 白名单命中且 ≤64KB → text', () => withFp(() => {
    const r = fp.classifyPreview('/d/notes/readme.md', 1024, Buffer.from('# title\nhello'));
    assert.equal(r.kind, 'text');
  }));

  test('T2 白名单命中但 >64KB → meta', () => withFp(() => {
    const r = fp.classifyPreview('/d/notes/big.log', 64 * 1024 + 1, Buffer.from('x'));
    assert.equal(r.kind, 'meta');
  }));

  test('T3 .exe 不在白名单 → meta（不读内容）', () => withFp(() => {
    const r = fp.classifyPreview('/d/app/tool.exe', 100, null);
    assert.equal(r.kind, 'meta');
    assert.match(String(r.ext || ''), /exe/i);
  }));

  test('T4 白名单命中但内容含 NUL（伪装文本）→ meta', () => withFp(() => {
    const buf = Buffer.from([0x23, 0x20, 0x74, 0x00, 0x69]); // "# t\0i"
    const r = fp.classifyPreview('/d/x/fake.txt', 5, buf);
    assert.equal(r.kind, 'meta', 'NUL 嗅探命中必须按二进制处理（红线 5）');
  }));

  test('T5 目录 path → meta（不支持目录预览，方案 §6）', () => withFp(() => {
    const r = fp.classifyPreview('/d/some/dir', 100, Buffer.from('x'), { isDirectory: true });
    assert.equal(r.kind, 'meta');
  }));
});

describe('readTextHead：读取纯函数（NUL 嗅探 + UTF-8 + 50 行裁剪）', () => {
  const withFp = (fn) => {
    if (!fp) return fn();
    return fn();
  };

  test('R1 前 50 行截断 + truncated 标记 + 行数估计', () => withFp(() => {
    const lines = [];
    for (let i = 1; i <= 80; i++) lines.push(`line-${i}`);
    const r = fp.readTextHead(Buffer.from(lines.join('\n')));
    assert.ok(r, '纯文本必须可读');
    const out = r.text.split('\n');
    assert.equal(out.length, 50, '只返回前 50 行');
    assert.equal(out[0], 'line-1');
    assert.equal(out[49], 'line-50');
    assert.equal(r.truncated, true, '须标记 truncated');
    assert.ok(r.totalLinesEst >= 80, 'totalLinesEst ≥ 实际行数');
  }));

  test('R2 不足 50 行不标 truncated', () => withFp(() => {
    const r = fp.readTextHead(Buffer.from('a\nb\nc'));
    assert.ok(r);
    assert.equal(r.truncated, false);
    assert.equal(r.text, 'a\nb\nc');
  }));

  test('R3 空文件不抛、返回空串非 null', () => withFp(() => {
    const r = fp.readTextHead(Buffer.alloc(0));
    assert.ok(r, '空文件应有结果');
    assert.equal(r.text, '');
    assert.equal(r.truncated, false);
  }));

  test('R4 纯 NUL 缓冲 → null（判二进制）', () => withFp(() => {
    const r = fp.readTextHead(Buffer.alloc(64, 0));
    assert.equal(r, null, '含 NUL 必须返回 null 按二进制处理');
  }));

  test('R5 超 64KB 截取到 64KB 上限', () => withFp(() => {
    const buf = Buffer.alloc(200 * 1024, 0x61); // 200KB 的 'a'
    const r = fp.readTextHead(buf);
    assert.ok(r);
    assert.ok(Buffer.byteLength(r.text) <= 64 * 1024, '返回文本不得超 64KB');
  }));
});

describe('formatSize / formatTime 辅助纯函数', () => {
  test('F1 formatSize 单位换算', () => {
    if (!fp) assert.fail('dist/main/file-preview.js 未编译（红灯预期）');
    assert.equal(fp.formatSize(512), '512 B');
    assert.equal(fp.formatSize(2048), '2.0 KB');
    assert.equal(fp.formatSize(3 * 1024 * 1024), '3.0 MB');
  });

  test('F2 formatTime 输出本地时间串', () => {
    if (!fp) assert.fail('dist/main/file-preview.js 未编译（红灯预期）');
    const s = fp.formatTime(new Date('2026-11-30T10:00:00').getTime());
    assert.ok(typeof s === 'string' && s.length > 0);
  });
});
