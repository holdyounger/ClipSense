/**
 * semantic-engine.contract.test.js - 本地语义底座（2026-12-02）
 *
 * 覆盖：模型资源随包、WASM 零出网、规则前置闸门、零样本 Todo 打分、
 *       语义标签候选、向量缓存、标签设置联动、主进程/渲染层接线锚点。
 * 直接 require dist/main/semantic-engine.js（与生产同一份编译产物）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let engine = null;
try {
  engine = require(path.join(ROOT, 'dist/main/semantic-engine.js')).semanticEngine;
} catch (err) {
  console.error('[semantic-engine.test] 请先运行 npm run build:ts：' + err.message);
}

describe('本地语义底座资源与配置', () => {
  test('INT8 模型与分词资源随包内置', () => {
    const dir = path.join(ROOT, 'src/renderer/semantic/model');
    for (const name of ['model_qint8.onnx', 'tokenizer.json', 'tokenizer_config.json']) {
      assert.ok(fs.existsSync(path.join(dir, name)), `缺少 ${name}`);
    }
    const size = fs.statSync(path.join(dir, 'model_qint8.onnx')).size;
    assert.ok(size > 20 * 1024 * 1024 && size < 40 * 1024 * 1024, `INT8 模型体积异常：${size}`);
  });

  test('打包时解包 WASM 运行时（asar 内无法做 ESM 加载）', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(pkg.build.asarUnpack.some((x) => x.includes('onnxruntime-web/dist')),
      'asarUnpack 须包含 onnxruntime-web/dist');
  });

  test('引擎只加载本地模型，不出现远程模型地址', () => {
    const src = read('src/main/semantic-engine.ts');
    assert.ok(!/https?:\/\//.test(src), '语义引擎不得硬编码远程模型地址');
    assert.match(src, /allowRemoteModels|readFile\(path\.join\(dir/);
  });
});

describe('规则前置闸门', () => {
  test('过短文本 / 显式 TODO 标记 / 敏感标签不进模型', () => {
    assert.ok(engine, '引擎应可加载');
    assert.strictEqual(engine.shouldAnalyze('短', []), false);
    assert.strictEqual(engine.shouldAnalyze('TODO: 明天交报告', []), false);
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', ['otp']), false);
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', []), true);
  });

  test('标签开关不影响引擎启停（2026-12-02 托盘解耦）', () => {
    engine.setTagOptions({ enabled: false });
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', []), true,
      '关「自动打标签」不得停掉语义引擎（Todo 打分还在用）');
    engine.setTagOptions(null);
  });

  test('AI 智能识别开关独立控制引擎启停', () => {
    engine.setEnabled(false);
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', []), false);
    engine.setEnabled(true);
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', []), true);
  });
});

describe('零样本打分与语义标签', () => {
  test('Todo 正例达标，叙事/天气句不达标', async () => {
    const todo = await engine.analyze('明天中午提醒我去洗牙', []);
    assert.ok(todo && todo.todoScore >= 30, `Todo 正例得分过低：${JSON.stringify(todo)}`);
    const prose = await engine.analyze('明天会下雨', []);
    assert.ok(prose && prose.todoScore === 0, `叙事句误判：${JSON.stringify(prose)}`);
  });

  test('原型收窄：代码片段/配置/普通文本不产出语义标签（交回规则独占）', async () => {
    for (const text of ['const x = 1;', 'DATABASE_URL=postgres://localhost/db', '今天天气不错']) {
      const r = await engine.analyze(text, []);
      assert.ok(r && r.tags.length === 0, `${text} 不应产出语义标签：${JSON.stringify(r)}`);
    }
  });

  test('语义标签带置信度分数，供 tagMeta.score 记录', async () => {
    const r = await engine.analyze('明天下午3点开会', []);
    assert.ok(r, '会议句应命中');
    assert.ok(r.tags.includes('meeting'), JSON.stringify(r));
    assert.ok(typeof r.tagScores.meeting === 'number' && r.tagScores.meeting >= 0, JSON.stringify(r));
  });

  test('单项标签关闭后不再产出该标签，但 Todo 打分不受影响', async () => {
    engine.setTagOptions({ tags: { meeting: false, todo: false } });
    const r = await engine.analyze('明天中午提醒我去洗牙', []);
    assert.ok(r && !r.tags.includes('meeting'), JSON.stringify(r));
    assert.ok(r && r.todoScore >= 30, `关标签不得停掉 Todo 打分：${JSON.stringify(r)}`);
    engine.setTagOptions(null);
  });

  test('标签总开关关闭只停语义标签产出，Todo 打分照常', async () => {
    engine.setTagOptions({ enabled: false });
    const r = await engine.analyze('明天下午3点开会', []);
    assert.ok(r && r.tags.length === 0, '标签总关时不应产出标签');
    const todo = await engine.analyze('明天中午提醒我去洗牙', []);
    assert.ok(todo && todo.todoScore >= 30, `标签总关时 Todo 打分应保留：${JSON.stringify(todo)}`);
    engine.setTagOptions(null);
  });

  test('AI 语义标签关闭只停标签，Todo 打分照常（引擎照跑）', async () => {
    engine.setTagOptions({ semanticTagsEnabled: false });
    const r = await engine.analyze('明天下午3点开会', []);
    assert.ok(r && r.tags.length === 0, 'AI 语义标签关时不应产出标签');
    assert.strictEqual(engine.shouldAnalyze('明天中午提醒我去洗牙', []), true, '引擎不应被停');
    const todo = await engine.analyze('明天中午提醒我去洗牙', []);
    assert.ok(todo && todo.todoScore >= 30, `AI 语义标签关时 Todo 打分应保留：${JSON.stringify(todo)}`);
    engine.setTagOptions(null);
  });

  test('同一文本复用同一份向量（缓存生效）', async () => {
    const a = await engine.embed('缓存键测试：明天中午提醒我');
    const b = await engine.embed('缓存键测试：明天中午提醒我');
    assert.strictEqual(a, b);
  });
});

describe('接线锚点', () => {
  test('主进程在剪贴板变化后异步分析并合并结果', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /semanticEngine\.shouldAnalyze\(/);
    assert.match(src, /semanticEngine\.analyze\(/);
    assert.match(src, /applySemanticResult\(item\.id, result\.tags, result\.todoScore, result\.tagScores\)/);
    assert.match(src, /semanticEngine\.setTagOptions\(/);
    assert.match(src, /clearSemanticTags\(/);
    assert.match(src, /clearSemanticResults\(/);
    assert.match(src, /semanticEngine\.setEnabled\(/);
    assert.match(src, /getSemanticEnabled\(/);
  });

  test('精简平级菜单：AI 开关移入「自动打标签」子菜单，顶层只留一个入口', () => {
    const src = read('src/main/index.ts');
    // 顶层菜单区（自动打标签 → 退出）不得再有平级 AI 智能识别
    const top = src.slice(src.indexOf("label: '自动打标签'"), src.indexOf("label: '退出'"));
    assert.ok(!/label: 'AI 智能识别'/.test(top), 'AI 智能识别不得留在顶层平级菜单');
    // 子菜单内必须有两个 AI 开关
    const sub = src.slice(src.indexOf('_buildTagSettingsSubmenu() {'), src.indexOf('const tagGroups = ['));
    assert.match(sub, /label: 'AI 智能识别'/);
    assert.match(sub, /label: 'AI 语义标签'/);
    assert.match(sub, /_applySemanticEnabled\(menuItem\.checked\)/);
    assert.match(sub, /_applySemanticTagsEnabled\(menuItem\.checked\)/);
    // 标签 apply 里不得再下发 enabled 控引擎（解耦要点）
    assert.ok(!/semanticEngine\.setEnabled\(/.test(sub), '标签设置不得控制引擎启停');
  });

  test('按来源分组 + 标注：meeting/todo 单独成组并标注「含 AI 推断」', () => {
    const src = read('src/main/index.ts');
    const groups = src.slice(src.indexOf('const tagGroups = ['), src.indexOf('tagGroups.forEach'));
    const semanticGroup = groups.slice(groups.indexOf('语义可产出'), groups.indexOf('基础（v1'));
    assert.match(semanticGroup, /id: 'meeting', label: '会议日程（含 AI 推断）'/);
    assert.match(semanticGroup, /id: 'todo', label: '待办（含 AI 推断）'/);
    // 生活通用组不得再含 meeting/todo
    const life = groups.slice(groups.indexOf('生活通用'), groups.indexOf('开发（结构类'));
    assert.ok(!/meeting|todo/.test(life), 'meeting/todo 须按来源移出生活通用组');
  });

  test('AI 语义标签独立开关：引擎 setTagOptions 带 semanticTagsEnabled', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /_semanticTagOptions\(\)/);
    assert.match(src, /semanticTagsEnabled: this\.storage\.getSemanticTagsEnabled\(\)/);
    assert.match(src, /_applySemanticTagsEnabled\(enabled: boolean\)/);
    assert.match(src, /if \(!next\) this\.monitor\.clearSemanticTags\(\)/);
    const engine = read('src/main/semantic-engine.ts');
    assert.match(engine, /opts\.semanticTagsEnabled === false/);
  });

  test('storage 持久化两个 AI 开关，缺省开启', () => {
    const src = read('src/main/storage.ts');
    assert.match(src, /getSemanticEnabled\(\): boolean \{\s*return this\._readConfig\(\)\.semanticEnabled !== false/);
    assert.match(src, /setSemanticEnabled\(enabled: boolean\)/);
    assert.match(src, /getSemanticTagsEnabled\(\): boolean \{\s*return this\._readConfig\(\)\.semanticTagsEnabled !== false/);
    assert.match(src, /setSemanticTagsEnabled\(enabled: boolean\)/);
  });

  test('监视器合并语义结果：幂等、来源标记、规则优先', () => {
    const src = read('src/main/clipboard-monitor.ts');
    assert.match(src, /applySemanticResult\(id: string, tags: unknown, score: unknown, tagScores\?: unknown\)/);
    assert.match(src, /source: 'rule'/);
    assert.match(src, /source: 'semantic'/);
    assert.match(src, /clearSemanticTags\(ids\?: string\[\]\)/);
    assert.match(src, /tagMeta\?: Record<string, TagMetaEntry>/);
    assert.match(src, /semanticScore\?: number/);
  });

  test('渲染层 Todo 候选消费 semanticScore', () => {
    const src = read('src/renderer/todo-utils.ts');
    assert.match(src, /SEMANTIC_TODO_THRESHOLD/);
    assert.match(src, /item\.semanticScore\s*>=\s*SEMANTIC_TODO_THRESHOLD/);
  });
});
