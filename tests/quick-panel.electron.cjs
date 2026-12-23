// Run with Electron after build:ts. Isolated history and clipboard sink.
const {app,BrowserWindow,ipcMain, nativeTheme}=require('electron')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const dir=path.resolve(process.argv[2])
const phase=process.argv[3]
const wait=ms=>new Promise(r=>setTimeout(r,ms))
const history=['{"name":"ClipSense","count":9007199254740993}', '  Coffee   break  ', 'https://example.org/docs', '2026 年度计划'].map((text,i)=>({text,type:'text',id:'sample-'+i,timestamp:Date.now()-i*60000,copyCount:1}))
history.forEach((item,i)=>Object.assign(item,{length:item.text.length,timestamp:new Date(2026,11,20,10,30-i).getTime()}))
app.setPath('userData',fs.mkdtempSync(path.join(app.getPath('temp'),'clip-test-')))
app.whenReady().then(async()=>{
  fs.mkdirSync(dir,{recursive:true})
  nativeTheme.themeSource='dark'
  const w=new BrowserWindow({width:400,height:570,useContentSize:true,frame:false,show:false,webPreferences:{preload:path.resolve('dist/renderer/preload.js'),backgroundThrottling:false}})
  const c=w.webContents
  const js=s=>c.executeJavaScript(s)
  c.on('console-message',(_,level,msg)=>{if(level>=3)console.error(msg.slice(0,150))})
  const replies={'get-history':history,'get-frequent':{items:history},'get-lang':'zh-CN','get-tag-settings':{enabled:true},'get-countdown':{},'get-welcome-state':{},'focus-search':true,'blur-search':true,'get-panel-ui-config':{},'get-quick-access-config':{},'background-pattern:get':null,'verify-pinned':false}
  replies['get-tag-rules']=[]
  replies['get-trash']=history
  for(const [k,v] of Object.entries(replies))ipcMain.handle(k,()=>v)
  let copied
  if(!phase.startsWith('before'))require('../dist/main/quick-actions').registerActions({window:()=>w,history:()=>history,write:r=>{copied=r;return true},hold:()=>{}})
  await w.loadFile(path.resolve('dist/renderer/index.html'))
  await wait(800)
  assert.equal(await js("document.querySelectorAll('.item').length"),history.length)
  const snap=async name=>fs.writeFileSync(path.join(dir,name+'.png'),(await c.capturePage()).toPNG(),{flag:'wx'})
  w.showInactive()
  await wait(200)
  c.sendInputEvent({type:'mouseMove',x:190,y:128})
  await wait(400)
  await snap(phase)
  assert.equal(await js("document.querySelectorAll('.quick-trigger').length"),history.length,'闪电入口')
  const click=sel=>js('document.querySelector('+JSON.stringify(sel)+').click()')
  const elapsed=await js(`new Promise(resolve=>{
    const start=performance.now()
    document.querySelector('.quick-trigger').click()
    function check(){
      if(document.querySelector('[data-action="json-pretty"]')||performance.now()-start>2000) resolve(performance.now()-start)
      else requestAnimationFrame(check)
    }
    check()
  })`)
  console.log('menu ms',elapsed)
  await click('[data-action="json-pretty"]')
  await wait(200)
  assert.match(await js("document.querySelector('.qa-panel section').textContent"),/预览已隐藏/,'长数字触发 tracking 保护')
  await click('.qa-panel section button')
  assert.match(await js("document.querySelector('.qa-panel textarea').value"),/9007199254740993/)
  await snap(phase+'-preview')
  await click('.qa-copy')
  await wait(100)
  assert.match(copied.text,/9007199254740993/)
  console.log('panel → menu → JSON preview → copy OK')
  const openSpace=async()=>{
    await js("document.querySelectorAll('.quick-trigger')[1].click()")
    await wait(150)
  }
  await openSpace()
  await click('[data-action="space-both"]')
  await wait(100)
  assert.equal(await js("document.querySelector('.qa-panel textarea').dispatchEvent(new Event('copy',{bubbles:true,cancelable:true}))"),false,'禁止复制可视化符号')
  await click('.qa-copy')
  await wait(80)
  assert.equal(copied.text,'Coffee   break')
  await openSpace()
  await click('.qa-more')
  await click('[data-action="join-custom"]')
  await js("document.querySelector('.qa-panel input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))")
  await wait(100)
  assert.ok(await js("!!document.querySelector('.qa-copy')"),'Enter 确认自定义分隔符')
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
  history[1].text='   '
  await openSpace()
  if(!await js("!!document.querySelector('[data-action=space-blank]')"))await click('.qa-more')
  await click('[data-action="space-blank"]')
  await wait(100)
  assert.match(await js("document.querySelector('.qa-panel').textContent"),/1 行移除/)
  console.log('empty line, whitespace visualization, separator keyboard OK')
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
  const sample=await js(`(()=>{
    const canvas=document.createElement('canvas')
    canvas.width=620;canvas.height=100
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='white';ctx.fillRect(0,0,620,100)
    ctx.font='42px Microsoft YaHei';ctx.fillStyle='black'
    ctx.fillText('剪贴板 ClipSense 2026',24,62)
    return canvas.toDataURL()
  })()`)
  history[1]={...history[1],type:'image',dataUrl:sample,thumbnail:sample}
  c.send('history-updated',history)
  await wait(300)
  await openSpace()
  await click('[data-action="ocr"]')
  const until=async selector=>{
    const deadline=Date.now()+15000
    while(Date.now()<deadline){
      if(await js('!!document.querySelector('+JSON.stringify(selector)+')'))return
      await wait(100)
    }
    assert.fail('未出现 '+selector)
  }
  await until('.qa-panel textarea:not([readonly]),.qa-panel section button')
  if(await js("!!document.querySelector('.qa-panel section button')"))await click('.qa-panel section button')
  await until('.qa-panel textarea:not([readonly])')
  await js(`(()=>{
    const t=document.querySelector('.qa-panel textarea')
    t.value='临时编辑 2026'
    t.dispatchEvent(new Event('input'))
  })()`)
  await click('.qa-primary')
  await wait(100)
  assert.match(await js("document.querySelector('.qa-status').textContent"),/手动粘贴/)
  assert.equal(copied.text,'Coffee   break')
  await click('.qa-copy')
  await wait(100)
  assert.equal(copied.text,'临时编辑 2026')
  assert.equal(history[1].dataUrl,sample)
  console.log('OCR edit, invalid paste recovery, confirmed copy OK')
  await openSpace()
  await click('.qa-more')
  await click('[data-action="webp"]')
  await until('.qa-panel img')
  const dest=path.join(dir,phase+'-export.webp')
  const {dialog}=require('electron')
  const old=dialog.showSaveDialog
  try {
    dialog.showSaveDialog=async()=>({filePath:dest,canceled:false})
    await click('.qa-panel footer button:nth-child(2)')
    await wait(300)
    assert.equal(fs.readFileSync(dest).toString('ascii',8,12),'WEBP')
    console.log('WebP save OK (dialog path fixture)')
  } finally {dialog.showSaveDialog=old}
  require('../dist/main/quick-media').disposeMedia()
  nativeTheme.themeSource='light'
  w.setContentSize(340,510)
  c.setZoomFactor(1.1)
  await js("switchPanel('frequent',1)")
  await wait(600)
  assert.equal(await js("document.querySelectorAll('.quick-trigger').length"),history.length)
  await click('.quick-trigger')
  await until('.qa-options button')
  assert.equal(await js("matchMedia('(prefers-color-scheme: light)').matches"),true)
  assert.equal(await js("document.querySelector('.qa-panel').scrollWidth<=document.querySelector('.qa-panel').clientWidth"),true)
  await snap(phase+'-narrow')
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'}))")
  assert.equal(await js("document.activeElement===document.querySelectorAll('.qa-options button')[1]"),true)
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
  await js("switchPanel('trash',1)")
  await wait(600)
  assert.equal(await js("document.querySelectorAll('.item').length"),history.length)
  assert.equal(await js("document.querySelectorAll('.quick-trigger').length"),0)
  console.log('frequent, narrow, light system theme, keyboard, trash OK')
}).then(()=>app.exit(0),e=>{console.error(e);process.exitCode=1;app.exit(1)})
