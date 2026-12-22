import { BrowserWindow, dialog, ipcMain, nativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { extname, isAbsolute, normalize } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { textActions, runText } from './quick-text';

type Item = { id: string; type?: string; text?: string; plainText?: string; files?: {path:string}[];
  dataUrl?: string; tags?: string[] | null };
type Result = { text?: string; image?: string };
type Action = ReturnType<typeof textActions>[number];
type Capture = { paste(write:()=>boolean): Promise<boolean>; release():void };
type Host = {
  window(): BrowserWindow | null;
  history(): Item[];
  hold(active:boolean):void;
  write(result:Result):boolean;
  capture?(): Capture;
};
type Session = {
  token:string; item:Item; actions:Action[]; input:string; target?:Capture;
  seq:number; work?:AbortController; result?:Result; busy?:boolean;
};

const imageTools = [
  ['ocr','本地文字识别'], ['qr-read','识别二维码'], ['info','图片信息'],
  ['png','转为 PNG'], ['jpeg','压缩 / 转为 JPEG'], ['webp','压缩 / 转为 WebP']
].map(([id,label],index)=>({id,label,recommended:index<3}));
const sensitive = (text:string, tags?:string[]|null) => {
  const {computeTags} = require('../common/tag-utils') as {computeTags(t:string):string[]|null};
  return text.length>65536||[...(tags||[]),...(computeTags(text)||[])].some(t=>
    ['sensitive','otp','urlcred','bankcard','idcard','phone','tracking'].includes(t));
};
function describe(item:Item) {
  if (item.type==='image') return {input:item.dataUrl||'', actions:imageTools};
  const file=item.type==='file';
  const input=file ? item.files?.map(f=>f.path).join('\n')||item.text||'' :
    item.plainText || item.text || '';
  const actions=textActions(input,file);
  if(!file) actions.push({id:'qr-create',label:'生成二维码',recommended:/^https?:\/\//i.test(input)});
  return {input,actions};
}
async function save(win:BrowserWindow, image:string, valid:()=>boolean) {
  const match=/^data:image\/(png|jpeg|webp);base64,/.exec(image);
  if(!match) return {error:'不支持的图片类型'};
  const ext=match[1];
  const extensions=ext==='jpeg'?['jpg','jpeg']:[ext];
  const {filePath,canceled}=await dialog.showSaveDialog(win,{
    defaultPath:'ClipSense.'+extensions[0], filters:[{name:ext.toUpperCase(),extensions}]
  });
  if(canceled||!filePath||!valid()) return {canceled:true};
  const path=normalize(filePath);
  if(!isAbsolute(path)||!extensions.includes(extname(path).slice(1).toLowerCase()))
    return {error:'请选择与图片格式一致的扩展名'};
  await writeFile(path,Buffer.from(image.slice(match[0].length),'base64'));
  return {ok:true};
}

export function registerActions(host:Host) {
  let current:Session|undefined;
  const expired={error:'操作已失效，请重新选择条目'};
  function close() {
    const s=current;
    if(!s) return;
    current=undefined;
    s.work?.abort();
    s.result=undefined;
    s.target?.release();
    host.hold(false);
  }
  const win=host.window();
  win?.on('hide',close);
  win?.webContents.on('destroyed',close);
  win?.webContents.on('render-process-gone',close);
  win?.webContents.on('did-start-loading',close);
  function handle(name:string, fn:(...args:unknown[])=>unknown) {
    ipcMain.handle('qa:'+name,async(event,...args)=>{
      const owner=host.window();
      if(!owner||owner.isDestroyed()||event.sender!==owner.webContents||
          !event.senderFrame||event.senderFrame!==owner.webContents.mainFrame) return expired;
      try {return await fn(...args);}
      catch {return {error:'操作失败，请检查权限或重试'};}
    });
  }
  handle('list',id=>{
    const item=host.history().find(i=>i.id===id);
    if(!item) return expired;
    close();
    const {actions,input}=describe(item);
    if(!input) return {error:'条目内容不可用'};
    const token=randomUUID();
    current={item,input,actions,token,seq:0,target:host.capture?.()};
    host.hold(true);
    return {token,actions};
  });
  handle('cancel',(token,seq)=>{
    if(current&&current.token===token) {
      if(seq===undefined) close();
      else if(current.seq===seq){
        current.work?.abort();
        current.result=undefined;
      }
    }
    return {ok:true};
  });
  const valid=(s:Session,seq:unknown)=>current===s&&seq===s.seq&&
    !s.work?.signal.aborted&&host.history().includes(s.item);
  handle('run',async(token,seq,id,params)=>{
    const s=current;
    if(!s||s.busy||s.token!==token||typeof seq!=='number'||!Number.isSafeInteger(seq)||
        seq<=s.seq||!host.history().includes(s.item)) return expired;
    const action=s.actions.find(a=>a.id===id);
    if(!action||!params||typeof params!=='object'||Array.isArray(params)) return {error:'操作或参数不可用'};
    const allowed=action.param==='separator'?'separator':['jpeg','webp'].includes(action.id)?'quality':null;
    const {separator,quality=80}=params as Record<string,unknown>;
    if(Object.keys(params).some(k=>k!==allowed)||typeof quality!=='number'||!Number.isInteger(quality)||
       quality<1||quality>100||(allowed==='separator'&&(typeof separator!=='string'||separator.length>128)))
      return {error:'请检查操作参数'};
    s.work?.abort();
    s.seq=seq;
    s.result=undefined;
    const work=s.work=new AbortController();
    const progress=(fraction:number)=>{
      if(valid(s,seq)) host.window()?.webContents.send('qa:progress',{token,seq,fraction});
    };
    try {
      const result:Result=s.item.type==='image'||id==='qr-create'
        ? await (await import('./quick-media')).runMedia(action.id,s.input,quality,work.signal,progress)
        : {text:runText(action.id,s.input,separator as string|undefined)};
      if(!valid(s,seq)) return expired;
      s.result=result;
      const mask=id==='otp'||sensitive(s.item.type==='image'?'':s.input,s.item.tags)||
        !!(result.text&&sensitive(result.text));
      return {...result,mask,original:id==='ocr'||action.id.startsWith('space-')?s.input:undefined};
    } catch(e) {
      // Only display controlled, localized validation messages. Never forward native errors.
      const msg=e instanceof Error?e.message:'';
      return {error:/^(?:JSON |[\u4e00-\u9fff])[\u4e00-\u9fff，。、： a-zA-Z0-9/]{1,96}$/.test(msg)?
        msg:'无法处理此内容，请检查格式后重试'};
    }
  });
  for(const op of ['copy','paste','save']) handle(op,async(token,seq,edit)=>{
    const s=current;
    if(!s||s.busy||s.token!==token||!valid(s,seq)||!s.result) return expired;
    const {image,text}=s.result;
    if(edit!==undefined&&(image||typeof text!=='string'||typeof edit!=='string'||edit.length>16*1024*1024))
      return {error:'编辑内容无效或过长'};
    s.busy=true;
    try {
      if(op==='save') return image?await save(host.window()!,image,()=>valid(s,seq)):expired;
      let result:Result;
      if(image) {
        const png=image.startsWith('data:image/webp;')
          ? (await (await import('./quick-media')).runMedia('png',image,80,s.work!.signal,()=>{})).image
          : image;
        if(!png||!valid(s,seq)) return expired;
        const decoded=nativeImage.createFromDataURL(png);
        if(decoded.isEmpty()) return {error:'无法读取图片'};
        result={image:decoded.toDataURL()};
      } else result={text:typeof edit==='string'?edit:text};
      const write=()=>valid(s,seq)&&host.write(result);
      if(op==='copy') return write()?{ok:true}:{error:'剪贴板忙，请重试'};
      if(!s.target||!await s.target.paste(write)) return {error:'无法确认目标窗口，请复制后手动粘贴'};
      return {ok:true};
    } finally { s.busy=false; }
  });
  return close;
}
