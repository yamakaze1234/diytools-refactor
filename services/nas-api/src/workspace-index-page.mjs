// NAS 索引分页。每次请求由原路由重新鉴权，当前只读快照与后续页通过摘要绑定。
import {createHash} from 'node:crypto';
import {Fault,requireValue} from './config.mjs';

const pageLimit=4*1024*1024;
const snapshotLimit=64*1024*1024;

export function workspaceIndexPage(index,{shop,member,offset,snapshot,requestId}){
 const {summaries,...head}=index;
 const digest=createHash('sha256').update(JSON.stringify([shop,member.workspaceId,member.uid,head])).update('\n');
 let snapshotBytes=0;
 const sizes=summaries.map(row=>{
  const text=JSON.stringify(row),bytes=Buffer.byteLength(text);
  snapshotBytes+=bytes+1;
  if(snapshotBytes>snapshotLimit)throw new Fault('PAYLOAD_TOO_LARGE',413);
  digest.update(text).update('\n');return bytes;
 });
 const actualSnapshot=digest.digest('hex');
 // 原业务 revision 继续用于详情读取。分页摘要另外覆盖实际货号、售券与显示元数据。
 if(snapshot!==null&&snapshot!==actualSnapshot)throw new Fault('WORKSPACE_INDEX_CHANGED',409);
 const total=summaries.length;
 requireValue(offset===0||offset<total);
 // 最后一页的 null 也计入预留空间，短行数时它可能比数字游标更长。
 const indexPage={format:'page-v1',shop,snapshot:actualSnapshot,offset,total,next:total<1000?null:total};
 const data={...head,indexPage,summaries:[]};
 // 加入 HTTP 实际附加的 request_id。预留最大 next 游标长度再逐行计入 UTF-8 字节和逗号。
 let bytes=Buffer.byteLength(JSON.stringify({ok:true,data,request_id:requestId}));
 let end=offset;
 while(end<total){
  const extra=sizes[end]+(end===offset?0:1);
  if(bytes+extra>pageLimit)break;
  bytes+=extra;end++;
 }
 if(end===offset&&end<total)throw new Fault('PAYLOAD_TOO_LARGE',413);
 indexPage.next=end<total?end:null;
 data.summaries=summaries.slice(offset,end);
 return data;
}
