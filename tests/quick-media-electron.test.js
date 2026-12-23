'use strict'
// Separate Electron process exercises the real sandboxed Canvas and local OCR workers.
const path = require('node:path')
const assert = require('node:assert/strict')
const fs = require('node:fs')
if (!process.versions.electron) {
  const { test } = require('node:test')
  test('Electron 本地图片转换、离线 OCR 取消、重试及复用', t => {
    const userData = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cs-quick-media-'))
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_TEST_CONTEXT
    const r = require('node:child_process').spawnSync(require('electron'), [__filename, '--user-data-dir=' + userData], {
      timeout: 60000, encoding: 'utf8', env
    })
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
    assert.equal(r.status, 0, [r.error, r.stderr?.slice(0, 1000), r.stdout].join('\n'))
    assert.match(r.stdout, /media verified/)
    t.diagnostic(r.stdout.trim())
  })
} else {
  const { app, BrowserWindow } = require('electron')
  const media = require(path.resolve(__dirname, '..', process.env.CLIPSENSE_MEDIA_BUILD || 'dist', 'main', 'quick-media.js'))
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')
  app.on('window-all-closed', () => {})
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
    await win.loadURL('about:blank')
    const [input, second, third] = await win.webContents.executeJavaScript('(' + function () {
      const canvas = document.createElement('canvas')
      canvas.width = 760
      canvas.height = 165
      const ctx = canvas.getContext('2d')
      ctx.font = '42px "Microsoft YaHei", sans-serif'
      return [['中文测试', 'ClipSense 2026'], ['剪贴板历史', 'Hello World 123'], ['本地识别', 'Quick Actions 456']].map(([top, bottom]) => {
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, 760, 165)
        ctx.fillStyle = '#101010'
        ctx.fillText(top, 35, 60)
        ctx.fillText(bottom, 35, 122)
        return canvas.toDataURL()
      })
    }.toString() + ')()')
    const run = (id, controller = new AbortController(), progress = () => {}, quality = 80) =>
      media.runMedia(id, input, quality, controller.signal, progress)
    const errors = []
    try {
      for (const format of ['png', 'jpeg', 'webp']) {
        const { image, text } = await run(format)
        assert.ok(image.startsWith('data:image/' + format + ';base64,'))
        assert.ok(text.includes(String(Buffer.from(image.split(',')[1], 'base64').length)))
        const dims = await win.webContents.executeJavaScript('new Promise(resolve => {const i=new Image(); i.onload=()=>resolve([i.width,i.height]); i.onerror=()=>resolve([]); i.src=' + JSON.stringify(image) + '})')
        assert.deepEqual(dims, [760, 165])
        const info = await media.runMedia('info', image, 80, new AbortController().signal, () => {})
        assert.ok(info.text.includes('760 × 165'), format + ' metadata')
        if (format === 'webp') {
          const converted = await media.runMedia('png', image, 80, new AbortController().signal, () => {})
          assert.deepEqual(require('electron').nativeImage.createFromDataURL(converted.image).getSize(), { width: 760, height: 165 })
        }
        if (format !== 'png') assert.notEqual((await run(format, undefined, undefined, 25)).image, image)
      }
    } catch (err) { errors.push(err.message.slice(0, 120)) }
    try {
      const c = new AbortController()
      await assert.rejects(run('ocr', c, () => c.abort()), /取消/)
      for (const pass of ['cold', 'warm']) {
        const start = performance.now()
        let ready, last = 0
        const { text } = await run('ocr', undefined, fraction => {
          assert.ok(fraction >= last && fraction <= 1)
          last = fraction
          if (fraction >= 0.3) ready ??= performance.now()
        })
        const elapsed = Math.round(performance.now() - start)
        assert.equal(last, 1)
        assert.equal(text.replace(/\s/g, ''), '中文测试ClipSense2026')
        console.log(pass, 'ready(ms)', Math.round(ready - start), 'total(ms)', elapsed)
        if (process.env.CLIPSENSE_MEDIA_BUILD && process.env.CLIPSENSE_MEDIA_BUILD.includes('app.asar')) {
          if (pass === 'cold') assert.ok(ready - start <= 5000, 'OCR 初始化超过 5 秒')
          else assert.ok(elapsed <= 3000, 'OCR 热识别超过 3 秒')
        }
      }
      const recognition = (data, signal = new AbortController().signal) => media.runMedia('ocr', data, 80, signal, () => {})
      const [a, b] = await Promise.all([recognition(second), recognition(third)])
      assert.equal(a.text.replace(/\s/g, ''), '剪贴板历史HelloWorld123')
      assert.equal(b.text.replace(/\s/g, ''), '本地识别QuickActions456')
    } catch (err) { errors.push(err.message.slice(0, 120)) }
    finally { media.disposeMedia?.() }
    if (errors.length) throw Error(errors.join(', '))
    console.log('media verified')
    app.exit(0)
  }).catch(err => { console.error(err.message); app.exit(1) })
}
