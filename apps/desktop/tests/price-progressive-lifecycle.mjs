import assert from 'node:assert/strict';

/** 在隔离页面控制每套详情的回调顺序，验证搜索、取消重入和断网重试都只影响当前页面。 */
export async function verifyPriceProgressiveLifecycle(source){
 const page=await source.context().newPage();
 try{
  const url=new URL('/price-progressive-lifecycle',source.url()).href;
  await page.route(url,route=>route.fulfill({contentType:'text/html',body:'<main class="workspace"><section id="price" hidden></section></main>'}));
  await page.goto(url);
  await page.evaluate(async()=>{
   const {mountPriceProfit}=await import('/workbench/price-profit-ui.js');
   const {blankConfig}=await import('/workbench/core.js');
   const configs=['甲','乙','丙'].map((name,i)=>{
    const row=blankConfig(null,{id:'link'+i,name:'链接'+name,shopId:'intel'},'配置'+name);
    return Object.assign(row,{id:'c'+i,shortName:'方案'+name,price:2000+i,spu:'spu'+i,skuId:'sku'+i});
   });
   const loaded=new Set(),runs=[];
   const view=mountPriceProfit(document.querySelector('#price'),{
    shops:[{id:'intel',name:'英特尔'}],nas:true,activeShop:()=>'intel',settings:()=>({}),history:()=>[],currentConfig:()=>configs[0],
    rows:()=>configs,links:()=>configs,loadedIds:()=>[...loaded],onClose:()=>{},toast:()=>{},
    loadDetails:(ids,options)=>new Promise((resolve,reject)=>runs.push({ids,...options,resolve,reject})),
   });
   window.fixture={view,runs,deliver(index,id){loaded.add(id);runs[index].onRow(id);}};
   view.show();
  });
  await page.waitForFunction(()=>window.fixture.runs.length===1);
  await page.locator('#pp-search').fill('方案丙');
  assert.equal(await page.evaluate(()=>{const run=window.fixture.runs[0];return run.priority('c2')>run.priority('c0');}),true);
  await page.evaluate(()=>window.fixture.view.hide());
  assert.equal(await page.evaluate(()=>window.fixture.runs[0].signal.aborted),true);
  await page.evaluate(()=>{window.fixture.runs[0].onRow('c1');window.fixture.runs[0].resolve();window.fixture.view.show();});
  await page.waitForFunction(()=>window.fixture.runs.length===2);
  assert.equal(await page.evaluate(()=>window.fixture.runs[1].ids.includes('c1')),true);
  await page.locator('#pp-search').fill('');
  await page.evaluate(()=>{window.fixture.deliver(1,'c0');window.fixture.runs[1].reject(Error('合成断网'));});
  await page.locator('#pp-loading-progress button:visible').waitFor();
  assert.equal(await page.locator('#pp-batch').isDisabled(),true);
  assert.equal(await page.locator('[data-pp-row="c0"] [data-pp-cell="price"]').inputValue(),'2,000');
  await page.locator('#pp-loading-progress button').click();
  await page.waitForFunction(()=>window.fixture.runs.length===3);
  assert.deepEqual(await page.evaluate(()=>window.fixture.runs[2].ids),['c1','c2']);
  await page.evaluate(()=>{const f=window.fixture;for(const id of f.runs[2].ids)f.deliver(2,id);f.runs[2].resolve();});
  await page.locator('#pp-loading-progress').waitFor({state:'hidden'});
  assert.equal(await page.locator('[data-pp-loading]').count(),0);
  assert.equal(await page.locator('#pp-batch').isEnabled(),true);
 }finally{await page.close();}
}
