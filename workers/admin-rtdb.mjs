'use strict';

const COLLECTIONS = new Set([
  'walletDeposits', 'submissions', 'botPurchaseRequests',
  'botRedeemCodes', 'rewardCodes', 'tasks', 'communityPosts'
]);
const fail = (code, status=400) => { const error=new Error(code); error.code=code; error.status=status; throw error; };
const validId = value => typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const USER_FIELDS = ['name','full_name','fullName','displayName','userName','email','phoneNumber','phone','telegramUsername','telegram','telegramUserId','collectorId','collector_id','role','status','balance','usdBalance','withdrawReserved','tasks','createdAt','updatedAt'];
function safeUser(node,id){
  const profile=node?.profile&&typeof node.profile==='object'?node.profile:{};
  const source={...profile,...node},result={id};
  for(const field of USER_FIELDS)if(source[field]!==undefined)result[field]=source[field];
  return result;
}

export async function listUserTasks(store, uid, now=Date.now()) {
  const [taskNode, submissionNode] = await store.read(['tasks','submissions']);
  const submissions = Object.entries(submissionNode || {})
    .filter(([, item]) => item && typeof item === 'object' && item.uid === uid)
    .map(([id, item]) => ({id, taskId:item.taskId, status:item.status, createdAt:item.createdAt, rejectionReason:item.rejectionReason || ''}));
  const submitted = new Set(submissions.map(item => item.taskId));
  const tasks = Object.entries(taskNode || {})
    .filter(([id, task]) => task && typeof task === 'object' && task.schemaVersion === 2 && Number(task.expiresAtMs) > now && !submitted.has(id))
    .map(([id, task]) => ({id, title:task.title, description:task.description, url:task.url, rewardMinor:task.rewardMinor, reward:task.reward, expiresAtMs:task.expiresAtMs}))
    .sort((a,b) => Number(a.expiresAtMs)-Number(b.expiresAtMs));
  return {ok:true, tasks, submissions};
}

export async function submitUserTask(store, uid, body, now=Date.now()) {
  const taskId = body && typeof body.taskId === 'string' ? body.taskId : '';
  const proof = body && typeof body.proof === 'string' ? body.proof.trim() : '';
  if (!validId(taskId) || proof.length < 3 || proof.length > 1500) fail('INVALID_TASK_SUBMISSION');
  const task = await store.get('tasks/'+taskId);
  if (!task || task.schemaVersion !== 2) fail('TASK_NOT_FOUND',404);
  if (!Number.isFinite(Number(task.expiresAtMs)) || Number(task.expiresAtMs) <= now) fail('TASK_EXPIRED',410);
  if (!Number.isInteger(task.rewardMinor) || task.rewardMinor < 1 || task.rewardMinor > 1000000 || task.reward !== task.rewardMinor/100) fail('TASK_DATA_INVALID',409);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uid+':'+taskId));
  const id = Array.from(new Uint8Array(digest).slice(0,16), b=>b.toString(16).padStart(2,'0')).join('');
  const record = {schemaVersion:2, uid, taskId, taskTitle:String(task.title||''), taskUrl:String(task.url||''), proof, rewardMinor:task.rewardMinor, reward:task.rewardMinor/100, status:'pending', createdAt:now};
  const tx = await store.transaction('submissions/'+id, current => current === null ? record : undefined);
  if (!tx.committed) fail('SUBMISSION_ALREADY_EXISTS',409);
  return {ok:true, id, status:'pending'};
}

export async function adminDataAction(body, adminUid, store, now=Date.now()) {
  if (!body || typeof body!=='object' || Array.isArray(body)) fail('INVALID_REQUEST');
  const action=body.action;
  if (action==='userSummary') {
    if(typeof store.query!=='function') fail('RTDB_QUERY_UNAVAILABLE',503);
    const keys=await store.query('users',{shallow:'true'});
    return {ok:true,total:Object.keys(keys||{}).length,period:body.period||'7 Days',current:null,previous:null,missing:0,future:0,growth:'Unavailable'};
  }
  if (action==='listUsers') {
    if (typeof store.query!=='function') fail('RTDB_QUERY_UNAVAILABLE',503);
    const cursor=typeof body.cursor==='string'?body.cursor:'';
    if (cursor && !/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) fail('INVALID_CURSOR');
    const result=await store.query('users',{orderBy:'"$key"',limitToFirst:'27',...(cursor?{startAt:JSON.stringify(cursor)}:{})});
    const entries=Object.entries(result||{}).filter(([,v])=>v&&typeof v==='object'&&!Array.isArray(v));
    if(cursor&&entries[0]?.[0]===cursor)entries.shift();
    const more=entries.length>25,selected=entries.slice(0,25);
    return {ok:true,rows:selected.map(([id,node])=>safeUser(node,id)),nextCursor:more?selected.at(-1)?.[0]||cursor:null,more};
  }
  if (action==='getUser') {
    if (!validId(body.id)) fail('INVALID_USER_ID');
    const node=await store.get('users/'+body.id);
    if (!node || typeof node!=='object' || Array.isArray(node)) fail('USER_NOT_FOUND',404);
    return {ok:true,user:safeUser(node,body.id)};
  }
  if (action==='createTask') {
    const title=typeof body.title==='string'?body.title.trim():'';
    const description=typeof body.description==='string'?body.description.trim():'';
    let url;try{url=new URL(String(body.url||''));}catch(_){fail('INVALID_TASK_URL');}
    const rewardMinor=Number(body.rewardMinor),id=body.id;
    if(!validId(id)||title.length<3||title.length>120||description.length<3||description.length>1500||url.protocol!=='https:'||url.username||url.password||url.href.length>1000||!Number.isInteger(rewardMinor)||rewardMinor<1||rewardMinor>1000000)fail('INVALID_TASK');
    const offset=21600000,day=86400000,expiresAtMs=(Math.floor((now+offset)/day)+1)*day-offset;
    const task={schemaVersion:2,title,description,url:url.href,rewardMinor,reward:rewardMinor/100,expiresAtMs,createdAt:now,createdBy:adminUid};
    const tx=await store.transaction('tasks/'+id,current=>current===null?task:undefined);
    if(!tx.committed)fail('TASK_ALREADY_EXISTS',409);
    return {ok:true,id,task};
  }
  if (action==='reviewSubmission') {
    if(!validId(body.id)||typeof body.approved!=='boolean')fail('INVALID_SUBMISSION_REVIEW');
    const id=body.id,approved=body.approved,reason=approved?'':String(body.reason||'').trim();
    if(!approved&&(reason.length<3||reason.length>300))fail('INVALID_REJECTION_REASON');
    const path='submissions/'+id;
    const claim=await store.transaction(path,current=>{
      if(!current)fail('SUBMISSION_NOT_FOUND',404);
      if(current.status==='approved'||current.status==='rejected')fail('SUBMISSION_ALREADY_REVIEWED',409);
      if(current.status==='reviewing'&&current.reviewAction!== (approved?'approve':'reject'))fail('SUBMISSION_REVIEW_CONFLICT',409);
      if(current.status==='reviewing')return undefined;
      if(current.status!=='pending'||current.schemaVersion!==2)fail('SUBMISSION_INVALID',409);
      return {...current,status:'reviewing',reviewAction:approved?'approve':'reject',reviewStartedBy:adminUid,reviewStartedAt:now};
    });
    const record=claim.snapshot;if(!record)fail('SUBMISSION_NOT_FOUND',404);
    if(approved){
      const uid=record.uid,minor=record.rewardMinor;
      if(!validId(uid)||!Number.isInteger(minor)||minor<1||minor>1000000||record.reward!==minor/100)fail('SUBMISSION_INVALID',409);
      const credit=await store.transaction('users/'+uid,user=>{
        if(!user||typeof user!=='object'||Array.isArray(user))fail('USER_NOT_FOUND',404);
        const ledger=user.taskRewardLedger&&typeof user.taskRewardLedger==='object'?user.taskRewardLedger:{};
        if(ledger[id])return undefined;
        const balance=Number(user.balance),tasks=Number(user.tasks||0);
        if(!Number.isFinite(balance)||balance<0||!Number.isInteger(tasks)||tasks<0)fail('USER_BALANCE_INVALID',409);
        return {...user,balance:Number((balance+minor/100).toFixed(2)),tasks:tasks+1,lastTaskRewardId:id,taskRewardLedger:{...ledger,[id]:{amount:minor/100,adminUid,creditedAt:now}}};
      });
      if(!credit.committed&&!credit.snapshot?.taskRewardLedger?.[id])fail('TASK_REWARD_CREDIT_FAILED',503);
    }
    const final=await store.transaction(path,current=>{
      if(!current)fail('SUBMISSION_NOT_FOUND',404);
      if(current.status==='approved'||current.status==='rejected')return undefined;
      if(current.status!=='reviewing'||current.reviewAction!==(approved?'approve':'reject'))fail('SUBMISSION_REVIEW_CONFLICT',409);
      const next={...current,status:approved?'approved':'rejected',reviewedBy:adminUid,reviewedAt:now,rejectionReason:reason,rewardCredited:approved};
      delete next.reviewAction;delete next.reviewStartedBy;delete next.reviewStartedAt;
      return next;
    });
    return {ok:true,status:final.snapshot?.status|| (approved?'approved':'rejected')};
  }
  if (action==='reviewPayment') {
    const kind=body.kind,id=body.id,approve=body.approve===true,reason=String(body.reason||'').trim();
    if(!['deposits','bots'].includes(kind)||!validId(id)||(!approve&&(reason.length<3||reason.length>300)))fail('INVALID_PAYMENT_REVIEW');
    const collection=kind==='bots'?'botPurchaseRequests':'walletDeposits',path=collection+'/'+id;
    const existing=await store.get(path);if(!existing)fail('PAYMENT_REQUEST_NOT_FOUND',404);
    if(approve&&kind==='deposits'&&(existing.type!=='bKash'||!Number.isInteger(Number(existing.amount))||Number(existing.amount)<100||Number(existing.amount)>50000))fail('DEPOSIT_INVALID',409);
    const botPackages={pulse:{name:'AI Pulse Bot v2',price:50,target:80,bonus:.10},quantum:{name:'Quantum Core Pro',price:100,target:160,bonus:.20},neural:{name:'Neural Matrix Bot',price:200,target:320,bonus:.40},cyber:{name:'Cyber Forge Titan',price:300,target:480,bonus:.60},apex:{name:'Apex Sentinel AI',price:500,target:800,bonus:1}};
    if(approve&&kind==='bots'){
      const pkg=botPackages[existing.botId];if(!pkg||Number(existing.amount)!==pkg.price||existing.paymentMethod!=='bKash')fail('BOT_PURCHASE_INVALID',409);
      if(existing.referrerUid){if(!validId(existing.referrerUid)||existing.referrerUid===existing.uid||!/^[0-9]{8}$/.test(String(existing.referrerCode||'')))fail('REFERRER_INVALID',409);const refNode=await store.get('users/'+existing.referrerUid),refProfile=refNode?.profile&&typeof refNode.profile==='object'?refNode.profile:refNode;if(!refProfile||String(refProfile.collectorId||'')!==String(existing.referrerCode))fail('REFERRER_INVALID',409);}
    }
    const claim=await store.transaction(path,current=>{
      if(!current)fail('PAYMENT_REQUEST_NOT_FOUND',404);
      if(current.status==='approved'||current.status==='rejected')fail('PAYMENT_ALREADY_REVIEWED',409);
      if(current.status==='reviewing'&&current.reviewAction!==(approve?'approve':'reject'))fail('PAYMENT_REVIEW_CONFLICT',409);
      if(current.status==='reviewing')return undefined;
      if(current.status!=='pending')fail('PAYMENT_INVALID_STATUS',409);
      return {...current,status:'reviewing',reviewAction:approve?'approve':'reject',reviewStartedBy:adminUid,reviewStartedAt:now};
    });
    const record=claim.snapshot;if(!record)fail('PAYMENT_REQUEST_NOT_FOUND',404);
    if(!approve){
      const final=await store.transaction(path,current=>current?.status==='reviewing'?{...current,status:'rejected',reviewedBy:adminUid,reviewedAt:now,rejectionReason:reason}:undefined);
      return {ok:true,status:final.snapshot?.status||'rejected'};
    }
    const uid=record.uid;if(!validId(uid))fail('PAYMENT_USER_INVALID',409);
    const userTx=await store.transaction('users/'+uid,user=>{
      if(!user||typeof user!=='object'||Array.isArray(user))fail('USER_NOT_FOUND',404);
      const ledger=user.paymentReviewLedger&&typeof user.paymentReviewLedger==='object'?user.paymentReviewLedger:{};
      if(ledger[id])return undefined;
      const profile=user.profile&&typeof user.profile==='object'?user.profile:user;
      const balance=Number(user.balance);
      if(!Number.isFinite(balance)||balance<0)fail('USER_BALANCE_INVALID',409);
      if(kind==='deposits'){
        const amount=Number(record.amount);
        if(record.type!=='bKash'||!Number.isInteger(amount)||amount<100||amount>50000)fail('DEPOSIT_INVALID',409);
        return {...user,balance:Number((balance+amount).toFixed(2)),paymentReviewLedger:{...ledger,[id]:{kind,amount,adminUid,creditedAt:now}}};
      }
      const packages={pulse:{name:'AI Pulse Bot v2',price:50,target:80,bonus:.10},quantum:{name:'Quantum Core Pro',price:100,target:160,bonus:.20},neural:{name:'Neural Matrix Bot',price:200,target:320,bonus:.40},cyber:{name:'Cyber Forge Titan',price:300,target:480,bonus:.60},apex:{name:'Apex Sentinel AI',price:500,target:800,bonus:1}};
      const pkg=packages[record.botId];
      if(!pkg||Number(record.amount)!==pkg.price||record.paymentMethod!=='bKash')fail('BOT_PURCHASE_INVALID',409);
      const unlocked=profile.unlockedBots??[];
      const bound=profile.purchaseReferrerUid||profile.referredByUid||profile.referrerUid||'';
      if(bound&&bound!==record.referrerUid)fail('REFERRER_INVALID',409);
      const currentUsd=profile.usdBalance===undefined?0:profile.usdBalance;
      if(typeof currentUsd!=='number'||!Number.isFinite(currentUsd)||currentUsd<0)fail('USER_USD_BALANCE_INVALID',409);
      if(!Array.isArray(unlocked)||unlocked.includes(record.botId))fail('BOT_ALREADY_UNLOCKED',409);
      const next={...user,paymentReviewLedger:{...ledger,[id]:{kind,adminUid,creditedAt:now}}};
      const nextProfile={...profile,usdBalance:Number((currentUsd+pkg.bonus).toFixed(2)),unlockedBots:[...unlocked,record.botId],lastBotPurchaseId:id,purchaseReferrerUid:record.referrerUid||'',purchaseReferrerCode:record.referrerCode||'',updatedAt:now};
      if(user.profile&&typeof user.profile==='object')next.profile=nextProfile;else Object.assign(next,nextProfile);
      next.botMining={...(user.botMining||{}),[record.botId]:{botId:record.botId,botName:pkg.name,durationDays:30,targetReward:pkg.target,earnedReward:0,status:'running',startedAt:now,purchaseId:id}};
      return next;
    });
    if(!userTx.committed&&!userTx.snapshot?.paymentReviewLedger?.[id])fail('PAYMENT_CREDIT_FAILED',503);
    if(kind==='bots'&&record.referrerUid){
      const refUid=record.referrerUid,commission=Number(record.amount)/20;
      if(!validId(refUid)||refUid===uid||!/^[0-9]{8}$/.test(String(record.referrerCode||'')))fail('REFERRER_INVALID',409);
      const refTx=await store.transaction('users/'+refUid,referrer=>{
        if(!referrer||typeof referrer!=='object'||Array.isArray(referrer))fail('REFERRER_NOT_FOUND',409);
        const p=referrer.profile&&typeof referrer.profile==='object'?referrer.profile:referrer;
        if(String(p.collectorId||'')!==String(record.referrerCode))fail('REFERRER_INVALID',409);
        const ledger=referrer.referralCreditLedger&&typeof referrer.referralCreditLedger==='object'?referrer.referralCreditLedger:{};
        if(ledger[id])return undefined;
        const b=Number(referrer.balance);if(!Number.isFinite(b)||b<0)fail('REFERRER_BALANCE_INVALID',409);
        const next={...referrer,balance:Number((b+commission).toFixed(2)),referralCreditLedger:{...ledger,[id]:{amount:commission,creditedAt:now}}};
        const np={...p,referralEarnings:Number((Number(p.referralEarnings||0)+commission).toFixed(2)),lastReferralRewardId:id,updatedAt:now};
        if(referrer.profile&&typeof referrer.profile==='object')next.profile=np;else Object.assign(next,np);
        return next;
      });
      if(!refTx.committed&&!refTx.snapshot?.referralCreditLedger?.[id])fail('REFERRAL_CREDIT_FAILED',503);
    }
    const final=await store.transaction(path,current=>{
      if(!current)fail('PAYMENT_REQUEST_NOT_FOUND',404);
      if(current.status==='approved')return undefined;
      if(current.status!=='reviewing'||current.reviewAction!=='approve')fail('PAYMENT_REVIEW_CONFLICT',409);
      const next={...current,status:'approved',reviewedBy:adminUid,reviewedAt:now};
      if(kind==='bots'){next.usdBonus=Number(({pulse:.10,quantum:.20,neural:.40,cyber:.60,apex:1})[current.botId]||0);next.usdBonusCredited=true;}
      delete next.reviewAction;delete next.reviewStartedBy;delete next.reviewStartedAt;
      return next;
    });
    return {ok:true,status:final.snapshot?.status||'approved'};
  }
  if (action==='generateRewardCodes') {
    const type=body.rewardType,bot=type==='bot'?body.botId:'';
    const amount=type==='bot'?0:Number(body.amount),minor=Math.round(amount*100);
    const minutes=Number(body.minutes),maxClaims=Number(body.maxClaims),count=Number(body.count||1);
    const bots={pulse:true,quantum:true,neural:true,cyber:true,apex:true};
    if(!['bot','BDT','USD'].includes(type)||(type==='bot'?!bots[bot]:!Number.isSafeInteger(minor)||minor<1||minor>100000000||Math.abs(amount*100-minor)>.000001)||!Number.isInteger(minutes)||minutes<1||minutes>30||!Number.isInteger(maxClaims)||maxClaims<1||maxClaims>10000||!Number.isInteger(count)||count<1||count>5)fail('INVALID_REWARD_CODE_OPTIONS');
    const codes=[];
    for(let i=0;i<count;i++){
      const bytes=new Uint8Array(10);crypto.getRandomValues(bytes);
      const code='TRH-'+Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('').toUpperCase();
      const value={code,rewardType:type,amountMinor:minor,botId:bot,maxClaims,claimedCount:0,active:true,expiresAtMs:now+minutes*60000,createdBy:adminUid,createdAt:now,lastClaimUid:'',lastClaimAt:null};
      if(await store.createIfAbsent('rewardCodes/'+code,value))codes.push(code);else i--;
    }
    return {ok:true,codes};
  }
  if (action==='list') {
    const name=body.collection;
    if (!COLLECTIONS.has(name)) fail('COLLECTION_NOT_ALLOWED');
    const node=await store.get(name)||{};
    if (!node || typeof node!=='object' || Array.isArray(node)) fail('DATA_INVALID',503);
    return {ok:true,rows:Object.entries(node).filter(([,v])=>v&&typeof v==='object'&&!Array.isArray(v)).map(([id,value])=>({...value,id}))};
  }
  if (action==='getSetting') {
    if (!['paymentSettings','transactionControls','adSettings','publicConfig'].includes(body.key)) fail('SETTING_NOT_ALLOWED');
    const value=await store.get('appSettings/'+body.key);
    return {ok:true,value:value||(body.key==='adSettings'?{active:false,rewardMinor:100,dailyLimit:50,currency:'BDT'}:{})};
  }
  if (action==='saveAdSettings') {
    const active=body.active===true;
    const rewardMinor=Number(body.rewardMinor),dailyLimit=Number(body.dailyLimit);
    if(typeof body.active!=='boolean'||!Number.isInteger(rewardMinor)||rewardMinor<1||rewardMinor>10000||!Number.isInteger(dailyLimit)||dailyLimit<1||dailyLimit>500)fail('INVALID_AD_SETTINGS');
    const value={active,rewardMinor,dailyLimit,currency:'BDT',updatedAt:now,updatedBy:adminUid};
    const tx=await store.transaction('appSettings/adSettings',current=>({...((current&&typeof current==='object'&&!Array.isArray(current))?current:{}),...value}));
    return {ok:true,value:tx.snapshot};
  }
  if (action==='savePublicConfig') {
    const active=body.active;
    const noticeTitle=typeof body.noticeTitle==='string'?body.noticeTitle.trim():'';
    const notice=typeof body.notice==='string'?body.notice.trim():'';
    if(typeof active!=='boolean'||noticeTitle.length>60||notice.length>300)fail('INVALID_PUBLIC_CONFIG');
    const tx=await store.transaction('appSettings/publicConfig',current=>{
      const prior=current&&typeof current==='object'&&!Array.isArray(current)?current:{};
      return {...prior,active,noticeTitle,notice,updatedAt:now,updatedBy:adminUid};
    });
    return {ok:true,value:tx.snapshot};
  }
  if (action==='savePaymentSettings') {
    const number=typeof body.bkashNumber==='string'?body.bkashNumber.trim():'';
    const instructions=typeof body.instructions==='string'?body.instructions.trim():'';
    const active=body.active===true;
    if ((number&&!/^01[3-9][0-9]{8}$/.test(number)) || (active&&!number) || instructions.length>600) fail('INVALID_PAYMENT_SETTINGS');
    const value={bkashNumber:number,instructions,active,updatedAt:now,updatedBy:adminUid};
    const tx=await store.transaction('appSettings/paymentSettings',current=>({...((current&&typeof current==='object'&&!Array.isArray(current))?current:{}),...value}));
    return {ok:true,value:tx.snapshot};
  }
  if (action==='setMaintenance') {
    if (typeof body.enabled!=='boolean') fail('INVALID_MAINTENANCE_SETTING');
    const tx=await store.transaction('appSettings/transactionControls',current=>({...((current&&typeof current==='object'&&!Array.isArray(current))?current:{}),maintenance:body.enabled,updatedAt:now,updatedBy:adminUid}));
    return {ok:true,value:tx.snapshot};
  }
  if (action==='removeCommunityPost') {
    if (!validId(body.id)) fail('INVALID_POST_ID');
    const tx=await store.transaction('communityPosts/'+body.id,current=>current===null?undefined:null);
    return {ok:true,removed:tx.committed||tx.snapshot===null};
  }
  if (action==='toggleRewardCode') {
    const code=typeof body.code==='string'?body.code.trim().toUpperCase():'';
    if (!/^TRH-[A-F0-9]{20}$/.test(code)) fail('INVALID_REWARD_CODE');
    const tx=await store.transaction('rewardCodes/'+code,current=>{
      if (!current || typeof current!=='object' || typeof current.active!=='boolean') fail('REWARD_CODE_NOT_FOUND',404);
      return {...current,active:!current.active,updatedAt:now,updatedBy:adminUid};
    });
    return {ok:true,active:tx.snapshot.active};
  }
  if (action==='deleteTask') {
    if (!validId(body.id)) fail('INVALID_TASK_ID');
    const tx=await store.transaction('tasks/'+body.id,current=>current===null?undefined:null);
    return {ok:true,removed:tx.committed||tx.snapshot===null};
  }
  fail('INVALID_ADMIN_DATA_ACTION');
}
