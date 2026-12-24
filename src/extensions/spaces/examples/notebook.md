# Markdown 笔记本示例

集合 notes：title 为标题，path 为独立 Markdown 文档路径；正文从文件接口读写。每篇笔记独享 assets/documents/<id>/ 下的 document.md 与 images/；Markdown 使用相对图片路径，删除笔记时同时删除所属图片。通过 space_app.create 保存以下单文件 HTML。

```html
<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Markdown 笔记本</title>
<style>
*{box-sizing:border-box}body{margin:0;height:100dvh;overflow:hidden;color:var(--color-base-content);background:var(--color-base-100);font-family:system-ui,sans-serif}button,input{font:inherit;color:inherit}button{cursor:pointer}button:disabled{opacity:.35;cursor:default}button:focus-visible,input:focus-visible{outline:2px solid var(--color-primary);outline-offset:2px}
.app{display:flex;width:100%;height:100%;min-height:0;overflow:hidden}aside{width:280px;flex:none;display:flex;flex-direction:column;border-right:1px solid var(--space-border);background:var(--color-base-200);padding:14px 12px 10px;gap:12px}.head,.bar,.paging{display:flex;align-items:center;gap:6px}.head{padding-left:6px}.head h2{font-size:18px;letter-spacing:.02em;margin:0;flex:1}.icon{border:0;display:inline-flex;align-items:center;justify-content:center;flex:none;width:36px;height:36px;padding:0;border-radius:9px;background:transparent;color:inherit;transition:background .15s;touch-action:manipulation}.icon:not(:disabled):hover{background:var(--color-base-300)}.icon svg,.searchbox svg,.empty-icon svg,.note-icon svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.65;stroke-linecap:round;stroke-linejoin:round}.searchbox{display:flex;align-items:center;gap:8px;border:1px solid var(--space-border);border-radius:10px;background:var(--color-base-100);padding:0 10px;min-height:38px}.searchbox svg{opacity:.55;width:16px;height:16px}.searchbox input{width:100%;min-width:0;line-height:1.4;border:0;background:transparent;padding:9px 0;outline:none;font-size:13px}.searchbox:focus-within{border-color:var(--color-primary)}
.list{overflow:auto;flex:1;min-height:0;display:flex;flex-direction:column;gap:4px}.note{border:1px solid transparent;text-align:left;background:transparent;display:flex;align-items:center;gap:10px;padding:11px 10px;min-width:0;border-radius:10px;color:inherit}.note:not(.selected):hover{background:var(--color-base-300)}.note.selected{background:var(--color-base-100);border-color:var(--space-border);box-shadow:0 1px 3px #00000008}.note-icon{opacity:.6;flex:none;display:grid;place-items:center}.note-details{min-width:0;flex:1;display:flex;flex-direction:column;gap:5px}.note-title{font-size:14px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.note small,.muted{font-size:12px;opacity:.58}.paging{justify-content:center;gap:12px;border-top:1px solid var(--space-border);padding-top:7px}.paging .icon{width:32px;height:32px}.list-empty{margin:40px auto;text-align:center;font-size:13px;opacity:.55}
main{min-width:0;max-width:100%;flex:1;display:flex;flex-direction:column;min-height:0}.bar{padding:8px 14px;border-bottom:1px solid var(--space-border);min-height:56px}#title{flex:1;min-width:0;border:0;font-weight:650;font-size:17px;background:transparent;outline:none;padding:8px 3px}#doc{width:100%;flex:1;min-height:0;overflow:auto;overflow-x:hidden}#empty{text-align:center;margin:auto;padding:24px;color:var(--color-base-content)}.empty-icon{display:grid;place-items:center;width:68px;height:68px;margin:0 auto 18px;background:var(--color-base-200);border-radius:20px;color:var(--color-base-content);opacity:.65}.empty-icon svg{width:32px;height:32px;stroke-width:1.3}#empty h3{font-size:19px;margin:0 0 8px;font-weight:600}#empty p{font-size:13px;opacity:.55;margin:0}#back{display:none}#status{white-space:nowrap;max-width:90px;overflow:hidden;text-overflow:ellipsis}.danger:not(:disabled):hover{color:var(--color-error)}[hidden]{display:none!important}
@media(max-width:640px){aside{width:100%;border:0;padding:14px}main{display:none}.app.open aside{display:none}.app.open main{display:flex;width:100%;flex:1 0 100%}#back{display:inline-flex}.bar{padding:6px;gap:2px}.bar .icon{width:33px;height:38px}.bar #title{font-size:15px}.bar #status{max-width:48px;font-size:10px}.note{min-height:58px}}
</style></head><body><div class="app" id="app">
<aside><div class="head"><h2>笔记本</h2><button id="new" class="icon" title="新建笔记" aria-label="新建笔记" data-icon="plus"></button></div><div class="searchbox"><span data-icon="search" aria-hidden="true"></span><input id="search" placeholder="搜索笔记" aria-label="搜索笔记"></div><div id="list" class="list"></div><div class="paging"><button id="prev" class="icon" title="上一页" aria-label="上一页" data-icon="left"></button><span class="muted" id="page"></span><button id="next" class="icon" title="下一页" aria-label="下一页" data-icon="right"></button></div></aside>
<main><div id="bar" class="bar" hidden><button id="back" class="icon" title="返回笔记列表" aria-label="返回笔记列表" data-icon="back"></button><input id="title" aria-label="笔记标题" placeholder="无标题"><span id="status" class="muted" role="status"></span><button id="image" class="icon" title="插入图片" aria-label="插入图片" data-icon="image"></button><input type="file" id="imageFile" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden><button id="save" class="icon" title="保存 (Ctrl+S)" aria-label="保存" data-icon="save"></button><button id="delete" class="icon danger" title="删除笔记" aria-label="删除笔记" data-icon="trash"></button></div><div id="empty"><div class="empty-icon" data-icon="note"></div><h3>写下一点想法</h3><p>选择一篇笔记，或新建笔记。</p></div><div id="doc" hidden></div></main></div><script>
const $=id=>document.getElementById(id), size=50, db=SeedApp.db, files=SeedApp.files
const icons={
 plus:'M12 5v14M5 12h14',
 search:'M10.5 17a6.5 6.5 0 1 1 0-13 6.5 6.5 0 0 1 0 13Zm4.8-1.7 4.7 4.7',
 left:'m15 6-6 6 6 6',right:'m9 6 6 6-6 6',back:'m10 5-7 7 7 7M3 12h18',
 image:'M4 4h16v16H4zM4 16l5-5 4 4 2-2 5 5M15 8h.01',
 save:'M5 3h12l4 4v14H3V3zM7 3v6h9V3M7 21v-8h10v8',
 trash:'M4 7h16M7 7l1 14h8l1-14M9 7V4h6v3M10 11v6M14 11v6',
 note:'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h6'
}
const svg=key=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+icons[key]+'"/></svg>'
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=svg(el.dataset.icon))
let current=null, doc=null, editor=null, timer, listSeq=0, offset=0, dirty=false, writing=null, switching=false, uploading=false, pendingUploads=0, imageTarget=null, conflict=false, change=0
const status=s=>($('status').title=s,$('status').textContent=s)
function fail(error){SeedApp.ui.toast(error?.message||String(error),'error')}
async function list(){
 const seq=++listSeq
 const rows=await db.list('notes',{sort:'-updatedAt',q:$('search').value.trim(),offset,limit:size+1,fields:['title']})
 if(seq!==listSeq)return
 $('list').replaceChildren()
 for(const row of rows.slice(0,size)){
  const button=document.createElement('button');button.className='note'+(row.id===current?.id?' selected':'');button.dataset.id=row.id
  const text=document.createElement('span');text.className='note-title';text.textContent=row.title||'无标题'
  const date=document.createElement('small');date.textContent=new Date(row.updatedAt).toLocaleString()
  const icon=document.createElement('span');icon.className='note-icon';icon.innerHTML=svg('note');const details=document.createElement('span');details.className='note-details';details.append(text,date);button.append(icon,details);button.onclick=()=>open(row.id).catch(fail);$('list').append(button)
 }
 if(!rows.length){const empty=document.createElement('div');empty.className='list-empty';empty.textContent='没有笔记';$('list').append(empty)}
 $('prev').disabled=offset===0;$('next').disabled=rows.length<=size;$('page').textContent='第 '+(offset/size+1)+' 页'
}
function changed(){if(!current||switching)return;dirty=true;change++;status('未保存');clearTimeout(timer);if(!conflict)timer=setTimeout(()=>save().catch(fail),800)}
async function save(){
 clearTimeout(timer)
 if(writing){await writing;return save()}
 if(!current||!editor||!doc||!dirty)return true
 if(conflict){status('有冲突，未覆盖');return false}
 const record=current, source=doc, markdown=editor.getMarkdown(), title=$('title').value.trim()||'无标题', at=change
 status('保存中…')
 const operation=(async()=>{
  try{
   const bodyChanged=markdown!==source.content
   if(bodyChanged){const saved=await files.writeText(record.path,markdown,source.version);if(current?.id===record.id)doc=saved}
   if(bodyChanged||title!==record.title){
    const updated=await db.update('notes',record.id,{title},{expectedUpdatedAt:record.updatedAt})
    if(current?.id===record.id)current=updated
   }
   if(current?.id===record.id){dirty=change!==at;status(dirty?'未保存':'已保存')}
   return true
  }catch(error){conflict=true;status('保存失败，内容保留');fail(error);return false}
 })()
 writing=operation
 try{return await operation}finally{if(writing===operation)writing=null;if(dirty&&!conflict){clearTimeout(timer);timer=setTimeout(()=>save().catch(fail),800)}}
}
async function resetCurrent(){
 clearTimeout(timer)
 await editor?.destroy();editor=null;current=null;doc=null;dirty=false;conflict=false
 $('bar').hidden=true;$('doc').hidden=true;$('empty').hidden=false;$('app').classList.remove('open')
}
function isUploading(){return uploading||pendingUploads>0}
async function withSwitch(action){
 if(switching||isUploading())return
 switching=true;editor?.setReadonly(true);$('title').disabled=true
 try{await action()}catch(error){fail(error)}
 finally{switching=false;editor?.setReadonly(false);$('title').disabled=false}
}
async function leaveCurrent(){
 if(await save())return true
 if(!await SeedApp.ui.confirm('当前修改未保存，放弃修改并离开？',{danger:true}))return false
 const latest=await db.get('notes',current.id)
 if(latest&&latest.path===current.path){
  const text=await files.readText(latest.path);editor?.setMarkdown(text.content)
  current=latest;doc=text;$('title').value=latest.title||'';status('已放弃修改')
 }else await resetCurrent()
 clearTimeout(timer);dirty=false;conflict=false
 return true
}
async function openRecord(note,text){
 await editor?.destroy();editor=null
 current=note;doc=text;dirty=false;conflict=false;clearTimeout(timer)
 $('title').value=note.title||'';$('empty').hidden=true;$('bar').hidden=false;$('doc').hidden=false;$('app').classList.add('open');status('加载中…')
 editor=await SeedApp.ui.mountMarkdownEditor($('doc'),{content:text.content,documentPath:note.path,readonly:true,onChange:changed,onUploadStateChange:count=>{pendingUploads=count}})
 status('已保存');await list()
}
function open(id){return withSwitch(async()=>{
 if(id===current?.id&&editor){$('app').classList.add('open');return}
 if(!await leaveCurrent())return
 const note=await db.get('notes',id);if(!note)return
 await openRecord(note,await files.readText(note.path))
})}
$('title').oninput=changed
function saveNow(){if(!switching&&!isUploading())return save().catch(fail)}
$('save').onclick=async()=>{if(switching||isUploading())return;try{
 if(conflict&&current&&doc){const record=current,source=doc,latest=await db.get('notes',record.id);const text=await files.readText(record.path);if(current!==record||doc!==source||switching)return;if(latest?.updatedAt===record.updatedAt&&text.version===source.version)conflict=false}
 await saveNow()
}catch(error){fail(error)}}
$('new').onclick=()=>withSwitch(async()=>{
 if(!await leaveCurrent())return
 let file
 try{file=await files.createText('');const row=await db.create('notes',{title:'无标题',path:file.path});const text=file;file=null;offset=0;await openRecord(row,text)}
 catch(error){if(file)try{await files.remove(file.path)}catch(_){}throw error}
})
$('delete').onclick=()=>withSwitch(async()=>{
 if(!current)return
 const record=current
 if(!await SeedApp.ui.confirm('删除这篇笔记及其所有图片？',{danger:true}))return
 clearTimeout(timer);if(writing)await writing;clearTimeout(timer)
 await db.remove('notes',record.id)
 try{await resetCurrent()}finally{try{await files.remove(record.path)}catch(error){fail(error)}}
 await list()
})
$('image').onclick=()=>{if(editor&&!switching&&!isUploading()){imageTarget=editor;$('imageFile').click()}}
$('imageFile').onchange=async e=>{
 const target=imageTarget;imageTarget=null
 const selected=Array.from(e.target.files||[]);e.target.value=''
 if(!editor||switching||isUploading()||(target&&target!==editor))return
 uploading=true;$('image').disabled=true
 try{for(const file of selected)await editor.insertImage(file)}
 catch(error){fail(error)}finally{uploading=false;$('image').disabled=false}
}
$('back').onclick=()=>withSwitch(async()=>{if(await leaveCurrent())$('app').classList.remove('open')})
$('prev').onclick=()=>{offset=Math.max(0,offset-size);list().catch(fail)};$('next').onclick=()=>{offset+=size;list().catch(fail)}
let searchTimer;$('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{offset=0;list().catch(fail)},250)}
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){e.preventDefault();saveNow()}})
let syncSeq=0
SeedApp.onDataChange(async ev=>{
 if(ev.collection&&ev.collection!=='notes'&&ev.collection!=='_assets')return
 const seq=++syncSeq
 try{
  if(!ev.collection||ev.collection==='notes')await list()
  if(!current||!doc||switching||writing)return
  const record=current, source=doc, latest=await db.get('notes',record.id)
  if(seq!==syncSeq||record!==current||writing||switching)return
  if(!latest){if(dirty||isUploading()){conflict=true;clearTimeout(timer);status('远端已删除，内容保留')}else await withSwitch(resetCurrent);return}
  const text=await files.readText(latest.path)
  if(seq!==syncSeq||record!==current||source!==doc||writing||switching)return
  if(text.version!==source.version||latest.updatedAt!==record.updatedAt){
   if(dirty||isUploading()){conflict=true;clearTimeout(timer);status('远端已修改，内容保留');return}
   if(latest.path!==record.path){await withSwitch(()=>openRecord(latest,text));return}
   current=latest;doc=text;$('title').value=latest.title||'';editor?.setMarkdown(text.content);status('已同步')
  }
 }catch(error){fail(error)}
})
window.addEventListener('beforeunload',e=>{if(dirty||isUploading()){e.preventDefault();e.returnValue=''}})
list().catch(fail)
</script></body></html>
```
