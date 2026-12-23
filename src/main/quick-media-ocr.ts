import path from 'node:path'
import { parentPort } from 'node:worker_threads'
import { createWorker, OEM } from 'tesseract.js'

// Dedicated supervisor lets the caller abort even before Tesseract returns a Worker.
const port = parentPort!
const fail = () => port.postMessage({ failed: true })
async function initialize() {
  const worker = await createWorker('chi_sim+eng', OEM.LSTM_ONLY, {
    langPath: path.join(__dirname, 'quick-media-data'),
    gzip: false,
    cacheMethod: 'none',
    logger: ({ status, progress }) => {
      if (status === 'recognizing text') port.postMessage({ progress: 0.3 + 0.69 * progress })
    },
    errorHandler: fail,
  })
  return worker
}

let engine: ReturnType<typeof initialize> | undefined
port.on('message', async (image: Uint8Array) => {
  try {
    const worker = await (engine ??= initialize())
    port.postMessage({ progress: 0.3 })
    const result = await worker.recognize(Buffer.from(image))
    port.postMessage({ text: result.data.text })
  } catch {
    fail()
  }
})
