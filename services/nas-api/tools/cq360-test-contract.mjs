// 声明模拟项目组和公司店铺字典。编号为本包合成值，正式映射以公司确认结果为准。
export const shops=['intel','gigabyte','jonsbo'];
export const companyStoreIds={intel:91001,gigabyte:91002,jonsbo:91003};
// 模拟接收端按公司 REST 店铺名称校验，ERP 店铺数字不用于公司请求。
export const companyStoreNames={intel:'DY-英特尔官方旗舰店',gigabyte:'DY-技嘉旗舰店',jonsbo:'DY-乔思伯官旗'};
export const projectGroups=new Map([[92001,{name:'三店运营项目组（模拟）',stores:Object.values(companyStoreIds)}],
  [92002,{name:'组外项目组（模拟）',stores:[91099]}]]);
export const people={
  operator:{displayName:'林致远',name:'林致远（三店运营）',id:'10000000-0000-4000-8000-000000000001',groups:[92001],role:'operator'},
  collaborator:{displayName:'周若晴',name:'周若晴（三店编辑，无成本权）',id:'10000000-0000-4000-8000-000000000002',groups:[92001],role:'editor'},
  viewer:{displayName:'方可',name:'方可（三店只读）',id:'10000000-0000-4000-8000-000000000006',groups:[92001],role:'viewer'},
  no_access:{displayName:'赵文心',name:'赵文心（组外）',id:'10000000-0000-4000-8000-000000000003',groups:[92002],role:'operator'},
  disabled:{displayName:'陈晓',name:'陈晓（停用员工）',id:'10000000-0000-4000-8000-000000000004',groups:[],role:'viewer',disabled:true},
  admin:{name:'测试管理员',id:'10000000-0000-4000-8000-000000000005',groups:[92001],role:'admin'},
};
const roles={
  operator:['read','edit','cost','export','sync'],
  editor:['read','edit'],
  viewer:['read','export'],
  admin:['read','edit','cost','export','sync','shared'],
};
export const groupLabels=ids=>ids.map(id=>projectGroups.get(id)?.name).filter(Boolean);
export function companyMe(person,groups){
  const rights=roles[person.role],full=person.role==='admin';
  const visibleGroups=full?[...projectGroups.keys()]:groups;
  const stores=[...new Set(visibleGroups.flatMap(id=>projectGroups.get(id)?.stores??[]))].sort((a,b)=>a-b);
  return {user:{id:person.id,name:person.name,positions:[full?'全权限':'运营']},permissions:{
    project_group_ids:groups,project_groups:groupLabels(groups),store_ids:stores,all_project_groups:full,
    module_levels:{商品管理:rights.includes('edit')?2:1,利润:full?2:rights.includes('cost')?1:0,库存:groups.includes(92001)||full?1:0,核算成本:rights.includes('cost')?1:0,销售数据:0,晓多聊天记录:0},
    products:{read:true,write_stores:rights.includes('edit')?stores.filter(id=>!person.writeStores||person.writeStores.includes(id)):[],
      profit_visible:rights.includes('cost')},
    sales:{read_groups:[]},sales_groups:[],sales_lead_groups:[],chat:{read:false,scope:'none',write:false},
  }};
}
export function workbenchRights(person,me,shop){
  const store=companyStoreIds[shop],permissions=me.permissions;
  if(!permissions.products.read||!permissions.store_ids.includes(store)||
    !permissions.project_group_ids.some(id=>projectGroups.get(id)?.stores.includes(store)))return [];
  return roles[person.role].filter(right=>{
    if(right==='edit'||right==='sync'||right==='shared')return permissions.products.write_stores.includes(store);
    return right!=='cost'||permissions.products.profit_visible;
  });
}
