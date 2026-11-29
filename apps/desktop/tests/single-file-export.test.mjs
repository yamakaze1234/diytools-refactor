import test from 'node:test';
import assert from 'node:assert/strict';
import {saveSingleFile,sourceFileMessage,xlsxAccept} from '../public/workbench/single-file-export.js';

const fileName='样例.xlsx';
const blob=new Blob(['example']);

test('浏览器先打开选择器，再生成、写入并关闭工作簿',async()=>{
 const actions=[];
 const result=await saveSingleFile({fileName,accept:xlsxAccept,nativeSave:null,createBlob:()=>{actions.push('blob');return blob;},
  picker:async options=>{assert.equal(options.suggestedName,fileName);actions.push('picker');return {name:'另存.xlsx',createWritable:async()=>({
   write:async value=>{assert.equal(value,blob);actions.push('write');},close:async()=>actions.push('close')})};}});
 assert.deepEqual(actions,['picker','blob','write','close']);
 assert.match(sourceFileMessage(result,2,true),/另存.xlsx.*包含当前未保存内容/);
});

test('取消不会生成工作簿或回退下载，受限浏览器仅提示下载已发起',async()=>{
 const unexpected=()=>assert.fail('不应下载或生成');
 const cancelled=await saveSingleFile({fileName,nativeSave:null,createBlob:unexpected,download:unexpected,
  picker:async()=>{throw new DOMException('cancel','AbortError');}});
 assert.deepEqual(cancelled,{status:'cancelled'});
 const downloaded=await saveSingleFile({fileName,nativeSave:null,createBlob:()=>blob,download:(data,name)=>{assert.equal(data,blob);assert.equal(name,fileName);},picker:null});
 assert.match(sourceFileMessage(downloaded,1,false),/已发起下载.*浏览器下载记录/);
});

test('桌面原生回执含完整路径，写入错误后浏览器可再次尝试',async()=>{
 const saved=await saveSingleFile({fileName,createBlob:()=>blob,encodeBlob:async()=> 'ZXhhbXBsZQ==',
  nativeSave:async payload=>{assert.deepEqual(payload,{defaultName:fileName,base64:'ZXhhbXBsZQ=='});return {ok:true,path:'/exports/样例.xlsx',fileName};}});
 assert.match(sourceFileMessage(saved,1,false),/\/exports\/样例.xlsx/);
 let aborted=false;
 await assert.rejects(saveSingleFile({fileName,nativeSave:null,createBlob:()=>blob,
  picker:async()=>({createWritable:async()=>({write:async()=>{throw Error('磁盘不可用');},abort:async()=>{aborted=true;}})})}),/磁盘不可用/);
 assert.equal(aborted,true);
});
