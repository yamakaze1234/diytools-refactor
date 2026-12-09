import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPublishedSalesView,litePublishedSnapshot,pendingSalesProductIds} from '../public/workbench/lite-maintenance-published.js';

const configuration=(i,old=false)=>({
 id:'config-'+i,productId:'link-'+i,shopId:'intel',spu:'001'+i,skuId:'009'+i,name:'配置1',
 parts:[{name:old?'旧展示':'新展示'}],actualParts:[{name:old?'旧 BOM':'新 BOM'}],
 price:old?7099:7199,nasVersion:old?'1':'2',addons:[{text:old?'旧加购':'新加购'}],
});
test('30 选 8 后整份旧版快照保持原链接位置和所有业务字段',()=>{
 const configs=Array.from({length:30},(_,i)=>configuration(i));
 const pending=configs.slice(8).map((c,i)=>({productId:c.productId,frozenConfigs:[configuration(i+8,true)]}));
 const published=applyPublishedSalesView(configs,pending);
 assert.deepEqual(published.map(c=>c.id),configs.map(c=>c.id));
 assert.deepEqual(published.slice(0,8),configs.slice(0,8));
 for(let i=8;i<30;i++)assert.deepEqual(published[i],configuration(i,true));
 assert.equal(pendingSalesProductIds(pending).size,22);
 const snapshot=litePublishedSnapshot({configs,documents:new Map(configs.map(c=>[c.id,c])),pendingImageFreezes:pending});
 assert.equal(snapshot.documents.get('config-9').addons[0].text,'旧加购');
 assert.equal(configs[9].nasVersion,'2');
});

test('同链接当前新增或移除的配置按挂起前成员输出，空快照使用当前已保存配置',()=>{
 const old=configuration(1,true),live=configuration(2),newMember={...configuration(3),productId:'link-1'};
 const pending=[{productId:'link-1',frozenConfigs:[old,{...old,id:'已移除原成员'}]},
  {productId:'link-2',frozenConfigs:[]}];
 assert.deepEqual(applyPublishedSalesView([newMember,live],pending).map(c=>c.id),['config-1','已移除原成员','config-2']);
 assert.deepEqual(applyPublishedSalesView([live],pending).map(c=>c.id),['config-2','config-1','已移除原成员']);
});
