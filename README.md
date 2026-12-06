# Task Reward Hub

Telegram Mini App যেখানে ব্যবহারকারীরা বিজ্ঞাপন দেখে, ডেইলি স্পিন খুলে, মাইক্রো জব সম্পন্ন করে এবং বন্ধুদের রেফার করে পুরস্কার অর্জন করে। জমা হওয়া ব্যালেন্স বিকাশ/নগদে উত্তোলনের অনুরোধ করা যায়।

> আয়ের পরিমাণ নিশ্চিত নয়। বিস্তারিত: [terms.html](terms.html) · [privacy.html](privacy.html) · [support.html](support.html)

## গঠন (Architecture)

| অংশ | কোথায় চলে | ফাইল |
|---|---|---|
| Mini App (ফ্রন্টএন্ড) | GitHub Pages | `index.html`, `assets/style.css`, `assets/app.js`, `privacy.html`, `terms.html`, `support.html`, `404.html` |
| API / সার্ভার-লজিক | Cloudflare Worker `task-reward-hub-telegram-auth` | `workers/telegram-auth.mjs`, `workers/admin-rtdb.mjs` |
| ডেটাবেস | Firebase Realtime Database (`reward-hub-bd`) | `database.rules.json` |
| বট ওয়েবহুক | Telegram → Worker `/telegram/webhook` | `workers/telegram-auth.mjs` |

ক্লায়েন্ট কখনো সরাসরি ব্যালেন্স লিখতে পারে না (`.write: false`)। সব টাকা-সংক্রান্ত কাজ Worker-এ হয়, যেখানে Telegram `initData` সার্ভারে যাচাই করা হয়।

## ফোল্ডার

```
index.html            পেজের কাঠামো
assets/style.css      সব স্টাইল
assets/app.js         সব ক্লায়েন্ট JavaScript
assets/legal.css      আইনি পেজের স্টাইল
workers/              Cloudflare Worker কোড
scripts/*.test.mjs    স্বয়ংক্রিয় টেস্ট
scripts/check-frontend.mjs   ফ্রন্টএন্ড ও সিক্রেট স্ক্যান
scripts/localize-images.mjs  বাইরের ছবি রিপোতে নামানোর স্ক্রিপ্ট
scripts/legacy/       এককালীন পুরনো স্ক্রিপ্ট (নিয়মিত লাগে না)
docs/LAUNCH-CHECKLIST.md     লঞ্চের ধাপ ও রক্ষণাবেক্ষণ
```

## Worker-এর সিক্রেট (Cloudflare → Worker → Settings → Variables and Secrets)

| নাম | কাজ |
|---|---|
| `TELEGRAM_BOT_TOKEN` | বটের টোকেন (initData যাচাই ও বার্তা পাঠাতে) |
| `FIREBASE_SERVICE_ACCOUNT` | Firebase সার্ভিস অ্যাকাউন্ট JSON (পুরনো নাম `FIREBASE_SERVICE_ACCOUNT_REWARD_HUB_BD`ও চলে) |
| `BOT_WEBHOOK_SECRET` | Telegram ওয়েবহুকের `secret_token` |
| `MONETAG_POSTBACK_SECRET` | Monetag postback URL-এর গোপন কী |
| `ADMIN_TELEGRAM_IDS` | কমা দিয়ে আলাদা করা অ্যাডমিন Telegram আইডি |
| `TELEGRAM_WEBAPP_URL` | Mini App-এর পূর্ণ URL (স্টার্ট বার্তার বাটনের জন্য) |

GitHub → Settings → Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `FIREBASE_SERVICE_ACCOUNT_REWARD_HUB_BD`।
**কোনো সিক্রেট কখনো রিপোতে কমিট করবেন না।** `npm run check` সম্ভাব্য টোকেন/প্রাইভেট কী ধরে ফেলে।

## ডিপ্লয়

1. `main` ব্র্যাঞ্চে কমিট করলে GitHub Pages ফ্রন্টএন্ড হালনাগাদ করে।
2. `workers/` বা `package.json` বদলালে **Deploy Telegram Balance Worker** স্বয়ংক্রিয় চলে। টেস্ট পাস না করলে ডিপ্লয় হয় না।
3. `database.rules.json` বদলালে Actions → **Deploy RTDB Rules Without Billing** → `DEPLOY_RTDB_RULES_NOW` লিখে Run করুন।

## লোকাল চেক

```bash
npm run verify     # সিনট্যাক্স + ফ্রন্টএন্ড চেক + সিক্রেট স্ক্যান + সব টেস্ট
```

## সুরক্ষা ব্যবস্থা (সংক্ষেপে)

* Telegram `initData` HMAC দিয়ে যাচাই, মেয়াদ ১ ঘণ্টা। মেয়াদ শেষে অ্যাপ বন্ধ করে আবার খোলার বার্তা দেখায়।
* ব্যালেন্স বদল ETag-ভিত্তিক ট্রান্জেকশনে, তাই একই টাকা দুবার কাটা বা যোগ হয় না।
* একসঙ্গে একটির বেশি উত্তোলনের অনুরোধ খোলা রাখা যায় না।
* প্রতি-ইউজার রেট লিমিট (Firebase-এ সংরক্ষিত, সব সার্ভার-ইনস্ট্যান্সে সমান):

| এন্ডপয়েন্ট | সীমা |
|---|---|
| `/withdraw` | ঘণ্টায় ৩ বার |
| `/spin/claim` | ১০ মিনিটে ১০ বার |
| `/tasks/submit` | ঘণ্টায় ২০ বার |
| `/ads/session` | মিনিটে ২০ বার |
| `/profile/name` | ঘণ্টায় ১০ বার |
| `/login` | মিনিটে ৪০ বার |
| `/link` | ১০ মিনিটে ১০ বার |
| `/password-login` | ১০ মিনিটে ৮ বার (আইপি+ইউজারনেম) ও ঘণ্টায় ২০ বার (ইউজারনেম) |

* এছাড়া প্রতি আইপি-তে মিনিটে ৬০০ অনুরোধের সাধারণ সীমা।
* Monetag postback ও Telegram webhook-এর গোপন কী constant-time তুলনায় যাচাই হয়।
* ক্লায়েন্টে কেবল সংক্ষিপ্ত error কোড যায়। কারিগরি বিস্তারিত শুধু সার্ভার লগে ও ডেটাবেসে থাকে।

## মূল API (Worker)

`/login` `/balance` `/wallet/overview` `/withdraw` `/spin/status` `/spin/claim` `/ads/session` `/ads/status` `/referral/status` `/tasks/list` `/tasks/submit` `/profile/name` `/public/config` `/health` `/monetag/postback` `/telegram/webhook` এবং অ্যাডমিন: `/admin/data` `/admin/withdrawals` `/admin/balance-adjust`। অ্যাডমিন প্যানেল আলাদা প্রজেক্ট (`task-reward-hub-admin.pages.dev`), এই রিপোতে নেই।
