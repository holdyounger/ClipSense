/**
 * storage.ts - 剪贴板历史持久化模块
 *
 * 职责：
 *   1. 将 ClipboardMonitor 的 history 数组持久化到磁盘（重启不丢失）
 *   2. 使用 Electron safeStorage（OS 钥匙串托管密钥）加密落盘
 *   3. 图片等大二进制内容分离存为独立加密文件，history.json 只存引用
 *
 * 存储结构（userData 目录下）：
 *   clipboard-history.json       —— 历史元数据（加密后的 JSON 字符串）
 *   clip-images/<id>.bin         —— 图片数据文件（加密后的字节）
 *
 * 设计要点：
 *   - 原子写：先写 .tmp 再 rename，避免写一半崩溃损坏
 *   - 图片分离：dataUrl(base64) 不塞进主 JSON，避免单文件膨胀
 *   - 加密：safeStorage.encryptString / decryptString（密钥由 OS 托管，不落地）
 *
 * 注意：safeStorage 在 WSL2 等无钥匙串后端的环境下不可用，本模块不做降级，
 *       遇到不可用会抛错由上层处理（目标环境为真实 Windows）。
 *
 * TS 迁移（2026-09-30，第四批）：主进程 class 模块，export 直出（require 加载，
 * 与 trigger-anim.ts / window-opacity.ts 同款）。
 */

import { app, safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

/** 剪贴板历史条目（四类型联合的公共字段 + 各自可选字段） */
interface StorageItem {
  id: string;
  type?: 'text' | 'image' | 'file' | 'rich-text';
  timestamp: number;
  length?: number;
  count?: number;
  text?: string;
  html?: string;
  plainText?: string;
  dataUrl?: string;
  imageFile?: string;
  mimeType?: string;
  path?: string;
  name?: string;
  files?: Array<{ path?: string }>;
  links?: string[];
  width?: number;
  height?: number;
  tags?: string[];
  /** 置顶标记（2026-11-11 FR3）：随加密持久化链路落盘，重启保留 */
  pinned?: boolean;
  pinnedAt?: number;
  /** 习惯统计（2026-12-16 习惯常用面板）：随加密主 JSON 落盘，供常用面板 frecency 排序 */
  usage?: { copy: number; paste: number; lastCopyAt: number; lastPasteAt: number };
  /** 用户备注（2026-12-16 手边面板）：挂条目、全视图可见，随加密主 JSON 落盘 */
  note?: string;
  /** 软删除时间（2026-12-16 回收站）：仅回收站条目带此字段，主历史不含 */
  trashedAt?: number;
  /** 待办数据（2026-12-01 剪贴板转 Todo）：复用条目字段，随加密主 JSON 落盘，零新存储设施 */
  todo?: {
    title: string;
    dueText: string;
    dueLabel: string;
    /** 绝对到期时间 epoch ms（2026-12-03）：仅类型透传，展示层据此随当前时间动态推导 */
    dueAt?: number;
    priority: 'low' | 'medium' | 'high';
    tags: string[];
    completed: boolean;
    createdAt: number;
    sourceLine?: number;
    /** 到时间通知（2026-12-07 待办到期提醒）：true 提醒 / false 不提醒 / 缺省 = 有数值 dueAt 即提醒（存量兼容） */
    notify?: boolean;
    /** 已提醒的生效时间点（2026-12-07）：去重键，每个生效时间点只提醒一次；仅主进程写 */
    remindedFor?: number;
    /** 稍后提醒时间 epoch ms（2026-12-07）：≥ dueAt 时取代 dueAt 成为生效时间；仅主进程写 */
    snoozeUntil?: number;
  };
  /**
   * 条目来源（2026-12-07 待办手动添加）：'manual' = 手动新建待办的宿主条目，仅待办视图可见。
   * 随加密主 JSON 落盘；不进内容去重集合、不参与启动迁移，清空历史与 LRU 裁剪均保留（spec §3-1 / §3-2）。
   */
  origin?: 'manual';
  /** 展开状态持久化到 item 对象：列表重渲染传入同一引用，状态不丢 */
  _expanded?: boolean;
}

/** 构造参数（storage.js 原版 options 形态） */
interface StorageOptions {
  metaFile?: string;
  imageDir?: string;
  enableEncryption?: boolean;
  maxHistory?: number;
}

/** 存储目录对（_ensureDirs 返回） */
interface StorageDirs {
  base: string;
  imageDir: string;
}

/** 标签设置（总开关 + 逐标签开关，2026-09-09） */
/** 筛选直达项配置（2026-12-07 调研落地）：扁平键独立存储，托盘「界面·筛选直达项」可配。
 *  快捷键语义：quickAccessImage / quickAccessLink / quickAccessFile / quickAccessPinned。
 *  默认值（对齐调研拍板）：图片/链接 true，文件/置顶 false —— 文件/置顶撤出直达组，
 *  但浮层 chip 保留；老用户升级后直达组三按钮变两按钮属预期变化。 */
interface QuickAccessConfig {
  image: boolean;
  link: boolean;
  file: boolean;
  pinned: boolean;
}

/** 主面板 UI 元素显隐配置（2026-12-07 小M 拍板）：扁平键独立存储，托盘「界面·面板元素」可配。
 *  快捷键语义：showStatsBadge（统计徽章）/ showDateGroups（日期分组头）/ showTagChips（条目标签片）。
 *  默认全 true —— 三元素本就常驻显示，老用户升级后无感。 */
interface PanelUiConfig {
  showStatsBadge: boolean;
  showDateGroups: boolean;
  showTagChips: boolean;
}

interface TagSettings {
  enabled: boolean;
  tags: Record<string, boolean>;
}

/** 自动打标签默认设置（v2 2026-09-10 扩到 12 类，全部默认开） */
const DEFAULT_TAG_SETTINGS: TagSettings = {
  enabled: true,
  tags: {
    link: true, email: true, otp: true, snippet: true, sensitive: true,
    vuln: true, cmd: true, stack: true, config: true,
    ip: true, hash: true, path: true,
  },
};

/**
 * 剪贴板历史持久化
 */
class HistoryStorage {
  /** 主 JSON 文件名 */
  metaFile: string;
  /** 图片目录名 */
  imageDir: string;
  /** 是否启用加密（默认 true） */
  enableEncryption: boolean;
  /** 历史上限（供外部读取默认值，实际裁剪由 ClipboardMonitor 控制） */
  maxHistory: number;

  constructor(options: StorageOptions = {}) {
    this.metaFile = options.metaFile || 'clipboard-history.json';
    this.imageDir = options.imageDir || 'clip-images';
    this.enableEncryption = options.enableEncryption !== false;
    this.maxHistory = options.maxHistory || 500;
  }

  /**
   * 获取存储根目录（app.getPath('userData')），确保目录存在
   */
  private _ensureDirs(): StorageDirs {
    const base = app.getPath('userData');
    const imageDir = path.join(base, this.imageDir);
    if (!fs.existsSync(imageDir)) {
      fs.mkdirSync(imageDir, { recursive: true });
    }
    return { base, imageDir };
  }

  /**
   * 检查加密能力是否可用
   */
  isEncryptionAvailable(): boolean {
    if (!this.enableEncryption) return false;
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  /**
   * 密文编码（2026-11-03 静态纯函数，node:test 直测）：Buffer → 'b64:'+base64。
   * safeStorage 是 electron 运行时 API 不可直测，编解码层抽出即为可测缝。
   */
  static encodeCipher(buf: Buffer): string {
    return 'b64:' + buf.toString('base64');
  }

  /**
   * 密文解码（三态）：① 'b64:' 前缀 → base64；② 无前缀纯偶长 hex → 存量格式
   * 兼容（2026-11-03 前磁盘数据）；③ 其余（明文 JSON 等）→ 抛 unrecognized，
   * 调用方（load）既有 catch 走明文兜底——行为与改造前一致。
   */
  static decodeCipher(s: string): Buffer {
    if (s.startsWith('b64:')) {
      return Buffer.from(s.slice(4), 'base64');
    }
    if (s.length > 0 && s.length % 2 === 0 && /^[0-9a-f]+$/i.test(s)) {
      return Buffer.from(s, 'hex');
    }
    throw new Error(`unrecognized cipher encoding (len=${s.length})`);
  }

  /**
   * 加密一个字符串 → 带编码标记的密文字符串（2026-11-03 hex→base64：
   * hex 每字节膨胀 2 字符=100%，base64 仅 ~33%；实测主历史文件 2.38MB
   * 真实数据 ~1.2MB。`b64:` 前缀区分新格式，存量 hex 经 decodeCipher 兼容读取，
   * 首次 save 全量重写自然迁移。）
   */
  encryptString(plain: string): string {
    const buf = safeStorage.encryptString(plain);
    return HistoryStorage.encodeCipher(buf);
  }

  /**
   * 解密封文字符串 → 原始字符串（编码识别见 decodeCipher；三态：b64:/存量 hex/抛错）
   */
  decryptString(cipher: string): string {
    const buf = HistoryStorage.decodeCipher(cipher);
    return safeStorage.decryptString(buf);
  }

  /**
   * 加密一个 Buffer（用于图片等二进制）→ Buffer
   */
  encryptBuffer(plain: Buffer): Buffer {
    return safeStorage.encryptString(plain.toString('base64'));
  }

  /**
   * 解密 Buffer → 原始 Buffer
   */
  decryptBuffer(cipher: Buffer): Buffer {
    const b64 = safeStorage.decryptString(cipher);
    return Buffer.from(b64, 'base64');
  }

  /**
   * 原子写文件（tmp + rename）
   */
  private _atomicWrite(filePath: string, data: Buffer | string): void {
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  }

  /**
   * 将 history 数组持久化到磁盘
   *
   * 图片条目的 dataUrl 会被抽离 → 单独加密写入 clip-images/<id>.bin，
   * 元数据里用 { imageFile } 引用替换 dataUrl，避免主 JSON 膨胀。
   */
  save(history: StorageItem[]): void {
    const { imageDir } = this._ensureDirs();
    const encrypt = this.isEncryptionAvailable();

    // 收集需要保留的图片文件 id（用于清理孤儿文件）
    const liveImageIds = new Set<string>();

    // 预处理：抽离图片 dataUrl，序列化其余字段
    const metaItems = history.map((item: StorageItem) => {
      if (item.type === 'image' && item.dataUrl) {
        const imageFile = `${item.id}.bin`;
        liveImageIds.add(item.id);
        // 抽离 dataUrl，避免主 JSON 膨胀
        const { dataUrl, ...rest } = item;
        return { ...rest, imageFile };
      }
      return item;
    });

    // 1. 写图片数据文件
    for (const item of history) {
      if (item.type === 'image' && item.dataUrl) {
        const filePath = path.join(imageDir, `${item.id}.bin`);
        // dataUrl 形如 "data:image/png;base64,xxxx"，取 base64 部分
        const b64 = item.dataUrl.includes(',') ? item.dataUrl.split(',')[1] : item.dataUrl;
        const raw = Buffer.from(b64, 'base64');
        const payload = encrypt ? this.encryptBuffer(raw) : raw;
        this._atomicWrite(filePath, payload);
      }
    }

    // 2. 清理孤儿图片文件（历史里已删除但仍残留磁盘的）
    this._cleanOrphanImages(liveImageIds);

    // 3. 写主 JSON（内容统一为字符串：密文 hex 或明文 JSON）
    const json = JSON.stringify(metaItems, null, 2);
    const payload = encrypt ? this.encryptString(json) : json;
    const metaPath = path.join(app.getPath('userData'), this.metaFile);
    this._atomicWrite(metaPath, payload);
  }

  /**
   * 回收站文件名（2026-12-16）：与主历史分离，避免软删除条目污染主 JSON 的
   * 图片抽离/孤儿清理链路。图片 dataUrl 内嵌（回收站条目少，且恢复必须完整）。
   */
  trashFile: string = 'clipboard-trash.json';

  /**
   * 保存回收站（2026-12-16）：加密 + 原子写，与主历史同一密钥体系。
   * 图片 dataUrl 原样内嵌，不做抽离（恢复时写回主 history 由 save() 重新抽离）。
   */
  saveTrash(trash: StorageItem[]): void {
    const { base } = this._ensureDirs();
    const encrypt = this.isEncryptionAvailable();
    const json = JSON.stringify(trash, null, 2);
    const payload = encrypt ? this.encryptString(json) : json;
    this._atomicWrite(path.join(base, this.trashFile), payload);
  }

  /**
   * 加载回收站（2026-12-16）：文件缺失 = 空数组（首次升级）；解密失败按明文兜底，与主历史 load() 同口径。
   */
  loadTrash(): StorageItem[] {
    const { base } = this._ensureDirs();
    const trashPath = path.join(base, this.trashFile);
    if (!fs.existsSync(trashPath)) return [];
    let raw: string;
    try {
      raw = fs.readFileSync(trashPath, 'utf8');
    } catch (err) {
      console.error(`[Storage] 读取回收站文件失败: ${(err as Error).message}`);
      return [];
    }
    let jsonStr = raw;
    if (this.isEncryptionAvailable()) {
      try {
        jsonStr = this.decryptString(raw);
      } catch (err) {
        console.warn(`[Storage] 回收站解密失败，按明文解析: ${(err as Error).message}`);
      }
    }
    try {
      const items = JSON.parse(jsonStr);
      return Array.isArray(items) ? items : [];
    } catch (err) {
      console.error(`[Storage] 解析回收站 JSON 失败: ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * 清理图片目录中不属于当前历史的孤儿文件
   */
  private _cleanOrphanImages(liveIds: Set<string>): void {
    const { imageDir } = this._ensureDirs();
    let files: string[];
    try {
      files = fs.readdirSync(imageDir);
    } catch {
      return;
    }
    for (const f of files) {
      if (!f.endsWith('.bin')) continue;
      const id = f.slice(0, -4); // 去掉 .bin
      if (!liveIds.has(id)) {
        try {
          fs.unlinkSync(path.join(imageDir, f));
        } catch { /* 忽略删除失败 */ }
      }
    }
  }

  /**
   * 从磁盘加载历史
   * @returns 恢复后的 history 数组（图片条目重新挂回 dataUrl）
   */
  load(): StorageItem[] {
    const { imageDir } = this._ensureDirs();
    const metaPath = path.join(app.getPath('userData'), this.metaFile);

    // 无历史文件 → 空数组（首次启动）
    if (!fs.existsSync(metaPath)) {
      return [];
    }

    let raw: string;
    try {
      raw = fs.readFileSync(metaPath, 'utf8');
    } catch (err) {
      console.error(`[Storage] 读取历史文件失败: ${(err as Error).message}`);
      return [];
    }

    // 解密（若启用且内容为密文）
    let jsonStr = raw;
    if (this.isEncryptionAvailable()) {
      try {
        jsonStr = this.decryptString(raw);
      } catch (err) {
        // 可能是明文（加密被关闭后遗留）或解密失败
        console.warn(`[Storage] 解密失败，尝试按明文解析: ${(err as Error).message}`);
      }
    }

    let items: StorageItem[];
    try {
      items = JSON.parse(jsonStr);
    } catch (err) {
      console.error(`[Storage] 解析历史 JSON 失败: ${(err as Error).message}`);
      return [];
    }

    if (!Array.isArray(items)) return [];

    // 图片条目：从独立文件读回 dataUrl
    const encrypt = this.isEncryptionAvailable();
    return items.map((item: StorageItem & { imageFile?: string }) => {
      if (item.type === 'image' && item.imageFile) {
        const filePath = path.join(imageDir, item.imageFile);
        if (fs.existsSync(filePath)) {
          try {
            const buf = fs.readFileSync(filePath);
            const rawBuf = encrypt ? this.decryptBuffer(buf) : buf;
            const mime = item.mimeType || 'image/png';
            const dataUrl = `data:${mime};base64,${rawBuf.toString('base64')}`;
            const { imageFile, ...rest } = item;
            return { ...rest, dataUrl };
          } catch (err) {
            console.error(`[Storage] 读取图片文件失败(${item.imageFile}): ${(err as Error).message}`);
            return item; // 图片损坏则保留元数据（无 dataUrl）
          }
        }
        return item; // 图片文件缺失
      }
      return item;
    });
  }

  /**
   * 配置文件路径（clip-history-config.json，与历史数据分离的轻量配置）
   */
  private _getConfigPath(): string {
    return path.join(app.getPath('userData'), 'clip-history-config.json');
  }

  /**
   * 读取配置文件（read-modify-write 的读半）。
   * 文件缺失/损坏/非法 JSON → 返回 {}（调用方各自回落默认值）。
   */
  private _readConfig(): Record<string, unknown> {
    const configPath = this._getConfigPath();
    if (!fs.existsSync(configPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch (err) {
      console.error(`[Storage] 读取配置失败: ${(err as Error).message}`);
    }
    return {};
  }

  /**
   * 合并写入配置（read-modify-write 的写半，复用原子写）。
   * 修复历史隐患：旧 setMaxHistory 用 { maxHistory } 整文件覆写，
   * 同文件其他配置（如 tagSettings）会被清掉；统一走本方法后不再发生。
   */
  private _writeConfig(patch: Record<string, unknown>): void {
    const config = { ...this._readConfig(), ...patch };
    try {
      this._atomicWrite(this._getConfigPath(), JSON.stringify(config, null, 2));
    } catch (err) {
      console.error(`[Storage] 保存配置失败: ${(err as Error).message}`);
    }
  }

  /**
   * 更新最大历史上限（持久化到独立配置，供用户选择）
   */
  setMaxHistory(max: number): void {
    this.maxHistory = max;
    this._writeConfig({ maxHistory: max });
  }

  /**
   * 读取历史上限配置（无配置文件则返回默认值）
   */
  getMaxHistory(): number {
    const config = this._readConfig();
    if (config && typeof config.maxHistory === 'number') {
      return config.maxHistory;
    }
    return this.maxHistory;
  }

  /**
   * 读取标签设置（与默认值合并，存量/手改配置缺 key 时回落默认）。
   * v2 存量兼容：老配置只存 5 键 → 展开后 7 个新键自动补 true（缺省即开）。
   */
  getTagSettings(): TagSettings {
    const def = DEFAULT_TAG_SETTINGS;
    const saved = this._readConfig().tagSettings;
    const src = (saved && typeof saved === 'object') ? saved as Record<string, unknown> : {};
    const savedTags = (src.tags && typeof src.tags === 'object') ? src.tags as Record<string, boolean> : {};
    return {
      enabled: src.enabled !== false,
      tags: {
        ...def.tags,
        ...savedTags,
      },
    };
  }

  /**
   * 保存标签设置（合并写入，不影响同文件其他配置）
   */
  setTagSettings(settings: TagSettings): void {
    if (!settings || typeof settings !== 'object') return;
    this._writeConfig({ tagSettings: settings });
  }

  /**
   * 自定义标签规则（标签体系二期 P2，2026-10-11；config.customRules）。
   * 读取时做形状净化（存量/手改配置防御），非法条目直接丢弃。
   */
  getCustomRules(): Array<{ id: string; name: string; pattern: string; enabled: boolean; createdAt: number }> {
    const saved = this._readConfig().customRules;
    if (!Array.isArray(saved)) return [];
    return (saved as unknown[]).filter((r): r is Record<string, unknown> =>
      !!r && typeof r === 'object'
      && typeof (r as Record<string, unknown>).id === 'string'
      && typeof (r as Record<string, unknown>).name === 'string'
      && typeof (r as Record<string, unknown>).pattern === 'string').map(r => ({
        id: r.id as string,
        name: (r.name as string).slice(0, 40),
        pattern: r.pattern as string,
        enabled: r.enabled !== false,
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
      }));
  }

  /** 保存自定义标签规则（整体覆盖写入，不影响同文件其他配置） */
  setCustomRules(rules: Array<{ id: string; name: string; pattern: string; enabled: boolean; createdAt: number }>): void {
    if (!Array.isArray(rules)) return;
    this._writeConfig({ customRules: rules });
  }

  /**
   * 标签 schema 版本（2026-09-10 v2 标签集扩展引入，方案 §5）。
   * 语义：缺省视为 1（v1 五类引擎产物）；v2 全量重迁移完成后写 2，
   * 二次启动读到 ≥2 直接跳过迁移（幂等，验收 5）。
   */
  getTagSchemaVersion(): number {
    const v = this._readConfig().tagSchemaVersion;
    return (typeof v === 'number' && v >= 1) ? v : 1;
  }

  /**
   * 写入标签 schema 版本（合并写入，不影响同文件其他配置）
   */
  setTagSchemaVersion(v: number): void {
    if (typeof v !== 'number' || v < 1) return;
    this._writeConfig({ tagSchemaVersion: v });
  }

  /**
   * 读取筛选直达项配置（2026-12-07）：逐键取值 + 缺省回落（图片/链接开、文件/置顶关）。
   * 存量用户配置无这四个键 → 全部走默认，渲染层直达组从三按钮变两按钮为预期。
   */
  getQuickAccess(): QuickAccessConfig {
    const cfg = this._readConfig();
    return {
      image: cfg.quickAccessImage !== false,
      link: cfg.quickAccessLink !== false,
      file: cfg.quickAccessFile === true,
      pinned: cfg.quickAccessPinned === true,
    };
  }

  /**
   * 写入单个筛选直达项开关（2026-12-07）：扁平键合并写入（_writeConfig 为浅合并 patch，
   * 不动同文件其他配置）；托盘 checkbox 勾选即写，随后主进程广播 quick-access-changed。
   */
  setQuickAccess(key: keyof QuickAccessConfig, value: boolean): void {
    const keyMap: Record<keyof QuickAccessConfig, string> = {
      image: 'quickAccessImage', link: 'quickAccessLink',
      file: 'quickAccessFile', pinned: 'quickAccessPinned',
    };
    const flatKey = keyMap[key];
    if (!flatKey) return;
    this._writeConfig({ [flatKey]: value === true });
  }

  /**
   * 读取主面板 UI 元素显隐配置（2026-12-07）：逐键取值 + 缺省回落全 true。
   * 存量用户配置无这三个键 → 全部走默认，三元素照常显示为预期。
   */
  getPanelUiConfig(): PanelUiConfig {
    const cfg = this._readConfig();
    return {
      showStatsBadge: cfg.showStatsBadge !== false,
      showDateGroups: cfg.showDateGroups !== false,
      showTagChips: cfg.showTagChips !== false,
    };
  }

  /**
   * 写入单个面板元素显隐开关（2026-12-07）：扁平键合并写入（_writeConfig 为浅合并 patch，
   * 不动同文件其他配置）；托盘 checkbox 勾选即写，随后主进程广播 panel-ui-changed。
   */
  setPanelUiConfig(key: keyof PanelUiConfig, value: boolean): void {
    const keyMap: Record<keyof PanelUiConfig, string> = {
      showStatsBadge: 'showStatsBadge',
      showDateGroups: 'showDateGroups',
      showTagChips: 'showTagChips',
    };
    const flatKey = keyMap[key];
    if (!flatKey) return;
    this._writeConfig({ [flatKey]: value === true });
  }

  /**
   * 读取「已展示过欢迎页」的版本（2026-09-30 升级欢迎页）
   * 语义：缺省视为空串（首次安装从未展示过）
   */
  getLastShownVersion(): string {
    const v = this._readConfig().lastShownVersion;
    return typeof v === 'string' ? v : '';
  }

  /**
   * 写入「已展示过欢迎页」的版本（合并写入，不影响同文件其他配置）
   */
  setLastShownVersion(v: string): void {
    if (typeof v !== 'string' || !v) return;
    this._writeConfig({ lastShownVersion: v });
  }

  /**
   * 读取「Alt 穿透功能提示已展示」一次性标记（2026-10-13）
   * 语义：独立于版本号——同版本内已看过欢迎页、但未见过 Alt 新功能提示的
   * 存量用户（lastShownVersion 已等于当前版本）也能补看一次专属提示。
   */
  getAltPassTipShown(): boolean {
    return this._readConfig().altPassTipShown === true;
  }

  /**
   * 写入「Alt 穿透功能提示已展示」（合并写入；只置 true 不回退）
   */
  setAltPassTipShown(): void {
    this._writeConfig({ altPassTipShown: true });
  }

  /**
   * AI 语义识别总开关（2026-12-02 托盘解耦）：独立于「自动打标签」，
   * 控制语义底座（Todo 打分 + 语义标签）是否运行。缺省 true（存量用户保持启用）。
   */
  getSemanticEnabled(): boolean {
    return this._readConfig().semanticEnabled !== false;
  }

  setSemanticEnabled(enabled: boolean): void {
    this._writeConfig({ semanticEnabled: !!enabled });
  }

  /**
   * AI 语义标签开关（2026-12-02 托盘子菜单优化）：独立于「AI 智能识别」总开关，
   * 只控制语义标签产出；关闭时引擎照跑、Todo 打分保留。缺省 true。
   */
  getSemanticTagsEnabled(): boolean {
    return this._readConfig().semanticTagsEnabled !== false;
  }

  setSemanticTagsEnabled(enabled: boolean): void {
    this._writeConfig({ semanticTagsEnabled: !!enabled });
  }

  /** 桌宠舞台位置（P0 spike）：缺省 null = 从未拖拽过（用默认右下定位） */
  getPetPosition(): { x: number; y: number } | null {
    const raw = this._readConfig().petPosition;
    if (
      raw && typeof raw === 'object' && !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).x === 'number' &&
      typeof (raw as Record<string, unknown>).y === 'number'
    ) {
      return { x: (raw as { x: number }).x, y: (raw as { y: number }).y };
    }
    return null;
  }

  /** 拖拽结束回写桌宠位置（合并写入） */
  setPetPosition(pos: { x: number; y: number }): void {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return;
    this._writeConfig({ petPosition: { x: pos.x, y: pos.y } });
  }

  /** 桌宠缩放系数（2026-10-14 大小可调）：缺省 1 = 基准档 */
  getPetScale(): number {
    const v = this._readConfig().petScale;
    return typeof v === 'number' && isFinite(v) && v > 0 ? v : 1;
  }

  /** 缩放系数回写（合并写入） */
  setPetScale(scale: number): void {
    if (typeof scale !== 'number' || !isFinite(scale) || scale <= 0) return;
    this._writeConfig({ petScale: scale });
  }
}

// CJS 单导出：require('./storage') 直接得到类本身（与 .js 原版 module.exports 形状一致）
export = HistoryStorage;
