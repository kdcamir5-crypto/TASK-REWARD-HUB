/* Dedicated Cloudflare Worker. Secrets belong in Worker settings, never in this file. */
import { adminDataAction, listUserTasks, submitUserTask } from './admin-rtdb.mjs';
export const PROJECT='reward-hub-bd';
const ORIGIN='https://kdcamir5-crypto.github.io',encoder=new TextEncoder();
export class AuthError extends Error{constructor(code,status=401){super(code);this.code=code;this.status=status;}}
const fail=(code,status)=>{throw new AuthError(code,status);};
export function base64url(bytes){return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');}
function bytes(s){try{return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}catch(_){fail('INVALID_TOKEN');}}
function jsonPart(s){try{return JSON.parse(new TextDecoder().decode(bytes(s)));}catch(_){fail('INVALID_TOKEN');}}
async function hmac(key,message){const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['sign']);return crypto.subtle.sign('HMAC',k,encoder.encode(message));}
export async function verifyTelegram(raw,botToken,now=Math.floor(Date.now()/1000)){
 if(typeof raw!=='string'||!raw||raw.length>16384)fail('INVALID_TELEGRAM');
 const params=new URLSearchParams(raw),seen=new Set();for(const [key]of params){if(seen.has(key))fail('INVALID_TELEGRAM');seen.add(key);}
 const hash=params.get('hash');if(!/^[a-fA-F0-9]{64}$/.test(hash||''))fail('INVALID_TELEGRAM');
 const check=[...params].filter(([key])=>key!=='hash').sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,v])=>key+'='+v).join('\n');
 const secret=await hmac(encoder.encode('WebAppData'),botToken),key=await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signature=Uint8Array.from(hash.match(/../g),h=>parseInt(h,16));
 if(!await crypto.subtle.verify('HMAC',key,signature,encoder.encode(check)))fail('INVALID_TELEGRAM');
 const issued=Number(params.get('auth_date'));if(!Number.isInteger(issued)||issued<=0||issued>now+30||now-issued>600)fail('TELEGRAM_EXPIRED');
 let user;try{user=JSON.parse(params.get('user'));}catch(_){fail('INVALID_TELEGRAM');}
 if(!user||!Number.isSafeInteger(user.id)||user.id<=0||user.is_bot===true)fail('INVALID_TELEGRAM');
 return {id:String(user.id)}; // Usernames, unsafe initData and client-supplied UIDs are never identity proof.
}
let keyCache=null,oauthCache=null,jwkCache=null;
export function serviceAccount(env){
 let sa;try{sa=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT||'');}catch(_){fail('SETUP_REQUIRED',503);}
 if(sa.project_id!==PROJECT||typeof sa.client_email!=='string'||!sa.client_email.endsWith('.iam.gserviceaccount.com')||typeof sa.private_key!=='string'||!sa.private_key.includes('BEGIN PRIVATE KEY'))fail('SETUP_REQUIRED',503);
 return sa;
}
export async function signJwt(sa,payload){
 const pem=sa.private_key.replace(/\\n/g,'\n');
 if(!keyCache||keyCache.pem!==pem){const der=bytes(pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,''));keyCache={pem,key:await crypto.subtle.importKey('pkcs8',der,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign'])};}
 const input=base64url(encoder.encode(JSON.stringify({alg:'RS256',typ:'JWT'})))+'.'+base64url(encoder.encode(JSON.stringify(payload)));
 return input+'.'+base64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',keyCache.key,encoder.encode(input)));
}
export async function customToken(sa,uid,now=Math.floor(Date.now()/1000)){
 if(typeof uid!=='string'||!uid.length||uid.length>128)fail('IDENTITY_CONFLICT',409);
 return signJwt(sa,{iss:sa.client_email,sub:sa.client_email,aud:'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',iat:now,exp:now+300,uid});
}
async function requestJson(url,options={},fetcher=fetch){
 const response=await fetcher(url,{...options,signal:AbortSignal.timeout(15000)});let data;try{data=await response.json();}catch(_){fail('UPSTREAM_UNAVAILABLE',503);}
 if(!response.ok){const error=new AuthError('UPSTREAM_UNAVAILABLE',503);error.upstream=data.error?.status||'';error.httpStatus=response.status;throw error;}return data;
}
async function oauth(sa,fetcher=fetch){
 const now=Math.floor(Date.now()/1000);if(oauthCache?.email===sa.client_email&&oauthCache.key===sa.private_key&&oauthCache.expires>now+60)return oauthCache.token;
 const assertion=await signJwt(sa,{iss:sa.client_email,scope:'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/userinfo.email',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
 const d=await requestJson('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}).toString()},fetcher);
 if(typeof d.access_token!=='string')fail('SETUP_REQUIRED',503);oauthCache={email:sa.client_email,key:sa.private_key,token:d.access_token,expires:now+Math.min(Number(d.expires_in)||3600,3600)};return d.access_token;
}
function value(v){if('stringValue'in v)return v.stringValue;if('integerValue'in v)return Number(v.integerValue);if('doubleValue'in v)return v.doubleValue;if('booleanValue'in v)return v.booleanValue;if('timestampValue'in v)return v.timestampValue;return null;}
export class IdentityStore{
 constructor(project,authorize,fetcher=fetch,base='https://reward-hub-bd-default-rtdb.firebaseio.com'){
  this.root=base.endsWith('/')?base.slice(0,-1):base;this.authorize=authorize;this.fetcher=fetcher;
 }
 async call(path,method='GET',body,extraHeaders={}){
  const clean=String(path||'').split('/').filter(Boolean).join('/');
  const url=this.root+'/'+(clean?clean.split('/').map(encodeURIComponent).join('/')+'.json':'.json');
  try{
   return await requestJson(url,{method,headers:{Authorization:'Bearer '+await this.authorize(),...(body===undefined?{}:{'Content-Type':'application/json'}),...extraHeaders},...(body===undefined?{}:{body:JSON.stringify(body)})},this.fetcher);
  }catch(e){if(e.httpStatus===404&&method==='GET')return null;throw e;}
 }
 async get(path){return this.call(path);}
 async query(path,params={}){
  const clean=String(path||'').split('/').filter(Boolean).join('/');
  const url=new URL(this.root+'/'+(clean?clean.split('/').map(encodeURIComponent).join('/')+'.json':'.json'));
  for(const [key,val] of Object.entries(params))url.searchParams.set(key,String(val));
  return requestJson(url.toString(),{headers:{Authorization:'Bearer '+await this.authorize()}},this.fetcher);
 }
 async read(paths){return Promise.all(paths.map(path=>this.get(path)));}
 async transaction(path,mutate){
  for(let attempt=0;attempt<8;attempt++){
   const clean=String(path).split('/').filter(Boolean).join('/');
   const url=this.root+'/'+clean.split('/').map(encodeURIComponent).join('/')+'.json';
   const token=await this.authorize();
   const response=await this.fetcher.call(globalThis,url,{headers:{Authorization:'Bearer '+token,'X-Firebase-ETag':'true'},signal:AbortSignal.timeout(15000)});
   if(!response.ok){let detail='';try{detail=(await response.text()).slice(0,500);}catch(_){}const e=new AuthError('RTDB_TRANSACTION_READ_FAILED',503);e.httpStatus=response.status;e.firebaseMessage=detail;throw e;}
   const current=await response.json(),etag=response.headers.get('ETag');
   if(!etag)fail('RTDB_ETAG_MISSING',503);
   const next=mutate(current);
   if(next===undefined)return {committed:false,snapshot:current};
   let put;
   try{put=await this.fetcher.call(globalThis,url,{method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','If-Match':etag},body:JSON.stringify(next),signal:AbortSignal.timeout(15000)});}catch(error){const e=new AuthError('RTDB_TRANSACTION_WRITE_NETWORK_FAILED',503);e.firebaseMessage=String(error?.message||error).slice(0,300);throw e;}
   if(put.status===412)continue;
   if(!put.ok){let detail='';try{detail=(await put.text()).slice(0,500);}catch(_){}const e=new AuthError('RTDB_TRANSACTION_WRITE_FAILED',503);e.httpStatus=put.status;e.firebaseMessage=detail;throw e;}
   return {committed:true,snapshot:await put.json()};
  }
  fail('UPSTREAM_UNAVAILABLE',503);
 }
 async findUidByTelegramId(id){
  const users=await this.get('users')||{},found=[];
  for(const [uid,node] of Object.entries(users)){
   const profile=node&&node.profile&&typeof node.profile==='object'?node.profile:node;
   if(String(profile?.telegramUserId??'')===id)found.push(uid);
   if(found.length>1)fail('IDENTITY_CONFLICT',409);
  }
  if(found.length!==1)fail(found.length?'IDENTITY_CONFLICT':'TELEGRAM_NOT_LINKED',409);
  return found[0];
 }
 async linkedUid(id){
  const identity=await this.get('telegramIdentities/'+id);
  if(identity){
   const uid=identity.uid;
   if(typeof uid!=='string'||!uid.length||uid.length>128||String(identity.telegramUserId)!==id)fail('IDENTITY_CONFLICT',409);
   const node=await this.get('users/'+uid),p=node?.profile||node;
   if(!p||String(p.telegramUserId)!==id)fail('IDENTITY_CONFLICT',409);
   return uid;
  }
  const uid=await this.findUidByTelegramId(id),node=await this.get('users/'+uid),p=node?.profile||node;
  if(!p)fail('PROFILE_MISSING',409);
  return uid;
 }
 async link(uid,id){
  const lockPath='telegramIdentityLocks/'+id;
  const lock=await this.transaction(lockPath,current=>{
   if(current&&current.expiresAt>Date.now()&&current.uid!==uid)return undefined;
   return {uid,expiresAt:Date.now()+30000};
  });
  if(!lock.committed)fail('IDENTITY_CONFLICT',409);
  try{
   const [identity,node]=await this.read(['telegramIdentities/'+id,'users/'+uid]);
   const p=node?.profile||node;
   if(!p)fail('PROFILE_MISSING',409);
   if((identity&&identity.uid!==uid)||(p.telegramUserId&&String(p.telegramUserId)!==id))fail('IDENTITY_CONFLICT',409);
   if(identity&&String(identity.telegramUserId)!==id)fail('IDENTITY_CONFLICT',409);
   if(identity&&String(p.telegramUserId)===id)return;
   const patch={};
   patch['telegramIdentities/'+id]={uid,telegramUserId:id,linkedAt:Date.now()};
   patch['users/'+uid+'/profile/telegramUserId']=id;
   patch['users/'+uid+'/profile/telegramLinkedAt']=Date.now();
   // Older RTDB layouts may store the profile fields directly under users/{uid}.
   if(!node?.profile) { delete patch['users/'+uid+'/profile/telegramUserId']; delete patch['users/'+uid+'/profile/telegramLinkedAt']; patch['users/'+uid+'/telegramUserId']=id; patch['users/'+uid+'/telegramLinkedAt']=Date.now(); }
   await this.call('','PATCH',patch);
  }finally{
   await this.transaction(lockPath,current=>current?.uid===uid?null:undefined).catch(()=>{});
  }
 }
 async createIfAbsent(path,value){
  const result=await this.transaction(path,current=>current===null?value:undefined);
  return result.committed;
 }
}
// Server-authoritative daily spin. One claim per Bangladesh calendar day.
export const SPIN_PRIZES=Object.freeze([0.1,0.2,0.5,0.7,1,0.8,0,5]);
function dhakaDay(now=Date.now()){return Math.floor((now+21600000)/86400000);}
function secureSpinIndex(){const bytes=new Uint32Array(1);crypto.getRandomValues(bytes);return bytes[0]%SPIN_PRIZES.length;}
export async function dailySpinStatus(store,uid,now=Date.now()){
 const user=await store.get('users/'+uid);
 if(!user||typeof user!=='object'||Array.isArray(user))fail('PROFILE_MISSING',409);
 if(typeof user.balance!=='number'||!Number.isFinite(user.balance)||user.balance<0)fail('BALANCE_NOT_FOUND',404);
 const day=dhakaDay(now),claim=user.spinClaims&&typeof user.spinClaims==='object'?user.spinClaims[String(day)]:null;
 return {day,available:!claim,claimed:!!claim,prize:claim?.amount??null,balance:user.balance};
}
export async function claimDailySpin(store,uid,now=Date.now(),randomIndex=secureSpinIndex){
 if(typeof uid!=='string'||!uid.length||uid.length>128)fail('IDENTITY_CONFLICT',409);
 const day=dhakaDay(now),key=String(day),index=randomIndex(),amount=SPIN_PRIZES[index];
 if(!Number.isInteger(index)||amount===undefined)fail('SERVER_UNAVAILABLE',503);
 const tx=await store.transaction('users/'+uid,current=>{
  if(!current||typeof current!=='object'||Array.isArray(current))fail('PROFILE_MISSING',409);
  if(typeof current.balance!=='number'||!Number.isFinite(current.balance)||current.balance<0)fail('BALANCE_NOT_FOUND',404);
  const claims=current.spinClaims&&typeof current.spinClaims==='object'?current.spinClaims:{};
  if(claims[key])return undefined;
  const balance=Number((current.balance+amount).toFixed(2));
  if(!Number.isFinite(balance))fail('SPIN_CREDIT_FAILED',503);
  const next={...current,balance,spinClaims:{...claims,[key]:{day,amount,rewardIndex:index,currency:'BDT',claimedAt:now}}};
  delete next.spinTickets;
  return next;
 });
 const user=tx.snapshot,claim=user?.spinClaims?.[key];
 if(!user||typeof user.balance!=='number'||!claim)fail('SPIN_CLAIM_FAILED',503);
 return {ok:true,day,claimed:true,alreadyClaimed:!tx.committed,prize:claim.amount,rewardIndex:claim.rewardIndex,balance:user.balance};
}
export async function readBalance(uid,accessToken,fetcher=fetch){
 if(typeof uid!=='string'||!uid.length||uid.length>128)fail('IDENTITY_CONFLICT',409);
 const url='https://reward-hub-bd-default-rtdb.firebaseio.com/users/'+encodeURIComponent(uid)+'/balance.json';
 const balance=await requestJson(url,{headers:{Authorization:'Bearer '+accessToken}},fetcher);
 if(typeof balance!=='number'||!Number.isFinite(balance)||balance<0)fail('BALANCE_NOT_FOUND',404);
 return balance;
}
export async function checkAccount(uid,accessToken,fetcher=fetch){
 const data=await requestJson('https://identitytoolkit.googleapis.com/v1/projects/'+PROJECT+'/accounts:lookup',{method:'POST',headers:{Authorization:'Bearer '+accessToken,'Content-Type':'application/json'},body:JSON.stringify({localId:[uid]})},fetcher);
 const account=data.users?.find(u=>u.localId===uid);if(!account||account.disabled)fail('ACCOUNT_UNAVAILABLE',403);return account;
}
export async function verifyFirebase(token,fetcher=fetch,now=Math.floor(Date.now()/1000)){
 if(typeof token!=='string'||token.length>8192)fail('INVALID_TOKEN');const parts=token.split('.');if(parts.length!==3)fail('INVALID_TOKEN');
 const header=jsonPart(parts[0]),claims=jsonPart(parts[1]);
 if(header.alg!=='RS256'||typeof header.kid!=='string'||header.kid.length>200||claims.aud!==PROJECT||claims.iss!=='https://securetoken.google.com/'+PROJECT||typeof claims.sub!=='string'||!claims.sub.length||claims.sub.length>128||!Number.isInteger(claims.exp)||claims.exp<=now||!Number.isInteger(claims.iat)||claims.iat>now+30||!Number.isInteger(claims.auth_time)||claims.auth_time>now+30)fail('INVALID_TOKEN');
 if(!jwkCache||jwkCache.expires<now||!jwkCache.keys.some(k=>k.kid===header.kid)){
  const d=await requestJson('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',{},fetcher);jwkCache={keys:d.keys||[],expires:now+3600};
 }
 const jwk=jwkCache.keys.find(k=>k.kid===header.kid);if(!jwk)fail('INVALID_TOKEN');
 const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
 if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,bytes(parts[2]),encoder.encode(parts[0]+'.'+parts[1])))fail('INVALID_TOKEN');
 return claims;
}
async function bodyJson(request){
 if(!request.headers.get('Content-Type')?.startsWith('application/json'))fail('INVALID_REQUEST',400);
 const reader=request.body?.getReader();if(!reader)fail('INVALID_REQUEST',400);let size=0,chunks=[];
 while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>32768){await reader.cancel();fail('INVALID_REQUEST',413);}chunks.push(value);}
 const data=new Uint8Array(size);let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;}
 try{return JSON.parse(new TextDecoder().decode(data));}catch(_){fail('INVALID_REQUEST',400);}
}
// Username aliases contain only UID and username, never a recovery email.
export async function passwordLogin(body, store, access, sa, fetcher=fetch, deps={}) {
 const username=typeof body.username==='string'?body.username.toLowerCase():'';
 if(!/^[a-z0-9_]{3,24}$/.test(username)||typeof body.password!=='string'||!body.password||body.password.length>4096)fail('INVALID_CREDENTIALS');
 const alias=await store.get('usernameClaims/'+username);
 if(!alias||alias.username!==username||typeof alias.uid!=='string')fail('INVALID_CREDENTIALS');
 const userNode=await store.get('users/'+alias.uid);const profile=userNode?.profile||userNode;
 if(!profile||profile.usernameLower!==username)fail('INVALID_CREDENTIALS');
 const account=await (deps.checkAccount||checkAccount)(alias.uid,await access(),fetcher);
 if(typeof account.email!=='string')fail('INVALID_CREDENTIALS');
 let result;
 try {result=await requestJson('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=AIzaSyB7aAoaiSvYjfj9HWdY-TmJmfeDBF8stiY',{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:account.email,password:body.password,returnSecureToken:true})},fetcher);
 } catch(e) {if(e.httpStatus===400)fail('INVALID_CREDENTIALS');throw e;}
 // Do not bypass disabled accounts, MFA or a mismatched identity.
 if(result.localId!==alias.uid||typeof result.idToken!=='string'||result.mfaPendingCredential)fail('INVALID_CREDENTIALS');
 return {ok:true,customToken:await (deps.customToken||customToken)(sa,alias.uid)};
}

const WITHDRAWAL_PACKAGES=Object.freeze({
 "220":{debit:220,payout:200},
 "260":{debit:260,payout:250},
 "550":{debit:550,payout:530},
 "640":{debit:640,payout:600}
});
async function submitWithdrawal(body,telegramId,store){
 const pack=WITHDRAWAL_PACKAGES[String(body.packageId)];
 const method=typeof body.method==="string"?body.method.toLowerCase():"";
 const accountName=typeof body.accountName==="string"?body.accountName.trim():"";
 const accountNumber=typeof body.accountNumber==="string"?body.accountNumber.trim():"";
 if(!pack||!["bkash","nagad"].includes(method)||accountName.length<2||accountName.length>80||!/^01[3-9][0-9]{8}$/.test(accountNumber))fail("INVALID_WITHDRAWAL",400);
 const uid=await store.linkedUid(telegramId);
 const created=await store.call("withdrawals","POST",{
  uid,method,accountName,accountNumber,packageId:String(body.packageId),
  debitAmount:pack.debit,payoutAmount:pack.payout,status:"processing",createdAt:Date.now()
 });
 const key=created?.name;
 if(typeof key!=="string"||!key)fail("UPSTREAM_UNAVAILABLE",503);
 const balanceRef="users/"+uid+"/balance";
 let tx;
 try{
  tx=await store.transaction(balanceRef,current=>{
   if(typeof current!=="number"||!Number.isFinite(current)||current<pack.debit)return;
   return Number((current-pack.debit).toFixed(2));
  });
 }catch(error){
  const diagnostic={status:"failed",lastError:"balance_transaction_failed",diagnosticCode:String(error?.code||error?.name||"unknown").slice(0,100),lastErrorHttpStatus:Number.isFinite(error?.httpStatus)?error.httpStatus:null,lastErrorDetail:String(error?.firebaseMessage||error?.message||'').slice(0,500),resolvedAt:Date.now()};
  await store.call("withdrawals/"+key,"PATCH",diagnostic).catch(()=>{});
  const diagnosticError=new AuthError("WITHDRAWAL_CHECKING",503);diagnosticError.diagnosticCode=diagnostic.diagnosticCode;diagnosticError.lastErrorHttpStatus=diagnostic.lastErrorHttpStatus;diagnosticError.lastErrorDetail=diagnostic.lastErrorDetail;throw diagnosticError;
 }
 if(!tx.committed){
  await store.call("withdrawals/"+key,"PATCH",{status:"rejected",rejectionReason:"insufficient_balance",resolvedAt:Date.now()});
  fail("INSUFFICIENT_BALANCE",409);
 }
 await store.call("withdrawals/"+key,"PATCH",{status:"pending",balanceAfter:tx.snapshot,debitedAt:Date.now()});
 return {ok:true,requestId:key,balance:tx.snapshot,payoutAmount:pack.payout};
}
async function adminAdjustBalance(body,telegramId,env,store){
 const allowed=new Set(String(env.ADMIN_TELEGRAM_IDS||"").split(",").map(x=>x.trim()).filter(x=>/^\d{5,20}$/.test(x)));
 if(!allowed.size)fail("ADMIN_NOT_CONFIGURED",503);
 if(!allowed.has(telegramId))fail("ADMIN_REQUIRED",403);
 const {uid,amount,reason}=body||{};
 if(typeof uid!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(uid)||typeof amount!=="number"||!Number.isFinite(amount)||amount===0||Math.abs(amount)>1000000||typeof reason!=="string"||reason.trim().length<3||reason.trim().length>300)fail("INVALID_ADJUSTMENT",400);
 const audit=await store.call("balanceAudit","POST",{uid,amount,reason:reason.trim(),adminTelegramId:telegramId,status:"processing",createdAt:Date.now()});
 const auditId=audit?.name;
 if(typeof auditId!=="string"||!auditId)fail("UPSTREAM_UNAVAILABLE",503);
 let tx;
 try{
  tx=await store.transaction("users/"+uid+"/balance",current=>{
   const existing=typeof current==="number"&&Number.isFinite(current)&&current>=0?current:0;
   const updated=Number((existing+amount).toFixed(2));
   if(!Number.isFinite(updated)||updated<0)return;
   return updated;
  });
 }catch(_){
  await store.call("balanceAudit/"+auditId,"PATCH",{lastError:"balance_transaction_failed"}).catch(()=>{});
  fail("ADJUSTMENT_CHECKING",503);
 }
 if(!tx.committed){
  await store.call("balanceAudit/"+auditId,"PATCH",{status:"rejected",rejectionReason:"invalid_or_negative_balance",resolvedAt:Date.now()});
  fail("INVALID_RESULTING_BALANCE",409);
 }
 await store.call("balanceAudit/"+auditId,"PATCH",{status:"applied",balanceAfter:tx.snapshot,appliedAt:Date.now()});
 return {ok:true,balance:tx.snapshot,auditId};
}


// Admin-panel access is checked against the migrated RTDB users/{uid}/profile.role.
async function requireRtdbAdmin(uid,store){
 const node=await store.get('users/'+uid);
 const profile=node?.profile&&typeof node.profile==='object'?node.profile:node;
 if(profile?.role!=='admin')fail('ADMIN_REQUIRED',403);
}
async function listAdminWithdrawals(store){
 const node=await store.get('withdrawals')||{};
 return Object.entries(node).filter(([id,d])=>d&&typeof d==='object').map(([id,d])=>({...d,id}))
  .sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0));
}
async function settleAdminWithdrawal(body,adminUid,store){
 const id=typeof body.id==='string'?body.id:'';
 const paid=body.paid===true;
 const reference=typeof body.reference==='string'?body.reference.trim():'';
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(id)||reference.length<3||reference.length>100)fail('INVALID_WITHDRAWAL_REVIEW',400);
 const path='withdrawals/'+id;
 const claim=await store.transaction(path,current=>{
  if(!current)fail('WITHDRAWAL_NOT_FOUND',404);
  if(current.status==='paid'&&paid)return undefined;
  if(current.status==='rejected'&&!paid)return undefined;
  if(current.status==='reviewing_rejected'&&!paid)return undefined;
  if(current.status!=='pending')fail('WITHDRAWAL_ALREADY_REVIEWED',409);
  if(paid)return {...current,status:'paid',payoutReference:reference,reviewedBy:adminUid,reviewedAt:Date.now()};
  return {...current,status:'reviewing_rejected',rejectionReason:reference,reviewedBy:adminUid,reviewStartedAt:Date.now()};
 });
 const current=claim.snapshot;
 if(!current)fail('WITHDRAWAL_NOT_FOUND',404);
 if(paid){
  if(current.status!=='paid')fail('WITHDRAWAL_ALREADY_REVIEWED',409);
  return {ok:true,status:'paid',requestId:id,alreadySettled:!claim.committed};
 }
 if(current.status==='rejected')return {ok:true,status:'rejected',requestId:id,alreadySettled:true};
 if(current.status!=='reviewing_rejected')fail('WITHDRAWAL_ALREADY_REVIEWED',409);
 const uid=current.uid,debit=Number(current.debitAmount);
 if(typeof uid!=='string'||!uid.length||uid.length>128||!Number.isFinite(debit)||debit<=0||debit>1000000)fail('WITHDRAWAL_DATA_INVALID',409);
 const refund=await store.transaction('users/'+uid,user=>{
  if(!user||typeof user!=='object'||Array.isArray(user))fail('USER_BALANCE_NOT_FOUND',409);
  const ledger=user.withdrawalRefunds&&typeof user.withdrawalRefunds==='object'?user.withdrawalRefunds:{};
  if(ledger[id])return undefined;
  if(typeof user.balance!=='number'||!Number.isFinite(user.balance)||user.balance<0)fail('USER_BALANCE_NOT_FOUND',409);
  const nextBalance=Number((user.balance+debit).toFixed(2));
  if(!Number.isFinite(nextBalance))fail('REFUND_FAILED',409);
  return {...user,balance:nextBalance,withdrawalRefunds:{...ledger,[id]:{amount:debit,adminUid,refundedAt:Date.now()}}};
 });
 if(!refund.committed&&!refund.snapshot?.withdrawalRefunds?.[id])fail('REFUND_FAILED',503);
 const final=await store.transaction(path,request=>{
  if(!request)fail('WITHDRAWAL_NOT_FOUND',404);
  if(request.status==='rejected')return undefined;
  if(request.status!=='reviewing_rejected')fail('WITHDRAWAL_ALREADY_REVIEWED',409);
  return {...request,status:'rejected',rejectionReason:reference,reviewedBy:adminUid,reviewedAt:Date.now(),refundAmount:debit,refundCompletedAt:Date.now()};
 });
 if(final.snapshot?.status!=='rejected')fail('REFUND_RECORDED_REVIEW_PENDING',503);
 return {ok:true,status:'rejected',requestId:id,refunded:debit,alreadySettled:!final.committed};
}


const MONETAG_ZONE_ID='12051888',MONETAG_REQUEST_VAR='daily_reward';
function monetagYmid(){const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');}
export async function createMonetagAdSession(store,uid,telegramId,now=Date.now()){
 const settings=await store.get('appSettings/adSettings')||{active:false,rewardMinor:100,dailyLimit:50};
 if(settings.active!==true)fail('ADS_DISABLED',403);
 const rewardMinor=Number(settings.rewardMinor),dailyLimit=Number(settings.dailyLimit);
 if(!Number.isInteger(rewardMinor)||rewardMinor<1||rewardMinor>10000||!Number.isInteger(dailyLimit)||dailyLimit<1||dailyLimit>500)fail('AD_SETTINGS_INVALID',503);
 const day=dhakaDay(now),counterPath='adDailyLimits/'+uid+'/'+day;
 const ymid=monetagYmid(),session={uid,telegramId:String(telegramId),zoneId:MONETAG_ZONE_ID,requestVar:MONETAG_REQUEST_VAR,rewardMinor,day,createdAt:now,expiresAt:now+48*60*60*1000,status:'pending'};
 const counter=await store.transaction(counterPath,current=>{
  const count=Number(current?.count||0);
  if(!Number.isInteger(count)||count<0)fail('AD_COUNTER_INVALID',503);
  const pending=current?.pending&&typeof current.pending==='object'?current.pending:{};
  const active=Object.fromEntries(Object.entries(pending).filter(([id,expiry])=>typeof expiry==='number'&&expiry>now));
  if(count+Object.keys(active).length>=dailyLimit)return undefined;
  active[ymid]=session.expiresAt;
  return {count,pending:active,updatedAt:now};
 });
 if(!counter.committed)fail('DAILY_AD_LIMIT',429);
 try{if(!await store.createIfAbsent('adSessions/'+ymid,session))fail('AD_SESSION_COLLISION',503);}
 catch(error){await store.transaction(counterPath,current=>{if(!current)return undefined;const pending={...(current.pending||{})};delete pending[ymid];return {...current,pending,updatedAt:Date.now()};}).catch(()=>{});throw error;}
 return {ok:true,ymid,rewardMinor,dailyLimit,used:counter.snapshot.count+Object.keys(counter.snapshot.pending||{}).length};
}
export async function monetagPostback(url,env,store,now=Date.now()){
 const p=url.searchParams,secret=p.get('secret')||'';
 if(!env.MONETAG_POSTBACK_SECRET||secret!==env.MONETAG_POSTBACK_SECRET)fail('POSTBACK_UNAUTHORIZED',401);
 const ymid=p.get('ymid')||'';
 if(!/^[a-f0-9]{32}$/.test(ymid))fail('INVALID_POSTBACK',400);
 if(p.get('zone_id')!==MONETAG_ZONE_ID||!['impression','click'].includes(p.get('event_type'))||!['valued','non_valued'].includes(p.get('reward_event_type'))||p.get('request_var')!==MONETAG_REQUEST_VAR)fail('POSTBACK_INVALID_EVENT',400);
 const session=await store.get('adSessions/'+ymid);
 if(!session||session.zoneId!==MONETAG_ZONE_ID||session.requestVar!==MONETAG_REQUEST_VAR)fail('AD_SESSION_NOT_FOUND',404);
 if(p.get('telegram_id')&&String(p.get('telegram_id'))!==String(session.telegramId))fail('POSTBACK_IDENTITY_MISMATCH',403);
 if(p.get('event_type')!=='impression'||p.get('reward_event_type')!=='valued'){
  const counterPath='adDailyLimits/'+session.uid+'/'+session.day;
  await store.transaction(counterPath,current=>{if(!current)return undefined;const pending={...(current.pending||{})};delete pending[ymid];return {...current,pending,updatedAt:now};});
  await store.transaction('adSessions/'+ymid,current=>current?{...current,status:'not_rewarded',resolvedAt:now}:undefined);
  return {ok:true,credited:false,ignored:true};
 }
 if(!Number.isFinite(session.createdAt)||now-session.createdAt>48*60*60*1000||session.createdAt>now+60000)fail('AD_SESSION_EXPIRED',410);
 const uid=session.uid,rewardMinor=Number(session.rewardMinor);
 if(typeof uid!=='string'||!uid||!Number.isInteger(rewardMinor)||rewardMinor<1)fail('AD_SESSION_INVALID',503);
 const credited=await store.transaction('users/'+uid,current=>{
  if(!current||typeof current!=='object'||Array.isArray(current))fail('USER_NOT_FOUND',404);
  const rewards=current.adRewards&&typeof current.adRewards==='object'?current.adRewards:{};
  if(Object.prototype.hasOwnProperty.call(rewards,ymid))return undefined;
  const balance=Number(current.balance);
  if(!Number.isFinite(balance)||balance<0)fail('USER_BALANCE_INVALID',503);
  const stats=current.adStats&&typeof current.adStats==='object'?current.adStats:{};
  const daily=stats[String(session.day)]&&typeof stats[String(session.day)]==='object'?stats[String(session.day)]:{};
  return {...current,balance:Number(((Math.round(balance*100)+rewardMinor)/100).toFixed(2)),adRewards:{...rewards,[ymid]:{amountMinor:rewardMinor,currency:'BDT',zoneId:MONETAG_ZONE_ID,createdAt:now,day:session.day}},adStats:{...stats,[String(session.day)]:{count:Number(daily.count||0)+1,earnedMinor:Number(daily.earnedMinor||0)+rewardMinor}}};
 });
 const userAfter=credited.snapshot;
 if(!credited.committed&&!userAfter?.adRewards?.[ymid])fail('AD_REWARD_CONFLICT',503);
 const counterPath='adDailyLimits/'+uid+'/'+session.day;
 const counterTx=await store.transaction(counterPath,current=>{
  if(!current)return undefined;
  const pending={...(current.pending||{})};
  const wasPending=Object.prototype.hasOwnProperty.call(pending,ymid);
  delete pending[ymid];
  if(!credited.committed)return {...current,pending,updatedAt:now};
  return {...current,count:Number(current.count||0)+1,pending,updatedAt:now};
 });
 if(!counterTx.committed&& !counterTx.snapshot)fail('AD_COUNTER_FINALIZE_FAILED',503);
 const final=await store.transaction('adSessions/'+ymid,current=>{
  if(!current)fail('AD_SESSION_NOT_FOUND',404);
  if(current.status==='credited')return undefined;
  return {...current,status:'credited',creditedAt:now};
 });
 if(!final.committed&&final.snapshot?.status!=='credited')fail('AD_SESSION_FINALIZE_FAILED',503);
 return {ok:true,credited:true,duplicate:!credited.committed,balance:userAfter.balance,rewardMinor};
}
export async function monetagAdStatus(store,uid,ymid=null,now=Date.now()){
 const settings=await store.get('appSettings/adSettings')||{active:false,rewardMinor:100,dailyLimit:50};
 const day=dhakaDay(now),[counter,user]=await store.read(['adDailyLimits/'+uid+'/'+day,'users/'+uid]);
 let session=null;
 if(ymid!==null){if(typeof ymid!=='string'||!/^[a-f0-9]{32}$/.test(ymid))fail('INVALID_AD_SESSION',400);session=await store.get('adSessions/'+ymid);if(session&&session.uid!==uid)fail('AD_SESSION_FORBIDDEN',403);}
 const earnedMinor=Number(user?.adStats?.[String(day)]?.earnedMinor)||0;return {ok:true,active:settings.active===true,rewardMinor:Number(settings.rewardMinor)||100,dailyLimit:Number(settings.dailyLimit)||50,used:Number(user?.adStats?.[String(day)]?.count)||0,earnedMinor,balance:typeof user?.balance==='number'?user.balance:null,sessionStatus:session?.status||null};
}

export function createHandler(dependencies={}){return async(request,env)=>{
 const origin=request.headers.get('Origin'),url=new URL(request.url),headers={'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',Vary:'Origin'};
 const allowedOrigins=[ORIGIN,'https://task-reward-hub-admin.pages.dev'];
 if(allowedOrigins.includes(origin)){headers['Access-Control-Allow-Origin']=origin;headers['Access-Control-Allow-Headers']='Content-Type, Authorization';headers['Access-Control-Allow-Methods']='POST, GET, OPTIONS';}
 const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
 if(request.method==='GET'&&url.pathname==='/health'){let configured=true;try{serviceAccount(env);if(!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||''))configured=false;}catch(_){configured=false;}return reply({ok:true,service:'telegram-auth',configured,version:7,storage:'rtdb',automaticBalanceRestore:true,dailyServerSpin:true,adminWithdrawals:true,monetagRewards:true});}
 if(request.method==='GET'&&url.pathname==='/monetag/postback'){
  const p=url.searchParams;
  const suppliedSecret=p.get('secret')||'',configuredSecret=env.MONETAG_POSTBACK_SECRET||'';const diagnostic={ymid:p.get('ymid')||'',zoneId:p.get('zone_id')||'',eventType:p.get('event_type')||'',rewardEventType:p.get('reward_event_type')||'',requestVar:p.get('request_var')||'',hasSecret:!!suppliedSecret,secretMatches:!!configuredSecret&&suppliedSecret===configuredSecret,hasTelegramId:!!p.get('telegram_id')};
  console.log('[Monetag postback received]',diagnostic);
  try{serviceAccount(env);const fetcher=dependencies.fetcher||fetch,access=dependencies.accessToken||(()=>oauth(serviceAccount(env),fetcher));const store=dependencies.store||new IdentityStore(PROJECT,access,fetcher);const result=await monetagPostback(url,env,store);console.log('[Monetag postback accepted]',{ymid:diagnostic.ymid,credited:result.credited===true,ignored:result.ignored===true,duplicate:result.duplicate===true});return reply(result,200);}catch(e){console.error('[Monetag postback rejected]',{...diagnostic,code:e?.code||'POSTBACK_FAILED',status:Number.isInteger(e?.status)?e.status:503});return reply({ok:false,code:e?.code||'POSTBACK_FAILED'},Number.isInteger(e?.status)?e.status:503);}
 }
 if(!allowedOrigins.includes(origin))return reply({ok:false,code:'ORIGIN_DENIED'},403);
 if(request.method==='OPTIONS')return new Response(null,{status:204,headers});
 if(request.method!=='POST'||!['/login','/balance','/withdraw','/admin/balance-adjust','/admin/withdrawals','/admin/data','/link','/password-login','/spin/status','/spin/claim','/ads/session','/ads/status','/tasks/list','/tasks/submit'].includes(url.pathname))return reply({ok:false,code:'NOT_FOUND'},404);
 try{
  const sa=serviceAccount(env);if(!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||''))fail('SETUP_REQUIRED',503);
  const body=await bodyJson(request);if(!body||typeof body!=='object'||Array.isArray(body))fail('INVALID_REQUEST',400);
  const fetcher=dependencies.fetcher||fetch,access=dependencies.accessToken||(()=>oauth(sa,fetcher));
  const store=dependencies.store||new IdentityStore(PROJECT,access,fetcher);

  if(url.pathname==='/tasks/list'||url.pathname==='/tasks/submit'){
   const telegram=await (dependencies.verifyTelegram||verifyTelegram)(body.initData,env.TELEGRAM_BOT_TOKEN);
   const uid=await store.linkedUid(telegram.id);
   if(url.pathname==='/tasks/list')return reply(await (dependencies.listUserTasks||listUserTasks)(store,uid));
   return reply(await (dependencies.submitUserTask||submitUserTask)(store,uid,body));
  }
  if(url.pathname==='/admin/data'){
   const bearer=request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
   const claims=await (dependencies.verifyFirebase||verifyFirebase)(bearer,fetcher);
   const account=await (dependencies.checkAccount||checkAccount)(claims.sub,await access(),fetcher);
   if(claims.auth_time<Number(account.validSince||0))fail('INVALID_TOKEN');
   await (dependencies.requireAdmin||requireRtdbAdmin)(claims.sub,store);
   return reply(await (dependencies.adminDataAction||adminDataAction)(body,claims.sub,store));
  }
  if(url.pathname==='/admin/withdrawals'){
   const bearer=request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
   const claims=await (dependencies.verifyFirebase||verifyFirebase)(bearer,fetcher);
   const account=await (dependencies.checkAccount||checkAccount)(claims.sub,await access(),fetcher);
   if(claims.auth_time<Number(account.validSince||0))fail('INVALID_TOKEN');
   await (dependencies.requireAdmin||requireRtdbAdmin)(claims.sub,store);
   if(body.action==='verify')return reply({ok:true,admin:true,uid:claims.sub});
   if(body.action==='list')return reply({ok:true,withdrawals:await listAdminWithdrawals(store)});
   if(body.action==='settle')return reply(await settleAdminWithdrawal(body,claims.sub,store));
   fail('INVALID_REQUEST',400);
  }
  if(url.pathname==='/withdraw'||url.pathname==='/admin/balance-adjust'){
   const telegram=await (dependencies.verifyTelegram||verifyTelegram)(body.initData,env.TELEGRAM_BOT_TOKEN);
   if(url.pathname==='/withdraw')return reply(await submitWithdrawal(body,telegram.id,store));
   return reply(await adminAdjustBalance(body,telegram.id,env,store));
  }
  if(url.pathname==='/balance'){
   const telegram=await verifyTelegram(body.initData,env.TELEGRAM_BOT_TOKEN);
   const uid=await store.linkedUid(telegram.id);
   const balance=await (dependencies.readBalance||readBalance)(uid,await access(),fetcher);
   return reply({ok:true,balance});
  }
  if(url.pathname==='/ads/session'||url.pathname==='/ads/status'){
   const telegram=await (dependencies.verifyTelegram||verifyTelegram)(body.initData,env.TELEGRAM_BOT_TOKEN);
   const uid=await store.linkedUid(telegram.id);
   if(url.pathname==='/ads/session')return reply(await (dependencies.createMonetagAdSession||createMonetagAdSession)(store,uid,telegram.id));
   return reply(await (dependencies.monetagAdStatus||monetagAdStatus)(store,uid,typeof body.ymid==='string'?body.ymid:null));
  }
  if(url.pathname==='/spin/status'||url.pathname==='/spin/claim'){
   const telegram=await (dependencies.verifyTelegram||verifyTelegram)(body.initData,env.TELEGRAM_BOT_TOKEN);
   const uid=await store.linkedUid(telegram.id);
   const result=url.pathname==='/spin/status'
    ? await (dependencies.dailySpinStatus||dailySpinStatus)(store,uid)
    : await (dependencies.claimDailySpin||claimDailySpin)(store,uid);
   return reply({ok:true,...result});
  }
  if(url.pathname==='/password-login')return reply(await passwordLogin(body,store,access,sa,fetcher,dependencies));
  const telegram=await verifyTelegram(body.initData,env.TELEGRAM_BOT_TOKEN);
  if(url.pathname==='/link'){
   const bearer=request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
   const claims=await (dependencies.verifyFirebase||verifyFirebase)(bearer,fetcher);
   const account=await (dependencies.checkAccount||checkAccount)(claims.sub,await access(),fetcher),now=Math.floor(Date.now()/1000);
   if(claims.auth_time<Number(account.validSince||0))fail('INVALID_TOKEN');
   if(now-claims.auth_time>600)fail('RECENT_LOGIN_REQUIRED',401);
   await store.link(claims.sub,telegram.id);return reply({ok:true,linked:true});
  }
  const uid=await store.linkedUid(telegram.id);
  const balance=await (dependencies.readBalance||readBalance)(uid,await access(),fetcher);
  return reply({ok:true,balance});
 }catch(e){const responseData={ok:false,code:e?.code||(e instanceof AuthError?'SERVER_UNAVAILABLE':'SERVER_UNAVAILABLE')};if(e?.code==='WITHDRAWAL_CHECKING'){responseData.diagnosticCode=e.diagnosticCode||null;responseData.lastErrorHttpStatus=e.lastErrorHttpStatus||null;responseData.lastErrorDetail=String(e.lastErrorDetail||'').slice(0,500);}return reply(responseData,Number.isInteger(e?.status)?e.status:(e instanceof AuthError?e.status:503));}
};}
export default {fetch:createHandler()};