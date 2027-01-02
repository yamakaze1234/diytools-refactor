// 只挂载真实库存组件，拦截全部外部请求。模拟取消、未确认、切回窗口及完成。
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const browser=await chromium.launch({channel:'chrome',headless:true});
try{
 const page=await browser.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.setDefaultTimeout(4000);
 await page.route('**/*',async route=>{
  const {origin,pathname}=new URL(route.request().url());
  if(origin!=='http://localhost')return route.abort();
  if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<main></main>'});
  if(!/^\/[\w-]+\.js$/.test(pathname))return route.abort();
  return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../public/workbench'+pathname,import.meta.url))});
 });
 await page.goto('http://localhost/');
 await page.addStyleTag({content:await readFile(new URL('../public/workbench/inventory-check.css',import.meta.url),'utf8')});
 await page.evaluate(async()=>{
  window.detailReplaceAutoLinkBatchTasks=()=>true;
  const {openInventoryCheck}=await import('/inventory-check-ui.js');
  const part={lineId:'cpu',slot:'CPU',sourceId:'old',goodsId:'100',name:'旧CPU',qty:1,erp:100,tax:120};
  const live=[{id:'a',shopId:'intel',productId:'p',product:'链接',name:'配置',spu:'10001',skuId:'20001',price:3999,
   parts:[part],actualParts:[{...part}],addons:[],modules:[],workspaceOrder:1}];
  window.actions=[];window.pendingPlan=null;window.opened=0;
  window.view=openInventoryCheck({stockRunner:{busy:()=>false},stockExpired:t=>Date.now()>=t.expires,stockRepair:{open:async({id})=>window.repairId=id},root:document.querySelector('main'),esc:String,shop:{id:'intel',name:'英特尔'},
   getConfigs:()=>live,getCosts:()=>[{goodsId:'100',stockAvailable:0},{goodsId:'200',stockAvailable:20}],
   getCatalog:()=>[{sourceId:'new',shopId:'intel',goodsId:'200',name:'新CPU',erp:110,tax:130}],
   load:async()=>{},getShopLinkCount:()=>1,readPlan:async()=>window.pendingPlan,openPlan:()=>window.opened++,
   apply:async(_,opts)=>{
    window.actions.push(opts.imageAction);
    if(window.actions.length===1)throw Error('已取消批量提交');
    window.pendingPlan={id:'original',stockIntent:{action:opts.imageAction},total:436,
     batches:[{status:'done',body:{operation_id:'op1'},result:{changes:Array(46)}},{status:'unknown'},...Array.from({length:8},()=>({status:'ready'}))]};
    throw Object.assign(Error('回执未知'),{nasPlanId:'original'});
   }});
 });
 await page.locator('[data-stock-edit]').first().click();
 await page.locator('#stock-same').uncheck();
 await page.locator('#stock-new-query').fill('200');
 await page.locator('#stock-picker [data-product-id]').first().click();
 await page.click('#stock-preview');
 const select=page.locator('#stock-images');
 await select.selectOption('local');
 for(const box of await page.locator('[data-stock-layout]').all())await box.uncheck();
 await page.click('#stock-apply');
 assert.equal(await select.inputValue(),'local');
 assert.deepEqual(await page.evaluate(()=>window.actions),[]);
 await select.selectOption('replace');
 await page.click('#stock-apply');
 await page.locator('#stock-message').filter({hasText:'已取消批量提交'}).waitFor();
 assert.equal(await select.inputValue(),'replace');
 await page.click('#stock-preview');await page.click('#stock-apply');
 await page.getByRole('button',{name:/46\/436 套.*2\/10 批.*查询原回执/}).click();
 assert.equal(await select.isDisabled(),true);
 assert.equal(await select.inputValue(),'replace');
 assert.equal(await page.evaluate(()=>window.opened),1);
 await page.evaluate(()=>{window.pendingPlan=null;window.dispatchEvent(new Event('focus'));});
 await page.waitForFunction(()=>!document.querySelector('#stock-images').disabled);
 assert.equal(await select.inputValue(),'save');
 assert.deepEqual(await page.evaluate(()=>window.actions),['replace','replace']);
 // 同一历史卡分别验证窄宽显示和跨窗读取的原编号进度。
 await page.evaluate(async()=>{
  const {stockHistoryStore}=await import('/inventory-check-history.js');
  await stockHistoryStore('intel').save({id:'progress',shopId:'intel',createdAt:new Date().toISOString(),configs:[],tasks:[],
   nasPlanId:'original',pendingNasPlanId:'original',savePhase:'partial',stockProgress:'已确认 46/436 套 · 第 2/10 批已发出，等待回执',stockFlight:'sending'});
  window.pendingPlan={id:'original',stockIntent:{action:'replace'},total:436,batches:[{status:'done',body:{operation_id:'a'},result:{changes:Array(46)}},{status:'unknown'},...Array(8).fill({status:'ready'})]};
  await stockHistoryStore('intel').save({id:'old',shopId:'intel',createdAt:new Date().toISOString(),configs:[{id:'a',productId:'p',name:'原配置',product:'原链接'}],tasks:[]});
  await view.refreshHistory();
 });
 await page.click('#stock-history-tab');
 await page.locator('[data-stock-repair="old"]').click();
 assert.equal(await page.evaluate(()=>window.repairId),'old');
 assert.match(await page.locator('[data-history-card="old"] .stock-save-progress').textContent(),/缺计划编号/);
 const badge=page.locator('[data-history-card="progress"] .stock-save-progress');
 await badge.filter({hasText:/46\/436.*2\/10.*待查/}).waitFor();
 for(const width of [360,1280]){
  await page.setViewportSize({width,height:800});
  assert.ok(await badge.evaluate(el=>el.clientWidth>=el.scrollWidth-1&&el.clientHeight>=el.scrollHeight-1));
 }
 // 交接后只跟随同一条历史，过期撤下续建提示，保留逐链待查，终态不残留。
 await page.evaluate(async()=>{
  const {stockHistoryStore}=await import('/inventory-check-history.js');
  window.h=stockHistoryStore('intel');
  await h.save({id:'tracking',shopId:'intel',createdAt:new Date().toISOString(),configs:[],tasks:[],
   nasPlanId:'tracked',stockTotal:2,stockPending:true,stockTicket:{proofDigest:'digest',expires:Date.now()+700},
   stockNotice:'换图待核对，请在库存任务记录确认续建',stockLinkProgress:'换图已处理 1/2 链接 · 异常 1',
   stockReport:[{pid:'p',status:'待查',reason:'定位已变化'}]});
  view.showPlan({id:'tracked',total:1,stockIntent:{action:'replace',recordId:'tracking'},
   batches:[{status:'done',body:{operation_id:'op'},result:{changes:[{}]}}]},true);
  await view.refreshHistory();
 });
 const tracked=page.locator('[data-history-card="tracking"]'),msg=page.locator('#stock-message');
 assert.match(await msg.textContent(),/1\/2 链接.*确认续建/);
 await tracked.filter({hasText:'快照缺失或过期'}).waitFor();
 assert.doesNotMatch(await tracked.textContent(),/续建/);
 assert.match(await tracked.textContent(),/待查.*定位已变化/);
 assert.match(await msg.textContent(),/过期.*人工核对/);
 await page.evaluate(async()=>{
  await h.update('tracking',{stockPending:false,stockTicket:null,stockNotice:'已放弃未生成的任务，已建项保留'});
  await view.refreshHistory();
 });
 assert.match(await msg.textContent(),/已放弃/);
 assert.doesNotMatch(await msg.textContent(),/过期|续建/);
 assert.deepEqual(errors,[]);
 console.log('库存选择、校验、取消、挂起、只查入口和跨窗刷新通过');
}finally{await browser.close();}
