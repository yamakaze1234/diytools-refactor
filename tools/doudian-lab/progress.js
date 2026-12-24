// 只统计一个完整视图，不拼接高级与普通装修。跨域 iframe 不读取。
(()=>{
 const selected=window.__ddPicked?.deref();
 const docs=[document,...Array.from(document.querySelectorAll('iframe'),f=>f.contentDocument).filter(Boolean)];
 const roots=selector=>docs.flatMap(d=>Array.from(d.querySelectorAll(selector)));
 const visible=e=>e.getClientRects().length&&e.ownerDocument.defaultView.getComputedStyle(e).visibility!=='hidden';
 const loaded=e=>e.tagName!=='IMG'||e.complete&&e.naturalWidth>1&&e.naturalHeight>1;
 const background=typeof detailScrollIndex!=='undefined';
 const groups=selected?[selected]:roots('[class*=styles_previewInstanceImgSortableList__],[data-detail-images],[class*=style_root__]')
  .filter(e=>!e.matches('[class*=style_root__]')||e.offsetWidth===375||background&&parseFloat(e.ownerDocument.defaultView.getComputedStyle(e).width)===375);
 const counts=groups.map(root=>Array.from(root.querySelectorAll('img')).filter(visible)).filter(imgs=>imgs.length);
 if(background&&!counts.length&&!selected){
  const media='img,[style*="background-image"],[data-src]:not(source)';
  const selector='[data-detail-images],[class*=detailContent],[class*=detail-content],[class*=decorateCanvas],[class*=editorCanvas],[class*=editor-content],[class*=richText],.ql-editor,.ProseMirror,[contenteditable=true]';
  const candidates=roots(selector).filter(visible).map(root=>({root,imgs:Array.from(root.querySelectorAll(media)).filter(e=>visible(e)&&!e.querySelector('img'))})).filter(x=>x.imgs.length);
  // 与采集脚本一致，通用编辑区有多个独立候选时不混用。
  const outer=candidates.filter(x=>!candidates.some(y=>x!==y&&y.root.contains(x.root)));
  if(outer.length===1)counts.push(outer[0].imgs);
 }
 const measured=counts.map(imgs=>{
  return {imgs,count:imgs.filter(loaded).length};
 });
 const {imgs,count}=measured.sort((a,b)=>b.imgs.length-a.imgs.length||b.count-a.count)[0]||{imgs:[],count:0};
 const state=[count,imgs.length,selected?1:0];
 if(!background||detailScrollIndex===-1)return state;
 // 返回当前全部未加载槽位下标，避免回扫时对已加载位重复核查和全 DOM 扫描。
 if(detailScrollIndex===-999)return imgs.flatMap((img,i)=>loaded(img)?[]:[i]);
 // 回扫负下标只滚动未加载项，避免再次遍历已经加载的长图。
 const index=detailScrollIndex, img=imgs[index>=0?index:-index-2];
 const moved=!!img&&(index>=0||!loaded(img));
 if(moved)img.scrollIntoView({block:'center',behavior:'instant'});
 return [...state,moved?1:0];
})()
