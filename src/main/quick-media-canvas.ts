// Sandboxed preload for a blank, isolated document. Only the transferred port can return output.
;(() => {
  const { ipcRenderer } = require('electron') as typeof import('electron')
  ipcRenderer.once('quick-media-convert', async (event, { input, type, quality }) => {
    const port = event.ports[0]
    try {
      const image = new Image()
      image.src = input
      await image.decode()
      if (image.naturalWidth * image.naturalHeight > 64_000_000 ||
          Math.max(image.naturalWidth, image.naturalHeight) > 32767) throw Error()
      const canvas = document.createElement('canvas')
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) throw Error()
      if (type === 'jpeg') {
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
      }
      ctx.drawImage(image, 0, 0)
      port.postMessage(canvas.toDataURL('image/' + type, quality / 100))
    } catch {
      port.postMessage(null)
    } finally {
      port.close()
    }
  })
})()
