import test from 'node:test';
import assert from 'node:assert/strict';
import {insertConfigAfter,restoreConfigOrder,planCopyNumbering,applyConfigRenumber,numberedConfigurations,nextConfigurationNames,configInsertionOrders,captureConfigNumbering,restoreConfigNumbering} from '../../public/workbench/config-order.js';
const config=(id,order,productId='p')=>({id,workspaceOrder:order,shopId:'intel',productId,product:productId,name:'配置'+id,price:100,parts:[],actualParts:[],addons:[]});
test('复制插在原配置后，原配置和其他链接不变，连续复制仍紧跟原配置',()=>{
 const rows=[config('1',10),config('2',20),config('3',30),config('other',100,'q')],snapshot=structuredClone(rows);
 const once=insertConfigAfter(rows,'1',{...rows[0],id:'copy'});
 assert.deepEqual(once.map(c=>c.id),['1','copy','2','3','other']);assert.deepEqual(rows,snapshot);
 assert.equal(once[1].workspaceOrder,15);assert.equal(once[4],rows[3]);
 const twice=insertConfigAfter(once,'1',{...rows[0],id:'copy2'});
 assert.deepEqual(restoreConfigOrder([...twice].reverse()).filter(c=>c.productId==='p').map(c=>c.id),['1','copy2','copy','2','3']);
});
test('末项、旧记录和浮点间距耗尽仍能插入并通过本机顺序恢复保持顺序',()=>{
 for(const orders of [[10,20,30],[undefined,undefined,undefined],[1,1+Number.EPSILON,2]]){
  const rows=orders.map((order,i)=>config(String(i+1),order));
  for(const original of ['1','3']){
   const result=insertConfigAfter(rows,original,{...rows.find(c=>c.id===original),id:'copy'});
   const state={configs:result,sourceCatalog:[],costSource:[],templates:[],caseGallery:[],shopSettings:{}};
   const restored={configs:restoreConfigOrder([...state.configs].reverse())};
   assert.deepEqual(restored.configs.map(c=>c.id),result.map(c=>c.id));
   assert.equal(restored.configs.findIndex(c=>c.id==='copy'),restored.configs.findIndex(c=>c.id===original)+1);
  }
 }
});

test('复制配置按位置编号：副本紧跟原配置，后面的配置顺延，简称同步，特殊名称加「 · 副本」',()=>{
 const rows=[['a','配置1','配置1丨14600KF'],['b','配置2 白色',''],['c','颜值升级包',''],['d','配置3','']].map(([id,name,shortName])=>({id,name,shortName}));
 const apply=(copy,plan)=>{const all=[...rows.map(r=>({...r})),copy];for(const row of plan)applyConfigRenumber(all.find(c=>c.id===row.id),row);return Object.fromEntries(all.map(c=>[c.id,c.name+(c.shortName?'|'+c.shortName:'')]));};
 let copy={id:'x',name:'配置1',shortName:'配置1丨14600KF'};
 let plan=planCopyNumbering(rows,'a',copy);
 assert.deepEqual(plan.map(r=>r.id),['x','b','d']);
 assert.deepEqual(apply(copy,plan),{a:'配置1|配置1丨14600KF',x:'配置2|配置2丨14600KF',b:'配置3 白色',c:'颜值升级包',d:'配置4'});
 copy={id:'x',name:'配置3'};plan=planCopyNumbering(rows,'d',copy);
 assert.deepEqual(plan.map(r=>[r.id,r.after]),[['x','配置4']]);
 copy={id:'x',name:'颜值升级包'};plan=planCopyNumbering(rows,'c',copy);
 assert.equal(copy.name,'颜值升级包 · 副本');assert.deepEqual(plan,[]);
 assert.deepEqual(planCopyNumbering([...rows,{id:'z',name:'配置9',deletedAt:1}],'d',{id:'x',name:'配置3'}).map(r=>r.after),['配置4']);
 assert.throws(()=>planCopyNumbering(rows,'gone',{id:'x',name:'配置1'}));
 // 插入空白配置：同一规则，名字不加「 · 副本」。
 const blank={id:'x',name:'配置5'};plan=planCopyNumbering(rows,'a',blank,{copySuffix:false});
 assert.deepEqual(plan.map(r=>[r.id,r.after]),[['x','配置2'],['b','配置3 白色'],['d','配置4']]);
 const special={id:'x',name:'颜值升级包'};assert.deepEqual(planCopyNumbering(rows,'a',special,{copySuffix:false}),[]);assert.equal(special.name,'颜值升级包');
});


test('按配置编号而非行数追加，兼容中文编号并忽略型号名称',()=>{
 const rows=['配置1','配置3','配置十：选装','配置100G','颜值升级包'].map(name=>({name}));
 assert.deepEqual(numberedConfigurations(rows).map(row=>row.name),['配置1','配置3','配置十：选装']);
 assert.deepEqual(nextConfigurationNames(rows,2),['配置11','配置12']);
 assert.deepEqual(configInsertionOrders(100,190,2),[130,160]);
 assert.throws(()=>configInsertionOrders(1,1+Number.EPSILON,2),/排序间隔不足/);
});

test('编号快照恢复缺失字段和海报副标题，保留字体和其他样式',()=>{
 const before={name:'配置3',shortName:'配置3 自定义',shortNameAuto:false,textStyles:{'header.subtitle':{text:'配置3 大图',size:17}}};
 const edited={name:'配置2',shortName:'配置2 自定义',shortNameAuto:true,posterSubtitle:'配置2',
  textStyles:{'header.subtitle':{size:17}},skuTextStyles:{'header.subtitle':{text:'配置2',weight:400}}};
 restoreConfigNumbering(edited,captureConfigNumbering(before));
 assert.deepEqual(edited,{...before,skuTextStyles:{'header.subtitle':{weight:400}}});
});
