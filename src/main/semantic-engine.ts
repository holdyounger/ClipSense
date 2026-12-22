/**
 * semantic-engine.ts - 本地语义底座（2026-12-02）
 *
 * 一个 23MB 的 BGE-small-zh-v1.5 INT8 ONNX 模型，纯 WASM 推理、零网络、零原生
 * 二进制；一次编码的 512 维向量供 Todo 打分、语义标签（以及后续去重/检索）复用。
 *
 * 设计约束：
 *   - 规则仍是高精度闸门：敏感标签、显式 TODO 标记不进模型；
 *   - 模型失败或未加载时返回 null，调用方完全回退既有规则；
 *   - 向量按 文本哈希 + 模型版本 缓存，上限 500 条，避免长驻内存膨胀；
 *   - 原型零样本打分，不需要训练数据；后续可把 decideClass 换成训练头。
 */

import * as ort from 'onnxruntime-web';
import { Tokenizer } from '@huggingface/tokenizers';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

const MODEL_VERSION = 'bge-small-zh-v1.5-int8-20261202';
const MAX_TEXT_CHARS = 512;
const MAX_TOKENS = 512;
const CACHE_LIMIT = 500;

/** 高精度规则独占标签：模型不得覆盖，避免隐私红线被语义相似突破 */
const RULE_ONLY_TAGS = ['sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone'];

/** 零样本原型：正例/负例各若干，运行时只算一次余弦阈值 */
interface PrototypeGroup {
  pos: Float32Array[];
  neg: Float32Array[];
}

/**
 * 语义原型只覆盖「规则难以覆盖的自然语言意图」（2026-12-02 P0 标签适配收窄）：
 * snippet / config 由 22 类规则高精度独占——规则已足够准，语义版既低价值又与规则
 * 重复，在 TAG_CHIPS_MAX=2 的展示位下还会把真正有用的标签挤掉。
 */
const PROTOTYPES: Record<string, { pos: string[]; neg: string[] }> = {
  todo: {
    pos: ['明天中午提醒我去洗牙', '记得周五前交报销单', '3点前把文档发给老板', '后天下午提醒我吃药'],
    neg: ['今天天气不错', '这是一段普通说明文字', '版本号 1.2.3', '会议纪要已归档'],
  },
  meeting: {
    pos: ['明天下午3点开会', '周五项目复盘会议', '周一上午产品评审', '下午2点面试'],
    neg: ['明天会下雨', '这份文档写完了', '买杯咖啡', '数据库连接失败'],
  },
};

export interface SemanticAnalysis {
  /** 0~100，Todo 候选强度；0 表示未命中 */
  todoScore: number;
  /** 语义标签候选（不含规则独占的敏感标签） */
  tags: string[];
  /** 各语义标签的置信度（0~100），与 tags 对应；供 tagMeta.score 记录 */
  tagScores?: Record<string, number>;
}

export interface SemanticEngineOptions {
  assetDir?: string;
  wasmDir?: string;
  enabled?: boolean;
}

function defaultAssetDir(): string {
  return path.join(__dirname, '..', 'renderer', 'semantic', 'model');
}

function defaultWasmDir(): string {
  const resources = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (resources) {
    const unpacked = path.join(resources, 'app.asar.unpacked', 'node_modules', 'onnxruntime-web', 'dist');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return path.join(process.cwd(), 'node_modules', 'onnxruntime-web', 'dist');
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function vectorKey(text: string): string {
  return crypto.createHash('sha256').update(MODEL_VERSION + '\0' + text).digest('hex');
}

interface SearchItem {
  id: string;
  type?: string;
  origin?: string;
  text?: string;
  tags?: string[] | null;
}

// 短查询的主题相似度可能掩盖用途差异，只对语义扩展项做负向过滤。
function matchesIntent(query: string, text: string): boolean {
  if (/流程|步骤|手续/.test(query) && /金额|[¥￥]|\d\s*元/.test(text)
      && !/提交|申请|审批|填写|上传|步骤|流程|办理|审核/.test(text)) return false;
  if (/命令|脚本|指令/.test(query) && /会议|纪要|周会|例会/.test(text)
      && !/执行|运行|命令行|[`$]|\s--?\w/.test(text)) return false;
  return true;
}

class SemanticEngineImpl {
  private enabled = true;
  private tagOptions: { enabled?: boolean; semanticTagsEnabled?: boolean; tags?: Record<string, boolean> } | null = null;
  private assetDir: string | null = null;
  private wasmDir: string | null = null;
  private sessionPromise: Promise<ort.InferenceSession> | null = null;
  private tokenizer: Tokenizer | null = null;
  private prototypes: Record<string, PrototypeGroup> | null = null;
  private readonly cache = new Map<string, Float32Array>();

  configure(options: SemanticEngineOptions): void {
    if (typeof options.enabled === 'boolean') this.enabled = options.enabled;
    if (options.assetDir) this.assetDir = options.assetDir;
    if (options.wasmDir) this.wasmDir = options.wasmDir;
    // 路径变化后丢弃在途初始化与向量缓存，避免混用两个模型版本
    if (options.assetDir || options.wasmDir) {
      this.sessionPromise = null;
      this.tokenizer = null;
      this.prototypes = null;
      this.cache.clear();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * 设置标签过滤（2026-12-02 托盘解耦）：仅用于「语义标签」产出过滤，
   * 不影响 Todo 打分、也不控制引擎启停——引擎开关由 setEnabled 独立管理。
   */
  setTagOptions(options: { enabled?: boolean; semanticTagsEnabled?: boolean; tags?: Record<string, boolean> } | null): void {
    this.tagOptions = options;
  }

  /** 规则前置过滤：敏感/显式标记/过短文本不进模型（与标签开关无关） */
  shouldAnalyze(text: unknown, ruleTags?: unknown): boolean {
    if (!this.enabled) return false;
    if (typeof text !== 'string') return false;
    const trimmed = text.trim();
    if (trimmed.length < 4 || trimmed.length > 4096) return false;
    if (/^(TODO[:：]|待办[:：]|[-*]\s*\[[ xX]\])/.test(trimmed)) return false;
    if (Array.isArray(ruleTags)) {
      for (const t of ruleTags) {
        if (typeof t === 'string' && RULE_ONLY_TAGS.indexOf(t) !== -1) return false;
      }
    }
    return true;
  }

  /** 外部可关闭（设置项/测试用）；关闭后 analyze 直接返回 null */
  setEnabled(enabled: boolean): void {
    this.enabled = !!enabled;
  }

  private getAssetDir(): string {
    return this.assetDir || defaultAssetDir();
  }

  private getWasmDir(): string {
    return this.wasmDir || defaultWasmDir();
  }

  private ensureSession(): Promise<ort.InferenceSession> {
    if (!this.sessionPromise) {
      this.sessionPromise = (async () => {
        ort.env.wasm.wasmPaths = pathToFileURL(this.getWasmDir()).href.replace(/\/?$/, '/');
        const dir = this.getAssetDir();
        const [model, tokenizerJson, tokenizerConfig] = await Promise.all([
          fs.promises.readFile(path.join(dir, 'model_qint8.onnx')),
          fs.promises.readFile(path.join(dir, 'tokenizer.json'), 'utf8'),
          fs.promises.readFile(path.join(dir, 'tokenizer_config.json'), 'utf8'),
        ]);
        this.tokenizer = new Tokenizer(JSON.parse(tokenizerJson), JSON.parse(tokenizerConfig));
        const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
        // 预热：ORT WASM 算子首次运行有懒编译成本，提前吃掉一次性延迟
        await this.embedInto(session, '语义引擎预热');
        return session;
      })().catch((err: unknown) => {
        this.sessionPromise = null;
        this.tokenizer = null;
        throw err;
      });
    }
    return this.sessionPromise;
  }

  private async embedInto(session: ort.InferenceSession, text: string): Promise<Float32Array> {
    const tokenizer = this.tokenizer;
    if (!tokenizer) throw new Error('[Semantic] tokenizer 未初始化');
    const encoded = tokenizer.encode(text.slice(0, MAX_TEXT_CHARS));
    let ids = encoded.ids;
    let mask = encoded.attention_mask;
    if (ids.length > MAX_TOKENS) {
      ids = ids.slice(0, MAX_TOKENS);
      mask = mask.slice(0, MAX_TOKENS);
    }
    if (ids.length === 0) throw new Error('[Semantic] 空分词结果');
    const n = ids.length;
    const tensor = (values: number[]) => new ort.Tensor('int64', BigInt64Array.from(values.map(BigInt)), [1, n]);
    const output = await session.run({
      input_ids: tensor(ids),
      attention_mask: tensor(mask),
      token_type_ids: tensor(new Array(n).fill(0)),
    });
    const hidden = output.last_hidden_state.data as Float32Array;
    const dim = hidden.length / n;
    const vector = new Float32Array(dim);
    for (let i = 0; i < dim; i++) vector[i] = hidden[i];
    let norm = 0;
    for (let i = 0; i < dim; i++) norm += vector[i] * vector[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < dim; i++) vector[i] /= norm;
    return vector;
  }

  /** 文本 → 512 维 L2 归一化向量（带缓存；后续标签/检索复用同一份） */
  async embed(text: string): Promise<Float32Array> {
    const key = vectorKey(text);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const session = await this.ensureSession();
    const vector = await this.embedInto(session, text);
    if (this.cache.size >= CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, vector);
    return vector;
  }

  /** 仅以本次仍可见的历史为候选，不持有 ID 索引，不在搜索时批量编码历史。 */
  async search(query: string, items: SearchItem[]) {
    const result = { ids: [] as string[], covered: 0, total: items.length };
    if (!this.enabled || query.length < 2 || query.length > MAX_TEXT_CHARS) return result;
    const candidates: Array<{id: string; vector: Float32Array}> = [];
    for (const {id, type, origin, text, tags} of items) {
      if (origin === 'manual' || (type !== 'text' && type !== 'rich-text') ||
          !text || !this.shouldAnalyze(text, tags)) continue;
      const vector = this.cache.get(vectorKey(text));
      if (!vector) continue;
      result.covered++;
      if (matchesIntent(query, text)) candidates.push({id, vector});
    }
    if (!candidates.length) return result;
    try {
      // 查询不占用历史向量缓存，避免频繁输入逐出已收录条目。
      const target = await this.embedInto(await this.ensureSession(), query);
      if (this.enabled) {
        result.ids = candidates.map(({id, vector}) => ({id, score: cosine(target, vector)}))
          .filter(hit => hit.score >= 0.60)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5).map(hit => hit.id);
      }
    } catch {
      // 不记录查询或正文，调用方保留原搜索。
    }
    return result;
  }

  private async ensurePrototypes(): Promise<Record<string, PrototypeGroup>> {
    if (!this.prototypes) {
      const built: Record<string, PrototypeGroup> = {};
      for (const [name, group] of Object.entries(PROTOTYPES)) {
        const pos = await Promise.all(group.pos.map((s) => this.embed(s)));
        const neg = await Promise.all(group.neg.map((s) => this.embed(s)));
        built[name] = { pos, neg };
      }
      this.prototypes = built;
    }
    return this.prototypes;
  }

  /** 规则前置后的语义分析；失败返回 null，由调用方回退规则 */
  async analyze(text: string, ruleTags?: unknown): Promise<SemanticAnalysis | null> {
    if (!this.shouldAnalyze(text, ruleTags)) return null;
    try {
      const [vector, prototypes] = await Promise.all([this.embed(text), this.ensurePrototypes()]);
      const matched: string[] = [];
      const scores: Record<string, number> = {};
      let todoScore = 0;
      for (const [name, group] of Object.entries(prototypes)) {
        let bestPos = -1;
        let bestNeg = -1;
        for (const p of group.pos) bestPos = Math.max(bestPos, cosine(vector, p));
        for (const n of group.neg) bestNeg = Math.max(bestNeg, cosine(vector, n));
        const margin = bestPos - bestNeg;
        if (bestPos < 0.60 || margin < 0.18) continue;
        const score = Math.min(100, Math.max(0, Math.round(margin * 100)));
        if (name === 'todo') todoScore = score;
        else { matched.push(name); scores[name] = score; }
      }
      // 语义标签三道闸：AI 总开关已由 shouldAnalyze 挡住；此处再看「自动打标签」
      // 总开关 + 独立「AI 语义标签」开关 + 单项。Todo 打分不受三者影响。
      const opts = this.tagOptions;
      const labelDisabled = opts
        ? opts.enabled === false || opts.semanticTagsEnabled === false
        : false;
      const per = opts && opts.tags ? opts.tags : null;
      const allowed = labelDisabled
        ? []
        : matched.filter((name) => !per || per[name] !== false);
      return { todoScore, tags: allowed, tagScores: scores };
    } catch (err) {
      console.warn('[Semantic] analyze failed:', (err as Error).message);
      return null;
    }
  }
}

export const semanticEngine = new SemanticEngineImpl();
export default semanticEngine;
