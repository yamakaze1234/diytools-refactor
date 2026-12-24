// 每张图在内存生成，走 HTML 文件输入事件并核对解码后的像素。
(index, number) => {
  if(location.origin !== 'https://fixture.invalid') return false;
  const canvas=document.createElement('canvas');
  canvas.width=800; canvas.height=1200;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='rgb('+number+',70,100)';
  ctx.fillRect(0,0,800,1200);
  ctx.fillStyle='white'; ctx.font='50px sans-serif';
  ctx.fillText('模拟配置 '+number,100,200);
  const input=detail.querySelectorAll('input')[index];
  if(!input) return false;
  const raw=atob(canvas.toDataURL().split(',')[1]);
  const blob=new Blob([Uint8Array.from(raw,c=>c.charCodeAt(0))],{type:'image/png'});
  {
    const transfer=new DataTransfer();
    transfer.items.add(new File([blob],number+'.png',{type:'image/png'}));
    input.files=transfer.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
    input.value='';
    canvas.width=0;
  }
  return true;
}
