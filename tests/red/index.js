/**
 * tests/red/index.js - 红灯测试目录入口
 *
 * 用途：`node --test tests/red/` 显式传目录时，Node v24 不做测试文件扫描、
 * 直接按 CJS require 目录 → 命中本 index 入口，再挂载红灯用例。
 *
 * 隔离纪律：全量门禁 glob `node --test tests/*.test.js` 不递归子目录、
 * 也不含本文件（index.js 非 *.test.js）→ 红灯组永不进全量门禁。
 */
require('./pet-menu-window.red.test.js');
require('./theme-border-title.red.test.js');
require('./background-pattern.red.test.js');
require('./tray-popup-anchor.red.test.js');
require('./tray-submenu-geometry.red.test.js');
require('./tray-height-pin.red.test.js');
require('./tray-flicker-single-resize.red.test.js');
require('./tray-menu-handshake.red.test.js');
require('./tray-menu-debug-toggle.red.test.js');
require('./preview-ipc.red.test.js');
require('./lightbox-render.red.test.js');
