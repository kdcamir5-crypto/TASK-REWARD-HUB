import test from 'node:test';
import assert from 'node:assert/strict';
import {adminDataAction} from '../workers/admin-rtdb.mjs';
import {createHandler} from '../workers/telegram-auth.mjs';

function makeStore(seed={}){
 const data=structuredClone(seed);
 const parts=path=>path.split('/').filter(Boolean);
 const read=path=>parts(path).reduce((node,key)=>node==null?undefined:node[key],data);
 const write=(path,value)=>{const keys=parts(path);let node=data;for(const key of keys.slice(0,-1)){node[key]??={};node=node[key];}node[keys.at(-1)]=value;};
 return {data,async get(path){return structuredClone(read(path)??null);},async transaction(path,mutate){const current=structuredClone(read(path)??null),next=mutate(current);if(next===undefined)return {committed:false,snapshot:current};write(path,structuredClone(next));return {committed:true,snapshot:structuredClone(next)};}};
}
test('admin collection listing is allowlisted and returns RTDB keys as ids',async()=>{
 const store=makeStore({walletDeposits:{a:{amount:100,status:'pending'},b:{amount:200,status:'approved'}}});
 const result=await adminDataAction({action:'list',collection:'walletDeposits'},'admin-1',store);
 assert.equal(result.rows.length,2);assert.equal(result.rows[0].id,'a');
 await assert.rejects(()=>adminDataAction({action:'list',collection:'users'},'admin-1',store),/COLLECTION_NOT_ALLOWED/);
});
test('payment settings are validated and written to RTDB with admin audit fields',async()=>{
 const store=makeStore();
 await assert.rejects(()=>adminDataAction({action:'savePaymentSettings',bkashNumber:'123',active:true},'admin-1',store),/INVALID_PAYMENT_SETTINGS/);
 const result=await adminDataAction({action:'savePaymentSettings',bkashNumber:'01712345678',instructions:'Pay here',active:true},'admin-1',store,1234);
 assert.equal(result.value.active,true);assert.equal(store.data.appSettings.paymentSettings.updatedBy,'admin-1');
});
test('maintenance setting is written without touching unrelated settings',async()=>{
 const store=makeStore({appSettings:{transactionControls:{other:true}}});
 await adminDataAction({action:'setMaintenance',enabled:true},'admin-1',store,5678);
 assert.equal(store.data.appSettings.transactionControls.maintenance,true);
 assert.equal(store.data.appSettings.transactionControls.other,true);
});
test('community removal and reward-code toggle affect only the selected RTDB record',async()=>{
 const store=makeStore({communityPosts:{post1:{text:'bad'},post2:{text:'good'}},rewardCodes:{'TRH-AAAAAAAAAAAAAAAAAAAA':{active:true,claimedCount:0}}});
 await adminDataAction({action:'removeCommunityPost',id:'post1'},'admin-1',store);
 assert.equal(store.data.communityPosts.post1,null);assert.equal(store.data.communityPosts.post2.text,'good');
 const result=await adminDataAction({action:'toggleRewardCode',code:'TRH-AAAAAAAAAAAAAAAAAAAA'},'admin-1',store);
 assert.equal(result.active,false);assert.equal(store.data.rewardCodes['TRH-AAAAAAAAAAAAAAAAAAAA'].active,false);
});
test('task removal only removes the requested task',async()=>{
 const store=makeStore({tasks:{t1:{title:'One'},t2:{title:'Two'}}});
 await adminDataAction({action:'deleteTask',id:'t1'},'admin-1',store);
 assert.equal(store.data.tasks.t1,null);assert.equal(store.data.tasks.t2.title,'Two');
});
test('admin data route rejects a non-admin RTDB role before running actions',async()=>{
 const store=makeStore({users:{'admin-uid':{profile:{role:'user'}}}});
 const env={FIREBASE_SERVICE_ACCOUNT:JSON.stringify({project_id:'reward-hub-bd',client_email:'firebase-adminsdk-test@reward-hub-bd.iam.gserviceaccount.com',private_key:'-----BEGIN PRIVATE KEY-----test-----END PRIVATE KEY-----'}),TELEGRAM_BOT_TOKEN:'12345:TEST'};
 const handler=createHandler({store,accessToken:async()=>'test-access',verifyFirebase:async()=>({sub:'admin-uid',auth_time:1}),checkAccount:async()=>({validSince:0})});
 const request=new Request('https://worker.test/admin/data',{method:'POST',headers:{Origin:'https://task-reward-hub-admin.pages.dev',Authorization:'Bearer valid-admin-token','Content-Type':'application/json'},body:JSON.stringify({action:'list',collection:'walletDeposits'})});
 const response=await handler(request,env),data=await response.json();
 assert.equal(response.status,403);assert.equal(data.code,'ADMIN_REQUIRED');
});
