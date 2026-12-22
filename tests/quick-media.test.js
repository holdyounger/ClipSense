'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { runMedia } = require(path.resolve(__dirname, '..', process.env.CLIPSENSE_MEDIA_BUILD || 'dist', 'main', 'quick-media.js'))
const run = (id, input, quality = 80, signal = new AbortController().signal) => runMedia(id, input, quality, signal, () => {})
test('快速媒体操作仅接受限定类型和本地位图', async () => {
  for (const bad of ['https://example.com/img.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,MA==', '']) {
    await assert.rejects(run('info', bad), /图片/)
  }
  await assert.rejects(run('anything', 'a'), /操作/)
  await assert.rejects(run('jpeg', '', 101), /质量/)
  await assert.rejects(run('webp', '', 0), /质量/)
  await assert.rejects(run('jpeg', '', NaN), /质量/)
  await assert.rejects(run('qr-create', ''), /空/)
  await assert.rejects(run('qr-create', 'a'.repeat(5000)), /过长/)
})
test('生成二维码并核实图片元数据，不打开链接', async () => {
  const { image } = await run('qr-create', 'https://example.com/你好')
  assert.match(image, /^data:image\/png;base64,/)
  const { text } = await run('info', image)
  assert.match(text, /PNG/)
  assert.match(text, /512 × 512/)
  assert.ok(text.includes(String(Buffer.from(image.split(',')[1], 'base64').length)))
  assert.equal((await run('qr-read', image)).text, 'https://example.com/你好')
})
test('已取消任务不初始化识别引擎', async () => {
  const c = new AbortController()
  c.abort()
  await assert.rejects(run('ocr', '', 80, c.signal), /取消/)
})
