import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory,IDBObjectStore} from 'fake-indexeddb';
import {createReplaceStore,RETENTION_MS} from '../public/workbench/detail-replace-store.js';
import {projectTaskLists} from '../public/workbench/detail-replace-model.js';

const start=Date.UTC(2026,0,1);
const job=(id,status='committed',shopId='intel')=>({
 schema:'doudian.replace-job.v1',id,jobId:id,shopId,createdAt:start-1,updatedAt:start,
 links:[{workbenchProductId:id,status}]
});
// 按旧版库结构直接写入，不使用新版保存路径补齐时间。
async function seed(factory,rows){
 const open=factory.open('diy-doudian-replace-v1:intel',1);
 open.onupgradeneeded=()=>{
  for(const name of ['jobs','candidates','audit'])open.result.createObjectStore(name);
 };
 const db=await new Promise((resolve,reject)=>{
  open.onsuccess=()=>resolve(open.result);
  open.onerror=()=>reject(open.error);
 });
 const tx=db.transaction(['jobs','candidates','audit'],'readwrite');
 for(const row of rows)tx.objectStore('jobs').put(row,row.jobId);
 tx.objectStore('audit').put('unchanged','audit');
 tx.objectStore('candidates').put(['pending'],'intel');
 await new Promise(resolve=>{tx.oncomplete=resolve;});
 return db;
}
test('旧库每店全量读回，5 条历史、未结单列；跨周期启动仅扫描一次，事务中断回滚',async()=>{
 const dbFactory=new IDBFactory();
 let time=start;
 const open=(id='intel')=>createReplaceStore(id,{dbFactory,now:()=>time});
 const states=['preflight','replacing','unknown_outcome','reconcile_only','ready_for_takeover','submitted_pending_verify','under_review','queued','old_unknown','partial_kinds'];
 const legacy=[job('old'),{...job('empty'),endedAt:null},{...job('wrongShop'),shopId:'jonsbo',endedAt:start},
  ...states.map(s=>({...job(s,s),endedAt:start}))];
 const db=await seed(dbFactory,legacy);
 const a=open(),b=open(),other=open('jonsbo');
 await a.saveJob(await a.getJob('old'));
 assert.equal((await a.getJob('old')).endedAt,undefined);
 for(let i=1;i<=55;i++)await a.saveJob({...job('j'+i),createdAt:start});
 await other.saveJob(job('j1','manual_done','jonsbo'));
 assert.equal((await a.listJobs()).length,55+legacy.length-1);
 const {history,recovery}=projectTaskLists(await a.listJobs());
 assert.equal(history.length,5);
 for(const s of states.filter(s=>s!=='old_unknown'))assert.ok(recovery.some(j=>j.id===s),s);
 assert.equal((await a.sweep()).removed,0);
 time++;
 await a.saveJob(job('later','manual_done'));
 time=start+RETENTION_MS-1;
 assert.equal((await b.sweep()).scanned,false);
 time++;
 // 让清理事务在水位提交前中止，删除必须一并撤销。
 const put=IDBObjectStore.prototype.put;
 try{
  IDBObjectStore.prototype.put=function(value,key){
   if(this.name==='candidates'&&Array.isArray(key)){this.transaction.abort();return;}
   return put.call(this,value,key);
  };
  await assert.rejects(b.sweep());
 }finally{IDBObjectStore.prototype.put=put;}
 assert.ok(await a.getJob('j1'));
 await b.saveJob(job('j1','replacing'));
 const results=await Promise.all([a.sweep(),b.sweep(),open().sweep()]);
 assert.deepEqual(results.filter(x=>x.scanned),[{scanned:true,removed:54}]);
 assert.ok(await a.getJob('later'));
 assert.equal((await a.getJob('j1')).endedAt,undefined);
 assert.equal((await other.listJobs()).length,1);
 assert.deepEqual(await b.loadCandidates('intel'),['pending']);
 time+=RETENTION_MS*3;
 assert.equal((await open().sweep()).removed,1);
 for(const row of legacy)assert.ok(await a.getJob(row.id));
 const audit=db.transaction('audit').objectStore('audit').get('audit');
 assert.equal(await new Promise(resolve=>{audit.onsuccess=()=>resolve(audit.result);}),'unchanged');
});
import {chromium} from 'playwright';
import {readFile} from 'node:fs/promises';

test('任务区可找回历史五条以外的在途和未明记录，恢复不发上传',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage();
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.host!=='test.invalid')return route.abort();
   if(url.pathname==='/')return route.fulfill({body:'<body></body>',contentType:'text/html'});
   return route.fulfill({body:await readFile(new URL('../public/workbench'+url.pathname,import.meta.url)),contentType:'application/javascript'});
  });
  await page.goto('https://test.invalid/');
  const report=await page.evaluate(async()=>{
   const {createReplaceTaskController}=await import('/detail-replace-ui.js');
   const {createReplaceStore}=await import('/detail-replace-store.js');
   const st=createReplaceStore('intel'),actions=[];
   const states=['unknown_outcome','preflight','replacing',...Array(5).fill('committed')];
   for(const [i,status] of states.entries()){
    const id='job-'+i;
    await st.saveJob({id,shopId:'intel',createdAt:Date.now()-10000+i,links:[{
     status,workbenchProductId:id,productName:id,doudianProductId:'12345',targets:[],warnings:[],blockers:[],
     commitIntent:i===0?{operationId:id}:null
    }]});
   }
   const ctrl=createReplaceTaskController({shop:()=>({id:'intel',name:'测试店'}),mountRoot:document.body,
    invoke:async r=>{actions.push(r.action);return {intents:[]};}});
   await ctrl.openDialog({});
   const select=document.querySelector('#ddr-recovery');
   const restored=[];
   for(const option of [...select.options].slice(1)){
    select.value=option.value;select.dispatchEvent(new Event('change'));
    const link=ctrl.getCurrentJob().links[0];
    restored.push([link.status,link.commitIntent?.operationId||'']);
   }
   document.querySelector('#ddr-tab-history').click();
   return {actions,restored,count:document.querySelectorAll('#ddr-history-list .dd-hist-item').length};
  });
  assert.equal(report.count,5);
  assert.deepEqual(report.restored,[['blocked',''],['blocked',''],['unknown_outcome','job-0']]);
  assert.deepEqual(report.actions,['replace-read-intents']);
 }finally{await browser.close();}
});

test('已提交但尚有跳过、拒绝和暂停在第六条以后仍能接续',()=>{
 const rows=[{...job('skipped'),links:[{status:'committed',skippedItems:[{}]}]},job('rejected','rejected'),{...job('paused'),paused:true}];
 const view=projectTaskLists([...Array(5).fill(job('recent')),...rows]);
 assert.deepEqual(view.recovery,rows);
});

test('真实 IndexedDB 并发合并冲突拒绝原错误，解锁核销只匹配同店同操作',async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.host!=='test.invalid')return route.abort();
   if(url.pathname==='/')return route.fulfill({body:'<body></body>',contentType:'text/html'});
   return route.fulfill({body:await readFile(new URL('../public/workbench'+url.pathname,import.meta.url)),contentType:'application/javascript'});
  });
  await page.goto('https://test.invalid/');
  const result=await page.evaluate(async()=>{
   const {createReplaceTaskController}=await import('/detail-replace-ui.js');
   const {createReplaceStore}=await import('/detail-replace-store.js');
   const st=createReplaceStore('intel'),actions=[];
   const make=(id,pid,status,op)=>({id,jobId:id,shopId:'intel',createdAt:Date.now()+Number(id.slice(-1)),links:[{
    shopId:'intel',status,workbenchProductId:pid,productName:pid,doudianProductId:'12345',targets:[],warnings:[],blockers:[],
    lastReconcileOutcome:'not_applied',commitIntent:op?{operationId:op}:null
   }]});
   const both=await Promise.allSettled(['a','b'].map(pid=>createReplaceStore('intel').addBatchLinks({...make('b0',pid,'queued'),batchId:'b0'})));
   const conflict=both.find(r=>r.status==='rejected')?.reason?.message;
   const count=(await st.getJob('b0')).links.length;
   const create=()=>createReplaceTaskController({shop:()=>({id:'intel',name:'测试店'}),mountRoot:document.body,
    invoke:async r=>{actions.push(r.action);return {intents:[]};}});
   const foreign=createReplaceStore('jonsbo');
   await foreign.saveJob({...make('other0','pid0','unknown_outcome','op0'),shopId:'jonsbo'});
   const locks=[];
   const options={productsList:['pid0','pid1'].map(workbenchProductId=>({workbenchProductId,name:workbenchProductId,shopId:'intel',configs:[],record:{}}))};
   const readLocks=()=>[...document.querySelectorAll('dialog[open] #ddr-link-picker input[data-pid]:disabled')].map(b=>b.dataset.pid);
   for(const [i,status] of ['unknown_outcome','reconcile_only'].entries()){
    const pid='pid'+i,op='op'+i;
    const old=make('old'+(1+i*2),pid,status,op),recent=make('new'+(2+i*2),pid,status,op);
    await st.saveJob(old);await st.saveJob(recent);
    const ctrl=create();await ctrl.openDialog(options);
    const label=i?'确认已核对并解锁':'确认未发布并解锁';
    const button=[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent===label);
    await button.onclick();
    const check=c=>{
     document.querySelector('dialog[open] #ddr-new-task').click();
     return readLocks();
    };
    locks.push(check(ctrl));ctrl.dispose();
    const next=create();await next.openDialog(options);locks.push(check(next));next.dispose();
   }
   await st.saveJob(make('new5','pid0','unknown_outcome','later'));
   const last=create();await last.openDialog(options);
   document.querySelector('dialog[open] #ddr-new-task').click();
   locks.push(readLocks());
   const other=(await foreign.listJobs())[0].links[0].status;
   last.dispose();
   // 旧批次仍在时，无新增任务的失败或跳过不能被默认选中的旧任务盖住。
   const history={...make('history9','pid1','queued'),createdAt:Date.now()+100,batchId:'history9',batchReport:[{pid:'旧报告'}]};
   await st.saveJob(history);
   let shopId='intel';
   const reports=[],controller=createReplaceTaskController({shop:()=>({id:shopId,name:'合成'}),mountRoot:document.body,
    invoke:async()=>({intents:[]})});
   const readReport=()=>{
    const box=document.querySelector('dialog[open] #ddr-batch-report');
    reports.push([!box.hidden&&box.open&&box.getBoundingClientRect().height>0,box.querySelector('div').textContent]);
   };
   for(const status of ['待查','跳过']){
    controller.rememberBatchResult({shopId,report:[{pid:'本轮',status}]});
    await controller.openDialog(options);readReport();
    document.querySelector('dialog[open] [data-task-id="history9"]').click();readReport();
    document.querySelector('dialog[open] #ddr-close').click();
   }
   // 同批补跑复用任务 ID。自动打开看回执，主动点同卡、另一卡或接续下拉都只看持久化报告。
   const replay=jobId=>controller.rememberBatchResult({shopId,jobId,report:[{pid:'本轮',status:'已有'}]});
   const close=()=>document.querySelector('dialog[open] #ddr-close').click();
   const card=id=>document.querySelector('dialog[open] [data-task-id="'+id+'"]').click();
   const extra=async(id,pid,createdAt)=>st.saveJob({...make(id,'pid1','queued'),createdAt,batchId:id,batchReport:[{pid}]});
   await extra('another8','另一任务',history.createdAt-1);
   await extra('earlier0','较早任务',1);
   const before=await st.listJobs();
   replay(history.jobId);
   await controller.openDialog({...options,batchOptions:{shopId,linkedJobId:history.jobId}});readReport();
   card(history.jobId);readReport();
   card('another8');readReport();
   replay('earlier0');readReport();
   const recovery=document.querySelector('dialog[open] #ddr-recovery');
   recovery.value='earlier0';recovery.onchange();readReport();close();
   await controller.openDialog(options);readReport();close();
   shopId='jonsbo';await controller.openDialog({productsList:[]});readReport();close();
   shopId='intel';await controller.openDialog(options);readReport();controller.dispose();
   return {conflict,count,locks,actions,other,reports,before,after:await st.listJobs()};
  });
  assert.deepEqual(result.reports.map(([open,text])=>[open,text.trim()]),[
   [true,'· 本轮 · 待查 ·'],[false,'· 旧报告 ·  ·'],[true,'· 本轮 · 跳过 ·'],[false,'· 旧报告 ·  ·'],
   [true,'· 本轮 · 已有 ·'],[false,'· 旧报告 ·  ·'],[false,'· 另一任务 ·  ·'],
   [true,'· 本轮 · 已有 ·'],[false,'· 较早任务 ·  ·'],[true,'· 本轮 · 已有 ·'],[false,''],[true,'· 本轮 · 已有 ·']]);
  assert.deepEqual(result.after,result.before);
  assert.deepEqual(result.locks,[[],[],[],[],['pid0']]);
  assert.match(result.conflict,/占用此后台商品/);
  assert.equal(result.other,'unknown_outcome');
  assert.equal(result.count,1);assert.deepEqual(errors,[]);
  assert.ok(result.actions.every(a=>['replace-read-intents','replace-clear-intent'].includes(a)));
 }finally{await browser.close();}
});
