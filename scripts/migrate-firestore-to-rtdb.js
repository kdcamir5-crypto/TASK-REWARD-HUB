'use strict';
const admin = require('firebase-admin');
const crypto = require('node:crypto');

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '');
if (sa.project_id !== 'reward-hub-bd') throw new Error('Wrong Firebase project');
const databaseURL = process.env.RTDB_URL;
if (databaseURL !== 'https://reward-hub-bd-default-rtdb.firebaseio.com') throw new Error('Unexpected RTDB URL');
admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: databaseURL + '/' });
const db = admin.firestore();
const rtdb = admin.database();

const b64 = value => Buffer.from(String(value), 'utf8').toString('base64url');
const safeKey = key => (/[.#$\\/[\\]]/.test(key) || /^[0-9]+$/.test(key) || key.startsWith('__firestoreType') || key.startsWith('__fskey__')) ? '__fskey__' + b64(key) : key;
const counts = { rootCollections: 0, rootDocuments: 0, nestedCollections: 0, nestedDocuments: 0, archiveWrites: 0, archiveReadbacksVerified: 0, operationalCollectionWrites: 0, operationalReadbacksVerified: 0, unsafeOperationalPathsSkipped: 0 };
const digest = crypto.createHash('sha256');
async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
function convert(value) {
  if (value === null) return { __firestoreType: 'null' };
  if (value === undefined) return { __firestoreType: 'undefined' };
  if (value instanceof admin.firestore.Timestamp) return { __firestoreType: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds, millis: value.toMillis(), iso: value.toDate().toISOString() };
  if (value instanceof admin.firestore.GeoPoint) return { __firestoreType: 'geopoint', latitude: value.latitude, longitude: value.longitude };
  if (value instanceof admin.firestore.DocumentReference) return { __firestoreType: 'reference', path: value.path };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __firestoreType: 'bytes', base64: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return { __firestoreType: 'array', length: value.length, ...(value.length ? { items: Object.fromEntries(value.map((item,index) => ['i_' + index, convert(item)])) } : {}) };
  if (typeof value === 'object' && Object.keys(value).length === 0) return { __firestoreType: 'map', length: 0 };
  if (typeof value === 'object') return { __firestoreType: 'map', entries: Object.fromEntries(Object.entries(value).map(([k,v]) => ['k_' + b64(k), convert(v)])) };
  if (typeof value === 'number' && !Number.isFinite(value)) return { __firestoreType: 'number', value: String(value) };
  return value;
}
function convertOperational(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof admin.firestore.Timestamp) return value.toMillis();
  if (value instanceof admin.firestore.GeoPoint) return { latitude: value.latitude, longitude: value.longitude };
  if (value instanceof admin.firestore.DocumentReference) return value.path;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(convertOperational);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [safeKey(k), convertOperational(v)]));
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return value;
}
function deepMerge(oldValue, newValue) {
  if (!oldValue || typeof oldValue !== 'object' || Array.isArray(oldValue) || !newValue || typeof newValue !== 'object' || Array.isArray(newValue)) return newValue;
  const out = { ...oldValue };
  for (const [k,v] of Object.entries(newValue)) out[k] = deepMerge(out[k], v);
  return out;
}
async function writeArchive(collectionPath, docSnap, rootCollection) {
  const data = convert(docSnap.data());
  const archivePath = 'firestoreArchive/' + (rootCollection ? 'root/' : 'subcollections/') + b64(collectionPath) + '/' + b64(docSnap.id);
  const archiveValue = { sourcePath: docSnap.ref.path, data };
  await rtdb.ref(archivePath).set(archiveValue);
  const archiveCheck = await rtdb.ref(archivePath).get();
  if (!archiveCheck.exists() || stable(archiveCheck.val()) !== stable(archiveValue)) {
    throw new Error('Archive readback mismatch at ' + docSnap.ref.path);
  }
  counts.archiveWrites++;
  counts.archiveReadbacksVerified++;
  digest.update(docSnap.ref.path + '\n' + JSON.stringify(data) + '\n');

  // Mirror every non-user root document and every nested document at its
  // original Firestore path. User root documents are handled by the separate
  // profile/balance allowlist migration; their subcollections still migrate.
  const shouldMirror = rootCollection ? rootCollection !== 'users' : docSnap.ref.path.startsWith('users/');
  const targetPath = rootCollection ? rootCollection + '/' + docSnap.id : docSnap.ref.path;
  if (shouldMirror) {
    const segments = targetPath.split('/');
    if (segments.some(segment => /[.#$\\/\\[\\]]/.test(segment))) {
      counts.unsafeOperationalPathsSkipped++;
    } else {
      const target = rtdb.ref(targetPath);
      const result = await target.transaction(current => deepMerge(current, convertOperational(docSnap.data())), undefined, false);
      if (!result.snapshot || stable(result.snapshot.val()) !== stable(await target.get().then(x => x.val()))) {
        throw new Error('Operational RTDB readback mismatch at ' + docSnap.ref.path);
      }
      counts.operationalCollectionWrites++;
      counts.operationalReadbacksVerified++;
    }
  }
  const subcollections = await docSnap.ref.listCollections();
  for (const sub of subcollections) {
    counts.nestedCollections++;
    let cursor = null;
    while (true) {
      let query = sub.orderBy(admin.firestore.FieldPath.documentId()).limit(400);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      await mapLimit(page.docs, 8, async child => {
        counts.nestedDocuments++;
        await writeArchive(sub.path, child, null);
      });
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }
}
async function main() {
  const collections = await db.listCollections();
  counts.rootCollections = collections.length;
  for (const col of collections) {
    let cursor = null;
    while (true) {
      let query = col.orderBy(admin.firestore.FieldPath.documentId()).limit(400);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      await mapLimit(page.docs, 8, async doc => {
        counts.rootDocuments++;
        await writeArchive(col.id, doc, col.id);
      });
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }
  const result = { ...counts, sourceSha256: digest.digest('hex'), firestoreModified: false, completeRecursiveExport: true };
  await rtdb.ref('firestoreMigrationMetadata/latest').set({ ...result, completedAt: admin.database.ServerValue.TIMESTAMP });
  console.log('MIGRATION_RESULT=' + JSON.stringify(result));
}
main().catch(error => { console.error('MIGRATION_FAILED=' + String(error && error.stack || error).slice(0, 1800)); process.exitCode = 1; })
.finally(async () => { try { await admin.app().delete(); } catch (_) {} });
