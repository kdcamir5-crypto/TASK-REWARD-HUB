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
