import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from '../workers/telegram-auth.mjs';

function clone(value){return value===undefined?undefined:structuredClone(value);}
function makeStore(seed){
 const data=clone(seed);
 function getPath(path){return path.split('/').filter(Boolean).reduce((node,key)=>node==null?undefined:node[key],data);}
 function setPath(path,value){const parts=path.split('/').filter(Boolean);let node=data;for(const key of parts.slice(0,-1)){node[key]??={};node=node[key];}node[parts.at(-1)]=value;}
 return {
  data,
  async get(path){return clone(getPath(path)??null);},
  async transaction(path,mutate){const current=clone(getPath(path)??null);const next=mutate(current);if(next===undefined)return {committed:false,snapshot:current};setPath(path,clone(next));return {committed:true,snapshot:clone(next)};}
 };
}
const env={FIREBASE_SERVICE_ACCOUNT:JSON.stringify({project_id:'reward-hub-bd',client_email:'firebase-adminsdk-test@reward-hub-bd.iam.gserviceaccount.com',private_key:'-----BEGIN PRIVATE KEY-----test-----END PRIVATE KEY-----'}),TELEGRAM_BOT_TOKEN:'12345:TEST'};
function handlerFor(store){
 return createHandler({store,accessToken:async()=>'test-access',verifyFirebase:async token=>{assert.equal(token,'valid-admin-token');return {sub:'admin-uid',auth_time:1};},checkAccount:async()=>({validSince:0})});
}
async function call(handler,body){
 const request=new Request('https://worker.test/admin/withdrawals',{method:'POST',headers:{Origin:'https://task-reward-hub-admin.pages.dev',Authorization:'Bearer valid-admin-token','Content-Type':'application/json'},body:JSON.stringify(body)});
 const response=await handler(request,env);return {status:response.status,data:await response.json()};
}
function seedRequest(){
 return {users:{'user-1':{balance:780,profile:{role:'user'}}},'withdrawals':{'req-1':{uid:'user-1',method:'bkash',accountNumber:'01712345678',debitAmount:220,payoutAmount:200,status:'pending',createdAt:100}}};
}
test('admin withdrawal list is served from RTDB after checking the migrated admin role',async()=>{
 const store=makeStore({...seedRequest(),users:{...seedRequest().users,'admin-uid':{profile:{role:'admin'}}}});
 const result=await call(handlerFor(store),{action:'list'});
 assert.equal(result.status,200);assert.equal(result.data.ok,true);
 assert.equal(result.data.withdrawals.length,1);assert.equal(result.data.withdrawals[0].id,'req-1');
});
test('mark paid records the payout reference without deducting balance a second time',async()=>{
 const initial=seedRequest();initial.users['admin-uid']={profile:{role:'admin'}};
 const store=makeStore(initial),result=await call(handlerFor(store),{action:'settle',id:'req-1',paid:true,reference:'BKASH-TRX-123'});
 assert.equal(result.status,200);assert.equal(result.data.status,'paid');
 assert.equal(store.data.users['user-1'].balance,780);
 assert.equal(store.data.withdrawals['req-1'].payoutReference,'BKASH-TRX-123');
});
test('reject refunds the original debit exactly once, including on retry',async()=>{
 const initial=seedRequest();initial.users['admin-uid']={profile:{role:'admin'}};
 const store=makeStore(initial),handler=handlerFor(store);
 const first=await call(handler,{action:'settle',id:'req-1',paid:false,reference:'Wrong payout details'});
 assert.equal(first.status,200);assert.equal(first.data.status,'rejected');
 assert.equal(first.data.refunded,220);assert.equal(store.data.users['user-1'].balance,1000);
 const second=await call(handler,{action:'settle',id:'req-1',paid:false,reference:'Wrong payout details'});
 assert.equal(second.status,200);assert.equal(second.data.alreadySettled,true);
 assert.equal(store.data.users['user-1'].balance,1000);
 assert.equal(store.data.users['user-1'].withdrawalRefunds['req-1'].amount,220);
});
test('non-admin RTDB profiles cannot read or settle withdrawals',async()=>{
 const store=makeStore({...seedRequest(),users:{...seedRequest().users,'admin-uid':{profile:{role:'user'}}}});
 const result=await call(handlerFor(store),{action:'list'});
 assert.equal(result.status,403);assert.equal(result.data.code,'ADMIN_REQUIRED');
});

test('admin verify action checks RTDB profile role without Firestore',async()=>{
 const initial=seedRequest();initial.users['admin-uid']={profile:{role:'admin'}};
 const store=makeStore(initial);
 const result=await call(handlerFor(store),{action:'verify'});
 assert.equal(result.status,200);assert.equal(result.data.ok,true);assert.equal(result.data.admin,true);
});

function withdrawalStore(seed,{transactionError=false}={}){
 const store=makeStore(seed);let counter=0;
 const generic=store.transaction;
 store.call=async(path,method='GET',body)=>{
  if(method==='POST'&&path==='withdrawals'){const id='new-'+(++counter);store.data.withdrawals??={};store.data.withdrawals[id]=clone(body);return {name:id};}
  if(method==='PATCH'){const parts=path.split('/');const id=parts[1];store.data.withdrawals[id]={...(store.data.withdrawals[id]||{}),...clone(body)};return store.data.withdrawals[id];}
  return null;
 };
 store.transaction=async(path,mutate)=>{
  if(path==='users/user-1/balance'){
   if(transactionError)throw new Error('simulated RTDB transaction error');
   const current=store.data.users['user-1'].balance;const next=mutate(current);
   if(next===undefined)return {committed:false,snapshot:current};
   store.data.users['user-1'].balance=next;return {committed:true,snapshot:next};
  }
  return generic(path,mutate);
 };
 store.linkedUid=async()=> 'user-1';
 return store;
}
async function callWithdraw(store,body){
 const handler=createHandler({store,accessToken:async()=>'test-access',verifyTelegram:async()=>({id:'123456789'})});
 const request=new Request('https://worker.test/withdraw',{method:'POST',headers:{Origin:'https://kdcamir5-crypto.github.io','Content-Type':'application/json'},body:JSON.stringify({...body,initData:'test'})});
 const response=await handler(request,env);return {status:response.status,data:await response.json(),headers:response.headers};
}
const good={packageId:'220',method:'bkash',accountName:'Test User',accountNumber:'01712345678'};
const baseSeed=()=>({users:{'user-1':{balance:500,profile:{telegramUserId:'123456789'}}},telegramIdentities:{'123456789':{uid:'user-1',telegramUserId:'123456789'}},withdrawals:{}});

test('withdraw request deducts balance and changes request from processing to pending on success',async()=>{
 const store=withdrawalStore(baseSeed());
 const result=await callWithdraw(store,good);
 assert.equal(result.status,200);assert.equal(result.data.ok,true);assert.equal(store.data.users['user-1'].balance,280);
 assert.equal(store.data.withdrawals['new-1'].status,'pending');assert.equal(store.data.withdrawals['new-1'].balanceAfter,280);
 assert.equal(store.data.withdrawalLocks['user-1'].requestId,'new-1');assert.equal(store.data.withdrawalLocks['user-1'].busyUntil,0);
});
test('balance transaction failure marks withdrawal failed and never leaks technical details to the user',async()=>{
 const store=withdrawalStore(baseSeed(),{transactionError:true});
 const result=await callWithdraw(store,good);
 assert.equal(result.status,503);assert.equal(result.data.code,'WITHDRAWAL_CHECKING');
 assert.deepEqual(Object.keys(result.data).sort(),['code','ok']);
 assert.equal(store.data.withdrawals['new-1'].status,'failed');assert.equal(store.data.withdrawals['new-1'].lastError,'balance_transaction_failed');
 assert.equal(store.data.withdrawalLocks['user-1'].busyUntil,0);
});
test('a second withdrawal is refused while the first is still pending, and the balance is charged only once',async()=>{
 const store=withdrawalStore(baseSeed());
 assert.equal((await callWithdraw(store,good)).status,200);
 const second=await callWithdraw(store,good);
 assert.equal(second.status,409);assert.equal(second.data.code,'WITHDRAWAL_ALREADY_PENDING');
 assert.equal(store.data.users['user-1'].balance,280);assert.equal(Object.keys(store.data.withdrawals).length,1);
});
test('two simultaneous withdrawals: exactly one succeeds',async()=>{
 const store=withdrawalStore(baseSeed());
 const [a,b]=await Promise.all([callWithdraw(store,good),callWithdraw(store,good)]);
 assert.deepEqual([a.status,b.status].sort(),[200,409]);
 assert.equal(store.data.users['user-1'].balance,280);
});
test('a new withdrawal is allowed once the previous one is paid or rejected',async()=>{
 const store=withdrawalStore(baseSeed());
 assert.equal((await callWithdraw(store,good)).status,200);
 store.data.withdrawals['new-1'].status='paid';
 const next=await callWithdraw(store,good);
 assert.equal(next.status,200);assert.equal(store.data.users['user-1'].balance,60);
});
test('a stale processing request does not block the user forever',async()=>{
 const seed=baseSeed();seed.withdrawalLocks={'user-1':{requestId:'old-1',busyUntil:0}};
 seed.withdrawals={'old-1':{uid:'user-1',status:'processing',createdAt:Date.now()-600000}};
 const store=withdrawalStore(seed);
 assert.equal((await callWithdraw(store,good)).status,200);
});
test('per-user rate limit blocks the 4th withdrawal attempt within an hour',async()=>{
 const store=withdrawalStore(baseSeed());
 const bad={...good,packageId:'999'};
 for(let i=0;i<3;i++){const r=await callWithdraw(store,bad);assert.equal(r.status,400);assert.equal(r.data.code,'INVALID_WITHDRAWAL');}
 const blocked=await callWithdraw(store,bad);
 assert.equal(blocked.status,429);assert.equal(blocked.data.code,'RATE_LIMITED');assert.ok(Number(blocked.headers.get('Retry-After'))>0);
});
