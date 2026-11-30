/**
 * tray-icon.js - 托盘图标生成（B 版字母徽标 + 主题色实时着色）
 *
 * 设计（2026-11-30 小M）：放弃 16px 下必然糊掉的剪贴板描边/夹子/内容线，
 * 改成两层高对比形状——
 *   ① 圆角方块底（主题色填充，16px 下边缘清楚）
 *   ② 白色 C 字母（粗描边 + 右侧开口，来自 ClipSense 首字母）
 * 全图按 16 单位网格定义，任意尺寸用同一套坐标缩放；不写死紫色，
 * 由调用方传主题色（null/非法 → DEFAULT_ACCENT）。
 *
 * 该文件是普通 CommonJS JS：① scripts/gen-icon.js 直接 require 生成静态资源；
 * ② copy-assets.js 复制到 dist/main 供主进程 require（tsc 只编 .ts，不搬运 .js）。
 */
'use strict';

const zlib = require('zlib');

const DEFAULT_ACCENT = '#6c5ce7';

/** 便捷色号归一：只收 6 位十六进制，返回小写带 #；非法返回 null。 */
function parseHex(input) {
  if (typeof input !== 'string') return null;
  const m = /^#?([0-9a-f]{6})$/i.exec(input.trim());
  return m ? '#' + m[1].toLowerCase() : null;
}

function hexToRgb(input) {
  const hex = parseHex(input) || DEFAULT_ACCENT;
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/** 手写 PNG 编码（RGBA / filter=0），无第三方依赖。 */
function encodePNG(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdrData),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 按 16 单位网格画 B 版徽标到 RGBA 缓冲。
 * 底板：x∈[2,14)、y∈[2,14)，四角半径 3 单位圆角。
 * 字母：以 (8,8) 为圆心、半径 3.1、线宽约 1.8 的 C，右侧 ±0.72rad 开口。
 */
function drawTrayIconRGBA(size, hex) {
  const sc = size / 16;
  const rgba = Buffer.alloc(size * size * 4);
  const [r, g, b] = hexToRgb(hex);

  function setPx(x, y, cr, cg, cb, alpha) {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const idx = (y * size + x) * 4;
    rgba[idx] = cr;
    rgba[idx + 1] = cg;
    rgba[idx + 2] = cb;
    rgba[idx + 3] = alpha;
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ux = (x + 0.5) / sc;
      const uy = (y + 0.5) / sc;
      // 圆角矩形：四角用圆心 (5,5)/(11,5)/(5,11)/(11,11) 半径 3 裁边
      if (ux < 2 || ux >= 14 || uy < 2 || uy >= 14) continue;
      const cx = ux < 5 ? 5 : ux > 11 ? 11 : ux;
      const cy = uy < 5 ? 5 : uy > 11 ? 11 : uy;
      if ((ux - cx) ** 2 + (uy - cy) ** 2 > 9) continue;
      setPx(x, y, r, g, b, 255);

      // 白色 C：圆环带 + 右侧开口（负形），只落在底板范围内
      const dx = ux - 8;
      const dy = uy - 8;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 2.2 || dist > 4.0) continue;
      const angle = Math.atan2(dy, dx);
      if (Math.abs(angle) < 0.72) continue; // 右侧留缺口
      setPx(x, y, 255, 255, 255, 255);
    }
  }

  return rgba;
}

/** 生成 PNG Buffer；size 建议 16 / 32（同一套网格）。 */
function renderTrayIconPng(size, hex) {
  const n = Math.max(1, Math.floor(Number(size) || 16));
  return encodePNG(n, n, drawTrayIconRGBA(n, hex));
}

module.exports = {
  DEFAULT_ACCENT,
  parseHex,
  encodePNG,
  drawTrayIconRGBA,
  renderTrayIconPng,
};
