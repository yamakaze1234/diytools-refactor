import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createCustomPriceSync,mergeCustomPriceDocument} from '../src/custom-price-sync.mjs';
import {defaultCustomPriceWho} from '../src/config.mjs';

const item=(name,price,who=['自选业务员'],scope='host')=>({name,price,who,scope});
const doc=items=>({v:1,at:'2026-01-01 00:00:00',enabled:false,items});
const manual=(gid,cost_cents,name='工作台商品')=>({goods_id:gid,cost_cents,name});
const now=Date.parse('2026-12-01T06:00:00Z');

test('只维护托管商品，保留原名、人员、总开关和额外手加项',()=>{
 const original=doc({'29156':item('保留名',10,['甲'],'erp'),'999':item('手加',22,['乙'],'both')});
 const first=mergeCustomPriceDocument(original,null,[manual('29156',70000),manual('375673',10005)],{now});
 assert.deepEqual(first.stats,{added:1,updated:1,removed:0,kept:1});
 assert.deepEqual(first.nextDoc,{
  v:1,at:'2026-12-01 14:00:00',enabled:false,items:{
   '29156':item('保留名',700,['甲']),'375673':item('工作台商品',100.05,[...defaultCustomPriceWho]),'999':original.items['999'],
  },
 });
 assert.deepEqual(first.nextState.managed_gids['29156'],{price:700,synced_at:first.nextDoc.at});
 // 模拟界面只保存四个原生字段；托管记录独立，仍可准确移除。
 const cleaned=JSON.parse(JSON.stringify(first.nextDoc));
 const again=mergeCustomPriceDocument(cleaned,first.nextState,[manual('375673',10005)],{now});
 assert.deepEqual(again.stats,{added:0,updated:0,removed:1,kept:2});
 assert.ok(!('29156' in again.nextDoc.items));
 assert.deepEqual(again.nextDoc.items['999'],original.items['999']);
 const equal=mergeCustomPriceDocument(again.nextDoc,again.nextState,[manual('375673',10005)],{now:now+60000});
 assert.equal(equal.changed,false);
 assert.equal(equal.nextDoc.at,again.nextDoc.at);
 assert.equal(equal.nextState,again.nextState);
});

const read=async path=>JSON.parse(await readFile(path,'utf8'));
async function waitFor(fn){
 for(let i=0;i<120;i++){
  if(await fn())return;
  await delay(10);
 }
 throw Error('等待自定义价格同步超时');
}
async function fixture(t){
 const external=process.env.NAS_CUSTOM_PRICE_TEST_ROOT;
 const dir=await mkdtemp(join(external||tmpdir(),'price-case-'));
 if(!external)t.after(()=>rm(dir,{recursive:true}));
 return {filePath:join(dir,'自定义价格.json'),statePath:join(dir,'托管.json'),dir};
}
function runner(options){
 return createCustomPriceSync({initialDelayMs:0,intervalMs:60000,debounceMs:0,...options});
}
test('定时与触发单飞，提交后补跑；停机等待写完且无变化不刷新时间',async t=>{
 const paths=await fixture(t);
 let latest={items:[manual('1',72100)]},active=0,max=0,calls=0,release;
 const gate=new Promise(resolve=>{release=resolve;});
 const worker=runner({...paths,readManual:async()=>{
  const data=latest;
  max=Math.max(max,++active);
  if(++calls===1)await gate;
  active--;
  return data;
 }});
 t.after(async()=>{release();await worker.stop();});
 worker.start();
 await waitFor(()=>calls===1);
 latest={items:[manual('1',72200)]};
 for(let i=0;i<10;i++)worker.trigger();
 release();
 await waitFor(async()=>{try{return (await read(paths.statePath)).managed_gids['1']?.price===722;}catch{return false;}});
 assert.equal(max,1);
 assert.equal(calls,2);
 const time=(await stat(paths.filePath)).mtimeNs??(await stat(paths.filePath)).mtimeMs;
 const at=(await read(paths.filePath)).at;
 // DB 指纹是否相同由 reader 表达，两个路径都应保持价格文件。
 worker.trigger();await waitFor(()=>calls===3);
 latest={items:[manual('1',72200)]};
 worker.trigger();await waitFor(()=>calls===4);
 await worker.stop();
 assert.equal((await stat(paths.filePath)).mtimeNs??(await stat(paths.filePath)).mtimeMs,time);
 assert.equal((await read(paths.filePath)).at,at);

 let finish,began=false,stopped=false;
 const end=new Promise(resolve=>{finish=resolve;});
 const pending=runner({...paths,readManual:async()=>{began=true;await end;return {items:[manual('1',72500)]};}});
 t.after(async()=>{finish();await pending.stop();});
 pending.start();await waitFor(()=>began);
 const stop=pending.stop().then(()=>{stopped=true;});
 await delay(15);assert.equal(stopped,false);
 finish();await stop;
 assert.equal((await read(paths.filePath)).items['1'].price,725);
});
test('损坏原生文件或状态文件均拒绝覆盖',async t=>{
 const paths=await fixture(t),errors=[];
 const work=runner({...paths,readManual:async()=>({items:[manual('1',5000)]}),logger:x=>errors.push(x)});
 t.after(()=>work.stop());
 await writeFile(paths.filePath,'{截断数据');
 work.start();await waitFor(()=>errors.length>0);
 assert.equal(await readFile(paths.filePath,'utf8'),'{截断数据');
 assert.match(errors[0],/INVALID_CUSTOM_PRICE_DOCUMENT/);
 await writeFile(paths.filePath,JSON.stringify(doc({'2':item('手加',20)})));
 await writeFile(paths.statePath,'{}');
 work.trigger();await waitFor(()=>errors.length>1);
 assert.deepEqual(await read(paths.filePath),doc({'2':item('手加',20)}));
 assert.match(errors[1],/INVALID_CUSTOM_PRICE_STATE/);
});
test('价格已写而状态未提交时，跨进程恢复托管，保留期间手加条目',async t=>{
 const paths=await fixture(t),existing=doc({'9':item('原手加',50)});
 const created=mergeCustomPriceDocument(existing,null,[manual('1',10000)],{now});
 const signature=price=>createHash('sha256').update(JSON.stringify([['1',price]])).digest('hex');
 await writeFile(paths.filePath,JSON.stringify({...created.nextDoc,items:{...created.nextDoc.items,'6':item('期间手加',30)}}));
 await writeFile(paths.statePath+'.pending',JSON.stringify({v:1,touched:['1'],before:signature(null),
  after:signature([100,'host']),nextState:created.nextState}));
 const worker=runner({...paths,readManual:async()=>({items:[]})});
 t.after(()=>worker.stop());
 worker.start();
 await waitFor(async()=>{try{return Object.keys((await read(paths.statePath)).managed_gids).length===0;}catch{return false;}});
 await worker.stop();
 assert.deepEqual((await read(paths.filePath)).items,{'6':item('期间手加',30),'9':existing.items['9']});
 await assert.rejects(readFile(paths.statePath+'.pending'),{code:'ENOENT'});
});
