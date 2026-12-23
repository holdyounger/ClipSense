import path from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

// Both models must be in a single local langPath, with no network fallback.
if (require.main === module) {
  const dir = path.join(__dirname, 'quick-media-data')
  mkdirSync(dir, { recursive: true })
  for (const code of ['chi_sim', 'eng']) {
    const name = code + '.traineddata.gz'
    const variant = code === 'chi_sim' ? '4.0.0' : '4.0.0_best_int'
    const source = require.resolve('@tesseract.js-data/' + code + '/' + variant + '/' + name)
    writeFileSync(path.join(dir, code + '.traineddata'), gunzipSync(readFileSync(source)))
  }
}
