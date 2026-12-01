/**
 * todo-utils.test.js - 剪贴板转 Todo 本地解析纯函数测试（2026-12-01）
 *
 * 覆盖 D3 决策：纯本地规则解析（日期/时间/中文数字/多行/敏感门控）。
 * 直接 require 编译产物 dist/renderer/todo-utils.js（IIFE 双端挂载）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const JS = path.join(ROOT, 'dist/renderer/todo-utils.js');

let utils;
try {
  utils = require(JS);
} catch (err) {
  // 未构建时给出清晰提示，避免误报「函数不存在」
  console.error('[todo-utils.test] 请先运行 npm run build:ts：' + err.message);
  utils = null;
}

describe('todo-utils 解析（D3 纯本地规则）', () => {
  test('模块可加载且暴露全部 API', () => {
    assert.ok(utils, 'dist/renderer/todo-utils.js 应可 require');
    for (const k of ['MAX_INPUT_LENGTH', 'parseTodo', 'nonEmptyLines', 'isAutoCandidate', 'isSensitiveTags', 'plainTitle']) {
      assert.ok(k in utils, '应暴露 ' + k);
    }
  });

  test('日期解析：明天/后天/今天/周X 单行命中', () => {
    const cases = [
      ['明天交报告', '明天'],
      ['后天下午开会', '后天'],
      ['今天完成', '今天'],
      ['周五前交报销单', '周五'],
      ['周一下午4点开会', '周一'],
    ];
    for (const [text, day] of cases) {
      const p = utils.parseTodo(text);
      assert.ok(p.dueLabel.includes(day), `${text} 应含日期 ${day}，实际 ${p.dueLabel}`);
    }
  });

  test('时间解析：下午/上午/中文数字点/24h（原「下午3点」缺陷回归）', () => {
    const cases = [
      ['明天下午3点前把 Q4 复盘文档发给老板', '15:00'],
      ['周一下午4点开会', '16:00'],
      ['明天上午9点30分评审', '09:30'],
      ['后天晚上8点发布', '20:00'],
      ['明天 14:45 同步', '14:45'],
      ['周五中午12点吃饭', '12:00'],
    ];
    for (const [text, clock] of cases) {
      const p = utils.parseTodo(text);
      assert.strictEqual(p.dueLabel.includes(clock), true,
        `${text} 应解析出 ${clock}，实际 dueLabel=${JSON.stringify(p.dueLabel)}`);
    }
  });

  test('无日期文本：dueLabel 为空，标题为原文', () => {
    const p = utils.parseTodo('修复登录页报错');
    assert.strictEqual(p.dueLabel, '');
    assert.strictEqual(p.title, '修复登录页报错');
  });

  test('TODO: 前缀剥离', () => {
    const p = utils.parseTodo('TODO: 修复登录页报错后再发版');
    assert.strictEqual(p.title, '修复登录页报错后再发版');
    assert.strictEqual(p.dueLabel, '');
  });

  test('多行清单检测（非空行计数）', () => {
    const text = '活动事项清单：\n1. 确认场地\n2. 发邀请函\n3. 准备物料';
    assert.strictEqual(utils.nonEmptyLines(text).length, 4);
    assert.strictEqual(utils.nonEmptyLines('单行').length, 1);
    assert.strictEqual(utils.nonEmptyLines('\n\n  \n').length, 0);
  });

  test('自动识别门控：meeting/todo 命中，敏感标签排除，已转换排除', () => {
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], type: 'text' }), true);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['todo'], type: 'text' }), true);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['link'], type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting', 'otp'], type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], todo: {} }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], type: 'image' }), false);
  });

  test('敏感标签识别（自动入口关闭）', () => {
    assert.strictEqual(utils.isSensitiveTags(['sensitive']), true);
    assert.strictEqual(utils.isSensitiveTags(['otp']), true);
    assert.strictEqual(utils.isSensitiveTags(['meeting']), false);
    assert.strictEqual(utils.isSensitiveTags(null), false);
  });

  test('输入 64KB 截断（防病态输入）', () => {
    const huge = '明天' + 'x'.repeat(100 * 1024);
    const p = utils.parseTodo(huge);
    assert.strictEqual(p.title.length, utils.MAX_INPUT_LENGTH);
  });
});
