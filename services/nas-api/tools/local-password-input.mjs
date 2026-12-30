import {hashPassword,normalizeUsername} from '../src/local-auth.mjs';

// 桌面 nas_identity_request 和 NAS 认证请求体均为 16 KiB，桌面还包含记住登录选项。
const requestBytes=16*1024;
export const passwordHint='新密码不能为空或全为空白，不能包含回车或换行，完整登录请求不能超过 16 KiB。账号和密码须为有效的 Unicode 文本。';

export async function readPassword(username,input=process.stdin){
 normalizeUsername(username);
 // 单行标准输入仅去掉末尾的一个换行符。按请求预算缓冲，避免无界读取或静默截断。
 const bytes=Buffer.alloc(requestBytes);
 let size=0;
 try{
  for await(const chunk of input){
   try{
    if(size+chunk.length>bytes.length)throw Error(passwordHint);
    bytes.set(chunk,size);
    size+=chunk.length;
   }finally{chunk.fill(0);}
  }
  const password=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,size)).replace(/\r?\n$/,'');
  // 命令行在连接数据库之前就拒绝无效输入。
  validateNewPassword(username,password);
  return password;
 }finally{bytes.fill(0);}
}

function validateNewPassword(username,password){
 // 直接调用工具时也可能收到不成对的 UTF-16 代理项。原生端无法解析，禁止替换字符后入库。
 if(typeof username!=='string'||!username.isWellFormed()||typeof password!=='string'||!password.isWellFormed())
  throw Error(passwordHint);
 // 桌面单行输入框会丢弃回车和换行。新设时拒绝含这些字符的原文，不能静默删改。
 // 取桌面两种选择中较长的 false，避免改密后取消记住登录时请求超限。
 if(!/[^\s\u0085]/u.test(password)||/[\r\n]/.test(password)||
  Buffer.byteLength(JSON.stringify({username:username.trim(),password,remember:false}))>requestBytes)throw Error(passwordHint);
}

export async function hashNewPassword(username,password){
 // 直接调用建号和改密函数时也要执行相同校验。
 validateNewPassword(username,password);
 return hashPassword(password);
}
