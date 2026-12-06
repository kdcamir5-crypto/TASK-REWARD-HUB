/* One-time cleanup of retired local-only progress data. */
try{for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key&&key.startsWith('trh_daily_streak_v1:'))localStorage.removeItem(key);}}catch(_){}

/* ---- Global handling: expired session, rate limit, offline, broken images ---- */
(function(){
 const nativeFetch=typeof window.fetch==='function'?window.fetch.bind(window):null;
 let expiredShown=false,lastOffline=0;
 function showExpired(){
  if(expiredShown)return;expiredShown=true;
  const box=document.createElement('div');
  box.setAttribute('role','alertdialog');
  box.style.cssText='position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,.72);display:flex;align-items:center;justify-content:center;padding:24px';
  box.innerHTML='<div style="background:#fff;border-radius:18px;padding:22px;max-width:340px;text-align:center;font-family:inherit"><div style="font-size:34px">⏱️</div><h3 style="margin:8px 0">সেশনের মেয়াদ শেষ</h3><p style="color:#586579;font-size:14px;line-height:1.6;margin:0 0 16px">নিরাপত্তার জন্য অ্যাপটি বন্ধ করে Telegram থেকে আবার খুলুন।</p><button type="button" id="session-close" style="border:0;border-radius:12px;background:#1d56e8;color:#fff;font:inherit;font-weight:700;padding:12px 22px;cursor:pointer">অ্যাপ বন্ধ করুন</button></div>';
  document.body.appendChild(box);
  box.querySelector('#session-close').addEventListener('click',function(){try{window.Telegram.WebApp.close();}catch(_){location.reload();}});
 }
 if(nativeFetch)window.fetch=async function(input,init){
  const url=typeof input==='string'?input:(input&&input.url)||'';
  const isWorker=url.indexOf('task-reward-hub-telegram-auth')>-1;
  try{
   const response=await nativeFetch(input,init);
   if(isWorker&&!response.ok){
    response.clone().json().then(function(d){
     if(d&&d.code==='TELEGRAM_EXPIRED')showExpired();
     else if(d&&d.code==='RATE_LIMITED'&&typeof toast==='function')toast('অনেকবার চেষ্টা করা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।');
    }).catch(function(){});
   }
   return response;
  }catch(error){
   if(isWorker&&error&&error.name!=='AbortError'&&Date.now()-lastOffline>8000){lastOffline=Date.now();if(typeof toast==='function')toast('ইন্টারনেট সংযোগ পরীক্ষা করুন।');}
   throw error;
  }
 };
 // Any image that fails to load (for example a blocked external host) falls back to a neutral placeholder once.
 window.addEventListener('error',function(e){
  const t=e.target;
  if(!t||t.tagName!=='IMG'||t.dataset.fallbackDone)return;
  t.dataset.fallbackDone='1';
  t.src='data:image/svg+xml;utf8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#e8eefb"/><circle cx="32" cy="26" r="9" fill="#9bb3ec"/><path d="M12 56c2-12 12-18 20-18s18 6 20 18z" fill="#9bb3ec"/></svg>');
 },true);
})();
function openLegal(page){
 const url=new URL(page,window.location.href).href;
 try{const tg=window.Telegram&&window.Telegram.WebApp;if(tg&&typeof tg.openLink==='function'){tg.openLink(url);return;}}catch(_){}
 window.open(url,'_blank','noopener');
}

/* Replace these two values with your own official support links. */
let WHATSAPP_URL='https://wa.me/qr/JW6QP24HJU6MO1';
let TELEGRAM_URL='https://t.me/Kdcariyan1';
function toggleGlobalSupport(force){const root=document.getElementById('global-support-widget');if(!root)return;const open=typeof force==='boolean'?force:!root.classList.contains('is-open');root.classList.toggle('is-open',open);const avatar=root.querySelector('.gs-avatar');if(avatar)avatar.setAttribute('aria-expanded',String(open));}
function openSupportContact(channel){const url=channel==='whatsapp'?WHATSAPP_URL:TELEGRAM_URL;const placeholder=url.includes('XXXXXXXXX')||url.includes('YourSupportUsername');if(placeholder){toast(channel==='whatsapp'?'কোডে WHATSAPP_URL-এ আপনার নম্বর বসান':'কোডে TELEGRAM_URL-এ আপনার ইউজারনেম বসান');return;}window.open(url,'_blank','noopener,noreferrer');}
document.addEventListener('keydown',function(event){if(event.key==='Escape')toggleGlobalSupport(false);});

let userTaskLoadBusy=false,userTaskSubmitBusy=false;
function escapeTaskHtml(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
function renderUserTasks(data,rootId){
 const root=document.getElementById(rootId||'user-task-list');if(!root)return;
 const submitted=new Map((data.submissions||[]).map(item=>[item.taskId,item]));
 const tasks=(Array.isArray(data.tasks)?data.tasks:[]).filter(task=>!submitted.has(task.id));
 const taskCards=tasks.map(task=>{
  const id=escapeTaskHtml(task.id),title=escapeTaskHtml(task.title),description=escapeTaskHtml(task.description),reward=(Number(task.rewardMinor||0)/100).toFixed(2);
  const url=String(task.url||'');
  if(!/^https:\/\//i.test(url))return '';
  return '<article class="user-task-card"><div class="user-task-top"><div class="user-task-logo">📋</div><div class="user-task-name">'+title+'</div><div class="user-task-reward">৳ '+reward+'</div></div><p style="white-space:pre-wrap;overflow-wrap:anywhere;color:#586579;font-size:12px;line-height:1.6;margin:10px 2px">'+description+'</p><button class="user-task-join" type="button" data-task-open="'+escapeTaskHtml(url)+'">↗　কাজটি খুলুন</button><label style="display:block;font-size:12px;font-weight:800;margin:12px 2px 6px" for="task-proof-'+(rootId||'x')+'-'+id+'">কাজের প্রমাণ / Proof</label><textarea id="task-proof-'+(rootId||'x')+'-'+id+'" data-task-proof="'+id+'" rows="3" maxlength="1500" placeholder="কাজ সম্পন্ন করার প্রমাণ লিখুন বা প্রয়োজনীয় তথ্য দিন" style="width:100%;box-sizing:border-box;border:1px solid #d8e0eb;border-radius:12px;padding:11px;font:inherit;font-size:12px"></textarea><button class="user-task-join" type="button" data-task-submit="'+id+'" style="margin-top:9px;background:#16834b">Proof জমা দিন</button></article>';
 }).join('');
 const history=(data.submissions||[]).map(item=>{
  const status=item.status==='approved'?'অনুমোদিত':item.status==='rejected'?'বাতিল':'যাচাইয়ের অপেক্ষায়';
  const color=item.status==='approved'?'#16834b':item.status==='rejected'?'#c43d4b':'#b7791f';
  return '<div class="user-task-card"><strong>'+escapeTaskHtml(item.taskId)+'</strong><p style="margin:8px 0;color:'+color+';font-weight:800">'+status+'</p>'+(item.rejectionReason?'<p>'+escapeTaskHtml(item.rejectionReason)+'</p>':'')+'</div>';
 }).join('');
 root.innerHTML=(taskCards||'<div class="empty-state">এখন কোনো নতুন কাজ নেই। পরে আবার দেখুন।</div>')+(history?'<h3 style="margin:20px 2px 10px">আপনার জমা দেওয়া কাজ</h3>'+history:'');
}
async function loadUserTasks(rootId){
 rootId=rootId||'user-task-list';
 const root=document.getElementById(rootId),tg=window.Telegram&&window.Telegram.WebApp;
 if(userTaskLoadBusy)return;
 if(!tg?.initData){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">Telegram Mini App থেকে খুললে কাজের তালিকা দেখা যাবে।</p>';return;}
 userTaskLoadBusy=true;if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#718096">কাজের তালিকা লোড হচ্ছে…</p>';
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/tasks/list',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData}),cache:'no-store'});
  const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.code||'TASKS_LOAD_FAILED');
  renderUserTasks(data,rootId);
 }catch(error){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">কাজের তালিকা লোড হয়নি। আবার চেষ্টা করুন।</p><button class="user-task-join" type="button" data-task-refresh>আবার চেষ্টা করুন</button>';}
 finally{userTaskLoadBusy=false;}
}
async function submitUserTaskProof(id,button,rootId){
 if(userTaskSubmitBusy)return;
 const tg=window.Telegram&&window.Telegram.WebApp,field=button?.closest('.user-task-card')?.querySelector('[data-task-proof]'),proof=field?.value.trim()||'';
 if(!tg?.initData){toast('Telegram Mini App থেকে আবার খুলুন');return;}
 if(proof.length<3){toast('কাজের প্রমাণ লিখুন');field?.focus();return;}
 userTaskSubmitBusy=true;if(button){button.disabled=true;button.textContent='জমা হচ্ছে…';}
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/tasks/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData,taskId:id,proof}),cache:'no-store'});
  const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.code||'TASK_SUBMIT_FAILED');
  toast('Proof জমা হয়েছে। Admin যাচাইয়ের অপেক্ষায় আছে।');await loadUserTasks(rootId);
 }catch(error){const messages={SUBMISSION_ALREADY_EXISTS:'এই কাজের proof আগেই জমা দিয়েছেন।',TASK_EXPIRED:'এই কাজের সময় শেষ হয়েছে।',TASK_NOT_FOUND:'কাজটি আর পাওয়া যাচ্ছে না.'};toast(messages[error.message]||'Proof জমা দেওয়া যায়নি।');}
 finally{userTaskSubmitBusy=false;if(button){button.disabled=false;button.textContent='Proof জমা দিন';}}
}
['user-task-list','micro-task-list'].forEach(listId=>document.getElementById(listId)?.addEventListener('click',event=>{
 const open=event.target.closest('[data-task-open]'),submit=event.target.closest('[data-task-submit]'),refresh=event.target.closest('[data-task-refresh]');
 if(open){const url=open.dataset.taskOpen;if(window.Telegram?.WebApp?.openLink)window.Telegram.WebApp.openLink(url);else window.open(url,'_blank','noopener,noreferrer');}
 if(submit)submitUserTaskProof(submit.dataset.taskSubmit,submit,listId);
 if(refresh)loadUserTasks(listId);
}));
function go(page){document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id===page));const navPage=(page==='usertask'?'home':(['withdraw','spin','refer','history','collection-history'].includes(page)?'wallet':page));document.querySelectorAll('.nav-item').forEach(n=>n.classList.toggle('active',n.dataset.page===navPage));if(page==='refer')initReferralPage();if(page==='usertask')loadUserTasks('user-task-list');if(page==='microjob')loadUserTasks('micro-task-list');if(page==='history')loadHistory();if(page==='collection-history')loadCollectionHistory();if(page==='wallet')loadWalletOverview();if(page==='ads')refreshAdsStatus();window.scrollTo({top:0,behavior:'instant'});}
let selectedWithdrawMethod='bkash';let selectedWithdrawPackage='';
function selectWithdrawMethod(method){selectedWithdrawMethod=method;document.querySelectorAll('.withdraw-method').forEach(b=>b.classList.toggle('selected',b.dataset.method===method));const label=document.getElementById('withdraw-number-label');const input=document.getElementById('withdraw-number');const sub=document.querySelector('.withdraw-sub');if(method==='nagad'){label.textContent='Nagad Number';input.placeholder='01XXXXXXXXXX';sub.textContent='Cash out to Nagad';}else{label.textContent='bKash Number';input.placeholder='01XXXXXXXXXX';sub.textContent='Cash out to bKash';}}
function selectWithdrawPackage(amount){selectedWithdrawPackage=amount;document.querySelectorAll('.withdraw-package').forEach(b=>b.classList.toggle('selected',b.dataset.package===amount));}
let withdrawSubmitting=false;
async function submitWithdrawRequest(){
 if(withdrawSubmitting)return;
 const name=document.getElementById('withdraw-name').value.trim();
 const number=document.getElementById('withdraw-number').value.trim();
 if(!name){toast('আপনার নাম লিখুন');return;}
 if(!/^01[3-9]\d{8}$/.test(number)){toast('সঠিক ১১ সংখ্যার মোবাইল নম্বর দিন');return;}
 if(!selectedWithdrawPackage){toast('একটি প্যাকেজ নির্বাচন করুন');return;}
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(!tg||!tg.initData){toast('Telegram Mini App থেকে আবার খুলুন');return;}
 const button=document.querySelector('.withdraw-submit');
 withdrawSubmitting=true;if(button){button.disabled=true;button.textContent='অনুরোধ পাঠানো হচ্ছে…';}
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/withdraw',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData,accountName:name,accountNumber:number,method:selectedWithdrawMethod,packageId:selectedWithdrawPackage}),cache:'no-store'});
  const result=await response.json();
  if(!response.ok||!result.ok){throw new Error(result.code||'WITHDRAWAL_FAILED');}
  if(typeof result.balance==='number')renderAccountBalance(result.balance);
  selectedWithdrawPackage='';document.querySelectorAll('.withdraw-package').forEach(b=>b.classList.remove('selected'));
  toast('উত্তোলনের অনুরোধ জমা হয়েছে। পেমেন্ট যাচাইয়ের অপেক্ষায় আছে।');
 }catch(error){
  {const messages={WITHDRAWAL_ALREADY_PENDING:'আগের উত্তোলনের অনুরোধ এখনও চলছে। সেটি শেষ হলে নতুন অনুরোধ করুন।',RATE_LIMITED:'অনেকবার চেষ্টা করা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',TELEGRAM_EXPIRED:'সেশনের মেয়াদ শেষ। অ্যাপ বন্ধ করে আবার খুলুন।',INSUFFICIENT_BALANCE:'আপনার ব্যালেন্স এই প্যাকেজের জন্য যথেষ্ট নয়।',TELEGRAM_NOT_LINKED:'আপনার Telegram অ্যাকাউন্টটি সংযুক্ত নেই।',INVALID_WITHDRAWAL:'উত্তোলনের তথ্য সঠিক নয়।',WITHDRAWAL_CHECKING:'অনুরোধ যাচাই করা যাচ্ছে না। ব্যালেন্স পরীক্ষা করে আবার চেষ্টা করুন।'};
  toast(messages[error?.message]||'উত্তোলনের অনুরোধ পাঠানো যায়নি। পরে আবার চেষ্টা করুন।');
  }
 }finally{
  withdrawSubmitting=false;if(button){button.disabled=false;button.textContent='Withdraw Now';}
 }
}

let spinBalance=0,spinBusy=false,spinRotation=0,spinFreeAvailable=false,spinStatusLoaded=false;
const spinValues=[0.1,0.2,0.5,0.7,1,0.8,0,5],spinNames=['আপনি'];
function setSpinAvailability(available,claimed){
 spinFreeAvailable=!!available;
 const free=document.getElementById('spin-free'),status=document.getElementById('spin-free-status');
 if(free)free.textContent=available?'1':'0';
 if(status)status.textContent=available?'ফ্রি স্পিন রেডি':'আজকের স্পিন সম্পন্ন';
 const now=document.getElementById('spin-now'),center=document.getElementById('spin-center');
 if(now)now.disabled=!available;
 if(center)center.disabled=!available;
}
async function loadDailySpinStatus(){
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(!tg?.initData)return;
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/spin/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData}),cache:'no-store'});
  const result=await response.json();
  if(!response.ok||!result.ok||typeof result.balance!=='number')throw new Error(result.code||'SPIN_STATUS_FAILED');
  spinBalance=result.balance;renderAccountBalance(result.balance);
  const balance=document.getElementById('spin-balance');if(balance)balance.textContent=result.balance.toFixed(2)+' Taka';
  setSpinAvailability(result.available,result.claimed);spinStatusLoaded=true;
 }catch(error){
  setSpinAvailability(false,false);
  const status=document.getElementById('spin-free-status');if(status)status.textContent='স্ট্যাটাস লোড হয়নি';
  console.warn('Spin status failed:',error?.message||'unknown');
 }
}
async function playSpin(){
 if(spinBusy)return;
 if(!spinStatusLoaded){toast('স্পিনের অবস্থা যাচাই হচ্ছে, একটু অপেক্ষা করুন');await loadDailySpinStatus();return;}
 if(!spinFreeAvailable){toast('আজকের ফ্রি স্পিন ব্যবহার করা হয়েছে');return;}
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(!tg?.initData){toast('Telegram Mini App থেকে আবার খুলুন');return;}
 spinBusy=true;
 const now=document.getElementById('spin-now'),center=document.getElementById('spin-center'),wheel=document.getElementById('spin-wheel');
 if(now)now.disabled=true;if(center)center.disabled=true;
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/spin/claim',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData}),cache:'no-store'});
  const result=await response.json();
  if(!response.ok||!result.ok||!Number.isInteger(result.rewardIndex)||typeof result.prize!=='number'||typeof result.balance!=='number')throw new Error(result.code||'SPIN_CLAIM_FAILED');
  if(result.alreadyClaimed){spinBalance=result.balance;renderAccountBalance(result.balance);const balance=document.getElementById('spin-balance');if(balance)balance.textContent=result.balance.toFixed(2)+' Taka';setSpinAvailability(false,true);toast('আজকের স্পিন ইতোমধ্যে ব্যবহার করা হয়েছে');return;}
  const winIndex=result.rewardIndex,prize=result.prize,target=(360-(winIndex*45+22.5)+360)%360;
  spinRotation+=1800+target-(spinRotation%360);if(wheel)wheel.style.transform='rotate('+spinRotation+'deg)';
  await new Promise(resolve=>setTimeout(resolve,5100));
  spinBalance=result.balance;renderAccountBalance(result.balance);
  const balance=document.getElementById('spin-balance');if(balance)balance.textContent=result.balance.toFixed(2)+' Taka';
  const who='আপনি',initial=document.getElementById('spin-winner-initial'),winner=document.getElementById('spin-winner-text');
  if(initial)initial.textContent='আপ';if(winner)winner.textContent='আপনি স্পিনে পেয়েছেন '+prize+' Taka';
  setSpinAvailability(false,true);toast('অভিনন্দন! আপনি '+prize+' Taka পেয়েছেন');
 }catch(error){
  console.warn('Spin claim failed:',error?.message||'unknown');
  toast(error?.message==='SPIN_ALREADY_CLAIMED'?'আজকের স্পিন ইতোমধ্যে ব্যবহার করা হয়েছে':'স্পিন সম্পন্ন হয়নি। আবার চেষ্টা করুন');
  await loadDailySpinStatus();
 }finally{
  spinBusy=false;
  if(spinFreeAvailable){if(now)now.disabled=false;if(center)center.disabled=false;}
 }
}

function getReferralLink(){const user=window.Telegram&&window.Telegram.WebApp&&window.Telegram.WebApp.initDataUnsafe&&window.Telegram.WebApp.initDataUnsafe.user;const id=user&&user.id?String(user.id):'';if(!/^\d{5,20}$/.test(id))return '';return 'https://t.me/Taskrewardhub_bot?start=ref-'+encodeURIComponent(id);}
function initReferralPage(){const el=document.getElementById('refer-link-text');if(el)el.textContent=getReferralLink()||'Telegram Mini App থেকে খুলুন';}
async function copyReferralLink(){const link=getReferralLink();if(!link){toast('Telegram Mini App থেকে রেফারেল লিংক তৈরি করুন');return;}try{await navigator.clipboard.writeText(link);toast('রেফারেল লিংক কপি হয়েছে');}catch(e){const t=document.createElement('textarea');t.value=link;document.body.appendChild(t);t.select();try{document.execCommand('copy');toast('রেফারেল লিংক কপি হয়েছে');}catch(err){toast('লিংক কপি করা যায়নি');}t.remove();}}
function shareReferralLink(){const link=getReferralLink();if(!link){toast('Telegram Mini App থেকে রেফারেল লিংক তৈরি করুন');return;}const message='আমার রেফারেল লিংক দিয়ে TASK REWARD HUB-এ জয়েন করুন।';const share='https://t.me/share/url?url='+encodeURIComponent(link)+'&text='+encodeURIComponent(message);if(window.Telegram&&window.Telegram.WebApp&&window.Telegram.WebApp.openTelegramLink){window.Telegram.WebApp.openTelegramLink(share);}else{window.open(share,'_blank','noopener');}}

async function copyProfileId(){const id=document.querySelector(".vip-copy")?.dataset.telegramId||window.Telegram?.WebApp?.initDataUnsafe?.user?.id;if(!id){toast("Telegram Mini App থেকে খুলুন");return;}try{await navigator.clipboard.writeText(String(id));toast("User ID কপি হয়েছে");return;}catch(e0){}try{await navigator.clipboard.writeText(id);toast("User ID কপি হয়েছে");}catch(e){const t=document.createElement("textarea");t.value=id;document.body.appendChild(t);t.select();try{document.execCommand("copy");toast("User ID কপি হয়েছে");}catch(err){toast("ID কপি করা যায়নি");}t.remove();}}

/* Automatic Telegram identity and existing balance restoration. No OTP, password, or client Firebase login. */
const TELEGRAM_AUTH_WORKER='https://task-reward-hub-telegram-auth.kdcamir5.workers.dev';
function setBalanceStatus(label){
 document.querySelectorAll('.balance-amount').forEach(el=>el.textContent=label);
 document.querySelectorAll('.wallet-balance strong,.withdraw-balance strong').forEach(el=>el.textContent=label);
 document.querySelectorAll('.profile-balance strong').forEach(el=>el.textContent=label);
}
function renderAccountBalance(value){
 if(typeof value!=='number'||!Number.isFinite(value)||value<0)throw new Error('INVALID_BALANCE');
 const formatted=value.toFixed(2);
 document.querySelectorAll('.balance-amount').forEach(el=>el.textContent='৳'+formatted);
 document.querySelectorAll('.wallet-balance strong,.withdraw-balance strong').forEach(el=>el.textContent='৳ '+formatted);
 document.querySelectorAll('.profile-balance strong').forEach(el=>el.textContent=formatted);
}
function getIncomingReferralTelegramId(){
 const params=new URLSearchParams(window.location.search);
 let ref=params.get('ref')||'';
 const startParam=window.Telegram?.WebApp?.initDataUnsafe?.start_param;
 if(!ref&&typeof startParam==='string')ref=startParam.startsWith('ref-')?startParam.slice(4):startParam;
 return /^\d{5,20}$/.test(ref)?ref:null;
}
async function restoreTelegramAccount(){
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(!tg||!tg.initData||!tg.initDataUnsafe?.user||!Number.isSafeInteger(tg.initDataUnsafe.user.id)){setBalanceStatus('৳ --');return;}
 tg.ready();
 setBalanceStatus('লোড হচ্ছে…');
 try{
  const referrerTelegramId=getIncomingReferralTelegramId();
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData,...(referrerTelegramId?{referrerTelegramId}:{})}),cache:'no-store'});
  const result=await response.json();
  if(!response.ok||!result.ok||typeof result.balance!=='number'||!Number.isFinite(result.balance)||result.balance<0)throw new Error(result.code||'BALANCE_RESTORE_FAILED');
  renderAccountBalance(result.balance);
  applyAccountInfo(result,tg.initDataUnsafe.user);
 }catch(error){
  console.warn('Telegram balance restore failed:',error?.message||'unknown');
  setBalanceStatus('লোড হয়নি');
  toast('আপনার ব্যালেন্স লোড করা যায়নি।');
 }
}

/* ---- Live account data (profile, referral, wallet, history, public config) ---- */
const money=v=>'৳'+(Number(v)||0).toFixed(2);
const setText=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
let publicConfig={};
function applyReferralStats(data){
 const count=Number(data.referrals)||0,earn=Number(data.referralEarnings)||0,bonus=Number(data.bonusPerReferral)||0;
 setText('refer-total',String(count));setText('refer-income',earn.toFixed(2)+' Taka');
 setText('wallet-ref-count',count+' জন');setText('wallet-ref-income',money(earn));
 setText('home-bonus','♟ রেফার বোনাস '+money(earn).replace('.00',''));
 if(bonus>0){setText('refer-bonus-hero',bonus+' Taka');setText('refer-bonus-step',bonus+' Taka');}
}
function applyProfile(data,user){
 const tgName=[user?.first_name,user?.last_name].filter(Boolean).join(' ').trim();
 const name=(data.customName||tgName||'USER').trim();
 setText('profile-name',name.toUpperCase());setText('profile-avatar-name',name.toUpperCase());
 setText('profile-initial',(Array.from(name)[0]||'?').toUpperCase());
 if(user?.id){setText('profile-id','ID: '+user.id);const copy=document.querySelector('.vip-copy');if(copy)copy.dataset.telegramId=String(user.id);}
 if(data.memberSince){setText('profile-since','Member Since: '+new Date(data.memberSince).toLocaleDateString('en-US',{month:'short',year:'numeric'}));}
 const input=document.getElementById('name-input');if(input&&!input.value)input.value=data.customName||tgName;
}
function applyPublicConfig(config){
 publicConfig=config&&typeof config==='object'?config:{};
 if(publicConfig.telegramUrl)TELEGRAM_URL=publicConfig.telegramUrl;
 if(publicConfig.whatsappUrl)WHATSAPP_URL=publicConfig.whatsappUrl;
 const fb=document.getElementById('facebook-tile');if(fb)fb.style.display=publicConfig.facebookUrl?'':'none';
 const walletNotice=document.getElementById('wallet-notice');
 const hasNotice=!!(publicConfig.notice&&String(publicConfig.notice).trim());
 if(walletNotice)walletNotice.style.display=hasNotice?'block':'none';
 setText('wallet-notice-title',publicConfig.noticeTitle||'নোটিশ');
 setText('wallet-notice-text',hasNotice?publicConfig.notice:'');
}
function applyAccountInfo(result,user){applyReferralStats(result);applyProfile(result,user);applyPublicConfig(result.config);}
function openExternal(url){if(window.Telegram?.WebApp?.openLink)window.Telegram.WebApp.openLink(url);else window.open(url,'_blank','noopener,noreferrer');}
function openFacebook(){if(publicConfig.facebookUrl)openExternal(publicConfig.facebookUrl);}
function showNotice(){
 if(!publicConfig.notice){toast('কোনো নতুন নোটিফিকেশন নেই');return;}
 setText('notice-title',publicConfig.noticeTitle||'নোটিফিকেশন');setText('notice-text',publicConfig.notice);
 document.getElementById('notice-modal')?.classList.add('show');
}
function openNameModal(){
 if(!window.Telegram?.WebApp?.initData){toast('Telegram Mini App থেকে খুলুন');return;}
 document.getElementById('name-modal')?.classList.add('show');setTimeout(()=>document.getElementById('name-input')?.focus(),50);
}
function closeNameModal(){document.getElementById('name-modal')?.classList.remove('show');}
let nameSaving=false;
async function saveCustomName(){
 if(nameSaving)return;
 const input=document.getElementById('name-input'),button=document.getElementById('name-save'),tg=window.Telegram&&window.Telegram.WebApp;
 const name=(input?.value||'').replace(/\s+/g,' ').trim();
 if(name.length<2||name.length>40||/[<>]/.test(name)){toast('নাম ২–৪০ অক্ষরের হতে হবে');return;}
 if(!tg?.initData){toast('Telegram Mini App থেকে আবার খুলুন');return;}
 nameSaving=true;if(button)button.disabled=true;
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/profile/name',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData,name}),cache:'no-store'});
  const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.code||'NAME_SAVE_FAILED');
  applyProfile({customName:result.name},tg.initDataUnsafe?.user);closeNameModal();toast('নাম পরিবর্তন হয়েছে');
 }catch(error){toast(error?.message==='INVALID_NAME'?'নামটি গ্রহণযোগ্য নয়':'নাম সংরক্ষণ করা যায়নি। আবার চেষ্টা করুন।');}
 finally{nameSaving=false;if(button)button.disabled=false;}
}
let overviewBusy=false;
async function fetchWalletOverview(){
 const tg=window.Telegram&&window.Telegram.WebApp;if(!tg?.initData)return null;
 const response=await fetch(TELEGRAM_AUTH_WORKER+'/wallet/overview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData}),cache:'no-store'});
 const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.code||'OVERVIEW_FAILED');
 return data;
}
async function fetchPublicConfig(){
 const response=await fetch(TELEGRAM_AUTH_WORKER+'/public/config',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store'});
 const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.code||'PUBLIC_CONFIG_FAILED');
 applyPublicConfig(data.config);return data.config;
}
async function loadWalletOverview(){
 if(overviewBusy)return;overviewBusy=true;
 try{await fetchPublicConfig();}catch(error){console.warn('Public config load failed:',error?.message||'unknown');}
 try{
  const data=await fetchWalletOverview();if(!data)return;
  renderAccountBalance(data.balance);applyReferralStats(data);
  // Public notice is fetched separately from /public/config. Do not let a
  // failed/empty optional config read in /wallet/overview erase that result.
  setText('wallet-today',money(data.today));setText('wallet-yesterday',money(data.yesterday));
 }catch(error){console.warn('Wallet overview failed:',error?.message||'unknown');}
 finally{overviewBusy=false;}
}
const HISTORY_STATUS={pending:['যাচাইয়ের অপেক্ষায়','#b7791f'],paid:['পরিশোধিত','#16834b'],approved:['জমা সফল','#16834b'],rejected:['বাতিল / টাকা ফেরত','#c43d4b'],failed:['ব্যর্থ','#c43d4b']};
const HISTORY_LABEL={deposit:'Deposit · জমা',withdrawal:'Withdrawal · উত্তোলন',ad:'বিজ্ঞাপন আয়',spin:'Spin আয়',task:'Micro Job আয়',referral:'Referral Bonus',refund:'Withdrawal Refund',adjustment:'Admin Balance Adjustment'};
function renderHistory(items,rootId='history-list',emptyText='এখনো কোনো জমা বা উত্তোলনের রেকর্ড নেই।'){
 const root=document.getElementById(rootId);if(!root)return;
 if(!items.length){root.innerHTML='<div class="empty-state" style="text-align:center;padding:22px;color:#718096">'+emptyText+'</div>';return;}
 root.innerHTML=items.map(item=>{
  const st=HISTORY_STATUS[item.status]||HISTORY_STATUS.pending;
  const title=item.type?HISTORY_LABEL[item.type]||'লেনদেন':(item.method==='nagad'?'Nagad':'bKash');
  const amount=item.amount??item.payoutAmount;
  const when=item.createdAt?new Date(item.createdAt).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'';
  const account=item.account?' · '+escapeTaskHtml(item.account):'';
  const detail=item.type==='withdrawal'?'উত্তোলন':item.type==='deposit'?'জমা':item.type==='adjustment'?'অ্যাডমিন ব্যালেন্স সমন্বয়':item.type?'আয়ের উৎস':'ব্যালেন্স থেকে কাটা '+money(item.debitAmount);
  return '<div class="history-row"><div class="h-top"><span>'+title+account+'</span><span>'+money(amount)+'</span></div><div class="h-sub">'+escapeTaskHtml(when)+(detail?' · '+detail:'')+'</div><div class="h-status" style="color:'+st[1]+'">'+st[0]+'</div>'+(item.reference?'<div class="h-sub">রেফারেন্স: '+escapeTaskHtml(item.reference)+'</div>':'')+(item.reason?'<div class="h-sub">কারণ: '+escapeTaskHtml(item.reason)+'</div>':'')+'</div>';
 }).join('');
}
async function loadHistory(){
 const root=document.getElementById('history-list');
 if(!window.Telegram?.WebApp?.initData){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">Telegram Mini App থেকে খুললে ইতিহাস দেখা যাবে।</p>';return;}
 if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#718096">লোড হচ্ছে…</p>';
 try{
  const data=await fetchWalletOverview();renderAccountBalance(data.balance);applyReferralStats(data);
  const items=[...(data.deposits||[]).map(item=>({...item,type:'deposit'})),...(data.withdrawals||[]).map(item=>({...item,type:'withdrawal',amount:item.payoutAmount}))].sort((a,b)=>b.createdAt-a.createdAt);
  renderHistory(items);
 }catch(error){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">ইতিহাস লোড হয়নি। আবার চেষ্টা করুন।</p>';}
}
async function loadCollectionHistory(){
 const root=document.getElementById('collection-history-list');
 if(!window.Telegram?.WebApp?.initData){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">Telegram Mini App থেকে খুললে ইতিহাস দেখা যাবে।</p>';return;}
 if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#718096">লোড হচ্ছে…</p>';
 try{const data=await fetchWalletOverview();renderAccountBalance(data.balance);applyReferralStats(data);renderHistory(data.collectionHistory||[],'collection-history-list','এখনো কোনো আয়ের বা লেনদেনের রেকর্ড নেই。');}
 catch(error){if(root)root.innerHTML='<p style="text-align:center;padding:22px;color:#c04a56">ইতিহাস লোড হয়নি। আবার চেষ্টা করুন।</p>';}
}


restoreTelegramAccount();
loadDailySpinStatus();

let toastTimer;function toast(msg){const el=document.getElementById('toast');el.textContent=msg;el.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),2300)}
let adsBusy=false,adsStatus={active:false,rewardMinor:100,dailyLimit:50,used:0,earnedMinor:0};
function renderAdsStatus(data){
 adsStatus={...adsStatus,...data};
 const remaining=Math.max(0,(Number(data.dailyLimit)||50)-(Number(data.used)||0));
 const left=document.getElementById('ads-remaining'),rate=document.getElementById('ads-rate'),earned=document.getElementById('ads-earned');
 if(left)left.textContent=(data.used||0)+'/'+(data.dailyLimit||50);
 if(rate)rate.textContent='৳'+((data.rewardMinor||100)/100).toFixed(2);
 if(earned)earned.textContent='৳'+((data.earnedMinor||0)/100).toFixed(2);
 const list=document.getElementById('ad-list');if(!list)return;
 const label=!data.active?'বিজ্ঞাপন আপাতত বন্ধ আছে':remaining<=0?'আজকের বিজ্ঞাপনের সীমা শেষ':'যাচাইকৃত বিজ্ঞাপনে ৳'+((data.rewardMinor||100)/100).toFixed(2)+' পাবেন';
 list.innerHTML='<div class="ad-row"><div class="globe">▶</div><div class="ad-info"><strong>Monetag Rewarded Ad</strong><span>'+label+'</span></div><button class="earn-btn" type="button" '+(!data.active||remaining<=0||adsBusy?'disabled':'')+'>'+(adsBusy?'অপেক্ষা করুন…':'বিজ্ঞাপন দেখুন')+'</button></div><p style="font-size:12px;color:#8b93a7;text-align:center;margin:12px 4px">শুধু Monetag-এর যাচাইকৃত বিজ্ঞাপনের জন্যই মূল Wallet-এ টাকা যোগ হবে।</p>';
 const button=list.querySelector('button');if(button)button.addEventListener('click',watchMonetagAd);
}
async function refreshAdsStatus(ymid=null){
 const tg=window.Telegram&&window.Telegram.WebApp;if(!tg?.initData)return;
 try{
  const response=await fetch(TELEGRAM_AUTH_WORKER+'/ads/status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData,...(ymid?{ymid}:{})}),cache:'no-store'});
  const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.code||'ADS_STATUS_FAILED');
  if(typeof data.earnedMinor!=='number')data.earnedMinor=0;
  renderAdsStatus(data);if(typeof data.balance==='number')renderAccountBalance(data.balance);
  return data;
 }catch(error){const list=document.getElementById('ad-list');if(list)list.innerHTML='<p style="text-align:center;color:#d97757;padding:18px">বিজ্ঞাপনের তথ্য লোড হয়নি। আবার চেষ্টা করুন।</p>';console.warn('Ads status failed:',error?.message||'unknown');}
}
async function watchMonetagAd(){
 if(adsBusy)return;
 const tg=window.Telegram&&window.Telegram.WebApp;
 if(!tg?.initData){toast('Telegram Mini App থেকে বিজ্ঞাপন দেখুন');return;}
 if(typeof window.show_12051888!=='function'){toast('বিজ্ঞাপনের SDK লোড হয়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।');return;}
 if(!adsStatus.active){toast('বিজ্ঞাপন আপাতত বন্ধ আছে');return;}
 if(Number(adsStatus.used)>=Number(adsStatus.dailyLimit)){toast('আজকের বিজ্ঞাপন দেখার সীমা শেষ');return;}
 adsBusy=true;renderAdsStatus(adsStatus);
 try{
  const create=await fetch(TELEGRAM_AUTH_WORKER+'/ads/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:tg.initData}),cache:'no-store'});
  const session=await create.json();if(!create.ok||!session.ok)throw new Error(session.code||'AD_SESSION_FAILED');
  const result=await window.show_12051888({ymid:session.ymid,requestVar:'daily_reward'});
  if(result?.reward_event_type!=='valued'){toast('এই বিজ্ঞাপনের জন্য Monetag পুরস্কার নিশ্চিত করেনি।');await refreshAdsStatus();return;}
  toast('বিজ্ঞাপন যাচাই হয়েছে। Wallet আপডেট হচ্ছে…');
  for(let attempt=0;attempt<15;attempt++){
   await new Promise(resolve=>setTimeout(resolve,1000));
   const status=await refreshAdsStatus(session.ymid);
   if(status?.sessionStatus==='credited'){toast('অভিনন্দন! ৳'+(session.rewardMinor/100).toFixed(2)+' আপনার Wallet-এ যোগ হয়েছে।');return;}
  }
  toast('বিজ্ঞাপন যাচাই হয়েছে; সার্ভার পোস্টব্যাক এলে টাকা স্বয়ংক্রিয়ভাবে যোগ হবে।');
 }catch(error){
  const messages={DAILY_AD_LIMIT:'আজকের বিজ্ঞাপনের সীমা শেষ।',ADS_DISABLED:'বিজ্ঞাপন আপাতত বন্ধ আছে।',EMPTY_FEED:'এখন কোনো বিজ্ঞাপন পাওয়া যাচ্ছে না।',TIMEOUT:'বিজ্ঞাপন লোড হতে সময় লাগছে।'};
  toast(messages[error?.message]||'বিজ্ঞাপন দেখানো যায়নি। পরে আবার চেষ্টা করুন।');
 }finally{adsBusy=false;await refreshAdsStatus();}
}
