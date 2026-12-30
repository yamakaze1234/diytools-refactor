/** 通过真实 ERP 匹配面板操作合成 SKU。所有浏览器请求均由隔离上下文拦截。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {chromium} from 'playwright';

const origin='http://localhost';
const selected=['create','reuse','updateBind','update','already','conflict'];
const session={connected:true,user:'simulated',domain:'isolated',supportsShopMatching:true,supportsDirectUpdate:true,supportsDirectCreate:true};
const options=[
 ['自动修复只处理同店三条新绑定，双窗和重开不重复发送',{mode:'auto',peer:true}],
 ['取消勾选后由完成卡片手动补修，连点只提交一次',{mode:'manual'}],
 ['重读发现未保存草稿，停止发送并保留套餐成功',{mode:'draft'}],
 ['同 BOM 的其他套餐 ID 也拦截',{mode:'binding'}],
 ['套餐 BOM 漂移时停止发送',{mode:'bom'}],
 ['已冻结预览摘要变化时停止发送',{mode:'digest'}],
 ['在途台账落盘失败时不发请求',{mode:'storage'}],
 ['不混用另一店的回执',{mode:'shop'}],
 ['旧组件缺少修复能力时提示升级',{mode:'legacy'}],
 ['ERP 响应丢失停止后续发送，重开保留未知回执',{mode:'unknown',peer:true}],
 ['ERP 限流停止后续发送，保留已受理项和待核项',{mode:'limit'}],
 ['纯更新与原已一致记录不创建订单修复任务',{mode:'update'}]
];

test('工作台 ERP 订单修复禁网自测',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try{
  for(const [label,option] of options)await t.test(label,async()=>{
   const context=await browser.newContext();
   const {mode}=option;
   const calls=[],errors=[];
   let job=null,childInputs=[],statusAfterDetail=0,reads=0;
   const ids=mode==='update'?selected.slice(3):selected;
   const expected={101:2,102:1};
   const makeItem=configId=>({configId,shopId:'76',localShopId:'intel',spu:'700',sku:String(800+selected.indexOf(configId)),
    saved:true,savedVersion:8,actualParts:[],extras:[]});
   const sourceRows=ids.map(configId=>({configId,shopId:'76',spu:'700',sku:makeItem(configId).sku,goodsId:String(900+selected.indexOf(configId)),
    action:configId,state:configId==='conflict'?'conflict':'verified',expected,expectedTotal:2}));
   if(mode==='shop')sourceRows[1].shopId='32';
   const counts=rows=>Object.fromEntries([...new Set(rows.map(row=>row.action))].map(action=>[action,rows.filter(row=>row.action===action).length]));
   function view(payload={}){
    if(!job)return {job:null,supportsReviewQueue:true};
    const filtered=job.items.filter(row=>!payload.filter||payload.filter==='all'||row.action===payload.filter);
    const offset=payload.offset??0,limit=payload.limit??50;
    return {job:{...job,items:filtered.slice(offset,offset+limit),filteredTotal:filtered.length},supportsReviewQueue:true};
   }
   function gateway(action,payload={}){
    calls.push({action,payload});
    if(action==='status')return session;
    if(action==='match_status'){
     if(job?.phase==='running'&&job.direct)job={...job,phase:'partial',active:false};
     else if(job?.phase==='previewing')job={...job,phase:'preview',active:false};
     else if(mode==='digest'&&job?.phase==='preview'&&++statusAfterDetail>=2)job={...job,previewDigest:'replaced'};
     return view(payload);
    }
    if(action==='match_direct'){
     assert.equal(job,null,'只允许发起一批套餐匹配');
     job={id:payload.jobId,phase:'running',active:true,direct:true,updateOnly:false,allowCreate:true,items:sourceRows,
      actionCounts:counts(sourceRows),total:sourceRows.length,verifiedCount:sourceRows.length-1,reviewCount:0,hasConflicts:true,conflictIds:['conflict']};
     return view();
    }
    if(action==='match_preview'){
     assert.ok(payload.recordId.startsWith('auto-repair-'));
     assert.equal(payload.mode,'rematch');
     assert.deepEqual(payload.items.map(item=>[item.shopId,item.sku]),[['76','800'],['76','801'],['76','802']]);
     childInputs=payload.items;
     const items=payload.items.map(({configId})=>({...sourceRows.find(row=>row.configId===configId),state:'previewed',action:'already'}));
     if(mode==='binding')items[1].goodsId='999';
     if(mode==='bom')items[1].expected={101:1,102:1};
     job={id:'repair',recordId:payload.recordId,phase:'previewing',active:true,items,total:items.length,actionCounts:counts(items),
      matchingProtocol:2,supportsShopMatching:true,previewDigest:'frozen',hasConflicts:false,conflictIds:[],
      ...(mode==='legacy'?{}:{alreadyIds:items.map(row=>row.configId),orderRepairCount:0})};
     return view();
    }
    if(action==='match_execute'){
     assert.deepEqual(payload,{matchingProtocol:2,jobId:'repair',previewDigest:'frozen',repairOnly:true,recordId:job.recordId});
     assert.ok(reads>=3,'套餐提交、子任务预览及发前都应读取已保存配置');
     const uncertain=['unknown','limit'].includes(mode);
     job={...job,phase:uncertain?'needs_review':'done',active:false,orderRepairCount:uncertain?1:3,
      message:mode==='limit'?'ERP 返回 405 或限流，已停发，请稍后人工核验。':'',
      items:job.items.map((row,i)=>!uncertain||i===0?{...row,state:'verified',orderRepair:'confirmed'}:
       i===1?{...row,state:'needs_review',orderRepair:'pending',pendingStep:{operation:'repair_orders'}}:{...row,state:'pending',orderRepair:'pending'})};
     if(mode==='unknown')throw Error('模拟 ERP 接收后连接中断');
     return view();
    }
    if(action==='match_clear'){job=null;return view();}
    throw Error('未登记的模拟操作 '+action);
   }
   async function open(){
    const page=await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    page.on('dialog',dialog=>dialog.accept());
    await page.route('**/*',async route=>{
     const url=new URL(route.request().url());
     if(url.origin!==origin)return route.abort();
     if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><dialog><div></div></dialog>'});
     if(!/^\/[\w.-]+\.js$/.test(url.pathname))return route.abort();
     return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../public/workbench'+url.pathname,import.meta.url))});
    });
    await page.exposeFunction('gateway',gateway);
    await page.exposeFunction('readSnapshots',(list,shopId)=>{
     reads++;
     if(shopId!==undefined)assert.equal(shopId,'intel');
     if(mode==='draft'&&reads>1)throw Error('模拟存在未保存草稿');
     return list.map(makeItem);
    });
    await page.goto(origin);
    await page.evaluate(async ({ids,mode})=>{
     const {createErpMatchingUi}=await import('/erp-matching-ui.js');
     if(mode==='storage'){
      const original=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
       if(key.startsWith('diy-erp-order-repair-v1:')&&JSON.parse(value).stage==='sending')throw Error('模拟在途台账无法保存');
       return original.call(this,key,value);
      };
     }
     const dialog=document.querySelector('dialog');
     window.matchUi=createErpMatchingUi({
      openDialog(_,html){dialog.querySelector('div').innerHTML=html;if(!dialog.open)dialog.showModal();},
      closeDialog:()=>dialog.close(),selectedIds:()=>ids,currentShopId:()=>'intel',errorText:error=>error.message,
      request:({action,payload})=>window.gateway(action,payload),
      snapshots:(ids,{verifyFresh,shopId})=>{if(!verifyFresh)throw Error('缺少只读重读');return window.readSnapshots(ids,shopId);}
     });
     window.matchUi.selected(ids.length);
     await window.matchUi.open();
    },{ids,mode});
    return page;
   }
   const repairCalls=()=>calls.filter(call=>call.action==='match_execute');
   try{
    const page=await open();
    assert.equal(await page.locator('#erp-match-auto-orders').isChecked(),true);
    if(mode==='manual')await page.uncheck('#erp-match-auto-orders');
    await page.click('#erp-match-direct');
    if(option.peer)await open();
    if(mode==='manual'){
     await page.locator('#erp-order-repair-manual').waitFor();
     assert.equal(repairCalls().length,0);
     await page.evaluate(()=>{
      const button=document.querySelector('#erp-order-repair-manual');
      button.click();button.click();
     });
    }
    if(mode==='update'){
     await page.waitForFunction(()=>!document.querySelector('#erp-match-preview').disabled);
     assert.ok(!calls.some(call=>call.action==='match_preview'));
    }else{
     const result={auto:/已受理 3 个 SKU/,manual:/已受理 3 个 SKU/,draft:/未保存草稿/,binding:/套餐或 BOM 已变化/,
      bom:/套餐或 BOM 已变化/,digest:/预览已变化/,storage:/在途台账无法保存/,shop:/证据不完整/,legacy:/请更新 ERP 组件/,unknown:/回执未确认/,limit:/限流/}[mode];
     await page.waitForFunction(pattern=>new RegExp(pattern).test(document.querySelector('#erp-order-repair-result').textContent),result.source);
     const text=await page.locator('#erp-order-repair-result').textContent();
     assert.doesNotMatch(text,/订单已修复|订单已全部修复/);
     if(['auto','manual','unknown','limit'].includes(mode)){
      assert.deepEqual(childInputs.map(item=>item.configId),['create','reuse','updateBind']);
      assert.equal(repairCalls().length,1);
      const reopened=await open();
      assert.match(await reopened.locator('#erp-order-repair-result').textContent(),result);
      assert.equal(await reopened.locator('#erp-order-repair-manual').isVisible(),false);
      assert.equal(repairCalls().length,1);
      if(mode==='unknown'){
       // 模拟重启组件后暂时找不到活动任务，仍能从工作台台账看到待核验状态。
       job=null;
       const cold=await open();
       assert.match(await cold.locator('#erp-order-repair-result').textContent(),/回执未确认/);
       assert.equal(await cold.locator('#erp-order-repair-manual').isVisible(),false);
      }
     }
    }
    assert.equal(repairCalls().length,['auto','manual','unknown','limit'].includes(mode)?1:0);
    assert.deepEqual(errors,[]);
   }finally{await context.close();}
  });
 }finally{await browser.close();}
});
