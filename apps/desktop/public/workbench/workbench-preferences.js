// 仅钉钉测试模式设置员工范围，其他工作台保持现有偏好键。
let employeeScope='';
export function setWorkbenchPreferenceOwner(workspace,uid){
 employeeScope=JSON.stringify([workspace,uid]);
 window.dispatchEvent(new Event('workbench-preference-scope-changed'));
}
export const workbenchPreferenceKey=name=>employeeScope?'diy-dingtalk-preference:'+employeeScope+':'+name:name;
const key=workbenchPreferenceKey;
export const workbenchPreferences={
 getItem:name=>localStorage.getItem(key(name)),
 setItem:(name,value)=>localStorage.setItem(key(name),value),
 removeItem:name=>localStorage.removeItem(key(name)),
};
