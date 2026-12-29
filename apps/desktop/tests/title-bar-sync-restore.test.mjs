/** 主卡 504 单元测试：黑色标题栏编号/版本同步、黄色版本下拉联动与恢复自动编号。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {blankConfig} from '../public/workbench/core.js';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {
 parseShortNameHeaderSync,
 applyShortNameEdit,
 applyVersionEdit,
 syncAutoShortName,
 posterShortName,
} from '../public/workbench/short-name-poster.js';
import {
 planConfigRenumber,
 applyConfigRenumber,
 planConfigRestoreAutoNumber,
 applyConfigRestoreAutoNumber,
 isUpgradePage,
} from '../public/workbench/config-order.js';
import {createContinuousWorkbench} from '../public/workbench/continuous-workbench.js';

function makeConfig(overrides={}){
 const product={id:'p0',name:'测试链接',shopId:'intel',spu:'8700000000000000001',configs:[]};
 const c=blankConfig(null,product,overrides.name||'配置1');
 Object.assign(c,{
  id:'c1',
  version:'豪华版',
  skuId:'08700000000000000001',
  price:5299,
  workspaceOrder:1,
  shortNameAuto:true,
  nameFormat:'compact',
 });
 const parts={CPU:'i5 14600KF',显卡:'RTX 5060Ti 16GB',内存:'DDR5 16G',硬盘:'SSD 1TB'};
 for(const p of c.parts){
  if(parts[p.slot])Object.assign(p,{name:parts[p.slot],goodsId:String(100+c.parts.indexOf(p)),qty:p.slot==='内存'?2:1});
 }
 c.actualParts=structuredClone(c.parts);
 Object.assign(c,overrides);
 if(!Object.hasOwn(overrides,'shortName'))c.shortName=suggestedName(c,c.nameFormat||'compact');
 return c;
}

function makeUpgradePage(id='up1',name='颜值升级包',workspaceOrder=2){
 const product={id:'p0',name:'测试链接',shopId:'intel',spu:'8700000000000000001',configs:[]};
 const c=blankConfig(null,product,name);
 c.id=id;
 c.version='';
 c.workspaceOrder=workspaceOrder;
 c.shortName='颜值升级包展示';
 c.shortNameAuto=false;
 c.modules=c.modules.map(m=>m.type==='parts'?{...m,visible:false}:m);
 assert.equal(isUpgradePage(c),true);
 return c;
}

test('黑色标题栏解析：合法编号与版本同步、三重必要条件拦截硬件词与格式一反例',()=>{
 // 1. 全角/半角冒号与全角/半角竖线正常提取
 assert.deepEqual(
  parseShortNameHeaderSync('主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060Ti 16G+32G+1T丨豪华版'}),
  {nextName:'主推A',nextVersion:'旗舰版'}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('配置8:14600KF+5060+32G+1T|至尊版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060+32G+1T丨豪华版'}),
  {nextName:'配置8',nextVersion:'至尊版'}
 );
 // 纯中文「…版」合法白名单（包含白色版、青春版、高配版）
 for(const ver of ['标准版','进阶版','豪华版','旗舰版','高级版','至尊版','青春版','高配版','白色版']){
  const res=parseShortNameHeaderSync(`配置1：14600KF+5060+32G+1T丨${ver}`,{name:'配置1',version:'典藏版',shortName:'配置1：14600KF+5060+32G+1T丨典藏版'});
  assert.equal(res.nextName,null);
  assert.equal(res.nextVersion,ver);
 }

 // 2. 无竖线时，仅当旧版本非空且旧简称精确以「 旧版本」结尾才允许空格提取
 assert.deepEqual(
  parseShortNameHeaderSync('配置1：14600KF+5060+32G+1T 旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060+32G+1T 豪华版'}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 // 旧简称不以「 旧版本」结尾时，不走空格提取
 assert.deepEqual(
  parseShortNameHeaderSync('配置1：14600KF+5060+32G+1T 旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060+32G+1T'}),
  {nextName:null,nextVersion:null}
 );

 // 3. 格式一反例：正文存在「丨」作 CPU/GPU 分隔，即使旧简称以「 豪华版」结尾也绝不误改版本
 assert.deepEqual(
  parseShortNameHeaderSync('配置1：14600KF丨RTX 5060Ti 16GB 旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF丨RTX 5060Ti 16GB 豪华版'}),
  {nextName:null,nextVersion:null}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('配置2：14600KF丨5060Ti',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF丨5060Ti'}),
  {nextName:'配置2',nextVersion:null}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('配置2：14600KF丨无卡',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF丨无卡'}),
  {nextName:'配置2',nextVersion:null}
 );

 // 4. 硬件词、容量、型号词与非法字符硬拦截反例
 const rejectedTails=[
  '5060Ti','4060Ti','14600KF','9800X3D','DDR5','RTX','RX7900XT','7900XTX','7900GRE','ARC','14900KS','14900HX','Super',
  '16G','32G','1T','16GB','750W','144Hz','3200MHz','120mm','27寸','24核','32线程','5060',
  '无卡','核显','独显','主机','水冷','风冷','黑','白',
  '版','5060Ti版','旗舰+版','旗舰/版','旗舰 版','超出十二个汉字长度限制的测试版本版','\u0007旗舰版',
 ];
 for(const bad of rejectedTails){
  const res=parseShortNameHeaderSync(`配置1：14600KF+5060丨${bad}`,{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060丨豪华版'});
  assert.equal(res.nextVersion,null,`不应把「${bad}」识别为版本`);
 }

 // 5. 缺冒号、空前缀、含竖线前缀、超长前缀、控制字符前缀不误清空或截断
 assert.deepEqual(
  parseShortNameHeaderSync('14600KF+5060+32G+1T',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060+32G+1T丨豪华版'}),
  {nextName:null,nextVersion:null}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('14600KF+5060+32G+1T丨旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060+32G+1T丨豪华版'}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('：14600KF+5060丨旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060丨豪华版'}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('主推丨A：14600KF+5060丨旗舰版',{name:'配置1',version:'豪华版',shortName:'配置1：14600KF+5060丨豪华版'}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 assert.deepEqual(
  parseShortNameHeaderSync(`${'名'.repeat(65)}：14600KF+5060丨旗舰版`,{name:'配置1',version:'豪华版',shortName:''}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 assert.deepEqual(
  parseShortNameHeaderSync('配置\u00071：14600KF+5060丨旗舰版',{name:'配置1',version:'豪华版',shortName:''}),
  {nextName:null,nextVersion:'旗舰版'}
 );
 // 竖线左侧正文为空时不提取版本
 assert.deepEqual(
  parseShortNameHeaderSync('配置1：丨旗舰版',{name:'配置1',version:'豪华版',shortName:''}),
  {nextName:null,nextVersion:null}
 );
});

test('applyShortNameEdit：自动简称改编号/版本后保持自动跟随并支持换件联动，改正文后锁定手写保护',()=>{
 const c=makeConfig();
 assert.equal(c.shortName,'配置1：14600KF+5060Ti 16G+32G+1T丨豪华版');
 assert.equal(c.shortNameAuto,true);

 // 仅改开头编号与末尾版本：保持 shortNameAuto = true
 const r1=applyShortNameEdit(c,'主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(r1.changed,true);
 assert.equal(c.name,'主推A');
 assert.equal(c.version,'旗舰版');
 assert.equal(c.shortNameAuto,true);
 assert.equal(posterShortName(c),'主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版');

 // 后续换件（内存由 16G×2 改为 24G×2）仍自动重算中间摘要，同时保留「主推A」和「旗舰版」
 c.parts.find(p=>p.slot==='内存').name='DDR5 24G';
 const synced=syncAutoShortName(c);
 assert.equal(synced.changed,true);
 assert.equal(c.shortName,'主推A：14600KF+5060Ti 16G+48G+1T丨旗舰版');
 assert.equal(c.name,'主推A');
 assert.equal(c.version,'旗舰版');

 // 改动中间正文后置 shortNameAuto = false，后续换件不再覆盖手写正文
 applyShortNameEdit(c,'配置8：手写爆款神机丨至尊版');
 assert.equal(c.name,'配置8');
 assert.equal(c.version,'至尊版');
 assert.equal(c.shortNameAuto,false);
 c.parts.find(p=>p.slot==='CPU').name='i7 14700KF';
 assert.equal(syncAutoShortName(c).changed,false);
 assert.equal(c.shortName,'配置8：手写爆款神机丨至尊版');
});

test('applyShortNameEdit 与 applyVersionEdit：清理旧默认 header.version.text 并保护自由编辑自定义画布标题与样式',()=>{
 // 场景 A：header.version.text 等于改前默认拼接串，应清除 .text 恢复跟随并保留样式
 const c1=makeConfig({
  posterSubtitle:'旧副标题',
  textStyles:{
   'header.version':{text:'配置1 · 豪华版',size:22,color:'#112233',x:40},
   'header.subtitle':{text:'旧副标题',size:16,color:'#0066ff'},
  },
  skuTextStyles:{
   'header.version':{text:'配置1 · 豪华版',size:36,color:'#334455'},
   'header.subtitle':{text:'旧副标题',size:26,color:'#0088ff'},
  },
 });
 applyShortNameEdit(c1,'主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(Object.hasOwn(c1,'posterSubtitle'),false);
 assert.deepEqual(c1.textStyles['header.version'],{size:22,color:'#112233',x:40});
 assert.deepEqual(c1.skuTextStyles['header.version'],{size:36,color:'#334455'});
 assert.deepEqual(c1.textStyles['header.subtitle'],{size:16,color:'#0066ff'});
 assert.deepEqual(c1.skuTextStyles['header.subtitle'],{size:26,color:'#0088ff'});

 // 场景 B：自由编辑自定义画布标题（如「年终特惠」）绝不覆盖，但蓝色简称仍同步清理
 const c2=makeConfig({
  posterSubtitle:'旧副标题',
  textStyles:{
   'header.version':{text:'年终特惠',size:24,color:'#ff0000'},
   'header.subtitle':{text:'旧副标题',size:16,color:'#0066ff'},
  },
  skuTextStyles:{
   'header.version':{text:'双十二限定款',size:36,color:'#ff0000'},
  },
 });
 applyShortNameEdit(c2,'主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(c2.textStyles['header.version'].text,'年终特惠');
 assert.equal(c2.skuTextStyles['header.version'].text,'双十二限定款');
 assert.equal(c2.textStyles['header.subtitle'].text,undefined);

 // 场景 C：黄色区版本下拉修改 version（手工简称精准替换尾段、保留中间手写正文、清理旧默认 header.version.text）
 const c3=makeConfig({
  shortNameAuto:false,
  shortName:'主推A：手写主力机丨豪华版',
  posterSubtitle:'主推A：手写主力机丨豪华版',
  textStyles:{
   'header.version':{text:'配置1 · 豪华版',size:20},
   'header.subtitle':{text:'主推A：手写主力机丨豪华版',size:15},
  },
 });
 applyVersionEdit(c3,'旗舰版');
 assert.equal(c3.version,'旗舰版');
 assert.equal(c3.shortName,'主推A：手写主力机丨旗舰版');
 assert.equal(c3.textStyles['header.version'].text,undefined);
 assert.equal(c3.textStyles['header.version'].size,20);
 assert.equal(c3.textStyles['header.subtitle'].text,undefined);
 assert.equal(Object.hasOwn(c3,'posterSubtitle'),false);

 // 空格分隔与清空版本（不留孤立分隔符）
 const c4=makeConfig({shortNameAuto:false,shortName:'主推A：手写主力机 豪华版'});
 applyVersionEdit(c4,'至尊版');
 assert.equal(c4.shortName,'主推A：手写主力机 至尊版');
 applyVersionEdit(c4,'');
 assert.equal(c4.shortName,'主推A：手写主力机');

 // 不匹配旧版本尾段的手工简称原样保留
 const c5=makeConfig({shortNameAuto:false,shortName:'定制手写文案不带版本'});
 applyVersionEdit(c5,'旗舰版');
 assert.equal(c5.shortName,'定制手写文案不带版本');
});

test('恢复自动编号：连续恢复手改名与非连续编号、跳过升级页、保护手写正文与自定义标题，原一键重新编号无回归',()=>{
 const cAuto=makeConfig({
  id:'a1',name:'主推A',version:'旗舰版',workspaceOrder:1,shortNameAuto:true,
  textStyles:{'header.version':{text:'主推A · 旗舰版',size:20},'header.subtitle':{text:'主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版',size:16}},
 });
 cAuto.shortName=suggestedName(cAuto,'compact');
 cAuto.posterSubtitle=cAuto.shortName;

 const upgrade=makeUpgradePage('up1','颜值升级包',2);

 const cManualPrefixed=makeConfig({
  id:'m1',name:'配置8',version:'至尊版',workspaceOrder:3,shortNameAuto:false,
  shortName:'配置8：手写定制正文丨至尊版',
  posterSubtitle:'配置8：手写定制正文丨至尊版',
  textStyles:{'header.version':{text:'年终特惠',size:22,color:'#c00'}},
  skuTextStyles:{'header.subtitle':{text:'配置8 · 暑期专享',color:'#06c'}},
 });

 const cManualCustomName=makeConfig({
  id:'m2',name:'爆款B',version:'豪华版',workspaceOrder:4,shortNameAuto:false,
  shortName:'爆款B：独立手写主机丨豪华版',
  posterSubtitle:'爆款B：独立手写主机丨豪华版',
  textStyles:{'header.version':{text:'爆款B · 豪华版',size:21}},
 });

 const cManualPure=makeConfig({
  id:'m3',name:'主推C',version:'进阶版',workspaceOrder:5,shortNameAuto:false,
  shortName:'纯无前缀手写文案',
  posterSubtitle:'双十一爆款推荐',
 });

 const cManualNoSep=makeConfig({
  id:'m4',name:'主推D',version:'标准版',workspaceOrder:6,shortNameAuto:false,
  shortName:'主推D旗舰水冷',
 });

 const deleted=makeConfig({id:'del1',name:'配置99',workspaceOrder:7,deletedAt:'2026-12-01'});

 const list=[cAuto,upgrade,cManualPrefixed,cManualCustomName,cManualPure,cManualNoSep,deleted];
 const snapshot=structuredClone(list);

 // 规划不修改原输入
 const plan=planConfigRestoreAutoNumber(list);
 assert.deepEqual(list,snapshot);
 assert.deepEqual(
  plan.map(r=>({id:r.id,before:r.before,after:r.after,skipped:r.skipped})),
  [
   {id:'a1',before:'主推A',after:'配置1',skipped:false},
   {id:'up1',before:'颜值升级包',after:'颜值升级包',skipped:true},
   {id:'m1',before:'配置8',after:'配置2',skipped:false},
   {id:'m2',before:'爆款B',after:'配置3',skipped:false},
   {id:'m3',before:'主推C',after:'配置4',skipped:false},
   {id:'m4',before:'主推D',after:'配置5',skipped:false},
  ]
 );

 // 校验原「一键重新编号」无回归：跳过主推A/爆款B/主推C/主推D/颜值升级包，只顺排配置8 -> 配置1
 const legacyPlan=planConfigRenumber(list);
 assert.deepEqual(
  legacyPlan.map(r=>({id:r.id,after:r.after,skipped:r.skipped})),
  [
   {id:'a1',after:'主推A',skipped:true},
   {id:'up1',after:'颜值升级包',skipped:true},
   {id:'m1',after:'配置1',skipped:false},
   {id:'m2',after:'爆款B',skipped:true},
   {id:'m3',after:'主推C',skipped:true},
   {id:'m4',after:'主推D',skipped:true},
  ]
 );
 const legacyClone=structuredClone(cManualPrefixed);
 applyConfigRenumber(legacyClone,legacyPlan.find(r=>r.id==='m1'),suggestedName);
 assert.equal(legacyClone.name,'配置1');
 assert.equal(legacyClone.shortName,'配置1：手写定制正文丨至尊版');

 // 应用「恢复自动编号」
 const byId=new Map(plan.map(r=>[r.id,r]));
 for(const item of list){
  if(byId.has(item.id))applyConfigRestoreAutoNumber(item,byId.get(item.id),suggestedName);
 }

 // a1: 自动简称按新编号重算，默认 header.version.text 与旧副标题覆盖清除并保留样式
 assert.equal(cAuto.name,'配置1');
 assert.equal(cAuto.shortName,'配置1：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(cAuto.shortNameAuto,true);
 assert.equal(Object.hasOwn(cAuto,'posterSubtitle'),false);
 assert.deepEqual(cAuto.textStyles['header.version'],{size:20});
 assert.deepEqual(cAuto.textStyles['header.subtitle'],{size:16});

 // up1: 升级展示页原样跳过
 assert.equal(upgrade.name,'颜值升级包');
 assert.equal(upgrade.shortName,'颜值升级包展示');

 // m1: 替换配置8前缀并保留手写正文，保护自定义「年终特惠」标题，SKU 自定义副标题同步替换前缀
 assert.equal(cManualPrefixed.name,'配置2');
 assert.equal(cManualPrefixed.shortName,'配置2：手写定制正文丨至尊版');
 assert.equal(Object.hasOwn(cManualPrefixed,'posterSubtitle'),false);
 assert.equal(cManualPrefixed.textStyles['header.version'].text,'年终特惠');
 assert.equal(cManualPrefixed.skuTextStyles['header.subtitle'].text,'配置2 · 暑期专享');
 assert.equal(cManualPrefixed.skuTextStyles['header.subtitle'].color,'#06c');

 // m2: 匹配 oldName + 分隔符精准替换开头编号并保留手写正文，清理默认标题覆盖
 assert.equal(cManualCustomName.name,'配置3');
 assert.equal(cManualCustomName.shortName,'配置3：独立手写主机丨豪华版');
 assert.equal(Object.hasOwn(cManualCustomName,'posterSubtitle'),false);
 assert.equal(cManualCustomName.textStyles['header.version'].text,undefined);

 // m3 & m4: 纯无前缀与无分隔符手写文案原样保留
 assert.equal(cManualPure.name,'配置4');
 assert.equal(cManualPure.shortName,'纯无前缀手写文案');
 assert.equal(cManualPure.posterSubtitle,'双十一爆款推荐');
 assert.equal(cManualNoSep.name,'配置5');
 assert.equal(cManualNoSep.shortName,'主推D旗舰水冷');

 // 幂等：再次规划无修改项
 assert.equal(planConfigRestoreAutoNumber(list).filter(r=>r.before!==r.after||r.shortNameChanged).length,0);
});

test('continuous-workbench 集成：黑色栏与版本下拉在单次 api.update 内原子提交并保持 SKU/顺序不变',()=>{
 const config=makeConfig({
  posterSubtitle:'配置1：14600KF+5060Ti 16G+32G+1T丨豪华版',
  textStyles:{'header.version':{text:'配置1 · 豪华版',size:20}},
 });
 const originalSku=config.skuId,originalSpu=config.spu,originalOrder=config.workspaceOrder;
 const history=[];
 let renderedModel=null;
 const wb=createContinuousWorkbench({
  cardHost:{hidden:false,ownerDocument:{addEventListener(){}}},
  configs:()=>[config],
  available:()=>[config],
  current:()=>config,
  catalog:()=>[],
  catalogVersion:()=>'v1',
  costs:()=>[],
  settings:()=>({}),
  selected:()=>new Set(),
  canUndo:()=>history.length>0,
  canRedo:()=>false,
  undo:()=>{const prev=history.pop();if(prev){for(const k of Object.keys(config))delete config[k];Object.assign(config,prev);}},
  redo:()=>{},
  toast:()=>{},
  update:(id,mutate)=>{
   const before=structuredClone(config);
   const next=structuredClone(config);
   mutate(next);
   history.push(before);
   for(const k of Object.keys(config))if(!Object.hasOwn(next,k))delete config[k];
   Object.assign(config,next);
  },
  renderCard:(_host,model)=>{renderedModel=model;},
  release:()=>{},
 });
 wb.renderCard({},config.id);
 assert.ok(renderedModel);

 // 单次编辑同时改编号和版本 -> 仅产生 1 条撤销记录
 renderedModel.field(config.id,'shortName','主推A：14600KF+5060Ti 16G+32G+1T丨旗舰版');
 assert.equal(history.length,1);
 assert.equal(config.name,'主推A');
 assert.equal(config.version,'旗舰版');
 assert.equal(config.shortNameAuto,true);
 assert.equal(Object.hasOwn(config,'posterSubtitle'),false);
 assert.equal(config.textStyles['header.version'].text,undefined);
 assert.equal(config.skuId,originalSku);
 assert.equal(config.spu,originalSpu);
 assert.equal(config.workspaceOrder,originalOrder);

 // 一步撤销恢复全部字段
 renderedModel.undo();
 assert.equal(config.name,'配置1');
 assert.equal(config.version,'豪华版');
 assert.equal(config.posterSubtitle,'配置1：14600KF+5060Ti 16G+32G+1T丨豪华版');
 assert.equal(config.textStyles['header.version'].text,'配置1 · 豪华版');
});
