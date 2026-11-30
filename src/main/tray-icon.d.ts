/** tray-icon.js 的 TS 面：allowJs 工程不发射 .js，声明与 copy-assets 搬运配套。 */
export const DEFAULT_ACCENT: string;
export function parseHex(input: unknown): string | null;
export function encodePNG(width: number, height: number, rgba: Buffer): Buffer;
export function drawTrayIconRGBA(size: number, hex: string | null | undefined): Buffer;
export function renderTrayIconPng(size: number, hex: string | null | undefined): Buffer;
