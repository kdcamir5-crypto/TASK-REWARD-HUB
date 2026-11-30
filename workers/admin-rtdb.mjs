'use strict';

const COLLECTIONS = new Set([
  'walletDeposits', 'submissions', 'botPurchaseRequests',
  'botRedeemCodes', 'rewardCodes', 'tasks', 'communityPosts'
]);
const fail = (code, status=400) => { const error=new Error(code); error.code=code; error.status=status; throw error; };
const validId = value => typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

export async function adminDataAction(body, adminUid, store, now=Date.now()) {
  if (!body || typeof body!=='object' || Array.isArray(body)) fail('INVALID_REQUEST');
  const action=body.action;
  if (action==='list') {
    const name=body.collection;
    if (!COLLECTIONS.has(name)) fail('COLLECTION_NOT_ALLOWED');
    const node=await store.get(name)||{};
    if (!node || typeof node!=='object' || Array.isArray(node)) fail('DATA_INVALID',503);
    return {ok:true,rows:Object.entries(node).filter(([,v])=>v&&typeof v==='object'&&!Array.isArray(v)).map(([id,value])=>({...value,id}))};
  }
  if (action==='getSetting') {
    if (!['paymentSettings','transactionControls'].includes(body.key)) fail('SETTING_NOT_ALLOWED');
    return {ok:true,value:await store.get('appSettings/'+body.key)||{}};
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
