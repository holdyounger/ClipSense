// Electron tests/local-search.electron.cjs [fresh-screenshot.png]
const {app, BrowserWindow, ipcMain, nativeTheme} = require('electron')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const {semanticEngine: engine} = require('../dist/main/semantic-engine')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'clip-search-'))
app.setPath('userData', dir)
app.whenReady().then(async () => {
  const now = new Date()
  const last = new Date(now)
  last.setDate(last.getDate() - 7)
  const history = ['差旅费报销步骤', '报销金额 128 元', '项目评审会议邀请', '项目评审会议邀请'].map((text,i) =>
    ({text, length:text.length, type:'text', id:String(i), timestamp:i===3 ? +last : +now, copyCount:1}))
  for (const row of history) await engine.embed(row.text)
  nativeTheme.themeSource = 'dark'
  const w = new BrowserWindow({width:400,height:570,useContentSize:true,frame:false,show:false,
    webPreferences:{preload:path.resolve('dist/renderer/preload.js'),backgroundThrottling:false,offscreen:true}})
  const c = w.webContents
  const js = s => c.executeJavaScript(s)
  const replies = {'get-history':history,'get-frequent':{items:history},'get-lang':'zh-CN','get-tag-settings':{enabled:true},'get-countdown':{},'get-welcome-state':{},'focus-search':true,'blur-search':true,'get-panel-ui-config':{},'get-quick-access-config':{},'background-pattern:get':null,'verify-pinned':false}
  for (const [key,value] of Object.entries(replies)) ipcMain.handle(key,()=>value)
  ipcMain.handle('get-tag-rules',()=>[])
  const { searchHistory } = require('../dist/main/history-search')
  ipcMain.handle('search-history',(_,q,ids)=>searchHistory(q,ids,()=>history))
  await w.loadFile(path.resolve('dist/renderer/index.html'))
  await wait(800)
  const rows = () => js("Array.from(document.querySelectorAll('.item'), el=>el.textContent)")
  assert.equal((await rows()).length,4)
  await js("document.getElementById('searchBtn').click()")
  await wait(250)
  async function input(q) {
    await js("document.getElementById('searchInput').value="+JSON.stringify(q)+";document.getElementById('searchInput').dispatchEvent(new Event('input'))")
    await wait(650)
  }
  await input('报销流程')
  if (process.argv[2]) {
    c.invalidate()
    await wait(150)
    fs.writeFileSync(process.argv[2],(await c.capturePage()).toPNG(),{flag:'wx'})
  }
  assert.equal((await rows()).length,1)
  assert.match((await rows())[0],/差旅费报销步骤/)
  await input('上周的项目会议')
  assert.equal((await rows()).length,1)
  assert.match((await rows())[0],/项目评审会议邀请/)
  engine.setEnabled(false)
  await input('报销流程')
  assert.equal((await rows()).length,0)
  await input('差旅费')
  assert.equal((await rows()).length,1)
  await input('')
  assert.equal((await rows()).length,4)
  console.log('semantic recall, week intersection and clear OK')
}).then(()=>app.exit(0),err=>{console.error(err);app.exit(1)})
