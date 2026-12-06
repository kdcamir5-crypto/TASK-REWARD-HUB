import test from 'node:test';
import assert from 'node:assert/strict';
// Regression coverage for deposit, withdrawal and collection history.
import {IdentityStore,earningsForDay,walletOverview,setCustomName,readPublicConfig,listWithdrawalHistory,applyJoinReferral,readReferralStatus} from '../workers/telegram-auth.mjs';

class Mem extends IdentityStore{
 constructor(){super('p',async()=>'t');this.db={};this.failIndex=false;}
 walk(path,create){const parts=String(path).split('/').filter(Boolean);let o=this.db;for(let i=0;i<parts.length-1;i++){if(typeof o[parts[i]]!=='object'||o[parts[i]]===null){if(!create)return [null,null];o[parts[i]]={};}o=o[parts[i]];}return [o,parts.at(-1)];}
 async get(path){const [o,k]=this.walk(path,false);return o&&o[k]!==undefined?structuredClone(o[k]):null;}
 async linkedUid(telegramId){const uid=this.db.telegramIdentities?.[String(telegramId)]?.uid;if(!uid)throw Object.assign(new Error('not linked'),{code:'TELEGRAM_NOT_LINKED'});return uid;}
 setp(path,v){const [o,k]=this.walk(path,true);if(v===null)delete o[k];else o[k]=structuredClone(v);}
 async query(path,params){if(params.orderBy==='"uid"'&&this.failIndex)throw new Error('Index not defined');return structuredClone(this.db[path]||{});}
 async transaction(path,mutate){const cur=await this.get(path);const next=mutate(cur);if(next===undefined)return {committed:false,snapshot:cur};this.setp(path,next);return {committed:true,snapshot:await this.get(path)};}
}
const now=Date.UTC(2026,11,5,10,0,0),day=Math.floor((now+21600000)/86400000);
function seeded(){
 const s=new Mem();
 s.db.users={U1:{balance:12.5,createdAt:1794283235266,referrals:2,referralEarnings:20,
  adStats:{[day]:{count:3,earnedMinor:300},[day-1]:{count:1,earnedMinor:100}},spinClaims:{[day]:{amount:0.5}},
  taskRewardLedger:{t1:{amount:15,creditedAt:now-1000},t0:{amount:7,creditedAt:now-86400000}},
  referralCreditLedger:{join_x:{amount:10,creditedAt:now-5000}},profile:{name:'T',customName:''}}};
 s.db.withdrawals={a:{uid:'U1',status:'pending',method:'bkash',accountNumber:'01712345678',debitAmount:220,payoutAmount:200,createdAt:now-100},
  b:{uid:'OTHER',status:'pending',method:'nagad',accountNumber:'01999999999',debitAmount:260,payoutAmount:250,createdAt:now-50},
  c:{uid:'U1',status:'paid',method:'nagad',accountNumber:'01812345678',debitAmount:260,payoutAmount:250,createdAt:now-9000,payoutReference:'TX123'},
  d:{uid:'U1',status:'reviewing_rejected',method:'bkash',accountNumber:'01712345678',debitAmount:220,payoutAmount:200,createdAt:now-9500}};
 return s;
}
test('daily earnings add ads, spin, tasks and referral bonuses per Dhaka day',()=>{
 const s=seeded();
 assert.equal(earningsForDay(s.db.users.U1,day),28.5);
 assert.equal(earningsForDay(s.db.users.U1,day-1),8);
});
test('wallet overview returns own history only, newest first, masked',async()=>{
 const o=await walletOverview(seeded(),'U1',now);
 assert.deepEqual([o.balance,o.referrals,o.referralEarnings,o.today,o.yesterday],[12.5,2,20,28.5,8]);
 assert.deepEqual(o.withdrawals.map(w=>w.id),['a','c','d']);
 assert.equal(o.withdrawals[0].account,'017****678');
 assert.equal(o.withdrawals[2].status,'pending');
 assert.equal(o.withdrawals[1].reference,'TX123');
 assert.equal(o.memberSince,1794283235266);
});
test('wallet overview returns only this user deposits and includes both quick histories',async()=>{
 const s=seeded();
 s.db.walletDeposits={
  dep1:{uid:'U1',status:'approved',type:'bKash',amount:100,senderNumber:'01712345678',trxId:'TRX-ONE',createdAt:now-200},
  dep2:{uid:'OTHER',status:'pending',type:'bKash',amount:500,senderNumber:'01999999999',trxId:'TRX-OTHER',createdAt:now-50},
  dep3:{uid:'U1',status:'pending',type:'bKash',amount:200,senderNumber:'01812345678',trxId:'TRX-TWO',createdAt:now-100}
 };
 const o=await walletOverview(s,'U1',now);
 assert.deepEqual(o.deposits.map(d=>d.id),['dep3','dep1']);
 assert.equal(o.deposits[1].account,'017****678');
 assert.equal(o.deposits[0].status,'pending');
 assert.deepEqual(o.withdrawals.map(w=>w.id),['a','c','d']);
});
test('collection history combines all supported user earning and transaction ledgers without duplicates',async()=>{
 const s=seeded();
 s.db.walletDeposits={dep1:{uid:'U1',status:'approved',amount:100,senderNumber:'01712345678',trxId:'TRX-ONE',createdAt:now-7000}};
 const user=s.db.users.U1;
 user.paymentReviewLedger={dep1:{kind:'deposits',amount:100,creditedAt:now-7000},legacy:{kind:'deposits',amount:50,creditedAt:now-8000}};
 user.adRewards={ad1:{amountMinor:100,createdAt:now-6000}};
 user.taskRewardLedger.t2={amount:5,creditedAt:now-4000};
 user.referralCreditLedger.join_y={amount:10,creditedAt:now-3000};
 user.withdrawalRefunds={wd1:{amount:220,refundedAt:now-2000}};
 s.db.balanceAudit={
  adj1:{uid:'U1',amount:25,reason:'Manual correction',status:'applied',createdAt:now-1000,appliedAt:now-900},
  adj2:{uid:'U1',amount:-5,reason:'Correction',status:'applied',createdAt:now-800,appliedAt:now-700},
  adj3:{uid:'OTHER',amount:90,reason:'Other user',status:'applied',createdAt:now-600,appliedAt:now-500},
  adj4:{uid:'U1',amount:40,reason:'Rejected',status:'rejected',createdAt:now-400}
 };
 const o=await walletOverview(s,'U1',now);
 const types=o.collectionHistory.map(x=>x.type);
 assert.ok(types.includes('deposit'));
 assert.ok(types.includes('withdrawal'));
 assert.ok(types.includes('ad'));
 assert.ok(types.includes('spin'));
 assert.ok(types.includes('task'));
 assert.ok(types.includes('referral'));
 assert.ok(types.includes('refund'));
 assert.equal(o.collectionHistory.filter(x=>x.type==='adjustment').length,2);
 assert.equal(o.collectionHistory.find(x=>x.id==='adj2').amount,-5);
 assert.equal(o.collectionHistory.some(x=>x.id==='adj3'||x.id==='adj4'),false);
 assert.equal(o.collectionHistory.filter(x=>x.id==='dep1'&&x.type==='deposit').length,1);
 assert.equal(o.collectionHistory.find(x=>x.id==='legacy'&&x.type==='deposit').amount,50);
 assert.deepEqual(o.collectionHistory.map(x=>x.createdAt),[...o.collectionHistory.map(x=>x.createdAt)].sort((a,b)=>b-a));
});
test('history falls back when the uid index is missing',async()=>{
 const s=seeded();s.failIndex=true;
 assert.equal((await listWithdrawalHistory(s,'U1')).length,3);
});
test('custom name is normalised, stored and validated',async()=>{
 const s=seeded();
 assert.equal((await setCustomName(s,'U1','  Ariyan   Khan ')).name,'Ariyan Khan');
 assert.equal((await s.get('users/U1')).profile.customName,'Ariyan Khan');
 for(const bad of ['a','<b>x</b>','x'.repeat(41),123])await assert.rejects(()=>setCustomName(s,'U1',bad),{code:'INVALID_NAME'});
});
test('public config only passes https links and short notice text',async()=>{
 const s=seeded();
 s.db.appSettings={publicConfig:{notice:'Hello',facebookUrl:'https://facebook.com/x',telegramUrl:'http://insecure',whatsappUrl:'javascript:alert(1)'}};
 const c=await readPublicConfig(s);
 assert.equal(c.notice,'Hello');assert.equal(c.telegramUrl,undefined);assert.equal(c.whatsappUrl,undefined);assert.ok(c.facebookUrl.startsWith('https://facebook.com/x'));
});

test('join referral credits exactly 10 taka once and updates referrer stats',async()=>{
 const s=new Mem();
 s.db.telegramIdentities={'123456789':{uid:'REF'}};
 s.db.users={REF:{balance:5,referrals:2,referralEarnings:20,profile:{referrals:2,referralEarnings:20}}};
 const first=await applyJoinReferral(s,'NEW','987654321','123456789',now);
 assert.deepEqual(first,{applied:true,duplicate:false,credited:true,amount:10});
 const ref=await s.get('users/REF');
 assert.equal(ref.balance,15);
 assert.equal(ref.profile.referrals,3);
 assert.equal(ref.profile.referralEarnings,30);
 assert.equal(ref.referralCreditLedger.join_NEW.amount,10);
 const duplicate=await applyJoinReferral(s,'NEW','987654321','123456789',now+1);
 assert.equal(duplicate.credited,true);
 assert.equal(duplicate.duplicate,true);
 assert.equal((await s.get('users/REF')).balance,15);
 const status=await readReferralStatus(s,'REF');
 assert.deepEqual([status.referrals,status.referralEarnings,status.bonusPerReferral],[3,30,10]);
});
test('join referral rejects self-referral and does not credit a missing referrer',async()=>{
 const s=new Mem();
 assert.deepEqual(await applyJoinReferral(s,'NEW','987654321','987654321',now),{applied:false,reason:'SELF_REFERRAL'});
 assert.deepEqual(await applyJoinReferral(s,'NEW2','987654322','123456789',now),{applied:false,reason:'REFERRER_NOT_FOUND'});
 assert.equal(s.db.users,undefined);
});
