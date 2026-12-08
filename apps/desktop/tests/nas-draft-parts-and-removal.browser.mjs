/** 通过真实工作台界面验证草稿同步、撤销与减配录入，所有 NAS 响应使用合成数据。 */
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {blankConfig} from '../public/workbench/core.js';
import {summaryOf} from '../public/workbench/lazy-workspace.js';
import {clickWorkbenchControl,closeWorkbenchDialog} from './review-frontend-visible-ui.mjs';

const base=process.env.REACT_TEST_URL||'http://127.0.0.1:5249';
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
const catalog=[
 {sourceId:'old-cpu',goodsId:'1001',name:'原测试处理器',slot:'CPU',tax:200,erp:180,addonText:''},
 {sourceId:'new-cpu',goodsId:'1002',name:'新测试处理器',slot:'CPU',tax:250,erp:235},
 {sourceId:'wire-a',goodsId:'248',name:'包网线 24+8Pin',slot:'配件1',tax:20,erp:18},
 {sourceId:'wire-b',goodsId:'246',name:'包网线 24+6Pin',slot:'配件1',tax:30,erp:28},
].map(row=>({...row,shopId:'intel'}));
const configs=[0,1,2].map(i=>{
 const group=i===2?'other':'link',product={id:group,shopId:'intel',name:'验收链接 '+group,spu:group==='link'?'123':'456'};
 const config=blankConfig(null,product,'配置'+(i+1));
 const parts=[catalog[0],catalog[i===1?3:2]].map(row=>({...row,lineId:row.sourceId,qty:1,upgrade:''}));
 return {...config,id:'case-'+i,skuId:'101'+i,price:1000,workspaceOrder:i,parts,actualParts:structuredClone(parts)};
});
const reusePack={id:'reuse',productId:'other',name:'参考减配包',mode:'parts',priceCents:0,copyMode:'preset',preset:'parts',
 customCopy:'',presetEdits:{},rules:[{kind:'replace',slot:'配件1',originalGoodsId:'248',originalGoodsIds:['248','246'],
  sourceId:'',targetGoodsId:'',qtyMode:'match',qty:1}]};
const metadata={sourceCatalog:catalog,costSource:catalog,shopSettings:{intel:{coupon:0,addonPacks:[reusePack]}},
 sharedSources:true,addonPacksSupported:true,costVersions:{},settingsVersion:'1'};
const root=new URL('../public/workbench/',import.meta.url);
const index=(await readFile(new URL('index.html',root),'utf8')).replace('<script type="module" src="./bootstrap.js"></script>',`<script type="module">
 import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;
 window.__vite_plugin_react_preamble_installed__=true;
 const {createWorkbenchReactRenderer}=await import('/src/legacy/react-workbench.tsx');
 window.createWorkbenchReactRenderer=createWorkbenchReactRenderer;
 await import('/workbench/app.js');document.body.classList.remove('login-required');
 </script>`);
const app=(await readFile(new URL('app.js',root),'utf8'))+`
 window.readFixtureDrafts=()=>structuredClone(state.configs);
 `;
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage({viewport:{width:1500,height:960},bypassCSP:true,acceptDownloads:true});
const writes=[],errors=[];
page.on('pageerror',error=>errors.push(error.message));
page.setDefaultTimeout(12000);
try{
 await page.route('**/workbench/nas-draft-parts-fixture?*',route=>route.fulfill({contentType:'text/html',body:index}));
 await page.route('**/workbench/app.js',route=>route.fulfill({contentType:'text/javascript',body:app}));
 await page.route('**/catalog.json',route=>route.fulfill({json:[]}));
 await page.route('**/api/**',route=>{
  const req=route.request(),path=new URL(req.url()).pathname.replace(/^\/api\/native-nas/,'');
  const ok=data=>route.fulfill({json:{ok:true,data}});
  if(path==='/settings')return route.fulfill({json:{configured:true,main_editor:true,endpoint_id:'isolated-parts'}});
  if(path==='/api/v1/me')return route.fulfill({json:{ok:true,uid:'fixture-user',workspace_id:'isolated-parts',data_source:'intel_live',
   configuration_writes:true,workspace_writes:true,shared_sources:true,shops:[{shop_id:'intel',role:'operations'}]}});
  if(path.endsWith('/workspace/source-usage'))return ok([]);
  if(req.method()!=='GET'&&path.startsWith('/api/v1/')){writes.push(path);return route.fulfill({status:500,json:{ok:false,error:'UNEXPECTED_WRITE'}});}
  if(path.endsWith('/workspace-index'))return ok({revision:'1',updatedAt:null,summaries:configs.map(c=>({...summaryOf(c),nasVersion:'1'}))});
  if(path.endsWith('/workspace-catalog'))return ok(metadata);
  if(path.endsWith('/sources/old-cpu'))return ok({document:catalog[0],version:'1'});
  if(path.endsWith('/catalog/shared-sources/1001'))return ok({version:'1',document:{id:'1001',common:{addon:{}},stores:{intel:[{sourceId:'old-cpu',fields:{}}]}}});
  const config=configs.find(c=>path.endsWith('/configurations/'+c.id));
  if(config)return ok({document:config,version:'1',dependencies:{sources:{},costs:{}}});
  if(path.endsWith('/catalog/sources'))return ok(catalog.map(row=>({id:row.sourceId,version:'1',document:row})));
  return ok([]);
 });
 await page.goto(base+'/workbench/nas-draft-parts-fixture?workspace=nas');
 await page.waitForFunction(()=>window.workbenchReady===true);
 await page.locator('[data-product-toggle="link"]').click();
 const dialog=page.locator('#dialog');
 const table=page.locator('[data-continuous-config="case-0"]').first();
 const config=(id='case-0')=>page.evaluate(id=>window.readFixtureDrafts().find(c=>c.id===id),id);
 const verifyCpu=async(goodsId,id)=>assert.equal((await config(id)).parts.find(p=>p.slot==='CPU').goodsId,goodsId);
 await table.waitFor();
 const unboundTitle='未捆绑加购配件，销售端仅显示文案，无法勾选加购';
 const specialTitle='独立加购（非维护表同步的数据）：独立保存于当前配置或本链接，不会同步改动输出源维护表及其他链接；绑定配件和价格后，销售端仍可正常勾选加购。';
 const rgb=hex=>'rgb('+hex.match(/../g).map(pair=>parseInt(pair,16)).join(', ')+')';
 async function verifyPalette(kind,palettes){
  const selector=`[data-continuous-config="case-0"] .ov-addon-${kind}`;
  for(const [theme,style] of Object.entries(palettes)){
   const [bar,ink,edge,frame,frameStyle,tag,tagInk]=style;
   await page.evaluate(theme=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:theme})),theme);
   await page.waitForFunction(({selector,bar,tag})=>{
    const el=document.querySelector(selector);
    return el&&getComputedStyle(el).backgroundColor===bar&&getComputedStyle(el.firstElementChild).backgroundColor===tag;
   },{selector,bar:rgb(bar),tag:rgb(tag)});
   const properties=await page.locator(selector).evaluate(el=>{
    const bar=getComputedStyle(el),badge=el.firstElementChild,tag=getComputedStyle(badge);
    return {badge:badge.className,ink:bar.color,edge:bar.borderLeftColor,edgeWidth:bar.borderLeftWidth,edgeStyle:bar.borderLeftStyle,
     frame:bar.borderTopColor,frameStyle:bar.borderTopStyle,frameWidth:bar.borderTopWidth,tagInk:tag.color,
     tagBorder:tag.borderTopWidth,tagRadius:tag.borderTopLeftRadius,tagHeight:tag.height,tagPadding:tag.padding,
     tagSize:tag.fontSize,tagWeight:tag.fontWeight};
   });
   assert.deepEqual(properties,{badge:'ov-addon-tag',ink:rgb(ink),edge:rgb(edge),edgeWidth:'3px',edgeStyle:'solid',
    frame:rgb(frame??ink),frameStyle,frameWidth:frame?'1px':'0px',tagInk:rgb(tagInk),
    tagBorder:'0px',tagRadius:'2px',tagHeight:'18px',tagPadding:'0px 5px',tagSize:'11px',tagWeight:'700'});
  }
 }
 // 通过总表回读独立加购弹窗、两套配色与悬停说明，再演练内联转换与撤销。
 const newSpecial=table.getByRole('button',{name:'＋独立加购',exact:true}).first();
 assert.equal(await newSpecial.getAttribute('title'),specialTitle);
 await newSpecial.click();
 assert.equal(await dialog.locator('#dialog-title').textContent(),'独立加购');
 assert.equal(await dialog.locator('.ov-special-scope').textContent(),'仅作用于本配置 / 本链接 · 非维护表同步');
 assert.equal(await dialog.locator('.sq-identity strong').textContent(),'原配件：CPU · 原测试处理器');
 assert.equal(await dialog.locator('.sq-identity .sq-price').textContent(),'GoodID #1001 · ERP ¥180.00 · 核算 ¥200.00');
 assert.deepEqual(await dialog.locator('.ov-special-save-actions button').allTextContents(),['取消','仅保存本套','保存并同步本链接']);
 assert.equal(await dialog.locator('.ov-special-save-actions .primary.ef-cut').textContent(),'保存并同步本链接');
 await dialog.locator('[data-choice-product] [data-product-query]').fill('1002');
 await dialog.locator('[data-choice-product] [data-product-id="1002"]').click();
 await dialog.locator('[data-choice-price]').fill('0');
 await dialog.getByRole('button',{name:'仅保存本套'}).click();
 await dialog.waitFor({state:'hidden'});
 await page.locator('#toast').getByText('保存本套独立加购 · 可撤销',{exact:true}).waitFor();
 const warning=table.getByRole('button',{name:'⚠ 独立亏¥55'});
 await warning.waitFor();
 assert.match(await warning.getAttribute('title'),/ERP 差价 −¥55 · 核算 差价 −¥50/);
 assert.equal(await table.locator('.ov-addon-special-meta').textContent(),'⚠ 独立加购亏损超 ¥50：新测试处理器（ERP 差价 −¥55 · 核算 差价 −¥50），请点「独立加购」核对调价');
 assert.equal(await table.getByRole('button',{name:'独立加购',exact:true}).getAttribute('title'),specialTitle);
 const accessory=table.getByRole('row').filter({has:page.getByRole('rowheader',{name:'配件1',exact:true})});
 await accessory.getByRole('button',{name:'添加加购',exact:true}).click();
 const accessoryCopy=accessory.getByLabel('配件1加购');
 await accessoryCopy.fill('额外赠品');await accessoryCopy.press('Enter');
 await accessory.getByRole('button',{name:'⚠ 仅文案',exact:true}).waitFor();
 assert.deepEqual(await accessory.locator('.ov-addon-unbound').evaluate(el=>[el.firstElementChild.textContent,el.firstElementChild.nextElementSibling.textContent]),['⚠ 仅文案','【']);
 const audit=table.locator('.ov-addon-audit-bar');
 assert.equal(await audit.locator(':scope > span').textContent(),`⚠ 本配置加购提醒：1 处独立加购亏超 ¥50（CPU）；1 处仅文案（配件1，${unboundTitle}）`);
 assert.equal(await audit.evaluate(el=>getComputedStyle(el).borderLeftColor),rgb('b42318'));
 await table.getByRole('button',{name:'调整「CPU」独立价'}).click();
 assert.equal(await dialog.locator('[data-choice-price]').inputValue(),'0.00');
 await dialog.getByRole('button',{name:'取消',exact:true}).click();
 await dialog.waitFor({state:'hidden'});
 await verifyPalette('loss',{dark:['3d1f1f','ffb8b8','f06a6a','9e3b3b','solid','d94b4b','ffffff'],
  light:['fdecec','7a1c1c','b42318','d97575','solid','b42318','ffffff']});
 await page.keyboard.press('Control+z');
 await accessory.getByRole('button',{name:'⚠ 仅文案',exact:true}).waitFor({state:'hidden'});
 const specialCopy=table.getByLabel('CPU加购');
 await specialCopy.fill('【+70元升级新测试处理器】');await specialCopy.press('Enter');
 const unbound=table.getByRole('button',{name:'⚠ 仅文案',exact:true});
 await unbound.hover();
 assert.equal(await unbound.getAttribute('title'),unboundTitle);
 assert.equal(await table.locator('.ov-addon-unbound').getAttribute('title'),unboundTitle);
 const fixSpecial=table.getByRole('button',{name:'补绑独立',exact:true});
 assert.equal(await fixSpecial.getAttribute('title'),specialTitle);
 await audit.getByRole('button',{name:'补绑「CPU」'}).waitFor();
 assert.equal(await audit.evaluate(el=>getComputedStyle(el).borderLeftColor),rgb('c87a00'));
 await verifyPalette('unbound',{dark:['382c15','f6d586','f0a830','9e6c1c','dashed','b37300','181a18'],
  light:['fff6d6','7a3400','b54708','c87a00','dashed','b54708','ffffff']});
 await fixSpecial.click();
 assert.equal(await dialog.locator('#dialog-title').textContent(),'补绑独立加购');
 await dialog.getByRole('button',{name:'取消',exact:true}).click();
 await dialog.waitFor({state:'hidden'});
 await page.setViewportSize({width:1280,height:960});
 const preview=page.locator('.preview-side:not(.preview-expanded)');
 if(!await preview.isVisible())await page.locator('#preview-toggle').click();
 await preview.waitFor();
 const layout=await table.locator('.ov-addon-unbound').evaluate(bar=>{
  const line=bar.parentElement,cell=line.closest('.ov-display').getBoundingClientRect();
  const buttons=[...line.querySelectorAll('button')];
  const fits=el=>{const {left,right}=el.getBoundingClientRect();return left>=cell.left-1&&right<=cell.right+1;};
  return {fits:[bar,...buttons].every(fits),wrap:getComputedStyle(line).flexWrap,buttons:buttons.map(button=>button.textContent)};
 });
 assert.deepEqual(layout,{fits:true,wrap:'wrap',buttons:['⚠ 仅文案','修改输出源','补绑独立','本链接','全局','隐藏加购']});
 await page.setViewportSize({width:1500,height:960});
 await table.getByRole('button',{name:'转本套独立',exact:true}).waitFor();
 await table.getByRole('button',{name:'保持仅文案',exact:true}).click();
 await table.locator('.ov-addon-inline-shift').waitFor({state:'hidden'});
 await unbound.waitFor();
 await page.keyboard.press('Control+z');await warning.waitFor();
 await specialCopy.fill('【+70元升级新测试处理器】');await specialCopy.press('Enter');
 await table.getByRole('button',{name:'转独立并同步本链接'}).click();
 await page.locator('#toast').getByText('同步本链独立加购 · 2 套 · 可撤销',{exact:true}).waitFor();
 await table.locator('.ov-addon-special').getByText('独立',{exact:true}).waitFor();
 assert.equal(await table.locator('.ov-addon-special-meta').textContent(),'已绑独立加购：新测试处理器（货号 1002） · +¥70 · 不影响输出源');
 await verifyPalette('special',{dark:['1d2b3a','dcecff','63a4ff',null,'none','2e5f96','e6f2ff'],
  light:['f0f6ff','163a63','2b6cb0',null,'none','2b6cb0','ffffff']});
 for(const id of ['case-0','case-1']){
  const [addon]=(await config(id)).addons;
  assert.equal(addon.followPolicy,'snapshot');
  assert.equal(addon.choices[0].goodsId,'1002');assert.equal(addon.choices[0].priceCents,7000);
 }
 await page.keyboard.press('Control+z');
 await unbound.waitFor();
 assert.deepEqual((await config('case-1')).addons,[]);
 await page.keyboard.press('Control+z');await warning.waitFor();
 await page.keyboard.press('Control+z');await table.locator('.ov-addon-audit-bar').waitFor({state:'hidden'});
 console.log('通过：三种状态的浅深主题、悬停文案、窄栏操作、弹窗、内联整链转换及撤销');

 // 已有手改草稿上运行本链接同步，并在同一行演练全局保护。
 await table.getByRole('button',{name:'添加加购',exact:true}).first().click();
 const editor=table.getByLabel('CPU加购');
 await editor.fill('【手改的测试加购】');await editor.press('Enter');
 await table.getByRole('button',{name:'全局',exact:true}).first().click();
 await dialog.getByText(/先点行旁「修改输出源」/).waitFor();
 await closeWorkbenchDialog(page);
 await table.getByRole('button',{name:'本链接',exact:true}).first().click();
 await dialog.getByText('来源：当前配置（配置1）· 不改动输出源').waitFor();
 assert.deepEqual(await dialog.locator('li').allTextContents(),['配置2']);
 assert.equal(await dialog.locator('.addon-sync-summary').textContent(),'【手改的测试加购】');
 await dialog.locator('#gup-link-apply').click();
 await dialog.waitFor({state:'hidden'});
 for(const id of ['case-0','case-1']){
  const part=(await config(id)).parts.find(p=>p.slot==='CPU');
  assert.equal(part.upgrade,'【手改的测试加购】');assert.equal(part.sourceFollow.upgrade.mode,'manual');
 }

 await clickWorkbenchControl(page,'#link-parts');
 await dialog.getByText(/可继续编辑或按 Ctrl\+Z 撤销/).waitFor();
 await dialog.locator('#link-part-query').fill('原测试处理器');
 await dialog.locator('#link-part-match').selectOption('id:1001');
 await dialog.locator('#link-part-new-query').fill('1002');
 await dialog.locator('#link-part-new [data-product-id="new-cpu"]').click();
 await dialog.locator('#link-part-preview').click();
 await dialog.locator('#link-part-apply').click();
 await dialog.getByRole('button',{name:'按当前草稿导出图片'}).waitFor();
 await verifyCpu('1002','case-0');await verifyCpu('1002','case-1');
 const downloaded=page.waitForEvent('download');
 await dialog.locator('#link-part-export-kind').selectOption('long');
 await dialog.locator('#link-part-export').click();
 assert.match((await downloaded).suggestedFilename(),/\.zip$/);
 await dialog.locator('#link-part-preview').press('Control+z');
 await page.waitForFunction(()=>window.readFixtureDrafts().find(c=>c.id==='case-0').parts[0].goodsId==='1001');
 await verifyCpu('1001','case-1');
 assert.equal((await config()).parts[0].upgrade,'【手改的测试加购】');
 await closeWorkbenchDialog(page);
 console.log('通过：总表文案及全局保护、批量草稿、实际导图和一步撤销');

 await clickWorkbenchControl(page,'#global-batch-open');
 await dialog.locator('#global-query').fill('原测试处理器');
 await dialog.locator('[data-global-part]').click();
 assert.equal(await dialog.locator('[data-global-link]:checked').count(),2);
 await dialog.locator('#global-new-query').fill('1002');
 await dialog.locator('#global-product-search [data-product-id="new-cpu"]').click();
 await dialog.locator('#global-preview').click();
 await dialog.locator('#global-apply').click();
 await dialog.getByRole('button',{name:'按本次草稿导出链接图片'}).waitFor();
 for(const id of ['case-0','case-1','case-2'])await verifyCpu('1002',id);
 await dialog.locator('#global-preview').press('Control+z');
 await page.waitForFunction(()=>window.readFixtureDrafts().find(c=>c.id==='case-2').parts[0].goodsId==='1001');
 await closeWorkbenchDialog(page);

 for(const [button,field,value] of [['#link-upgrades','upgrade','新的批量加购文案'],['#link-display-names','displayName','新的批量展示名']]){
  await clickWorkbenchControl(page,button);
  await dialog.locator('#upgrade-batch-query').fill('原测试处理器');
  await dialog.locator('[data-upgrade-part]').check();
  await dialog.locator('#upgrade-batch-text').fill(value);
  await dialog.locator('#upgrade-batch-preview').click();
  await dialog.locator('#upgrade-batch-apply').click();
  await dialog.getByRole('button',{name:'按本次草稿导出链接图片'}).waitFor();
  for(const id of ['case-0','case-1'])assert.equal((await config(id)).parts.find(p=>p.slot==='CPU')[field],value);
  await closeWorkbenchDialog(page);
 }
 assert.equal((await config()).parts[0].upgrade,'新的批量加购文案');
 console.log('通过：跨两条链接更换配件、批量修改加购描述及展示名称');

 await page.locator('.main > .tabs [data-tab="addon-packs"]').click();
 await page.locator('#pack-replace').click();
 const rule=page.locator('.pack-rule').last(),original=rule.locator('[data-pack-original-picker] input'),target=rule.locator('[data-pack-source] input');
 const badge=rule.locator('[data-pack-source] label .pack-operation[data-kind="remove"]');
 const clear=rule.getByRole('button',{name:'清空减配',exact:true});
 const verifyRuleAlignment=async()=>{
  // 检查浏览器实际坐标，确保多选标签或减配徽标不会把主控件推到下一行。
  const positions=await rule.evaluate(el=>{
   const top=element=>element.getBoundingClientRect().top;
   return {
    titles:[...el.querySelectorAll('.pack-rule-title')].map(top),
    controls:[...el.querySelectorAll('input,select,output,[data-pack-remove]')].map(top),
   };
  });
  assert.equal(positions.titles.length,4);
  assert.equal(positions.controls.length,5);
  assert.equal(new Set(positions.titles).size,1,JSON.stringify(positions.titles));
  assert.equal(new Set(positions.controls).size,1,JSON.stringify(positions.controls));
 };
 for(const id of ['248','246']){
  await original.fill(id);
  const choice=rule.locator('[data-pack-original-picker] [data-product-id="'+id+'"]');
  await choice.waitFor();
  const inputBox=await original.boundingBox(),resultsBox=await rule.locator('[data-pack-original-picker] .product-results').boundingBox();
  assert.equal(resultsBox.y,inputBox.y+inputBox.height);
  await choice.click();
 }
 assert.deepEqual(await rule.locator('.pack-original-chip small').allTextContents(),['248','246']);
 const originalBox=await original.boundingBox(),chipsBox=await rule.locator('.pack-original-chips').boundingBox();
 assert.equal(chipsBox.y,originalBox.y+originalBox.height+5);
 await verifyRuleAlignment();
 assert.equal(await clear.count(),0);
 assert.equal(await badge.textContent(),'减配');
 assert.match(await target.getAttribute('placeholder'),/留空 = 减配/);
 await target.fill('1002');await rule.locator('[data-pack-source] [data-product-id="new-cpu"]').click();
 const targetBox=await target.boundingBox(),clearBox=await clear.boundingBox();
 assert.equal(clearBox.x,targetBox.x+targetBox.width+4);
 assert.equal(clearBox.y,targetBox.y);
 assert.equal(clearBox.height,targetBox.height);
 assert.equal(await badge.count(),0);
 await verifyRuleAlignment();
 await page.setViewportSize({width:760,height:960});
 await verifyRuleAlignment();
 await page.setViewportSize({width:1500,height:960});
 await clear.click();
 assert.equal(await target.inputValue(),'');
 assert.equal(await clear.count(),0);
 assert.equal(await badge.textContent(),'减配');
 assert.equal(await rule.locator('[data-pack-qty-mode]').inputValue(),'减配移除');
 assert.equal(await rule.locator('output').textContent(),'0（移除）');
 assert.match(await page.locator('#pack-match-count').textContent(),/2 \/ 2/);
 assert.match(await page.locator('.pack-manifest-table').textContent(),/仅内部核算与销售可见.*−¥20/);
 assert.equal(await page.locator('#pack-copy').inputValue(),'');
 const colors=[];
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>window.dispatchEvent(new CustomEvent('workbench-ui-theme-change',{detail:theme})),theme);
  await page.waitForFunction(theme=>document.documentElement.dataset.workbenchTheme===theme,theme);
  const badgeColors=await badge.evaluate(el=>{const style=getComputedStyle(el);return [style.color,style.backgroundColor];});
  const border=await target.evaluate(el=>{const style=getComputedStyle(el);return [style.borderTopStyle,style.borderTopColor];});
  assert.deepEqual(border,['dashed',badgeColors[0]]);
  colors.push(badgeColors);
  await verifyRuleAlignment();
 }
 assert.notDeepEqual(colors[0],colors[1]);
 const profitValue=page.locator('#pack-profit-value'),profitNote=page.locator('#pack-profit-note');
 await page.locator('#pack-price').fill('800');
 assert.equal(await profitValue.textContent(),'+¥820 至 +¥830');
 await page.locator('#pack-trial').selectOption('case-1');
 await page.locator('#pack-scope-note').getByText(/当前试算 配置2/).waitFor();
 assert.equal(await profitNote.textContent(),'客户补差 − 核算成本差 · 当前试算 配置2：+¥830 · 最低 配置1：+¥820（共命中 2 套，因各套原配件成本或数量不同）');
 await rule.getByRole('button',{name:/移除原型号 .*248/}).click();
 assert.match(await page.locator('#pack-match-count').textContent(),/1 \/ 2/);
 assert.equal(await profitValue.textContent(),'+¥830');
 assert.equal(await profitNote.textContent(),'客户补差 − 核算成本差');
 await page.locator('#pack-reuse-open').click();
 await dialog.locator('#pack-reuse').selectOption('reuse');
 await dialog.getByText('目标链接匹配 2 / 2 套').waitFor();
 await dialog.locator('#pack-reuse-confirm').click();
 assert.deepEqual(await page.locator('.pack-original-chip small').allTextContents(),['248','246']);
 assert.equal(await page.locator('.pack-rule output').textContent(),'0（移除）');
 await page.locator('.rail-navigation').getByRole('button',{name:'维护',exact:true}).click();
 await page.locator('#rail-tool-panel').getByRole('button',{name:'加购包维护',exact:true}).click();
 await dialog.locator('#pack-unsaved').check();
 const maintained=dialog.locator('.addon-pack-maintenance').filter({hasText:'参考减配包'});
 await maintained.locator(':scope > summary').click();
 const match=maintained.locator('.addon-pack-match').first();
 await match.locator('summary').click();
 await match.getByText('减配',{exact:true}).waitFor();
 assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
 console.log('通过：规则行对齐、减配与浅深主题、利润区间口径、套用与维护减配方案');
}catch(error){
 console.error(JSON.stringify({errors,writes,dialog:await page.locator('#dialog').innerText().catch(()=>null)}));
 throw error;
}finally{await browser.close();}
