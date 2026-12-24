// 隐藏窗口不依赖动画帧或 decode 回调，直接从已加载的图片抽样。
(index,n)=>{
  const img=detail.querySelectorAll('img')[index];
  if(!img.complete || img.naturalHeight!==1200) return false;
  const ctx=document.createElement('canvas').getContext('2d');
  ctx.drawImage(img,0,0);
  const passed=ctx.getImageData(0,0,1,1).data[0]===n;
  if(passed){
    URL.revokeObjectURL(urls.get(index));
    urls.delete(index);
  }
  return passed;
}
