/** 由点击事件取得浏览器用户激活，同源 Web Lite 宿主也可提供选择器。 */
function browserPicker(){
 for(const host of new Set([globalThis,globalThis.top])){
  try{if(host?.isSecureContext&&typeof host.showSaveFilePicker==='function')return host.showSaveFilePicker.bind(host);}
  catch{/* 跨域宿主不可访问，继续使用浏览器下载。 */}
 }
 return null;
}

const encode=blob=>new Promise((resolve,reject)=>{
 const reader=new FileReader();
 reader.onload=()=>resolve(String(reader.result).split(',')[1]);
 reader.onerror=()=>reject(Error('读取导出文件失败'));
 reader.readAsDataURL(blob);
});

export async function saveSingleFile({fileName,createBlob,download,nativeSave=globalThis.pywebview?.api?.save_export_file,
 picker=browserPicker(),accept,description='Excel 表格',encodeBlob=encode}){
 if(nativeSave){
  const blob=createBlob();
  if(blob.size>64*1024*1024)throw Error('单个文件超过 64 MiB');
  const result=await nativeSave({defaultName:fileName,base64:await encodeBlob(blob)});
  if(result?.cancelled)return {status:'cancelled'};
  if(!result?.ok||!result.path)throw Error('文件未能保存');
  return {status:'saved',location:result.path,fileName:result.fileName};
 }
 if(picker){
  let handle;
  try{handle=await picker({suggestedName:fileName,types:[{description,accept}],excludeAcceptAllOption:true});}
  catch(error){
   if(error?.name==='AbortError')return {status:'cancelled'};
   if(error?.name!=='SecurityError')throw error;
  }
  if(handle){
   const blob=createBlob(),stream=await handle.createWritable();
   try{await stream.write(blob);await stream.close();}
   catch(error){try{await stream.abort();}catch{/* 保留原写入错误。 */}throw error;}
   return {status:'saved',fileName:handle.name||fileName};
  }
 }
 download(createBlob(),fileName);
 return {status:'downloaded',fileName};
}

/** 浏览器下载只能确认已发起，原生和浏览器写入回执分别显示实际位置。 */
export function sourceFileMessage(result,count,hasDraft){
 if(result.status==='cancelled')return '已取消输出源表格导出';
 const note=hasDraft?'。包含当前未保存内容，导出不会自动保存更改。':'';
 if(result.status==='downloaded')return `已发起下载「${result.fileName}」（本店 ${count} 条输出源），请在浏览器下载记录查看`+note;
 return `已导出本店 ${count} 条输出源，${result.location?'保存到：'+result.location:'已保存为：'+result.fileName}`+note;
}

export const xlsxAccept={'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':['.xlsx']};
