/**
 * gen-icon.js - 生成托盘 / 应用静态 PNG（无第三方依赖，纯 Node）
 *
 * 绘图实现抽到 src/main/tray-icon.js，供本脚本与主进程运行时共用：
 *   B 版字母徽标（主题色圆角方块 + 白色 C），按主题色着色。
 *   默认色 #6c5ce7；主进程换色时直接内存生成，不重写这些静态文件。
 *
 * 用法：node scripts/gen-icon.js
 * 输出：src/renderer/tray-icon.png（16x16）、tray-icon@2x.png（32x32）
 * 应用主图标 app-icon.png 由 scripts/create-cartoon-logo.py 维护，本脚本不再覆盖。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { renderTrayIconPng } = require('../src/main/tray-icon.js');

function main() {
  const outDir = path.join(__dirname, '..', 'src', 'renderer');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const sizes = [
    { name: 'tray-icon.png', size: 16 },
    { name: 'tray-icon@2x.png', size: 32 },
  ];

  for (const { name, size } of sizes) {
    const outPath = path.join(outDir, name);
    fs.writeFileSync(outPath, renderTrayIconPng(size, null));
    console.log(`✅ 生成 ${outPath} (${size}x${size})`);
  }
}

main();
