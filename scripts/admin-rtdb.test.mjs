import test from 'node:test';
import assert from 'node:assert/strict';
import {adminDataAction} from '../workers/admin-rtdb.mjs';
import {createHandler} from '../workers/telegram-auth.mjs';

function makeStore(seed={}){
 const data=structuredClone(seed);
 const parts=path=>path.split('/').filter(Boolean);
 const read=path=>parts(path).reduce((node,key)=>node==null?undefined:node[key],data);
 const write=(path,value)=>{const keys=parts(path);let node=data;for(const key of keys.slice(0,-1)){node[key]??={};node=node[key];}node[keys.at(-1)]=value;};
 return {data,async get(path){return structuredClone(read(path)??null);},async transaction(path,mutate){const current=structuredClone(read(path)??null),next=mutate(current);if(next===undefined)return {committed:false,snapshot:current};write(path,structuredClone(next));return {committed:true,snapshot:structuredClone(next)};},async createIfAbsent(path,value){if(read(path)!==undefined&&read(path)!==null)return false;write(path,structuredClone(value));return true;}};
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
test('Monetag ad settings default to one BDT and save validated RTDB controls',async()=>{
 const store=makeStore();
 const defaults=await adminDataAction({action:'getSetting',key:'adSettings'},'admin-1',store);
 assert.deepEqual(defaults.value,{active:false,rewardMinor:100,dailyLimit:50,currency:'BDT'});
 await assert.rejects(()=>adminDataAction({action:'saveAdSettings',active:true,rewardMinor:0,dailyLimit:50},'admin-1',store),/INVALID_AD_SETTINGS/);
 const saved=await adminDataAction({action:'saveAdSettings',active:true,rewardMinor:100,dailyLimit:40},'admin-1',store,4321);
 assert.equal(saved.value.rewardMinor,100);assert.equal(saved.value.currency,'BDT');assert.equal(saved.value.dailyLimit,40);assert.equal(saved.value.updatedBy,'admin-1');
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

test('deposit approval credits the user exactly once and records approved status',async()=>{
 const store=makeStore({walletDeposits:{dep1:{uid:'user-1',type:'bKash',amount:500,status:'pending'}},users:{'user-1':{balance:100}}});
 const first=await adminDataAction({action:'reviewPayment',kind:'deposits',id:'dep1',approve:true},'admin-1',store,1000);
 assert.equal(first.status,'approved');assert.equal(store.data.users['user-1'].balance,600);
 assert.equal(store.data.walletDeposits.dep1.status,'approved');
});
test('deposit rejection does not change the user balance',async()=>{
 const store=makeStore({walletDeposits:{dep1:{uid:'user-1',type:'bKash',amount:500,status:'pending'}},users:{'user-1':{balance:100}}});
 await adminDataAction({action:'reviewPayment',kind:'deposits',id:'dep1',approve:false,reason:'Invalid transaction'},'admin-1',store,1000);
 assert.equal(store.data.users['user-1'].balance,100);assert.equal(store.data.walletDeposits.dep1.status,'rejected');
});
test('daily task creation and submission approval credit once',async()=>{
 const store=makeStore({users:{'user-1':{balance:10,tasks:0}},submissions:{'user-1_task1':{uid:'user-1',schemaVersion:2,rewardMinor:250,reward:2.5,status:'pending'}}});
 const created=await adminDataAction({action:'createTask',id:'task2',title:'Read article',description:'Read and submit a short proof',url:'https://example.com/task',rewardMinor:125},'admin-1',store,1000);
 assert.equal(created.task.reward,1.25);
 const first=await adminDataAction({action:'reviewSubmission',id:'user-1_task1',approved:true},'admin-1',store,2000);
 assert.equal(first.status,'approved');assert.equal(store.data.users['user-1'].balance,12.5);assert.equal(store.data.users['user-1'].tasks,1);
});
test('reward code generation produces unique server-generated codes',async()=>{
 const store=makeStore({rewardCodes:{}});
 const result=await adminDataAction({action:'generateRewardCodes',rewardType:'bot',botId:'pulse',minutes:10,maxClaims:2,count:2},'admin-1',store,1000);
 assert.equal(result.codes.length,2);assert.notEqual(result.codes[0],result.codes[1]);
 assert.equal(store.data.rewardCodes[result.codes[0]].createdBy,'admin-1');
});

test('bot purchase approval unlocks once and credits the saved referrer by five percent',async()=>{
 const store=makeStore({
  botPurchaseRequests:{order1:{uid:'buyer',botId:'pulse',amount:50,paymentMethod:'bKash',status:'pending',referrerUid:'ref-user',referrerCode:'12345678'}},
  users:{
   buyer:{balance:100,profile:{usdBalance:0,unlockedBots:[]}},
   'ref-user':{balance:20,profile:{collectorId:'12345678',referralEarnings:0}}
  }
 });
 const result=await adminDataAction({action:'reviewPayment',kind:'bots',id:'order1',approve:true},'admin-1',store,3000);
 assert.equal(result.status,'approved');
 assert.deepEqual(store.data.users.buyer.profile.unlockedBots,['pulse']);
 assert.equal(store.data.users.buyer.balance,100);
 assert.equal(store.data.users.buyer.profile.usdBalance,0.1);
 assert.equal(store.data.users.buyer.botMining.pulse.status,'running');
 assert.equal(store.data.users['ref-user'].balance,22.5);
 assert.equal(store.data.users['ref-user'].profile.referralEarnings,2.5);
});

test('RTDB member pages expose only allowlisted profile fields',async()=>{
 const store=makeStore({users:{'user-1':{balance:55,profile:{name:'Member',role:'user',collectorId:'12345678'},passwordHash:'must-not-leak',secretToken:'must-not-leak'}}});
 store.query=async(path,params)=>{assert.equal(path,'users');assert.equal(params.orderBy,'"$key"');return {'user-1':store.data.users['user-1']};};
 const result=await adminDataAction({action:'listUsers'},'admin-1',store);
 assert.equal(result.rows[0].name,'Member');assert.equal(result.rows[0].balance,55);
 assert.equal(result.rows[0].role,'user');assert.equal(result.rows[0].passwordHash,undefined);assert.equal(result.rows[0].secretToken,undefined);
 const detail=await adminDataAction({action:'getUser',id:'user-1'},'admin-1',store);
 assert.equal(detail.user.secretToken,undefined);
});
