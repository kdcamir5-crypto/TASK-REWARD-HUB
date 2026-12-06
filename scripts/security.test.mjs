import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {verifyTelegram,safeEqual,ipLimited,enforceRateLimit,IdentityStore,createHandler,INIT_DATA_MAX_AGE} from '../workers/telegram-auth.mjs';

const BOT='123456:TEST_TOKEN_abc';
function signedInitData({authDate,userId=777001,token=BOT,tamper=false}){
 const params=new URLSearchParams({auth_date:String(authDate),query_id:'AAH',user:JSON.stringify({id:userId,first_name:'Test'})});
 const check=[...params].sort(([a],[b])=>a<b?-1:1).map(([k,v])=>k+'='+v).join('\n');
 const secret=crypto.createHmac('sha256','WebAppData').update(token).digest();
 let hash=crypto.createHmac('sha256',secret).update(check).digest('hex');
 if(tamper)hash=hash.replace(/^./,c=>c==='a'?'b':'a');
 params.set('hash',hash);return params.toString();
}
const now=Math.floor(Date.now()/1000);

test('valid Telegram initData is accepted',async()=>{
 const user=await verifyTelegram(signedInitData({authDate:now-30}),BOT,now);
 assert.equal(user.id,'777001');
});
test('initData is accepted for the configured window and rejected after it',async()=>{
 assert.equal(INIT_DATA_MAX_AGE,3600);
 await verifyTelegram(signedInitData({authDate:now-3000}),BOT,now);
 await assert.rejects(()=>verifyTelegram(signedInitData({authDate:now-3700}),BOT,now),{code:'TELEGRAM_EXPIRED'});
});
test('tampered, wrong-token and future-dated initData are rejected',async()=>{
 await assert.rejects(()=>verifyTelegram(signedInitData({authDate:now,tamper:true}),BOT,now),{code:'INVALID_TELEGRAM'});
 await assert.rejects(()=>verifyTelegram(signedInitData({authDate:now,token:'999:OTHER'}),BOT,now),{code:'INVALID_TELEGRAM'});
 await assert.rejects(()=>verifyTelegram(signedInitData({authDate:now+500}),BOT,now),{code:'TELEGRAM_EXPIRED'});
 await assert.rejects(()=>verifyTelegram('',BOT,now),{code:'INVALID_TELEGRAM'});
});
test('safeEqual compares secrets correctly',()=>{
 assert.equal(safeEqual('abc','abc'),true);
 assert.equal(safeEqual('abc','abd'),false);
 assert.equal(safeEqual('abc','abcd'),false);
 assert.equal(safeEqual('',undefined),true);
});
test('IP limiter allows the budget, then blocks, then resets after the window',()=>{
 const ip='203.0.113.'+Math.floor(Math.random()*200),t=1000000;
 for(let i=0;i<5;i++)assert.equal(ipLimited(ip,5,60000,t),false);
 assert.equal(ipLimited(ip,5,60000,t),true);
 assert.equal(ipLimited(ip,5,60000,t+60001),false);
 assert.equal(ipLimited('',1,60000,t),false);
});
test('durable rate limiter counts per key and resets after its window',async()=>{
 const data={};
 const store={async transaction(path,mutate){const cur=data[path]??null;const next=mutate(cur);if(next===undefined)return {committed:false,snapshot:cur};data[path]=next;return {committed:true,snapshot:next};}};
 const t=5000000;
 for(let i=0;i<3;i++)await enforceRateLimit(store,'u/x','user-1',3,1000,t);
 await assert.rejects(()=>enforceRateLimit(store,'u/x','user-1',3,1000,t),{code:'RATE_LIMITED',status:429});
 await enforceRateLimit(store,'u/x','user-2',3,1000,t);          // other users unaffected
 await enforceRateLimit(store,'u/x','user-1',3,1000,t+1001);     // window passed
 assert.ok(Object.keys(data).every(k=>/^rateLimits\/[A-Za-z0-9-]+_[a-f0-9]{24}$/.test(k)));
});

function fakeDb(users,{failQueries=false}={}){
 const calls={scan:0,query:0};
 const fetcher=async url=>{
  const u=new URL(url);const order=u.searchParams.get('orderBy');
  const ok=body=>({ok:true,status:200,json:async()=>body});
  if(order){
   calls.query++;if(failQueries)return {ok:false,status:400,json:async()=>({error:'Index not defined'})};
   const field=JSON.parse(order).split('/'),eq=u.searchParams.get('equalTo'),out={};
   for(const [uid,node] of Object.entries(users)){const v=field.reduce((n,k)=>n==null?undefined:n[k],node);if(v!==undefined&&JSON.stringify(v)===eq)out[uid]=node;}
   return ok(out);
  }
  calls.scan++;return ok(users);
 };
 return {store:new IdentityStore('p',async()=>'token',fetcher),calls};
}
const users={
 u1:{balance:5,profile:{telegramUserId:'111'}},
 u2:{balance:6,telegramUserId:222},
 u3:{balance:7,profile:{telegramUserId:'444'}},
 u4:{balance:8,profile:{telegramUserId:'444'}}
};
test('Telegram user lookup uses indexed queries and never downloads the whole users tree',async()=>{
 const {store,calls}=fakeDb(users);
 assert.equal(await store.findUidByTelegramId('111'),'u1');
 assert.equal(await store.findUidByTelegramId('222'),'u2');                 // legacy numeric id
 await assert.rejects(()=>store.findUidByTelegramId('333'),{code:'TELEGRAM_NOT_LINKED'});
 await assert.rejects(()=>store.findUidByTelegramId('444'),{code:'IDENTITY_CONFLICT'});
 assert.equal(calls.scan,0);assert.ok(calls.query>0);
});
test('Telegram user lookup still works (slowly) if the index query is unavailable',async()=>{
 const {store,calls}=fakeDb(users,{failQueries:true});
 assert.equal(await store.findUidByTelegramId('111'),'u1');
 assert.equal(calls.scan,1);
});

const env={FIREBASE_SERVICE_ACCOUNT:JSON.stringify({project_id:'reward-hub-bd',client_email:'x@reward-hub-bd.iam.gserviceaccount.com',private_key:'-----BEGIN PRIVATE KEY-----t-----END PRIVATE KEY-----'}),TELEGRAM_BOT_TOKEN:BOT};
test('health endpoint answers without credentials and reports rate limiting',async()=>{
 const handler=createHandler({});
 const res=await handler(new Request('https://w.test/health'),env);
 const data=await res.json();
 assert.equal(res.status,200);assert.equal(data.rateLimiting,true);
});
test('unknown origins and unknown routes are refused',async()=>{
 const handler=createHandler({store:{}});
 const post=(origin,path)=>handler(new Request('https://w.test'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'}),env);
 assert.equal((await post('https://evil.example','/withdraw')).status,403);
 assert.equal((await post('https://kdcamir5-crypto.github.io','/nope')).status,404);
});
test('password login is rate limited per IP and username',async()=>{
 const data={};
 const store={async get(){return null;},async transaction(path,mutate){const cur=data[path]??null;const next=mutate(cur);if(next===undefined)return {committed:false,snapshot:cur};data[path]=next;return {committed:true,snapshot:next};}};
 const handler=createHandler({store,accessToken:async()=>'t'});
 const attempt=()=>handler(new Request('https://w.test/password-login',{method:'POST',headers:{Origin:'https://task-reward-hub-admin.pages.dev','Content-Type':'application/json','CF-Connecting-IP':'198.51.100.7'},body:JSON.stringify({username:'someone',password:'wrong'})}),env);
 for(let i=0;i<8;i++){const r=await attempt();assert.equal(r.status,401);}
 const blocked=await attempt();
 assert.equal(blocked.status,429);assert.equal((await blocked.json()).code,'RATE_LIMITED');
});
