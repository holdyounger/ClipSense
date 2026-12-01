/**
 * lightbox.ts - 图片放大 lightbox 与文件预览卡渲染（2026-11-30）
 *
 * 配套：Docs/产品方案-图片放大与文件预览-2026-11-30.md §4 + plan T2/T3。
 *
 * 职责与红线（方案 §7）：
 *   - 同窗口 overlay，不新建 BrowserWindow、不夺焦（主窗口 NOACTIVATE 不变）；
 *   - 打开置 overlay-active=true，关闭 finally 恢复「打开前原值」（Alt 穿透
 *     叠加态安全，非硬编码 false）；
 *   - 全尺寸图仅经 clipboardAPI.getImageFull(id) 单次 IPC 按需获取（id-only，
 *     渲染层永不传路径）；关闭 img.src='' 释放引用，不做预载/缓存；
 *   - 文件预览内容仅 textContent 渲染（永不 innerHTML/不执行）；
 *   - Esc 关闭由 main.ts 全局分发配合（lightbox 活跃时 stopImmediatePropagation，
 *     不触达搜索收起链路——见 main.ts keydown 处）。
 *
 * 脚本风格全局函数（对齐 renderer.ts 模式，经典 script 加载；index.html 引入）。
 */
'use strict';

// ==================== lightbox 状态（会话内单例） ====================

/** 当前打开的条目 id（载荷竞态判定：关闭后 invoke 结果到达即丢弃） */
let lightboxItemId: string | null = null;
/** 关闭函数引用（Esc/遮罩/✕ 三路径共用） */
let lightboxCloseFn: (() => void) | null = null;
/** Esc keydown 拦截器（document 级，先于 main.ts 搜索收起监听注册） */
let lightboxKeyHandler: ((e: KeyboardEvent) => void) | null = null;

/** 缩放常量（方案 §4.1：0.1×–8×，相对初始适配尺寸） */
const LIGHTBOX_MIN_SCALE = 0.1;
const LIGHTBOX_MAX_SCALE = 8;

interface LightboxImageItem {
  id: string;
  name?: string;
  width?: number;
  height?: number;
  size?: number;
  mimeType?: string;
}

/**
 * 读取 overlay-active「打开前原值」。
 * 基线来源（单点）：`window.__overlayWasActive`（main.ts 在 modifier-passthrough
 * 推送与 welcome overlay 开关时同步写入，见 main.ts 接线段）。
 */
function readOverlayActiveBaseline(): boolean {
  const w = window as unknown as { __overlayWasActive?: { value?: boolean } };
  return !!(w.__overlayWasActive && w.__overlayWasActive.value);
}

/**
 * 打开 lightbox（图片条目）。
 * 流程：记录 overlay 原值 → 建遮罩 → setOverlayActive(true) → invoke getImageFull(id)
 * → 填充 img；invoke 期间用户已关闭（竞态）→ 结果丢弃。
 */
function openLightbox(item: LightboxImageItem): void {
  if (!item || typeof item.id !== 'string') return;
  // 幂等：已打开则先关再开（重复点击 ⤢ 场景）
  if (lightboxCloseFn) closeLightbox();
  lightboxItemId = item.id;

  // 红线 4：打开前原值快照（Alt 穿透叠加态下为 true；恢复原值而非硬编码）
  const overlayWasActive = readOverlayActiveBaseline();

  const doc = document;
  const overlay = doc.createElement('div');
  overlay.id = 'lightboxOverlay';
  overlay.className = 'lightbox-overlay';

  const imgWrap = doc.createElement('div');
  imgWrap.className = 'lightbox-stage';

  const img = doc.createElement('img');
  img.className = 'lightbox-img';
  img.alt = item.name || 'image';
  (img as unknown as { draggable: boolean }).draggable = false;
  imgWrap.appendChild(img);

  const badge = doc.createElement('div');
  badge.className = 'lightbox-badge';
  badge.textContent = buildBadgeText(item, false, true);

  const toolbar = doc.createElement('div');
  toolbar.className = 'lightbox-toolbar';

  const copyBtn = doc.createElement('button');
  copyBtn.className = 'lightbox-btn lightbox-copy';
  copyBtn.textContent = '📋 复制';
  copyBtn.title = '回写系统剪贴板（主进程链路）';
  copyBtn.addEventListener('click', (e: Event) => {
    e.stopPropagation();
    const api = getApi();
    if (api && api.copyItem) {
      api.copyItem(item.id).then((r) => {
        if (r && r.ok) copyBtn.textContent = '✅ 已复制';
        else copyBtn.textContent = '❌ 复制失败';
        setTimeout(() => { copyBtn.textContent = '📋 复制'; }, 1200);
      }).catch(() => { /* 回写失败静默 */ });
    }
  });

  const closeBtn = doc.createElement('button');
  closeBtn.className = 'lightbox-btn lightbox-close';
  closeBtn.textContent = '✕';
  closeBtn.title = '关闭（Esc）';

  toolbar.appendChild(copyBtn);
  toolbar.appendChild(badge);
  toolbar.appendChild(closeBtn);

  overlay.appendChild(imgWrap);
  overlay.appendChild(toolbar);

  // ---- 缩放/平移与点击判定状态（须在 click 监听前声明） ----
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  /** 拖拽位移标记：pointermove 超阈值后置位，供 click 判定是否吞掉本次点击 */
  let dragMoved = false;
  const DRAG_CLICK_THRESHOLD = 3; // px，小于该位移视作普通点击而非平移
  /** pointerdown 命中图片标记：pointer capture 会把 click target 重定向到 stage，
   *  因此不能只看 click 的 target，必须记录按下时到底点在图片还是空白。 */
  let pointerStartedOnImg = false;

  // 点击非图片区域关闭：stage 铺满 overlay，其空白处的 click target 是 stage，
  // 不是 overlay（旧实现只判 overlay，导致点空白永远关不掉）。
  // 图片本身、工具条（target=toolbar/btn/badge）不关闭；
  // 拖拽平移结束后的 click 由 dragMoved 阈值吞掉，避免松手即误关。
  overlay.addEventListener('click', (e: Event) => {
    const target = e.target as Node | null;
    const shouldClose = target === overlay
      || (target === imgWrap && !pointerStartedOnImg && !dragMoved);
    // 每次 click 后复位两个标记，不把本次判定漏到下一次点击
    pointerStartedOnImg = false;
    dragMoved = false;
    if (shouldClose) closeLightbox();
  });

  const applyTransform = (): void => {
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  };

  const resetView = (): void => {
    scale = 1; tx = 0; ty = 0;
    applyTransform();
  };

  // 滚轮缩放：光标为锚点（锚点数学在容器坐标系做；0.1×–8×）
  imgWrap.addEventListener('wheel', (e) => {
    const me = e as WheelEvent;
    if (typeof me.preventDefault === 'function') me.preventDefault();
    const factor = me.deltaY < 0 ? 1.15 : 1 / 1.15;
    const next = Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, scale * factor));
    if (next === scale) return;
    const rect = imgWrap.getBoundingClientRect();
    const cx = (me.clientX || rect.width / 2) - rect.left - rect.width / 2;
    const cy = (me.clientY || rect.height / 2) - rect.top - rect.height / 2;
    // 保持锚点视觉位置不动：t' = c - (c - t) * (next/scale)
    const ratio = next / scale;
    tx = cx - (cx - tx) * ratio;
    ty = cy - (cy - ty) * ratio;
    scale = next;
    if (scale <= 1) resetView(); // ≤1× 复位居中（方案 §4.1）
    else applyTransform();
  });

  // 拖拽平移（pointer capture）
  imgWrap.addEventListener('pointerdown', (e) => {
    const pe = e as PointerEvent;
    dragging = true;
    dragMoved = false; // 新一次按压重新判定，避免上一次拖拽标记残留
    pointerStartedOnImg = pe.target === img; // capture 会改 click target，按下目标才是真相
    lastX = pe.clientX || 0;
    lastY = pe.clientY || 0;
    if (typeof imgWrap.setPointerCapture === 'function' && pe.pointerId !== undefined) {
      try { (imgWrap as HTMLElement).setPointerCapture(pe.pointerId); } catch (_) { /* 桩/老内核忽略 */ }
    }
  });
  imgWrap.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const pe = e as PointerEvent;
    const dx = (pe.clientX || 0) - lastX;
    const dy = (pe.clientY || 0) - lastY;
    if (Math.abs(dx) > DRAG_CLICK_THRESHOLD || Math.abs(dy) > DRAG_CLICK_THRESHOLD) {
      dragMoved = true;
    }
    tx += dx;
    ty += dy;
    lastX = pe.clientX || 0;
    lastY = pe.clientY || 0;
    applyTransform();
  });
  const endDrag = (): void => { dragging = false; };
  imgWrap.addEventListener('pointerup', endDrag);
  imgWrap.addEventListener('pointercancel', endDrag);

  // ---- Esc 拦截（先注册=先触发；红线 6：stopImmediatePropagation 阻断
  // 同 document 上后注册的 handleSearchEscape 等监听，Esc 只关 lightbox） ----
  lightboxKeyHandler = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' || e.keyCode === 27) {
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      if (typeof e.preventDefault === 'function') e.preventDefault();
      closeLightbox();
    }
  };
  doc.addEventListener('keydown', lightboxKeyHandler);

  // ---- 装载 + overlay-active 置位 ----
  doc.body.appendChild(overlay);
  const api = getApi();
  if (api && api.setOverlayActive) api.setOverlayActive(true);

  // ---- 关闭链（finally 语义：无论何路径都恢复原值 + 释放引用） ----
  const close = (): void => {
    // 幂等：重复调用（Esc 与 ✕ 同帧触发等）只执行一次
    if (lightboxCloseFn !== close) return;
    lightboxCloseFn = null;
    lightboxItemId = null;
    if (lightboxKeyHandler) {
      doc.removeEventListener('keydown', lightboxKeyHandler);
      lightboxKeyHandler = null;
    }
    img.src = ''; // 内存策略：释放全尺寸图引用（下次打开重新 invoke）
    if (overlay.parentNode && typeof overlay.parentNode.removeChild === 'function') {
      overlay.parentNode.removeChild(overlay);
    }
    // 红线 4：恢复「打开前原值」（try/finally——即使释放/移除抛错也执行恢复）
    try {
      if (api && api.setOverlayActive) api.setOverlayActive(overlayWasActive);
    } catch (_) { /* IPC fire-and-forget，恢复失败不阻塞 */ }
    lightboxCloseRef = null;
  };
  lightboxCloseRef = close;
  lightboxCloseFn = close;
  closeBtn.addEventListener('click', (e: Event) => {
    e.stopPropagation();
    closeLightbox();
  });

  // ---- 按需取全尺寸图（id-only；竞态：已关闭即丢弃） ----
  if (api && api.getImageFull) {
    api.getImageFull(item.id).then((res) => {
      // 载荷竞态：invoke 期间用户已关闭 → 丢弃结果
      if (lightboxItemId !== item.id || !overlay.isConnected) return;
      if (!res || !res.ok || !res.dataUrl) {
        badge.textContent = res && res.error ? `加载失败：${res.error}` : '加载失败';
        return;
      }
      img.src = res.dataUrl;
      badge.textContent = buildBadgeText(
        { id: item.id, name: item.name, width: res.width, height: res.height, size: res.size },
        !!res.downsampled,
        false
      );
    }).catch(() => {
      if (lightboxItemId === item.id) badge.textContent = '加载失败';
    });
  }
}

/** clipboardAPI 访问（类型化窄化，避免全文件 Window 断言重复） */
function getApi(): {
  getImageFull?: (id: string) => Promise<{ ok?: boolean; dataUrl?: string; width?: number; height?: number; mimeType?: string; size?: number; downsampled?: boolean; error?: string }>;
  setOverlayActive?: (a: boolean) => void;
  copyItem?: (id: string) => Promise<{ ok?: boolean; error?: string }>;
  getFilePreview?: (id: string) => Promise<FilePreviewResult>;
  openPath?: (path: string) => Promise<{ ok?: boolean; error?: string }>;
  openFileLocation?: (path: string) => Promise<{ ok?: boolean; error?: string } | null>;
} | null {
  const w = window as unknown as { clipboardAPI?: object };
  return (w.clipboardAPI as typeof getApi extends () => infer R ? R : never) || null;
}

/** 关闭函数当前引用（closeLightbox 出口消费） */
let lightboxCloseRef: (() => void) | null = null;
/** 角标文案：尺寸 + 大小 + 降采样标记（D1A） */
function buildBadgeText(item: LightboxImageItem, downsampled: boolean, loading: boolean): string {
  const parts: string[] = [];
  if (loading) parts.push('加载中…');
  if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
  if (typeof item.size === 'number' && item.size > 0) {
    const kb = item.size / 1024;
    parts.push(kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`);
  }
  if (downsampled) parts.push('已降采样');
  return parts.join(' · ');
}

/** 关闭 lightbox（Esc/遮罩/✕ 共用出口；未打开时幂等空转） */
function closeLightbox(): void {
  if (lightboxCloseRef) lightboxCloseRef();
  lightboxCloseRef = null;
  lightboxCloseFn = null;
  lightboxItemId = null;
}

/** lightbox 是否活跃（main.ts Esc 分发用） */
function isLightboxActive(): boolean {
  return !!document.getElementById('lightboxOverlay');
}

// ==================== 文件预览卡（T3） ====================

/** get-file-preview 返回形态（与主进程 handler 对齐） */
interface FilePreviewResult {
  ok?: boolean;
  kind?: 'text' | 'meta';
  name?: string;
  ext?: string;
  size?: number;
  mtime?: number;
  text?: string;
  truncated?: boolean;
  totalLinesEst?: number;
  error?: string;
  fileCount?: number;
}

/**
 * 预览卡渲染纯缝（供 renderer.ts file builder 与测试使用）：
 * 内容仅 textContent 填充（红线 3），返回卡片元素并挂到 host。
 */
function renderFilePreviewCard(host: HTMLElement, res: FilePreviewResult): HTMLElement {
  const card = document.createElement('div');
  card.className = 'file-preview-card';

  const head = document.createElement('div');
  head.className = 'file-preview-head';
  const nameEl = document.createElement('span');
  nameEl.className = 'file-preview-name';
  nameEl.textContent = res.name || '(unknown)';
  const badgeEl = document.createElement('span');
  badgeEl.className = 'file-preview-badge';
  badgeEl.textContent = res.kind === 'text' ? 'TEXT' : String(res.ext || 'FILE').toUpperCase();
  head.appendChild(nameEl);
  head.appendChild(badgeEl);
  card.appendChild(head);

  const metaEl = document.createElement('div');
  metaEl.className = 'file-preview-meta';
  const metaParts: string[] = [];
  if (typeof res.size === 'number') metaParts.push(formatSize(res.size));
  if (typeof res.mtime === 'number') metaParts.push(formatTime(res.mtime));
  if (typeof res.fileCount === 'number' && res.fileCount > 1) {
    metaParts.push(`共 ${res.fileCount} 个文件，当前第 1 个`);
  }
  metaEl.textContent = metaParts.join(' · ');
  card.appendChild(metaEl);

  if (res.ok === false) {
    // 兜底卡：失败原因（对齐 open-file-location 文案风格）
    const errEl = document.createElement('div');
    errEl.className = 'file-preview-error';
    errEl.textContent = res.error || '预览失败';
    card.appendChild(errEl);
    host.appendChild(card);
    return card;
  }

  if (res.kind === 'text') {
    const pre = document.createElement('pre');
    pre.className = 'preview--file-text';
    // 红线 3：文件内容只经 textContent（永不 innerHTML、永不执行）
    pre.textContent = String(res.text || '');
    card.appendChild(pre);
    if (res.truncated) {
      const tip = document.createElement('div');
      tip.className = 'file-preview-truncated';
      tip.textContent = `已截断：仅显示前 50 行（共约 ${res.totalLinesEst || '?'} 行，上限 64KB）`;
      card.appendChild(tip);
    }
  } else {
    // meta 卡：元信息 + 打开/打开位置按钮（动作经回调注入，卡片不持 path）
    const btnRow = document.createElement('div');
    btnRow.className = 'file-preview-actions';
    const openBtn = document.createElement('button');
    openBtn.className = 'file-preview-open';
    openBtn.textContent = '打开';
    const locBtn = document.createElement('button');
    locBtn.className = 'file-preview-loc';
    locBtn.textContent = '打开位置';
    const w = window as unknown as {
      __filePreviewActions?: (action: 'open' | 'locate', card: HTMLElement) => void;
    };
    openBtn.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      if (w.__filePreviewActions) w.__filePreviewActions('open', card);
    });
    locBtn.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      if (w.__filePreviewActions) w.__filePreviewActions('locate', card);
    });
    btnRow.appendChild(openBtn);
    btnRow.appendChild(locBtn);
    card.appendChild(btnRow);
  }

  host.appendChild(card);
  return card;
}

// ==================== 大小/时间格式化（与主进程 file-preview 纯函数同构；
// 渲染层不 require 主进程模块——经典 script 边界，双实现保持一致口径） ====================

/** 大小人性化（预览卡 meta 行） */
function formatSize(bytes: number): string {
  if (!(typeof bytes === 'number') || !isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 修改时间人性化（预览卡 meta 行） */
function formatTime(ms: number): string {
  if (!(typeof ms === 'number') || !isFinite(ms)) return '';
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ==================== 全局暴露（main.ts / renderer.ts 消费） ====================

if (typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>;
  w.openLightbox = openLightbox;
  w.closeLightbox = closeLightbox;
  w.isLightboxActive = isLightboxActive;
  w.renderFilePreviewCard = renderFilePreviewCard;
}
if (typeof module !== 'undefined') {
  module.exports = { openLightbox, closeLightbox, isLightboxActive, renderFilePreviewCard };
}
