const {test}=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const Module=require('node:module')

test('主面板任务隔离、参数、原文保真、取消和过期拒写',async t=>{
  const handlers=new Map(),sender=new EventEmitter()
  sender.mainFrame={}
  const event={sender,senderFrame:sender.mainFrame}
  const w=Object.assign(new EventEmitter(),{webContents:sender,isDestroyed:()=>false})
  const history=[{id:'x',type:'text',text:'  a\r\nb \t',copyCount:7}]
  const writes=[],holds=[]
  let resume
  const capture=()=>({release(){},paste:write=>new Promise(resolve=>{resume=()=>resolve(write())})})
  const original=Module._load
  t.after(()=>{Module._load=original})
  Module._load=function(id,...args){
    if(id==='electron')return {ipcMain:{handle:(k,f)=>handlers.set(k,f)}}
    return original.call(this,id,...args)
  }
  const entry='../dist/main/quick-actions'
  if(require('fs').existsSync(require('path').join(__dirname,entry+'.js'))){
    require(entry).registerActions({window:()=>w,history:()=>history,capture,hold:b=>holds.push(b),write:r=>{writes.push(r);return true}})
  }
  assert.ok(handlers.has('qa:list'),'主进程注册快捷操作')
  const invoke=(k,...args)=>handlers.get('qa:'+k)(event,...args)
  assert.ok((await handlers.get('qa:list')({...event,senderFrame:{}},'x')).error)
  assert.ok((await invoke('list','missing')).error)
  const {token,actions}=await invoke('list','x')
  assert.ok(actions.some(a=>a.id==='plain'))
  assert.ok((await invoke('run',token,1,'ocr',{})).error)
  assert.ok((await invoke('run',token,2,'plain',{quality:-1})).error)
  const r=await invoke('run',token,3,'plain',{})
  assert.equal(r.text,history[0].text)
  assert.ok((await invoke('copy','invalid',3)).error)
  assert.ok((await invoke('copy',token,2)).error)
  assert.deepEqual(writes,[])
  await invoke('copy',token,3)
  assert.deepEqual(writes,[{text:history[0].text}])
  assert.equal(history[0].copyCount,7)
  await invoke('cancel',token)
  await invoke('cancel',token)
  assert.ok((await invoke('copy',token,3)).error)
  assert.deepEqual(holds,[true,false])
  const next=await invoke('list','x')
  await invoke('run',next.token,1,'plain',{})
  sender.emit('destroyed')
  assert.ok((await invoke('copy',next.token,1)).error)
  assert.equal(writes.length,1)
  for(const item of [{text:'a'.repeat(65537)},{text:'example',tags:['tracking']}]){
    Object.assign(history[0],item)
    const list=await invoke('list','x')
    const preview=await invoke('run',list.token,1,'plain',{})
    assert.equal(preview.mask,true)
    await invoke('cancel',list.token,1)
    assert.ok((await invoke('copy',list.token,1)).error)
    assert.equal((await invoke('run',list.token,2,'plain',{})).text,item.text)
    const pending=invoke('paste',list.token,2)
    await invoke('cancel',list.token,2)
    resume()
    assert.ok((await pending).error,'取消期间不得再回写')
    assert.equal(writes.length,1)
  }
})
