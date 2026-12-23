type QuickOption = {id:string; label:string; recommended:boolean; param?:'separator'};
type QuickResponse = {error?:string; canceled?:boolean; text?:string; image?:string; original?:string; mask?:boolean};
interface QuickBridge {
  getQuickActions(id:string):Promise<{token:string; actions:QuickOption[]; error?:string}>;
  runQuickAction(token:string,seq:number,id:string,params:object):Promise<QuickResponse>;
  cancelQuickAction(token:string,seq?:number):Promise<unknown>;
  onActionProgress(cb:(e:{token:string;seq:number;fraction:number})=>void):()=>void;
  copyActionResult(token:string,seq:number,text?:string):Promise<QuickResponse>;
  pasteActionResult(token:string,seq:number,text?:string):Promise<QuickResponse>;
  saveActionResult(token:string,seq:number):Promise<QuickResponse>;
  focusSearch():Promise<boolean>;
  blurSearch():Promise<boolean>;
  onWindowVisibility(cb:(visible:boolean)=>void):void;
}
const quickBridge=window.clipboardAPI as unknown as QuickBridge;
let dismissQuick:(()=>void)|undefined;
quickBridge.onWindowVisibility(visible=>{if(!visible) dismissQuick?.();});

async function openQuickPanel(id:string,trigger:HTMLButtonElement) {
  dismissQuick?.();
  const dialog=document.createElement('dialog');
  dialog.className='qa-panel';
  dialog.setAttribute('aria-label','快捷操作');
  const el=<K extends keyof HTMLElementTagNameMap>(tag:K,label='',cls='')=>{
    const node=document.createElement(tag);
    node.textContent=label;
    node.className=cls;
    return node;
  };
  const button=(label:string,fn:()=>void,cls='')=>{
    const b=el('button',label,cls);
    b.type='button';
    b.onclick=fn;
    return b;
  };
  const heading=el('strong','快捷操作');
  const header=el('header');
  const body=el('section','正在匹配…');
  const footer=el('footer');
  const status=el('div','','qa-status');
  status.setAttribute('role','status');
  let token='',seq=0,closed=false;
  const progress=el('progress');
  const off=quickBridge.onActionProgress(e=>{
    if(e.token===token&&e.seq===seq) progress.value=e.fraction;
  });
  function close() {
    if(closed) return;
    closed=true;
    dismissQuick=undefined;
    off();
    if(token) void quickBridge.cancelQuickAction(token);
    dialog.close();
    dialog.remove();
    window.removeEventListener('keydown',keys,true);
    if(trigger.isConnected) trigger.focus({preventScroll:true});
    void quickBridge.blurSearch();
  }
  function keys(e:KeyboardEvent) {
    if(e.key==='Enter'&&e.target instanceof HTMLInputElement&&e.target.type==='text') {
      e.preventDefault();
      footer.querySelector<HTMLButtonElement>('.qa-primary')?.click();
    }
    if(e.key==='Escape') {
      e.preventDefault();
      close();
    }
    if(['ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key)&&body.classList.contains('qa-options')){
      e.preventDefault();
      const items=Array.from(body.querySelectorAll('button'));
      const index=items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index+items.length+(['ArrowUp','ArrowLeft'].includes(e.key)?-1:1))%items.length]?.focus();
    }
    e.stopImmediatePropagation();
  }
  dismissQuick=close;
  header.append(heading,button('关闭',close));
  dialog.append(header,body,status,footer);
  dialog.addEventListener('pointerdown',e=>e.stopPropagation());
  dialog.addEventListener('click',e=>{e.stopPropagation();if(e.target===dialog)close();});
  dialog.addEventListener('cancel',close);
  for(const type of ['copy','cut']) dialog.addEventListener(type,e=>{
    e.preventDefault();
    status.textContent='请使用下方的复制按钮，避免将预览内容写入历史';
  },true);
  window.addEventListener('keydown',keys,true);
  document.body.append(dialog);
  dialog.showModal();
  const reset=(title:string)=>{
    heading.textContent=title;
    body.replaceChildren();
    body.className='';
    status.textContent='';
    footer.replaceChildren();
  };
  let options:QuickOption[]=[];
  function menu(more=false) {
    if(seq) void quickBridge.cancelQuickAction(token,seq);
    reset(more?'更多工具':'快捷操作');
    body.className='qa-options';
    const show=options.filter(a=>a.recommended!==more);
    for(const a of show){
      const b=button(a.label,()=>void execute(a));
      b.dataset.action=a.id;
      body.append(b);
    }
    if(more) footer.append(button('返回推荐',()=>menu()));
    else if(show.length<options.length) body.append(button('更多工具  ›',()=>menu(true),'qa-more'));
    body.querySelector('button')?.focus();
  }
  async function execute(a:QuickOption,params?:object) {
    const task=++seq;
    reset(a.label);
    footer.append(button('返回',()=>menu()));
    if(a.param&&!params){
      const sep=el('input');
      sep.placeholder='输入分隔符';
      sep.setAttribute('aria-label','自定义分隔符');
      sep.maxLength=128;
      body.append(sep);
      const apply=()=>void execute(a,{separator:sep.value});
      footer.append(button('预览',apply,'qa-primary'));
      sep.focus();
      return;
    }
    progress.removeAttribute('value');
    body.append(el('p',a.id==='ocr'?'正在本地识别中英文…':'处理中…'),progress);
    footer.replaceChildren(button('取消',close));
    const r:QuickResponse=await quickBridge.runQuickAction(token,task,a.id,params||{}).catch(()=>({error:'处理失败，请重试'}));
    if(closed||task!==seq) return;
    body.replaceChildren();
    footer.replaceChildren(button('返回',()=>menu()));
    if(r.error) {
      status.textContent=r.error;
      footer.append(button('重试',()=>void execute(a,params)));
      return;
    }
    const reveal=()=>{
      body.replaceChildren();
      preview(a,r,task,params);
    };
    if(r.mask) body.append(el('p','可能包含敏感信息，预览已隐藏。'),button('显示结果',reveal));
    else reveal();
  }
  function preview(a:QuickOption,r:QuickResponse,task:number,params?:object){
    const img=(src:string,alt:string)=>{
      const node=el('img');
      node.src=src;
      node.alt=alt;
      body.append(node);
    };
    let edit:string|undefined;
    if(a.id==='ocr'&&r.original) img(r.original,'原图');
    if(r.image){
      img(r.image,a.label);
      if(r.text) body.append(el('p',r.text));
      if(['jpeg','webp'].includes(a.id)){
        const slider=el('input');
        slider.type='range';
        slider.min='1';
        slider.max='100';
        slider.value=String((params as {quality?:number})?.quality??80);
        const label=el('label','质量 '+slider.value+'%');
        slider.oninput=()=>{label.firstChild!.textContent='质量 '+slider.value+'%';};
        slider.onchange=()=>void execute(a,{quality:Number(slider.value)});
        label.append(slider);
        body.append(label);
      }
      footer.append(button('另存为',()=>void confirmResult('save')));
    }else{
      const text=r.text??'';
      if(a.id==='color'&&/^#[\da-f]{6}/i.test(text)){
        const swatch=el('div','','qa-swatch');
        swatch.style.backgroundColor=text.slice(0,7);
        body.append(swatch);
      }
      const area=el('textarea');
      area.setAttribute('aria-label','处理结果');
      area.spellcheck=false;
      area.value=text;
      area.readOnly=a.id!=='ocr';
      if(a.id==='ocr'){
        const count=el('small');
        const update=()=>count.textContent='本地识别 · 可编辑 · '+Array.from(area.value).length+' 字符';
        update();
        area.oninput=()=>{edit=area.value;update();};
        body.append(count);
      }
      if(a.id.startsWith('space-')&&r.original!==undefined){
        const src=r.original;
        const before=el('pre');
        const toggle=el('input');
        toggle.type='checkbox';
        toggle.checked=true;
        const visible=(s:string)=>toggle.checked?s.replace(/ /g,'·').replace(/\t/g,'⇥').replace(/\u3000/g,'□')
          .replace(/\u00a0/g,'⍽').replace(/\r\n|\r|\n/g,m=>(m==='\r\n'?'↵':m==='\n'?'↓':'←')+'\n'):s;
        const draw=()=>{before.textContent=visible(src);area.value=visible(text);};
        toggle.onchange=draw;
        const label=el('label','显示空白符');
        label.prepend(toggle);
        const rows=src.split(/\r\n|\r|\n/);
        if(rows.at(-1)==='') rows.pop();
        const changes=a.id==='space-blank'?rows.filter(line=>!(/\S/.test(line))).length+' 行移除':
          a.id.startsWith('space-tab')?(src.match(/\t/g)||[]).length+' 处替换':
          (src.length-text.length)+' 个空格移除';
        body.append(label,el('small','原文'),before,el('small','结果 · '+changes));
        draw();
      }
      body.append(area);
    }
    async function confirmResult(op:'copy'|'paste'|'save') {
      const buttons=Array.from(footer.querySelectorAll('button'));
      buttons.forEach(b=>b.disabled=true);
      try{
        const result=await (op==='save'?quickBridge.saveActionResult(token,task):
          op==='copy'?quickBridge.copyActionResult(token,task,edit):quickBridge.pasteActionResult(token,task,edit));
        if(closed||task!==seq) return;
        if(result.error) status.textContent=result.error;
        else if(!result.canceled) close();
      }catch{status.textContent='操作失败，请重试';}
      finally{buttons.forEach(b=>b.disabled=false);}
    }
    footer.append(button('复制',()=>void confirmResult('copy'),'qa-copy'),button('直接粘贴',()=>void confirmResult('paste'),'qa-primary'));
  }
  try {
    const data=await quickBridge.getQuickActions(id);
    if(closed){if(data.token) void quickBridge.cancelQuickAction(data.token);return;}
    if(data.error){body.textContent=data.error;return;}
    token=data.token;
    options=data.actions;
    await quickBridge.focusSearch();
    if(!closed) menu();
  }catch{body.textContent='无法打开快捷操作，请重试';}
}
