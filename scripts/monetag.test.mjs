import test from 'node:test';
import assert from 'node:assert/strict';
import {createMonetagAdSession,monetagPostback,monetagAdStatus} from '../workers/telegram-auth.mjs';

function makeStore(seed={}){
 const data=structuredClone(seed);
 const keys=path=>path.split('/').filter(Boolean);
 const read=path=>keys(path).reduce((node,key)=>node==null?undefined:node[key],data);
 const write=(path,value)=>{const parts=keys(path);let node=data;for(const key of parts.slice(0,-1)){node[key]??={};node=node[key];}node[parts.at(-1)]=structuredClone(value);};
 return {data,async get(path){return structuredClone(read(path)??null);},async read(paths){return Promise.all(paths.map(async p=>structuredClone(read(p)??null)));},async transaction(path,mutate){const current=structuredClone(read(path)??null),next=mutate(current);if(next===undefined)return {committed:false,snapshot:current};write(path,next);return {committed:true,snapshot:structuredClone(next)};},async createIfAbsent(path,value){if(read(path)!==undefined&&read(path)!==null)return false;write(path,value);return true;}};
}
const secret='test-postback-secret';
function postback(ymid,extra={}){const url=new URL('https://worker.test/monetag/postback');for(const [k,v] of Object.entries({secret,ymid,event_type:'impression',reward_event_type:'valued',zone_id:'12051888',request_var:'daily_reward',telegram_id:'123456789',estimated_price:'0.0010000',...extra}))url.searchParams.set(k,String(v));return url;}
test('Monetag ad sessions require active admin settings and enforce daily limit',async()=>{
 const store=makeStore({users:{u1:{balance:10}},appSettings:{adSettings:{active:false,rewardMinor:100,dailyLimit:1}}});
 await assert.rejects(()=>createMonetagAdSession(store,'u1','123456789',1000),/ADS_DISABLED/);
 store.data.appSettings.adSettings.active=true;
 const first=await createMonetagAdSession(store,'u1','123456789',1000);
 assert.match(first.ymid,/^[a-f0-9]{32}$/);assert.equal(first.rewardMinor,100);assert.equal(first.used,1);
 await assert.rejects(()=>createMonetagAdSession(store,'u1','123456789',2000),/DAILY_AD_LIMIT/);
});
test('Monetag valued postback credits main BDT wallet exactly once',async()=>{
 const store=makeStore({users:{u1:{balance:10}},appSettings:{adSettings:{active:true,rewardMinor:100,dailyLimit:50}}});
 const session=await createMonetagAdSession(store,'u1','123456789',1000);
 const env={MONETAG_POSTBACK_SECRET:secret};
 const first=await monetagPostback(postback(session.ymid),env,store,2000);
 assert.equal(first.credited,true);assert.equal(first.duplicate,false);assert.equal(first.balance,11);
 const second=await monetagPostback(postback(session.ymid),env,store,3000);
 assert.equal(second.duplicate,true);assert.equal(second.balance,11);
 assert.equal(store.data.users.u1.adStats[store.data.adSessions[session.ymid].day].earnedMinor,100);
 assert.equal(store.data.adSessions[session.ymid].status,'credited');
});
test('Monetag non-valued or wrong-zone postbacks never credit',async()=>{
 const store=makeStore({users:{u1:{balance:10}},appSettings:{adSettings:{active:true,rewardMinor:100,dailyLimit:50}}});
 const session=await createMonetagAdSession(store,'u1','123456789',1000);
 const env={MONETAG_POSTBACK_SECRET:secret};
 const nonValued=await monetagPostback(postback(session.ymid,{reward_event_type:'non_valued'}),env,store,2000);assert.equal(nonValued.ignored,true);
 const click=await monetagPostback(postback(session.ymid,{event_type:'click'}),env,store,2000);assert.equal(click.ignored,true);
 await assert.rejects(()=>monetagPostback(postback(session.ymid,{zone_id:'999'}),env,store,2000),/POSTBACK_INVALID_EVENT/);
 assert.equal(store.data.users.u1.balance,10);
});
test('Monetag postback requires secret and matching Telegram identity',async()=>{
 const store=makeStore({users:{u1:{balance:10}},appSettings:{adSettings:{active:true,rewardMinor:100,dailyLimit:50}}});
 const session=await createMonetagAdSession(store,'u1','123456789',1000);
 await assert.rejects(()=>monetagPostback(postback(session.ymid),{},store,2000),/POSTBACK_UNAUTHORIZED/);
 await assert.rejects(()=>monetagPostback(postback(session.ymid,{telegram_id:'987654321'}),{MONETAG_POSTBACK_SECRET:secret},store,2000),/POSTBACK_IDENTITY_MISMATCH/);
 assert.equal(store.data.users.u1.balance,10);
});
test('Ads status reports current daily use, earnings and session status only to owner',async()=>{
 const store=makeStore({users:{u1:{balance:11,adStats:{0:{count:1,earnedMinor:100}}}},appSettings:{adSettings:{active:true,rewardMinor:100,dailyLimit:50}}});
 const session=await createMonetagAdSession(store,'u1','123456789',0);
 const status=await monetagAdStatus(store,'u1',session.ymid,0);
 assert.equal(status.active,true);assert.equal(status.used,1);assert.equal(status.balance,11);
 assert.equal(status.sessionStatus,'pending');
 await assert.rejects(()=>monetagAdStatus(store,'other',session.ymid,0),/AD_SESSION_FORBIDDEN/);
});
