import path from 'node:path'
import { Worker } from 'node:worker_threads'

type Output = { text?: string; image?: string }
type Process = (input: string, quality: number, signal: AbortSignal, progress: (fraction: number) => void) => Promise<Output>
const handlers = new Map<string, Process>()

function check(signal: AbortSignal) {
  if (signal.aborted) throw new Error('已取消')
}

function parseData(input: string) {
  const header = /^data:image\/(png|jpeg|webp);base64,/.exec(input)
  if (!header || input.length > 128 * 1024 * 1024) throw new Error('图片过大或格式不支持')
  const bytes = Buffer.from(input.slice(header[0].length), 'base64')
  const type = header[1]
  if (type === 'webp' && (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP')) {
    throw new Error('图片类型不匹配')
  }
  return { type, bytes }
}

function bitmap(input: string) {
  const { type, bytes } = parseData(input)
  let width: number, height: number
  if (type === 'png') {
    if (bytes.length < 45 || bytes.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452') {
      throw new Error('图片数据损坏')
    }
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
  } else {
    const { nativeImage } = require('electron') as typeof import('electron')
    if (!nativeImage || type !== 'jpeg' || bytes[0] !== 255 || bytes[1] !== 216) {
      throw new Error('图片类型不匹配')
    }
    ;({ width, height } = nativeImage.createFromBuffer(bytes).getSize())
  }
  if (!width || !height || width * height > 64_000_000 || Math.max(width, height) > 32767) {
    throw new Error('图片尺寸过大或数据损坏')
  }
  return { bytes, width, height, type }
}

handlers.set('info', async (input, quality, signal) => {
  const { type, bytes } = parseData(input)
  const { width, height } = bitmap(type === 'webp' ? (await convert(input, 'png', quality, signal)).image : input)
  return { text: [type.toUpperCase(), width + ' × ' + height + ' px', bytes.length + ' 字节'].join('\n') }
})

handlers.set('qr-create', async input => {
  if (!input.length) throw new Error('二维码内容为空')
  if (Buffer.byteLength(input) > 4296) throw new Error('二维码内容过长')
  const qr = require('qrcode') as { toDataURL(text: string, options: object): Promise<string> }
  try {
    return { image: await qr.toDataURL(input, { width: 512, margin: 4, errorCorrectionLevel: 'M' }) }
  } catch {
    throw new Error('二维码内容过长，请缩短后重试')
  }
})

function recognitionImage(input: string, max: number) {
  const { bytes, width, height, type } = bitmap(input)
  const longest = Math.max(width, height)
  if (type === 'png' && longest <= max) return bytes
  const { nativeImage } = require('electron') as typeof import('electron')
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('图片读取失败')
  return longest <= max ? image.toPNG() : image.resize(width >= height ? { width: max } : { height: max }).toPNG()
}

handlers.set('qr-read', async input => {
  const png = require('pngjs').PNG as { sync: { read(buf: Buffer): { width: number; height: number; data: Buffer } } }
  const decode = require('jsqr') as typeof import('jsqr').default
  try {
    const { data, width, height } = png.sync.read(recognitionImage(input, 2048))
    const code = decode(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height)
    if (code?.data) return { text: code.data }
  } catch {
    throw new Error('图片读取失败')
  }
  throw new Error('未找到二维码，请换用更清晰的截图')
})

async function convert(input: string, type: string, quality: number, signal: AbortSignal) {
  const original = input.startsWith('data:image/webp;') ? parseData(input) : bitmap(input)
  const { BrowserWindow, MessageChannelMain } = require('electron') as typeof import('electron')
  const win = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'quick-media-canvas.js'),
    },
  })
  const { port1, port2 } = new MessageChannelMain()
  let abort: () => void, timer: NodeJS.Timeout
  try {
    const image = await new Promise<string>((resolve, reject) => {
      abort = () => reject(new Error('已取消'))
      const fail = () => reject(new Error('图片转换失败，请检查图片大小和格式'))
      timer = setTimeout(fail, 30000)
      signal.addEventListener('abort', abort, { once: true })
      win.webContents.once('render-process-gone', fail)
      win.once('closed', fail)
      port1.once('message', ({ data }) => {
        if (typeof data === 'string' && data.startsWith('data:image/' + type + ';base64,')) resolve(data)
        else fail()
      })
      port1.start()
      win.loadURL('about:blank').then(() => {
        if (!signal.aborted && !win.isDestroyed()) {
          win.webContents.postMessage('quick-media-convert', { input, type, quality }, [port2])
        }
      }).catch(fail)
    })
    const bytes = Buffer.byteLength(image.slice(image.indexOf(',') + 1), 'base64')
    return { image, text: original.bytes.length + ' → ' + bytes + ' 字节' }
  } finally {
    signal.removeEventListener('abort', abort!)
    clearTimeout(timer!)
    port1.close()
    if (!win.isDestroyed()) win.destroy()
  }
}

for (const type of ['png', 'jpeg', 'webp']) {
  handlers.set(type, (input, quality, signal) => convert(input, type, quality, signal))
}

let engine: Worker | undefined
let idle: NodeJS.Timeout | undefined
let pending = Promise.resolve()

export function disposeMedia() {
  clearTimeout(idle)
  const current = engine
  engine = undefined
  if (current) void current.terminate()
}

function getEngine() {
  clearTimeout(idle)
  if (!engine) {
    // Node worker_threads cannot resolve virtual ASAR entries.
    const dir = __dirname.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
    const worker = new Worker(path.join(dir, 'quick-media-ocr.js'))
    const forget = () => { if (engine === worker) engine = undefined }
    worker.once('error', forget)
    worker.once('exit', forget)
    engine = worker
  }
  return engine
}

function recognize(input: string, signal: AbortSignal, progress: (n: number) => void): Promise<Output> {
  check(signal)
  const image = recognitionImage(input, 2560)
  const worker = getEngine()
  return new Promise((resolve, reject) => {
    const fail = () => finish(new Error('本地识别失败，请检查离线资源并重试'))
    const abort = () => finish(new Error('已取消'))
    const timer = setTimeout(fail, 90000)
    let last = 0
    function receive(message: { failed?: boolean; progress?: number; text?: string }) {
      if (message.failed) return fail()
      if (typeof message.progress === 'number') {
        last = Math.max(last, Math.min(0.99, message.progress))
        progress(last)
      }
      if (typeof message.text === 'string') {
        if (!message.text.trim()) return finish(new Error('未识别到文字，请换用更清晰的图片'))
        finish(undefined, message.text)
      }
    }
    function finish(err?: Error, text?: string) {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      worker.off('message', receive)
      worker.off('error', fail)
      worker.off('exit', fail)
      if (err) {
        if (worker === engine) disposeMedia()
        reject(err)
      } else {
        idle = setTimeout(disposeMedia, 5 * 60_000)
        idle.unref()
        worker.unref()
        progress(1)
        resolve({ text })
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    worker.on('message', receive)
    worker.once('exit', fail)
    worker.once('error', fail)
    worker.ref()
    worker.postMessage(image)
    progress(0)
  })
}

handlers.set('ocr', (input, _, signal, progress) => {
  const job = pending.then(() => recognize(input, signal, progress))
  pending = job.then(() => {}, () => {})
  return job
})

export async function runMedia(
  id: string, input: string, quality: number, signal: AbortSignal, progress: (fraction: number) => void,
): Promise<Output> {
  check(signal)
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error('质量必须为 1 到 100 的整数')
  const processMedia = handlers.get(id)
  if (!processMedia) throw new Error('不支持的图片操作')
  if ((id === 'ocr' || id === 'qr-read') && input.startsWith('data:image/webp;')) {
    input = (await convert(input, 'png', quality, signal)).image
    check(signal)
  }
  const output = await processMedia(input, quality, signal, progress)
  check(signal)
  return output
}
