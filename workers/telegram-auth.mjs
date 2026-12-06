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
// ---- Abuse protection --------------------------------------------------------
// Telegram initData is accepted for one hour. The app shows a friendly "reopen the app" screen after that.
export const INIT_DATA_MAX_AGE=3600;
const IP_LIMIT_PER_MIN=600; // generous: many Bangladeshi mobile users share one carrier-NAT IP
// Per-Telegram-user limits for sensitive actions: [maxRequests, windowMs]
export const USER_RATE_RULES=Object.freeze({'/withdraw':[3,3600000],'/admin/balance-adjust':[30,60000],'/spin/claim':[10,600000],'/tasks/submit':[20,3600000],'/ads/session':[20,60000],'/profile/name':[10,3600000],'/login':[40,60000],'/link':[10,600000]});
// 1) Cheap per-isolate IP limiter (no storage cost, best effort).
const ipHits=new Map();
export function ipLimited(ip,max=IP_LIMIT_PER_MIN,windowMs=60000,now=Date.now()){
 if(!ip)return false;
 if(ipHits.size>5000){for(const [k,v] of ipHits)if(v.reset<=now)ipHits.delete(k);if(ipHits.size>5000)ipHits.clear();}
 const hit=ipHits.get(ip);
 if(!hit||hit.reset<=now){ipHits.set(ip,{count:1,reset:now+windowMs});return false;}
 hit.count++;return hit.count>max;
}
async function shortHash(text){const d=await crypto.subtle.digest('SHA-256',encoder.encode(String(text)));return Array.from(new Uint8Array(d).slice(0,12),b=>b.toString(16).padStart(2,'0')).join('');}
// 2) Durable limiter shared by every Worker isolate, stored in RTDB at rateLimits/{scope}_{hash}.
export async function enforceRateLimit(store,scope,id,max,windowMs,now=Date.now()){
 const key=String(scope).replace(/[^A-Za-z0-9]/g,'-')+'_'+await shortHash(id);
 const tx=await store.transaction('rateLimits/'+key,current=>{
  if(!current||typeof current!=='object'||!(now-Number(current.w)<windowMs))return {w:now,n:1};
  if(Number(current.n)>=max)return undefined;
  return {w:current.w,n:Number(current.n)+1};
 });
 if(!tx.committed){const e=new AuthError('RATE_LIMITED',429);e.retryAfter=Math.max(1,Math.ceil((Number(tx.snapshot?.w||now)+windowMs-now)/1000));throw e;}
}
// Constant-time string comparison for secrets.
export function safeEqual(a,b){
 const x=encoder.encode(String(a??'')),y=encoder.encode(String(b??''));
 let diff=x.length^y.length;
 for(let i=0;i<Math.max(x.length,y.length);i++)diff|=(x[i]||0)^(y[i]||0);
 return diff===0;
}
export async function verifyTelegram(raw,botToken,now=Math.floor(Date.now()/1000)){
 if(typeof raw!=='string'||!raw||raw.length>16384)fail('INVALID_TELEGRAM');
 const params=new URLSearchParams(raw),seen=new Set();for(const [key]of params){if(seen.has(key))fail('INVALID_TELEGRAM');seen.add(key);}
 const hash=params.get('hash');if(!/^[a-fA-F0-9]{64}$/.test(hash||''))fail('INVALID_TELEGRAM');
 const check=[...params].filter(([key])=>key!=='hash').sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,v])=>key+'='+v).join('\n');
 const secret=await hmac(encoder.encode('WebAppData'),botToken),key=await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signature=Uint8Array.from(hash.match(/../g),h=>parseInt(h,16));
 if(!await crypto.subtle.verify('HMAC',key,signature,encoder.encode(check)))fail('INVALID_TELEGRAM');
 const issued=Number(params.get('auth_date'));if(!Number.isInteger(issued)||issued<=0||issued>now+30||now-issued>INIT_DATA_MAX_AGE)fail('TELEGRAM_EXPIRED');
 let user;try{user=JSON.parse(params.get('user'));}catch(_){fail('INVALID_TELEGRAM');}
 if(!user||!Number.isSafeInteger(user.id)||user.id<=0||user.is_bot===true)fail('INVALID_TELEGRAM');
 return {id:String(user.id),firstName:typeof user.first_name==='string'?user.first_name.trim().slice(0,80):'',lastName:typeof user.last_name==='string'?user.last_name.trim().slice(0,80):'',username:typeof user.username==='string'?user.username.trim().slice(0,64):''}; // Usernames, unsafe initData and client-supplied UIDs are never identity proof.
}
let keyCache=null,oauthCache=null,jwkCache=null;
export function serviceAccount(env){
 // Support both the canonical binding and the project-specific secret name used by older Worker setups.
 const raw=env.FIREBASE_SERVICE_ACCOUNT||env.FIREBASE_SERVICE_ACCOUNT_REWARD_HUB_BD||'';
 let sa;try{sa=JSON.parse(raw);}catch(_){fail('SETUP_REQUIRED',503);}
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
  const matches=new Map();
  const consider=(uid,node)=>{
   const profile=node&&node.profile&&typeof node.profile==='object'?node.profile:node;
   if(String(profile?.telegramUserId??'')===id)matches.set(uid,node);
  };
  let indexed=true;
  try{
   // Indexed lookups (see .indexOn in database.rules.json): never download the whole users tree.
   const lookups=[],values=[JSON.stringify(id)];
   if(Number.isSafeInteger(Number(id)))values.push(String(Number(id)));
   for(const field of ['profile/telegramUserId','telegramUserId'])for(const value of values)lookups.push(this.query('users',{orderBy:JSON.stringify(field),equalTo:value}));
   for(const result of await Promise.all(lookups))for(const [uid,node] of Object.entries(result&&typeof result==='object'?result:{}))consider(uid,node);
  }catch(_){indexed=false;}
  if(!indexed){
   // Safety net if the index query itself is unavailable: slow full scan (old behaviour).
   const users=await this.get('users')||{};
   for(const [uid,node] of Object.entries(users))consider(uid,node);
  }
  if(matches.size>1)fail('IDENTITY_CONFLICT',409);
  if(matches.size!==1)fail('TELEGRAM_NOT_LINKED',409);
  return [...matches.keys()][0];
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
 // A Telegram account that was auto-created on first Mini App open and never used
 // must not block linking the user's older email account.
 async releaseEmptyAutoAccount(id,uid){
  if(uid===id)return;
  const identity=await this.get('telegramIdentities/'+id);
  if(!identity||identity.uid===uid)return;
  if(identity.autoCreated!==true||identity.uid!==id||String(identity.telegramUserId)!==id)return; // a real link: normal conflict check handles it
  const removed=await this.transaction('users/'+id,current=>current===null||isPristineAutoAccount(current,id)?null:undefined);
  if(!(removed.committed||removed.snapshot===null))fail('AUTO_ACCOUNT_HAS_ACTIVITY',409);
  await this.call('telegramIdentities/'+id,'DELETE');
 }
 async link(uid,id){
  const lockPath='telegramIdentityLocks/'+id;
  const lock=await this.transaction(lockPath,current=>{
   if(current&&current.expiresAt>Date.now()&&current.uid!==uid)return undefined;
   return {uid,expiresAt:Date.now()+30000};
  });
  if(!lock.committed)fail('IDENTITY_CONFLICT',409);
  try{
   await this.releaseEmptyAutoAccount(id,uid);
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
   if(!node?.profile){delete patch['users/'+uid+'/profile/telegramUserId'];delete patch['users/'+uid+'/profile/telegramLinkedAt'];patch['users/'+uid+'/telegramUserId']=id;patch['users/'+uid+'/telegramLinkedAt']=Date.now();}
   await this.call('','PATCH',patch);
  }finally{
   await this.transaction(lockPath,current=>current?.uid===uid?null:undefined).catch(()=>{});
  }
 }
 // Readable index of everyone who opened the Mini App: telegramUsers/{10-digit id} -> name, username.
 async upsertTelegramUser(telegram,uid,now=Date.now()){
  const name=[telegram.firstName,telegram.lastName].filter(Boolean).join(' ').slice(0,160);
  const username=telegram.username||'';
  await this.transaction('telegramUsers/'+telegram.id,current=>{
   if(current&&current.name===name&&current.username===username&&current.uid===uid)return undefined;
   return {telegramId:telegram.id,name,username,uid,firstSeenAt:current?.firstSeenAt||now,updatedAt:now};
  });
 }
 async createIfAbsent(path,value){
  const result=await this.transaction(path,current=>current===null?value:undefined);
  return result.committed;
 }
}
const validId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
// True only for an auto-created Telegram account that has never earned, spent or referred anything.
function isPristineAutoAccount(user,id){
 if(!user||typeof user!=='object'||Array.isArray(user))return false;
 const p=user.profile&&typeof user.profile==='object'?user.profile:{};
 if(p.accountType!=='telegram'||String(user.telegramUserId||'')!==id)return false;
 if(Number(user.balance)!==0||Number(user.referrals||0)!==0||Number(user.referralEarnings||0)!==0||Number(user.tasks||0)!==0)return false;
 const used=['spinClaims','adRewards','adStats','taskRewardLedger','paymentReviewLedger','withdrawalRefunds','referralCreditLedger','botMining','unlockedBots','usdBalance'];
 return !used.some(k=>user[k]!==undefined||p[k]!==undefined);
}
export async function ensureTelegramAccount(store,telegram,now=Date.now()){
 const id=String(telegram?.id||'');
 if(!/^\d{5,20}$/.test(id))fail('INVALID_TELEGRAM',401);
 try{return {uid:await store.linkedUid(id),created:false};}
 catch(error){if(error?.code!=='TELEGRAM_NOT_LINKED')throw error;}
 const lockPath='telegramIdentityLocks/'+id;
 const lock=await store.transaction(lockPath,current=>{
  if(current&&current.expiresAt>now&&current.uid!==id)return undefined;
  return {uid:id,expiresAt:now+30000};
 });
 if(!lock.committed)fail('IDENTITY_CONFLICT',409);
 try{
  const identity=await store.get('telegramIdentities/'+id);
  if(identity)return {uid:await store.linkedUid(id),created:false};
  let created=false;
  const existing=await store.get('users/'+id);
  if(existing){
   const profile=existing.profile&&typeof existing.profile==='object'?existing.profile:existing;
   if(String(profile.telegramUserId||'')!==id)fail('TELEGRAM_ID_CONFLICT',409);
  }else{
   const name=[telegram.firstName,telegram.lastName].filter(Boolean).join(' ').slice(0,160)||'Telegram User';
   const user={balance:0,tasks:0,referrals:0,referralEarnings:0,telegramUserId:id,createdAt:now,
    profile:{telegramUserId:id,name,displayName:name,telegramUsername:telegram.username||'',referrals:0,referralEarnings:0,accountType:'telegram',createdAt:now}};
   created=await store.createIfAbsent('users/'+id,user);
   if(!created){
    const raced=await store.get('users/'+id),profile=raced?.profile||raced;
    if(!profile||String(profile.telegramUserId||'')!==id)fail('TELEGRAM_ID_CONFLICT',409);
   }
  }
  const identityCreated=await store.createIfAbsent('telegramIdentities/'+id,{uid:id,telegramUserId:id,linkedAt:now,autoCreated:created});
  if(!identityCreated){
   const racedIdentity=await store.get('telegramIdentities/'+id);
   if(racedIdentity?.uid!==id||String(racedIdentity.telegramUserId)!==id)fail('IDENTITY_CONFLICT',409);
  }
  return {uid:id,created};
 }finally{
  await store.transaction(lockPath,current=>current?.uid===id?null:undefined).catch(()=>{});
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
 const uid=await store.linkedUid(telegramId),now=Date.now(),lockPath="withdrawalLocks/"+uid;
 // One open withdrawal per user. The short mutex stops two simultaneous requests from both passing the check.
 const mutex=await store.transaction(lockPath,current=>Number(current?.busyUntil||0)>now?undefined:{...(current&&typeof current==="object"?current:{}),busyUntil:now+30000});
 if(!mutex.committed)fail("WITHDRAWAL_ALREADY_PENDING",409);
 let lastRequestId=mutex.snapshot?.requestId||null;
 try{
  if(lastRequestId){
   const open=await store.get("withdrawals/"+lastRequestId);
   const openStatus=open?.status,openAge=now-Number(open?.createdAt||0);
   if(openStatus==="pending"||openStatus==="reviewing_rejected"||(openStatus==="processing"&&openAge<300000))fail("WITHDRAWAL_ALREADY_PENDING",409);
  }
  const created=await store.call("withdrawals","POST",{
   uid,method,accountName,accountNumber,packageId:String(body.packageId),
   debitAmount:pack.debit,payoutAmount:pack.payout,status:"processing",createdAt:Date.now()
  });
  const key=created?.name;
  if(typeof key!=="string"||!key)fail("UPSTREAM_UNAVAILABLE",503);
  lastRequestId=key;
  const balanceRef="users/"+uid+"/balance";
  let tx;
  try{
   tx=await store.transaction(balanceRef,current=>{
    if(typeof current!=="number"||!Number.isFinite(current)||current<pack.debit)return;
    return Number((current-pack.debit).toFixed(2));
   });
  }catch(error){
   // Technical details stay on the server (RTDB record + Worker logs). They are never sent to the user.
   const diagnostic={status:"failed",lastError:"balance_transaction_failed",diagnosticCode:String(error?.code||error?.name||"unknown").slice(0,100),lastErrorHttpStatus:Number.isFinite(error?.httpStatus)?error.httpStatus:null,lastErrorDetail:String(error?.firebaseMessage||error?.message||"").slice(0,500),resolvedAt:Date.now()};
   await store.call("withdrawals/"+key,"PATCH",diagnostic).catch(()=>{});
   console.error("[withdrawal debit failed]",{requestId:key,code:diagnostic.diagnosticCode,http:diagnostic.lastErrorHttpStatus});
   fail("WITHDRAWAL_CHECKING",503);
  }
  if(!tx.committed){
   await store.call("withdrawals/"+key,"PATCH",{status:"rejected",rejectionReason:"insufficient_balance",resolvedAt:Date.now()});
   fail("INSUFFICIENT_BALANCE",409);
  }
  await store.call("withdrawals/"+key,"PATCH",{status:"pending",balanceAfter:tx.snapshot,debitedAt:Date.now()});
  return {ok:true,requestId:key,balance:tx.snapshot,payoutAmount:pack.payout};
 }finally{
  await store.transaction(lockPath,()=>({requestId:lastRequestId,busyUntil:0})).catch(()=>{});
 }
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
 if(!env.MONETAG_POSTBACK_SECRET||!safeEqual(secret,env.MONETAG_POSTBACK_SECRET))fail('POSTBACK_UNAUTHORIZED',401);
 const ymid=p.get('ymid')||'';
 if(!/^[a-f0-9]{32}$/.test(ymid))fail('INVALID_POSTBACK',400);
 if(p.get('zone_id')!==MONETAG_ZONE_ID||!['impression','click'].includes(p.get('event_type'))||!['valued','non_valued'].includes(p.get('reward_event_type'))||p.get('request_var')!==MONETAG_REQUEST_VAR)fail('POSTBACK_INVALID_EVENT',400);
 const session=await store.get('adSessions/'+ymid);
 if(!session||session.zoneId!==MONETAG_ZONE_ID||session.requestVar!==MONETAG_REQUEST_VAR)fail('AD_SESSION_NOT_FOUND',404);
 if(p.get('telegram_id')&&String(p.get('telegram_id'))!==String(session.telegramId))fail('POSTBACK_IDENTITY_MISMATCH',403);
 const eventType=p.get('event_type'),rewardEventType=p.get('reward_event_type'),estimatedPriceRaw=p.get('estimated_price');
 // Monetag documents estimated_price as a decimal USD amount. Fail closed: a missing, malformed, zero or negative price never earns a reward.
 const estimatedPriceValid=typeof estimatedPriceRaw==='string'&&/^\d+(?:\.\d{1,7})?$/.test(estimatedPriceRaw);
 const estimatedPriceUsd=estimatedPriceValid?Number(estimatedPriceRaw):0;
 if(eventType!=='impression'||rewardEventType!=='valued'||!estimatedPriceValid||!Number.isFinite(estimatedPriceUsd)||estimatedPriceUsd<=0){
  const counterPath2='adDailyLimits/'+session.uid+'/'+session.day;
  await store.transaction(counterPath2,current=>{if(!current)return undefined;const pending={...(current.pending||{})};delete pending[ymid];return {...current,pending,updatedAt:now};});
  await store.transaction('adSessions/'+ymid,current=>current?{...current,status:'not_rewarded',estimatedPriceUsd:estimatedPriceValid?estimatedPriceUsd:null,resolvedAt:now}:undefined);
  return {ok:true,credited:false,ignored:true,reason:'NOT_PAID_OR_ZERO_REVENUE',estimatedPriceUsd:estimatedPriceValid?estimatedPriceUsd:null};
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
  return {...current,balance:Number(((Math.round(balance*100)+rewardMinor)/100).toFixed(2)),adRewards:{...rewards,[ymid]:{amountMinor:rewardMinor,currency:'BDT',zoneId:MONETAG_ZONE_ID,estimatedPriceUsd,createdAt:now,day:session.day}},adStats:{...stats,[String(session.day)]:{count:Number(daily.count||0)+1,earnedMinor:Number(daily.earnedMinor||0)+rewardMinor}}};
 });
 const userAfter=credited.snapshot;
 if(!credited.committed&&!userAfter?.adRewards?.[ymid])fail('AD_REWARD_CONFLICT',503);
 const counterPath='adDailyLimits/'+uid+'/'+session.day;
 const counterTx=await store.transaction(counterPath,current=>{
  if(!current)return undefined;
  const pending={...(current.pending||{})};delete pending[ymid];
  const rewardedSessions={...(current.rewardedSessions||{})};
  if(rewardedSessions[ymid])return {...current,pending,updatedAt:now};
  rewardedSessions[ymid]=now;
  return {...current,count:Number(current.count||0)+1,pending,rewardedSessions,updatedAt:now};
 });
 if(!counterTx.committed&&!counterTx.snapshot)fail('AD_COUNTER_FINALIZE_FAILED',503);
 const final=await store.transaction('adSessions/'+ymid,current=>{
  if(!current)fail('AD_SESSION_NOT_FOUND',404);
  if(current.status==='credited')return undefined;
  return {...current,status:'credited',creditedAt:now};
 });
 if(!final.committed&&final.snapshot?.status!=='credited')fail('AD_SESSION_FINALIZE_FAILED',503);
 return {ok:true,credited:true,duplicate:!credited.committed,balance:userAfter.balance,rewardMinor,estimatedPriceUsd};
}
export async function monetagAdStatus(store,uid,ymid=null,now=Date.now()){
 const settings=await store.get('appSettings/adSettings')||{active:false,rewardMinor:100,dailyLimit:50};
 const day=dhakaDay(now),[counter,user]=await store.read(['adDailyLimits/'+uid+'/'+day,'users/'+uid]);
 let session=null;
 if(ymid!==null){if(typeof ymid!=='string'||!/^[a-f0-9]{32}$/.test(ymid))fail('INVALID_AD_SESSION',400);session=await store.get('adSessions/'+ymid);if(session&&session.uid!==uid)fail('AD_SESSION_FORBIDDEN',403);}
 const earnedMinor=Number(user?.adStats?.[String(day)]?.earnedMinor)||0;return {ok:true,active:settings.active===true,rewardMinor:Number(settings.rewardMinor)||100,dailyLimit:Number(settings.dailyLimit)||50,used:Number(user?.adStats?.[String(day)]?.count)||0,earnedMinor,balance:typeof user?.balance==='number'?user.balance:null,sessionStatus:session?.status||null};
}

export const JOIN_REFERRAL_BONUS=10;
export async function applyJoinReferral(store,newUid,newTelegramId,referrerTelegramId,now=Date.now()){
 if(!validId(newUid)||!/^\d{5,20}$/.test(String(newTelegramId||'')))fail('IDENTITY_CONFLICT',409);
 const attributionPath='users/'+newUid+'/referralJoin';
 let attribution=await store.get(attributionPath);
 if(!attribution){
  const refTelegramId=typeof referrerTelegramId==='string'?referrerTelegramId.trim():'';
  if(!/^\d{5,20}$/.test(refTelegramId)||refTelegramId===String(newTelegramId))return {applied:false,reason:refTelegramId===String(newTelegramId)?'SELF_REFERRAL':'NO_REFERRER'};
  let referrerUid;
  try{referrerUid=await store.linkedUid(refTelegramId);}catch(_){return {applied:false,reason:'REFERRER_NOT_FOUND'};}
  if(!validId(referrerUid)||referrerUid===newUid)return {applied:false,reason:'SELF_REFERRAL'};
  const claim=await store.transaction(attributionPath,current=>current!==null?undefined:{referrerUid,referrerTelegramId:refTelegramId,amount:JOIN_REFERRAL_BONUS,status:'pending',createdAt:now});
  attribution=claim.snapshot;
 }
 if(!attribution||typeof attribution!=='object'||Array.isArray(attribution))return {applied:false,reason:'REFERRAL_ALREADY_SET'};
 if(attribution.status==='credited')return {applied:false,duplicate:true,credited:true};
 if(attribution.status!=='pending'||!validId(attribution.referrerUid)||attribution.referrerUid===newUid)return {applied:false,reason:'REFERRAL_NOT_ELIGIBLE'};
 const referrerUid=attribution.referrerUid,ledgerKey='join_'+newUid;
 const credit=await store.transaction('users/'+referrerUid,user=>{
  if(!user||typeof user!=='object'||Array.isArray(user))fail('REFERRER_NOT_FOUND',409);
  const ledger=user.referralCreditLedger&&typeof user.referralCreditLedger==='object'&&!Array.isArray(user.referralCreditLedger)?user.referralCreditLedger:{};
  if(ledger[ledgerKey])return undefined;
  const balance=Number(user.balance);
  if(!Number.isFinite(balance)||balance<0)fail('REFERRER_BALANCE_INVALID',409);
  const hasProfile=user.profile&&typeof user.profile==='object'&&!Array.isArray(user.profile);
  const profile=hasProfile?user.profile:user;
  const oldEarnings=Number(profile.referralEarnings??profile.referralEarning??user.referralEarnings??user.referralEarning??0);
  const oldCount=Number(profile.referrals??user.referrals??0);
  if(!Number.isFinite(oldEarnings)||oldEarnings<0||!Number.isInteger(oldCount)||oldCount<0)fail('REFERRER_STATS_INVALID',409);
  const nextEarnings=Number((oldEarnings+JOIN_REFERRAL_BONUS).toFixed(2)),nextCount=oldCount+1,nextBalance=Number((balance+JOIN_REFERRAL_BONUS).toFixed(2));
  const next={...user,balance:nextBalance,referrals:nextCount,referralEarnings:nextEarnings,
   referralCreditLedger:{...ledger,[ledgerKey]:{type:'join',amount:JOIN_REFERRAL_BONUS,referredUid:newUid,referredTelegramId:String(newTelegramId),creditedAt:now}}};
  const nextProfile={...profile,referrals:nextCount,referralEarnings:nextEarnings,lastReferralRewardAt:now};
  if(hasProfile)next.profile=nextProfile;else Object.assign(next,nextProfile,{balance:nextBalance});
  return next;
 });
 if(!credit.committed&&!credit.snapshot?.referralCreditLedger?.[ledgerKey])fail('REFERRAL_CREDIT_FAILED',503);
 const final=await store.transaction(attributionPath,current=>{
  if(!current||current.status==='credited')return undefined;
  if(current.referrerUid!==referrerUid||current.status!=='pending')fail('REFERRAL_FINALIZE_CONFLICT',409);
  return {...current,status:'credited',amount:JOIN_REFERRAL_BONUS,creditedAt:now};
 });
 if(final.snapshot?.status!=='credited')fail('REFERRAL_FINALIZE_FAILED',503);
 return {applied:credit.committed,duplicate:!credit.committed,credited:true,amount:JOIN_REFERRAL_BONUS};
}
export async function readReferralStatus(store,uid){
 const user=await store.get('users/'+uid);
 if(!user||typeof user!=='object'||Array.isArray(user))fail('PROFILE_MISSING',409);
 const profile=user.profile&&typeof user.profile==='object'&&!Array.isArray(user.profile)?user.profile:user;
 const referrals=Number(profile.referrals??user.referrals??0);
 const referralEarnings=Number(profile.referralEarnings??profile.referralEarning??user.referralEarnings??user.referralEarning??0);
 if(!Number.isSafeInteger(referrals)||referrals<0||!Number.isFinite(referralEarnings)||referralEarnings<0)fail('REFERRAL_STATS_INVALID',503);
 const created=Number(user.createdAt)||Date.parse(profile.createdAt||'')||Number(profile.createdAt)||null;
 return {referrals,referralEarnings,bonusPerReferral:JOIN_REFERRAL_BONUS,memberSince:Number.isFinite(created)?created:null,customName:typeof profile.customName==='string'?profile.customName.slice(0,40):''};
}
const finiteNum=value=>Number.isFinite(Number(value))?Number(value):0;
function plainObject(value){return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}
// Taka earned on one Dhaka calendar day from ads, daily spin, approved tasks and referral bonuses.
export function earningsForDay(user,day){
 let taka=0;
 taka+=finiteNum(plainObject(plainObject(user.adStats)[String(day)]).earnedMinor)/100;
 taka+=finiteNum(plainObject(plainObject(user.spinClaims)[String(day)]).amount);
 for(const entry of Object.values(plainObject(user.taskRewardLedger)))if(dhakaDay(finiteNum(plainObject(entry).creditedAt))===day)taka+=finiteNum(plainObject(entry).amount);
 for(const entry of Object.values(plainObject(user.referralCreditLedger)))if(dhakaDay(finiteNum(plainObject(entry).creditedAt))===day)taka+=finiteNum(plainObject(entry).amount);
 return Number(taka.toFixed(2));
}
const maskAccount=value=>{const n=String(value||'');return n.length>=7?n.slice(0,3)+'****'+n.slice(-3):'';};
export async function listWithdrawalHistory(store,uid){
 let node;
 try{node=await store.query('withdrawals',{orderBy:'"uid"',equalTo:JSON.stringify(uid),limitToLast:'50'});}
 catch(_){node=await store.query('withdrawals',{orderBy:'"$key"',limitToLast:'500'});}
 return Object.entries(plainObject(node)).filter(([,d])=>d&&typeof d==='object'&&d.uid===uid)
  .map(([id,d])=>({id,status:['reviewing_rejected','processing'].includes(d.status)?'pending':String(d.status||'pending'),method:d.method==='nagad'?'nagad':'bkash',account:maskAccount(d.accountNumber),debitAmount:finiteNum(d.debitAmount),payoutAmount:finiteNum(d.payoutAmount),createdAt:finiteNum(d.createdAt),reference:d.status==='paid'&&typeof d.payoutReference==='string'?d.payoutReference.slice(0,100):'',reason:d.status==='rejected'&&typeof d.rejectionReason==='string'?d.rejectionReason.slice(0,200):''}))
  .sort((a,b)=>b.createdAt-a.createdAt).slice(0,20);
}
// User-scoped RTDB deposit records and combined earning ledger for wallet history.
export async function listDepositHistory(store,uid){
 let node;
 try{node=await store.query('walletDeposits',{orderBy:'"uid"',equalTo:JSON.stringify(uid),limitToLast:'50'});}
 catch(_){node=await store.query('walletDeposits',{orderBy:'"$key"',limitToLast:'500'});}
 return Object.entries(plainObject(node)).filter(([,d])=>d&&typeof d==='object'&&d.uid===uid)
  .map(([id,d])=>({id,status:['reviewing','processing'].includes(d.status)?'pending':String(d.status||'pending'),method:'bKash',account:maskAccount(d.senderNumber),amount:finiteNum(d.amount),createdAt:finiteNum(d.createdAt),reference:typeof d.trxId==='string'?d.trxId.slice(0,100):'',reason:d.status==='rejected'&&typeof d.rejectionReason==='string'?d.rejectionReason.slice(0,200):''}))
  .sort((a,b)=>b.createdAt-a.createdAt).slice(0,20);
}
export async function listBalanceAdjustmentHistory(store,uid){
 let node;
 try{node=await store.query('balanceAudit',{orderBy:'"uid"',equalTo:JSON.stringify(uid),limitToLast:'50'});}
 catch(_){node=await store.query('balanceAudit',{orderBy:'"$key"',limitToLast:'500'});}
 return Object.entries(plainObject(node)).filter(([,d])=>d&&typeof d==='object'&&d.uid===uid&&d.status==='applied')
  .map(([id,d])=>({id,amount:finiteNum(d.amount),createdAt:finiteNum(d.appliedAt||d.createdAt),reason:typeof d.reason==='string'?d.reason.slice(0,100):''}))
  .filter(d=>d.amount!==0).sort((a,b)=>b.createdAt-a.createdAt).slice(0,50);
}
export function buildCollectionHistory(user,deposits,withdrawals,adjustments=[]){
 const rows=[],seen=new Set();
 const add=(id,type,amount,createdAt,status='paid',details='')=>{
  const key=type+':'+String(id);if(seen.has(key)||!Number.isFinite(Number(amount))||Number(amount)===0)return;
  seen.add(key);rows.push({id:String(id),type,amount:Number(Number(amount).toFixed(2)),createdAt:finiteNum(createdAt),status,details:String(details||'').slice(0,100)});
 };
 for(const d of deposits)add(d.id,'deposit',d.amount,d.createdAt,d.status,d.reference);
 for(const w of withdrawals)add(w.id,'withdrawal',w.payoutAmount||w.debitAmount,w.createdAt,w.status,w.reference||w.reason);
 for(const x of adjustments)add(x.id,'adjustment',x.amount,x.createdAt,'paid',x.reason);
 const depositIds=new Set(deposits.map(d=>String(d.id)));
 for(const [id,e] of Object.entries(plainObject(user.paymentReviewLedger)))if(plainObject(e).kind==='deposits'&&!depositIds.has(String(id)))add(id,'deposit',e.amount,e.creditedAt,'paid');
 for(const [id,e] of Object.entries(plainObject(user.adRewards)))add(id,'ad',finiteNum(e.amountMinor)/100,e.createdAt,'paid');
 for(const [day,e] of Object.entries(plainObject(user.spinClaims)))add('spin-'+day,'spin',e.amount,e.claimedAt||((Number(day)*86400000)-21600000),'paid');
 for(const [id,e] of Object.entries(plainObject(user.taskRewardLedger)))add(id,'task',e.amount,e.creditedAt,'paid');
 for(const [id,e] of Object.entries(plainObject(user.referralCreditLedger)))add(id,'referral',e.amount,e.creditedAt,'paid');
 for(const [id,e] of Object.entries(plainObject(user.withdrawalRefunds)))add(id,'refund',e.amount,e.refundedAt,'paid');
 return rows.sort((a,b)=>b.createdAt-a.createdAt).slice(0,100);
}
export async function walletOverview(store,uid,now=Date.now()){
 const user=await store.get('users/'+uid);
 if(!user||typeof user!=='object'||Array.isArray(user))fail('PROFILE_MISSING',409);
 const balance=Number(user.balance);
 if(!Number.isFinite(balance)||balance<0)fail('BALANCE_NOT_FOUND',404);
 const referral=await readReferralStatus(store,uid),day=dhakaDay(now);
 let withdrawals=[],deposits=[],adjustments=[];
 try{withdrawals=await listWithdrawalHistory(store,uid);}catch(_){}
 try{deposits=await listDepositHistory(store,uid);}catch(_){}
 try{adjustments=await listBalanceAdjustmentHistory(store,uid);}catch(_){}
 const collectionHistory=buildCollectionHistory(user,deposits,withdrawals,adjustments);
 return {ok:true,balance,...referral,today:earningsForDay(user,day),yesterday:earningsForDay(user,day-1),deposits,withdrawals,collectionHistory,config:await readPublicConfig(store)};
}
export async function setCustomName(store,uid,raw){
 const name=typeof raw==='string'?raw.replace(/\s+/g,' ').trim():'';
 if(name.length<2||name.length>40||/[<>]/.test(name))fail('INVALID_NAME',400);
 const tx=await store.transaction('users/'+uid,user=>{
  if(!user||typeof user!=='object'||Array.isArray(user))fail('PROFILE_MISSING',409);
  if(user.profile&&typeof user.profile==='object'&&!Array.isArray(user.profile))return {...user,profile:{...user.profile,customName:name,displayName:name,updatedAt:Date.now()}};
  return {...user,customName:name,displayName:name,updatedAt:Date.now()};
 });
 if(!tx.snapshot)fail('PROFILE_MISSING',409);
 return {ok:true,name};
}
// Public, admin-editable settings in Firebase at appSettings/publicConfig (links and a notice for the bell).
export async function readPublicConfig(store){
 let raw=null;
 try{raw=await store.get('appSettings/publicConfig');}catch(_){return {};}
 const c=plainObject(raw),out={};
 const text=(v,max)=>typeof v==='string'&&v.trim()?v.trim().slice(0,max):'';
 const link=v=>{try{const u=new URL(String(v||''));return u.protocol==='https:'&&!u.username&&!u.password&&u.href.length<=500?u.href:'';}catch(_){return '';}};
 if(c.active!==false&&text(c.notice,300)){out.notice=text(c.notice,300);out.noticeTitle=text(c.noticeTitle,60);}
 for(const key of ['facebookUrl','telegramUrl','whatsappUrl']){const href=link(c[key]);if(href)out[key]=href;}
 return out;
}

export async function handleTelegramStartWebhook(request,env,dependencies={}){
 const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
 const expected=typeof env.BOT_WEBHOOK_SECRET==='string'?env.BOT_WEBHOOK_SECRET:'';
 const supplied=request.headers.get('X-Telegram-Bot-Api-Secret-Token')||'';
 if(!expected||!safeEqual(supplied,expected))return json({ok:false,code:'WEBHOOK_UNAUTHORIZED'},401);
 if(!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||''))return json({ok:false,code:'SETUP_REQUIRED'},503);
 try{
  const update=await request.json();
  const message=update?.message,chatId=message?.chat?.id,telegramId=String(message?.from?.id||'');
  const command=typeof message?.text==='string'?message.text.trim():'';
  if(message?.chat?.type!=='private'||!chatId||!/^\d{5,20}$/.test(telegramId)||!/^\/start(?:\s|$)/.test(command))return json({ok:true,ignored:true});
  // Payload: /start 5344235725 or the older /start ref-5344235725 (numeric Telegram ID of the referrer).
  const payload=command.split(/\s+/,2)[1]||'';
  const match=/^(?:ref-)?([0-9]{5,20})$/.exec(payload);
  const fetcher=dependencies.fetcher||fetch,sa=serviceAccount(env);
  const access=dependencies.accessToken||(()=>oauth(sa,fetcher));
  const store=dependencies.store||new IdentityStore(PROJECT,access,fetcher);
  let referralSaved=false,referralStatus='none';
  if(match&&match[1]!==telegramId){
   const referrerTelegramId=match[1];
   try{
    await store.linkedUid(referrerTelegramId);
    let alreadyRegistered=false;
    try{await store.linkedUid(telegramId);alreadyRegistered=true;}
    catch(identityError){if(identityError?.code!=='TELEGRAM_NOT_LINKED')throw identityError;}
    if(alreadyRegistered)throw Object.assign(new Error('ALREADY_REGISTERED'),{code:'ALREADY_REGISTERED'});
    referralSaved=await store.createIfAbsent('pendingTelegramReferrals/'+telegramId,{telegramId,referrerTelegramId,source:'telegram_start',createdAt:Date.now(),updateId:Number.isSafeInteger(update.update_id)?update.update_id:null});
    if(!referralSaved){const prior=await store.get('pendingTelegramReferrals/'+telegramId);referralSaved=prior?.referrerTelegramId===referrerTelegramId;}
    referralStatus=referralSaved?'saved':'already_set';
   }catch(error){
    referralStatus=error?.code==='ALREADY_REGISTERED'?'already_registered':'invalid';
    console.warn('[Referral start not attributed]',{telegramId,code:error?.code||'REFERRER_NOT_FOUND'});
   }
  }else if(match&&match[1]===telegramId){referralStatus='self_referral';}
  const escapeHtml=value=>String(value||'').replace(/[&<>"]/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
  const firstName=String(message?.from?.first_name||'বন্ধু').trim(),lastName=String(message?.from?.last_name||'').trim();
  const displayName=escapeHtml([firstName,lastName].filter(Boolean).join(' ').slice(0,80));
  const ownReferralLink='https://t.me/Taskrewardhub_bot?start=ref-'+encodeURIComponent(telegramId);
  const appUrl=typeof env.TELEGRAM_WEBAPP_URL==='string'?env.TELEGRAM_WEBAPP_URL.trim():'';
  let appButton;
  try{const parsed=new URL(appUrl);if(parsed.protocol==='https:'&&!parsed.username&&!parsed.password)appButton={text:'ইনকাম শুরু করুন',web_app:{url:parsed.href}};}catch(_){}
  const textMessage=[
   '<b>স্বাগতম '+displayName+' 🌟</b>','',
   referralStatus==='already_registered'?'🎉 আপনি আগে থেকেই আমাদের অ্যাকাউন্টে যুক্ত আছেন।'
    :referralStatus==='saved'||referralStatus==='already_set'?'🎉 আপনার রেফারেল কোড গ্রহণ করা হয়েছে। অ্যাপে প্রবেশ করে অ্যাকাউন্ট তৈরি সম্পন্ন করুন।'
    :'🎉 আপনাকে স্বাগতম! নিচের বাটনে অ্যাপে প্রবেশ করে আপনার অ্যাকাউন্ট তৈরি সম্পন্ন করুন।',
   '(আপনার অ্যাকাউন্ট অ্যাপে প্রবেশ ও রেজিস্ট্রেশন সম্পন্ন হলে তৈরি হবে)','',
   '🚀 নিচের ‘ইনকাম শুরু করুন’ বাটনে ক্লিক করে বিজ্ঞাপন দেখা শুরু করুন।','',
   'Your Referral Link:','👉 <a href="'+ownReferralLink+'">'+ownReferralLink+'</a>','',
   '📢 আমাদের অফিসিয়াল পেমেন্ট চ্যানেলে যুক্ত থাকুন।','',
   '🔥 এখনই শুরু করুন আর আপনার ভালো সময় উপভোগ করুন।'
  ].join('\n');
  const inlineKeyboard=[];
  if(appButton)inlineKeyboard.push([appButton]);
  inlineKeyboard.push([{text:'Join Our Payment Channel',url:'https://t.me/SkillVerse_BD'}]);
  const apiResponse=await fetcher('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chatId,text:textMessage,parse_mode:'HTML',disable_web_page_preview:true,reply_markup:{inline_keyboard:inlineKeyboard}}),signal:AbortSignal.timeout(15000)});
  if(!apiResponse.ok)throw new Error('TELEGRAM_SEND_FAILED');
  const apiData=await apiResponse.json();
  if(apiData?.ok!==true)throw new Error('TELEGRAM_SEND_FAILED');
  return json({ok:true,referralSaved,referralStatus,appButton:!!appButton,paymentChannelButton:true});
 }catch(error){
  console.error('[Telegram start webhook failed]',{code:error?.code||error?.message||'WEBHOOK_FAILED'});
  return json({ok:false,code:'WEBHOOK_FAILED'},503);
 }
}
export function createHandler(dependencies={}){return async(request,env)=>{
 const origin=request.headers.get('Origin'),url=new URL(request.url),headers={'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',Vary:'Origin'};
 const allowedOrigins=[ORIGIN,'https://task-reward-hub-admin.pages.dev'];
 if(allowedOrigins.includes(origin)){headers['Access-Control-Allow-Origin']=origin;headers['Access-Control-Allow-Headers']='Content-Type, Authorization';headers['Access-Control-Allow-Methods']='POST, GET, OPTIONS';}
 const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
 if(request.method==='GET'&&url.pathname==='/health'){let configured=true;try{serviceAccount(env);if(!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||''))configured=false;}catch(_){configured=false;}return reply({ok:true,service:'telegram-auth',configured,version:15,rateLimiting:true,storage:'rtdb',automaticBalanceRestore:true,automaticTelegramRegistration:true,dailyServerSpin:true,adminWithdrawals:true,monetagRewards:true,referralJoinRewards:true,telegramStartWebhook:true,telegramWebhookConfigured:!!env.BOT_WEBHOOK_SECRET,telegramWebAppConfigured:!!env.TELEGRAM_WEBAPP_URL,taskEndpoints:true,walletOverview:true,profileName:true,publicConfig:true});}
 if(request.method==='POST'&&url.pathname==='/telegram/webhook')return handleTelegramStartWebhook(request,env,dependencies);
 if(request.method==='GET'&&url.pathname==='/monetag/postback'){
  const p=url.searchParams;
  const suppliedSecret=p.get('secret')||'',configuredSecret=env.MONETAG_POSTBACK_SECRET||'';const diagnostic={ymid:p.get('ymid')||'',zoneId:p.get('zone_id')||'',eventType:p.get('event_type')||'',rewardEventType:p.get('reward_event_type')||'',requestVar:p.get('request_var')||'',hasSecret:!!suppliedSecret,secretMatches:!!configuredSecret&&suppliedSecret===configuredSecret,hasTelegramId:!!p.get('telegram_id')};
  console.log('[Monetag postback received]',diagnostic);
  try{serviceAccount(env);const fetcher=dependencies.fetcher||fetch,access=dependencies.accessToken||(()=>oauth(serviceAccount(env),fetcher));const store=dependencies.store||new IdentityStore(PROJECT,access,fetcher);const result=await monetagPostback(url,env,store);console.log('[Monetag postback accepted]',{ymid:diagnostic.ymid,credited:result.credited===true,ignored:result.ignored===true,duplicate:result.duplicate===true});return reply(result,200);}catch(e){console.error('[Monetag postback rejected]',{...diagnostic,code:e?.code||'POSTBACK_FAILED',status:Number.isInteger(e?.status)?e.status:503});return reply({ok:false,code:e?.code||'POSTBACK_FAILED'},Number.isInteger(e?.status)?e.status:503);}
 }
 if(!allowedOrigins.includes(origin))return reply({ok:false,code:'ORIGIN_DENIED'},403);
 if(request.method==='OPTIONS')return new Response(null,{status:204,headers});
 if(request.method!=='POST'||!['/login','/balance','/withdraw','/admin/balance-adjust','/admin/withdrawals','/admin/data','/link','/password-login','/spin/status','/spin/claim','/ads/session','/ads/status','/referral/status','/wallet/overview','/profile/name','/tasks/list','/tasks/submit','/public/config'].includes(url.pathname))return reply({ok:false,code:'NOT_FOUND'},404);
 if(!dependencies.skipRateLimit&&ipLimited(request.headers.get('CF-Connecting-IP')||''))return new Response(JSON.stringify({ok:false,code:'RATE_LIMITED'}),{status:429,headers:{...headers,'Retry-After':'60'}});
 try{
  const sa=serviceAccount(env);if(url.pathname!=='/public/config'&&!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN||''))fail('SETUP_REQUIRED',503);
  const body=await bodyJson(request);if(!body||typeof body!=='object'||Array.isArray(body))fail('INVALID_REQUEST',400);
  const fetcher=dependencies.fetcher||fetch,access=dependencies.accessToken||(()=>oauth(sa,fetcher));
  const store=dependencies.store||new IdentityStore(PROJECT,access,fetcher);
  // Verifies Telegram initData, then applies the per-user limit for this endpoint (if it has one).
  const userRule=USER_RATE_RULES[url.pathname];
  const verify=async raw=>{
   const telegram=await (dependencies.verifyTelegram||verifyTelegram)(raw,env.TELEGRAM_BOT_TOKEN);
   if(userRule&&!dependencies.skipRateLimit)await enforceRateLimit(store,'u'+url.pathname,telegram.id,userRule[0],userRule[1]);
   return telegram;
  };

  // Public, non-sensitive notice/config is served independently of a user's wallet/profile state.
  if(url.pathname==='/public/config')return reply({ok:true,config:await readPublicConfig(store)});

  if(url.pathname==='/wallet/overview'||url.pathname==='/profile/name'){
   const telegram=await verify(body.initData);
   const uid=await store.linkedUid(telegram.id);
   if(url.pathname==='/profile/name')return reply(await setCustomName(store,uid,body.name));
   return reply(await walletOverview(store,uid));
  }
  if(url.pathname==='/referral/status'){
   const telegram=await verify(body.initData);
   const uid=await store.linkedUid(telegram.id);
   return reply({ok:true,...(await (dependencies.readReferralStatus||readReferralStatus)(store,uid))});
  }
  if(url.pathname==='/tasks/list'||url.pathname==='/tasks/submit'){
   const telegram=await verify(body.initData);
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
   const telegram=await verify(body.initData);
   if(url.pathname==='/withdraw')return reply(await submitWithdrawal(body,telegram.id,store));
   return reply(await adminAdjustBalance(body,telegram.id,env,store));
  }
  if(url.pathname==='/balance'){
   const telegram=await verify(body.initData);
   const uid=await store.linkedUid(telegram.id);
   const balance=await (dependencies.readBalance||readBalance)(uid,await access(),fetcher);
   return reply({ok:true,balance,config:await readPublicConfig(store)});
  }
  if(url.pathname==='/ads/session'||url.pathname==='/ads/status'){
   const telegram=await verify(body.initData);
   const uid=await store.linkedUid(telegram.id);
   if(url.pathname==='/ads/session')return reply(await (dependencies.createMonetagAdSession||createMonetagAdSession)(store,uid,telegram.id));
   return reply(await (dependencies.monetagAdStatus||monetagAdStatus)(store,uid,typeof body.ymid==='string'?body.ymid:null));
  }
  if(url.pathname==='/spin/status'||url.pathname==='/spin/claim'){
   const telegram=await verify(body.initData);
   const uid=await store.linkedUid(telegram.id);
   const result=url.pathname==='/spin/status'
    ? await (dependencies.dailySpinStatus||dailySpinStatus)(store,uid)
    : await (dependencies.claimDailySpin||claimDailySpin)(store,uid);
   return reply({ok:true,...result});
  }
  if(url.pathname==='/password-login'){
   if(!dependencies.skipRateLimit){
    const who=typeof body.username==='string'?body.username.toLowerCase().slice(0,40):'';
    const ip=request.headers.get('CF-Connecting-IP')||'unknown';
    await enforceRateLimit(store,'pwip',ip+'|'+who,8,600000);
    await enforceRateLimit(store,'pwuser',who||'none',20,3600000);
   }
   return reply(await passwordLogin(body,store,access,sa,fetcher,dependencies));
  }
  const telegram=await verify(body.initData);
  if(url.pathname==='/link'){
   const bearer=request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
   const claims=await (dependencies.verifyFirebase||verifyFirebase)(bearer,fetcher);
   const account=await (dependencies.checkAccount||checkAccount)(claims.sub,await access(),fetcher),now=Math.floor(Date.now()/1000);
   if(claims.auth_time<Number(account.validSince||0))fail('INVALID_TOKEN');
   if(now-claims.auth_time>600)fail('RECENT_LOGIN_REQUIRED',401);
   await store.link(claims.sub,telegram.id);return reply({ok:true,linked:true});
  }
  const account=await (dependencies.ensureTelegramAccount||ensureTelegramAccount)(store,telegram);
  const uid=account.uid;
  await store.upsertTelegramUser(telegram,uid).catch(e=>console.error('[telegramUsers index failed]',{code:e?.code||'UNKNOWN'}));
  let referralReward=null,pendingReferral=false;
  const pendingStartReferral=await store.get('pendingTelegramReferrals/'+telegram.id);
  if(!account.created){const existingReferral=await store.get('users/'+uid+'/referralJoin');pendingReferral=existingReferral?.status==='pending';}
  if(account.created||pendingReferral||pendingStartReferral){
   try{
    const referrerTelegramId=typeof body.referrerTelegramId==='string'?body.referrerTelegramId:String(pendingStartReferral?.referrerTelegramId||'');
    referralReward=await (dependencies.applyJoinReferral||applyJoinReferral)(store,uid,telegram.id,referrerTelegramId);
    if(referralReward?.credited===true&&pendingStartReferral){
     await store.transaction('pendingTelegramReferrals/'+telegram.id,current=>current?.referrerTelegramId===pendingStartReferral.referrerTelegramId?null:undefined);
    }
   }catch(referralError){console.error('[Referral join reward pending]',{code:referralError?.code||'REFERRAL_FAILED',telegramId:telegram.id});}
  }
  const balance=await (dependencies.readBalance||readBalance)(uid,await access(),fetcher);
  const referral=await (dependencies.readReferralStatus||readReferralStatus)(store,uid);
  const config=await readPublicConfig(store);
  return reply({ok:true,balance,...referral,referralReward,config});
 }catch(e){
  const status=Number.isInteger(e?.status)?e.status:(e instanceof AuthError?e.status:503);
  const code=e instanceof AuthError||typeof e?.code==='string'?e.code:'SERVER_UNAVAILABLE';
  // Only a short error code goes back to the client. Details are logged for Cloudflare observability.
  if(status>=500)console.error('[request failed]',{path:url.pathname,code,status,upstream:e?.upstream||null,http:e?.httpStatus||null});
  if(Number.isFinite(e?.retryAfter))headers['Retry-After']=String(e.retryAfter);
  return reply({ok:false,code},status);
 }
};}
export default {fetch:createHandler()};
