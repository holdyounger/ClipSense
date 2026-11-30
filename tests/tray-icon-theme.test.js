/**
 * tray-icon-theme.test.js - B 版托盘图标 + 主题色实时切换（2026-11-30 小M）
 *
 * 覆盖：① 静态守卫（生成器共用、1x/2x 双表示、换色 hook、构建搬运）；
 *      ② 真跑 dist/main/tray-icon.js 的 PNG 输出（形状/颜色/非法色兜底）；
 *      ③ 从 dist/main/index.js 提取 _buildTrayImage / _applyTrayIconTheme 方法体，
 *         在沙箱里验证按主题色着色 + setImage 热更新 + 销毁态跳过。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** 仅解 filter=0 的自产 PNG（生成器只用这一种 filter）。 */
function decodePNG(buf) {
  let off = 8, width = 0, height = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(off + 8);
      height = buf.readUInt32BE(off + 12);
    }
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    raw.copy(px, y * width * 4, y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1));
  }
  return {
    width, height,
    at(x, y) {
      const i = (y * width + x) * 4;
      return [px[i], px[i + 1], px[i + 2], px[i + 3]];
    },
  };
}

/** 从 dist/main/index.js 按大括号配对提取类方法体（不含首尾大括号）。 */
function pickMethod(name) {
  const src = read('dist/main/index.js');
  const from = src.indexOf(`    ${name}(`);
  assert.ok(from >= 0, 'dist 中应有 ' + name);
  const open = src.indexOf('{', from);
  let depth = 0, i = open;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  assert.ok(i > open && depth === 0, name + ' 大括号配对');
  return src.slice(open + 1, i);
}

describe('B 版托盘图标 + 主题色切换', () => {
  test('静态守卫：生成器共用 / 双分辨率 / 换色 hook / 构建搬运', () => {
    for (const p of ['src/main/index.ts', 'dist/main/index.js']) {
      const src = read(p);
      assert.match(src, /renderTrayIconPng\(16, hex\)/, p + ' 1x 生成');
      assert.match(src, /renderTrayIconPng\(32, hex\)/, p + ' 2x 生成');
      assert.match(src, /addRepresentation\(\{ scaleFactor: 1/, p + ' 1x 表示');
      assert.match(src, /addRepresentation\(\{ scaleFactor: 2/, p + ' 2x 表示');
      assert.match(src, /_applyTrayIconTheme\(state\.themeColor\)/, p + ' 换色 hook');
      assert.match(src, /this\.tray\.setImage\(this\._buildTrayImage\(hex\)\)/, p + ' 图标热更新');
    }
    assert.match(read('src/main/index.ts'), /setImage: \(image: unknown\) => void;/, '托盘接口含 setImage');
    assert.match(read('scripts/copy-assets.js'), /MAIN_HELPERS = \['tray-icon\.js'\]/, '构建搬运共享生成器');
    assert.match(read('scripts/gen-icon.js'), /require\('\.\.\/src\/main\/tray-icon\.js'\)/, '静态资源由共享生成器产出');
  });

  test('PNG 像素：圆角方块 + 白色 C，无多余细节', () => {
    const lib = require(path.join(ROOT, 'dist/main/tray-icon.js'));
    const png = lib.renderTrayIconPng(16, null);
    const img = decodePNG(png);
    assert.strictEqual(img.width, 16);
    assert.strictEqual(img.height, 16);
    assert.deepStrictEqual(img.at(8, 8), [108, 92, 231, 255], '方块中心默认紫');
    assert.deepStrictEqual(img.at(4, 8), [255, 255, 255, 255], 'C 左侧笔画');
    assert.deepStrictEqual(img.at(11, 8), [108, 92, 231, 255], 'C 右侧开口');
    assert.strictEqual(img.at(2, 2)[3], 0, '左上圆角透明');
    // 只应出现两种颜色：底板色与白色 C（旧版还有深紫描边 + 半透明白线）
    const colors = new Set();
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const [r, g, b, a] = img.at(x, y);
        if (a > 0) colors.add(`${r},${g},${b},${a}`);
      }
    }
    assert.deepStrictEqual([...colors].sort(), ['108,92,231,255', '255,255,255,255'], '仅两层颜色');
  });

  test('主题色生效；非法色回落默认；2x 同图案', () => {
    const lib = require(path.join(ROOT, 'dist/main/tray-icon.js'));
    const themed = decodePNG(lib.renderTrayIconPng(16, '#22A06B'));
    assert.deepStrictEqual(themed.at(8, 8), [0x22, 0xa0, 0x6b, 255], '主题色替换主体');
    const fallback = decodePNG(lib.renderTrayIconPng(16, 'not-a-color'));
    assert.deepStrictEqual(fallback.at(8, 8), [108, 92, 231, 255], '非法色回落默认紫');

    const hi = decodePNG(lib.renderTrayIconPng(32, '#ff0000'));
    assert.deepStrictEqual(hi.at(16, 16), [255, 0, 0, 255], '2x 底板同色');
    assert.deepStrictEqual(hi.at(8, 16), [255, 255, 255, 255], '2x C 笔画同位');
    assert.strictEqual(hi.at(4, 4)[3], 0, '2x 圆角透明');
  });

  test('运行时：按当前主题色生成 1x/2x，并在 setImage 上热更新', () => {
    const normalizeHex = (s) => (typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : null);
    const pngs = [];
    const render = (size, hex) => { const b = Buffer.from(`${size}:${hex}`); pngs.push(b); return b; };
    const nativeImage = {
      createFromBuffer(buf) {
        return { buf, reps: [], addRepresentation(r) { this.reps.push(r); } };
      },
    };
    const mk = new Function(
      'normalizeHex', 'TRAY_ICON_DEFAULT_ACCENT', 'renderTrayIconPng', 'nativeImage',
      `return function (hexOverride) { ${pickMethod('_buildTrayImage')} };`
    )(normalizeHex, '#6c5ce7', render, nativeImage);
    const apply = new Function(`return function (hex) { ${pickMethod('_applyTrayIconTheme')} };`)();

    let sets = 0;
    let destroyed = false;
    const app = {
      _getThemeColor: () => '#ff0000',
      _buildTrayImage: mk,
      tray: {
        isDestroyed: () => destroyed,
        setImage(img) { sets++; this.img = img; },
      },
    };

    const img = mk.call(app);
    assert.deepStrictEqual(img.reps.map((r) => r.scaleFactor), [1, 2], '1x/2x 双表示');
    assert.strictEqual(pngs[0].toString(), '16:#ff0000', '取自当前主题色');
    assert.strictEqual(pngs[1].toString(), '32:#ff0000');

    const overridden = mk.call(app, '#00ff00');
    assert.strictEqual(pngs[2].toString(), '16:#00ff00', '覆盖色优先（实时换色）');
    assert.strictEqual(overridden.reps.length, 2);

    apply.call(app, '#0000ff');
    assert.strictEqual(sets, 1, '换色触发一次 setImage');
    assert.strictEqual(pngs[4].toString(), '16:#0000ff');

    destroyed = true;
    apply.call(app, '#ffffff');
    assert.strictEqual(sets, 1, '销毁态跳过热更新');
  });
});
