import { createSign } from 'node:crypto';

const project = 'reward-hub-bd';
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (serviceAccount.project_id !== project || !serviceAccount.client_email || !serviceAccount.private_key) {
  throw new Error('Missing or invalid FIREBASE_SERVICE_ACCOUNT_REWARD_HUB_BD secret.');
}
const b64url = value => Buffer.from(value).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
  b64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
const signer = createSign('RSA-SHA256');
signer.update(unsigned);
const assertion = unsigned + '.' + signer.sign(serviceAccount.private_key, 'base64url');
const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion
  })
});
if (!tokenResponse.ok) throw new Error('Google OAuth token request failed: ' + tokenResponse.status);
const { access_token: token } = await tokenResponse.json();
if (!token) throw new Error('Google OAuth response did not include an access token.');

const base = 'https://' + project + '-default-rtdb.firebaseio.com';
const headers = { Authorization: 'Bearer ' + token };
const listResponse = await fetch(base + '/users.json?shallow=true', { headers });
if (!listResponse.ok) throw new Error('Could not list RTDB user keys: ' + listResponse.status);
const userKeys = Object.keys((await listResponse.json()) || {});
let checked = 0, removed = 0;
let cursor = 0;
const workers = Array.from({ length: 5 }, async () => {
  while (cursor < userKeys.length) {
    const uid = userKeys[cursor++];
    const check = await fetch(base + '/users/' + encodeURIComponent(uid) + '/spinTickets.json', { headers });
    if (!check.ok) throw new Error('Could not inspect legacy spinTickets for user ' + uid + ': ' + check.status);
    const legacy = await check.json();
    checked++;
    if (legacy !== null) {
      const patch = await fetch(base + '/users/' + encodeURIComponent(uid) + '.json', {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ spinTickets: null })
      });
      if (!patch.ok) throw new Error('Could not remove legacy spinTickets for user ' + uid + ': ' + patch.status);
      removed++;
    }
  }
});
await Promise.all(workers);
console.log(JSON.stringify({
  project,
  usersChecked: checked,
  usersWithLegacySpinTicketsRemoved: removed,
  scope: 'users/{uid}/spinTickets only; all other user fields preserved'
}, null, 2));
