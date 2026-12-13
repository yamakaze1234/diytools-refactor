/** 用隔离 Edge 验收真实工作台样式下的双页签、草稿保护、三店选择及实时勾选。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {chromium} from 'playwright';

const root = new URL('../public/workbench/',import.meta.url);
const index = await fs.readFile(new URL('index.html',root),'utf8');
const links = [...index.matchAll(/<link rel="stylesheet"[^>]*>/g)].map(m=>m[0]).join('');
const browser = await chromium.launch({channel:'msedge',headless:true});
try {
 const page = await browser.newPage({viewport:{width:1280,height:800}});
 const errors = [];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('http://lite.test/**',async route=>{
  const path = new URL(route.request().url()).pathname;
  if (path === '/workbench/fixture') return route.fulfill({contentType:'text/html',body:
   '<!doctype html><html lang="zh-CN" data-workbench-design="endfield"><head><meta charset="utf-8">' + links + '</head><body><div class="workspace price-profit-active"><section id="price-profit-page"></section></div></body></html>'});
  if (!path.startsWith('/workbench/')) return route.fulfill({status:404,body:''});
  const file = new URL(path.slice('/workbench/'.length),root);
  const body = await fs.readFile(file).catch(()=>null);
  return route.fulfill({status:body?200:404,body:body??'',contentType:path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'application/octet-stream'});
 });
 await page.goto('http://lite.test/workbench/fixture');
 await page.evaluate(async()=>{
  const {createLiteMaintenanceSync}=await import('./lite-maintenance-sync.js');
  const {liteWorkbookBaseline}=await import('./lite-maintenance-workbook.js');
  const config={shopId:'intel',id:'a',productId:'link',name:'合成配置',nasVersion:1,price:5199.49,overviewFeeRate:4,installment:0,
   spu:'00123',skuId:'000456',actualParts:[{slot:'CPU',name:'显示核对',goodsId:'001',tax:4999.98,erp:5096,qty:1}]};
  const baseline=liteWorkbookBaseline(config,'nas');
  window.testDraft=true; window.calls=[]; window.backupExists=true;
  window.fixtureSync=createLiteMaintenanceSync({
   invoke:async(cmd,{shop,target,forceRebuild,bytesBase64})=>{
    window.calls.push({cmd,shop,target});
    if (cmd.endsWith('status')) return {shop,path:shop==='intel'?'样表.xlsb':null,exists:shop==='intel',
     backups:shop==='intel'&&window.backupExists?[{name:'备份.xlsb',path:'data/lite-maintenance-backups/备份.xlsb',size:8192,time:'2026-10-02',direction:'表格 → 工作台',summary:'更新价格'}]:[],
     records:shop==='intel'?[
      {time:'2026-10-03',direction:'工作台 → 表格',summary:'同步配置',backup:'已移动.xlsb'},
      {time:'2026-10-02',direction:'表格 → 工作台',summary:'更新价格',backup:'备份.xlsb'},
      {time:'2026-10-01',direction:'工作台 → 表格',summary:'导出新表',backup:null}
     ]:[],backupDir:'data/lite-maintenance-backups/'};
    if(cmd.endsWith('read')&&window.structureError)return {path:'样表.xlsb',fingerprint:'broken',deployment:'test-deployment',structureError:'同步表头重复：SPU（第 CC 列）'};
    if(cmd.endsWith('publish')&&forceRebuild&&bytesBase64&&window.structureError){
     window.rebuilt=true;return {path:'样表.xlsb',exists:true,backups:[],syncReport:{updated:4,inserted:1,deleted:2,archived:3,bomAdded:9,bomRemoved:0,userColumns:3,preservedExtraSheets:['分析']}};
    }
    if (cmd.endsWith('read')) return {path:'样表.xlsb',fingerprint:'one',deployment:'test-deployment',rows:[{row:3,key:'a',link:'link',version:'1',name:config.name,price:5299.49,overviewFeeRate:0.04125,installment:12,feeIsPercent:true,spu:'',sku:'000000000000000000000000000009',spuIsText:true,skuIsText:true,baseline:JSON.stringify(baseline)}]};
    if (!cmd.endsWith('open')) throw Error('未预期的文件或配置写入');
   },
   hasDrafts:()=>window.testDraft,
   loadSnapshot:async()=>({shopId:'intel',configs:[config],settings:{},mode:'nas',deployment:'test-deployment'}),
   applyChanges:()=>{throw Error('不应写入');}
  });
  await window.fixtureSync.open('intel',true);
 });
 const dialog=page.getByRole('dialog',{name:'轻量维护表同步'});
 const act=name=>dialog.getByRole('button',{name,exact:true});
 assert.equal(await dialog.isVisible(),true);
 assert.equal(await dialog.locator('.lms-shop-picker').isVisible(),true);
 assert.equal(await dialog.locator('.lms-shop-tag').isVisible(),false);
 await act('同步配置到表').click();
 await page.waitForFunction(()=>document.querySelector('.lms-message').textContent.includes('先保存'));
 await page.evaluate(()=>window.testDraft=false);
 await act('同步配置到表').click();
 await act('备份并强制覆盖').waitFor();
 await act('先看调价差异').click();
 await act('确认写回工作台 (3)').waitFor();
 // 实际利润由 -100.49 至 -0.49、由 -0.50 至 97.50；金额列按元显示，费率和分期保留单位。
 const numbers=dialog.locator('.lms-diff-table tbody tr');
 assert.deepEqual(await numbers.nth(0).locator('.lms-num').allTextContents(),['5199 → 5299','-100 → 0','-1 → 98']);
 assert.equal(await numbers.nth(1).locator('.lms-num').first().textContent(),'4% → 4.125%');
 assert.equal(await numbers.nth(2).locator('.lms-num').first().textContent(),'0 期 → 12 期');
 assert.equal(await dialog.getByRole('checkbox',{name:'SPU'}).isChecked(),false);
 assert.equal(await dialog.getByRole('checkbox',{name:'SKU'}).isChecked(),false);
 assert.match(await numbers.nth(3).innerText(),/00123 → 清除原编号/);
 assert.match(await numbers.nth(4).innerText(),/000456 → 000000000000000000000000000009/);
 await dialog.getByRole('checkbox',{name:'SPU'}).check();
 await act('确认写回工作台 (4)').waitFor();
 await dialog.getByRole('checkbox',{name:'SPU'}).uncheck();
 await dialog.getByRole('checkbox',{name:'运营费率'}).uncheck();
 assert.equal(await act('确认写回工作台 (2)').isEnabled(),true);
 assert.match(await dialog.locator('.lms-pills').innerText(),/未勾选 3/);
 await dialog.locator('#lms-tab-history').click();
 assert.equal(await dialog.getByRole('tab',{name:'自动备份记录 (1/3)'}).getAttribute('aria-selected'),'true');
 const records = dialog.locator('.lms-diff-table tbody tr');
 assert.equal(await records.count(),3);
 assert.match(await records.nth(0).innerText(),/2026.*同步配置.*已移动\.xlsb.*文件已移动或删除/s);
 assert.match(await records.nth(1).innerText(),/表格 → 工作台.*更新价格.*8.0 KB/s);
 assert.match(await records.nth(2).innerText(),/导出新表.*新建表格，无旧表备份/s);
 assert.equal(await act('打开备份').count(),1);
 await act('打开备份').click();
 await act('打开备份目录').click();
 assert.deepEqual(await page.evaluate(()=>window.calls.filter(c=>c.cmd.endsWith('_open')).map(c=>c.target)),['data/lite-maintenance-backups/备份.xlsb','backupDir']);
 await page.evaluate(()=>window.backupExists=false);
 await dialog.locator('#lms-tab-history').click();
 assert.equal(await dialog.getByRole('tab',{name:'自动备份记录 (0/3)'}).getAttribute('aria-selected'),'true');
 assert.equal(await act('打开备份').count(),0);
 assert.equal(await records.count(),3);
 const light=await dialog.evaluate(el=>getComputedStyle(el.querySelector('.lms-head')).backgroundColor);
 await page.evaluate(()=>document.documentElement.classList.add('dark'));
 const dark=await dialog.evaluate(el=>getComputedStyle(el.querySelector('.lms-head')).backgroundColor);
 assert.notEqual(dark,light);
 await dialog.locator('.lms-shop-picker').selectOption('jonsbo');
 assert.equal(await dialog.locator('.lms-compat-tag').innerText(),'抖音 综合表');
 assert.match(await dialog.locator('.lms-file-path').innerText(),/尚未绑定/);
 assert.equal(await act('打开表格').isDisabled(),true);
 await dialog.locator('#lms-tab-history').click();
 assert.match(await dialog.locator('.lms-empty').innerText(),/工作台 data\/lite-maintenance-backups\/.*最近三份/);
 assert.equal(await act('打开备份目录').isEnabled(),true);
 await page.setViewportSize({width:700,height:620});
 const bounds=await dialog.boundingBox();
 assert.ok(bounds.x>=0 && bounds.x+bounds.width<=700 && bounds.y>=0 && bounds.y+bounds.height<=621);
 await page.keyboard.press('Escape');
 assert.equal(await dialog.isVisible(),false);
 await page.evaluate(()=>window.fixtureSync.open('gigabyte',false));
 assert.equal(await dialog.locator('.lms-shop-tag').isVisible(),true);
 assert.equal(await dialog.locator('.lms-shop-picker').isVisible(),false);
 assert.equal(await dialog.locator('.lms-shop-tag').innerText(),'技嘉旗舰店');
 assert.equal(await dialog.locator('.lms-compat-tag').innerText(),'综合表');
 await page.keyboard.press('Escape');
 await page.evaluate(async()=>{window.structureError=true;await window.fixtureSync.open('intel',true);});
 assert.match(await dialog.innerText(),/同步前请先关闭已打开的维护表/);
 await act('同步配置到表').click();
 const rebuild=act('备份旧表并重建干净表');
 await rebuild.waitFor();
 assert.match(await dialog.locator('.lms-message').innerText(),/第 CC 列/);
 page.once('dialog',d=>d.dismiss());await rebuild.click();assert.equal(await page.evaluate(()=>!!window.rebuilt),false);
 page.once('dialog',d=>d.accept());await rebuild.click();
 await page.waitForFunction(()=>window.rebuilt===true);
 assert.match(await dialog.locator('.lms-message').innerText(),/原地更新 4 行.*归档保护 3 行.*扩展列 3 列.*额外工作表 1 张/);
 assert.deepEqual(errors,[]);
 console.log('轻量维护表 Edge 交互通过：浅/深色、三店路径、勾选、草稿拦截、防覆盖、备份操作和窄屏。');
} finally {await browser.close();}
