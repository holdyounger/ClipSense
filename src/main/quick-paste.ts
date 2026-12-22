/** 临时目标仅在主进程使用。没有目标时允许复制，但绝不猜测其他窗口。 */
import paste = require('./paste-bridge');

const bridge = new paste.PasteBridge();
interface Target {
  hwnd: number;
  pid: number;
  /** macOS 的 AXUIElement，持有至预览结束。 */
  window?: unknown;
  released?: boolean;
}

function bindMac() {
  const koffi = require('koffi');
  const ax = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  return {
    system: ax.func('void *AXUIElementCreateSystemWide()'),
    attribute: ax.func('int AXUIElementCopyAttributeValue(void *element, void *name, _Out_ void **value)'),
    pid: ax.func('int AXUIElementGetPid(void *element, int32 *pid)'),
    string: cf.func('void *CFStringCreateWithCString(void *allocator, const char *text, uint32 encoding)'),
    equal: cf.func('bool CFEqual(void *a, void *b)'),
    release: cf.func('void CFRelease(void *obj)'),
  };
}

let mac: ReturnType<typeof bindMac> | undefined;

function macTarget(): Target | null {
  if (!bridge.isAccessibilityTrusted()) return null;
  const api = mac ??= bindMac();
  const system = api.system();
  if (!system) return null;
  const read = (element: unknown, key: string) => {
    const name = api.string(null, key, 0x08000100); // kCFStringEncodingUTF8
    if (!name) return null;
    try {
      const out: unknown[] = [null];
      return api.attribute(element, name, out) === 0 ? out[0] : null;
    } finally { api.release(name); }
  };
  try {
    const app = read(system, 'AXFocusedApplication');
    if (!app) return null;
    try {
      const buf = Buffer.alloc(4);
      if (api.pid(app, buf) !== 0) return null;
      const pid = buf.readInt32LE();
      if (pid <= 0 || pid === process.pid) return null;
      const window = read(app, 'AXFocusedWindow');
      return window ? { hwnd: 0, pid, window } : null;
    } finally { api.release(app); }
  } finally { api.release(system); }
}

/** 在面板抢焦之前获取，避免把面板本身当作目标。 */
export function captureTarget(): Target | null {
  try {
    if (process.platform === 'darwin') return macTarget();
    if (process.platform !== 'win32') return null;
    const hwnd = bridge.captureForeground();
    const pid = hwnd && bridge.windowPid(hwnd);
    return pid && pid !== process.pid ? { hwnd, pid } : null;
  } catch { return null; }
}

export function releaseTarget(target: Target | null): void {
  if (!target || target.released) return;
  target.released = true;
  if (target.window) mac?.release(target.window);
}

function stillFocused(target: Target): boolean {
  if (target.released) return false;
  const current = captureTarget();
  if (!current) return false;
  try {
    if (current.pid !== target.pid) return false;
    return target.window
      ? !!current.window && !!mac?.equal(target.window, current.window)
      : current.hwnd === target.hwnd;
  } finally { releaseTarget(current); }
}

export async function pasteTarget(target: Target | null, write: () => boolean): Promise<boolean> {
  if (!target || target.released) return false;
  const result = await bridge.pasteTo(target.hwnd, {
    // Windows 仅允许从本应用恢复到原窗口；用户已切到其他窗口时不抢焦。
    beforeRestore: () => !target.released && bridge.windowPid(target.hwnd) === target.pid
      && (bridge.windowPid() === process.pid || stillFocused(target)),
    beforeSend: () => stillFocused(target) && write() && stillFocused(target),
  });
  return result.ok;
}
