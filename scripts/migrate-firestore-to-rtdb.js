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
const safeKey = key => /[.#$\/[\]]/.test(key) ? '__fskey__' + b64(key) : key;
const counts = { rootCollections: 0, rootDocuments: 0, nestedCollections: 0, nestedDocuments: 0, archiveWrites: 0, operationalCollectionWrites: 0 };
const digest = crypto.createHash('sha256');
function convert(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof admin.firestore.Timestamp) return { __firestoreType: 'timestamp', millis: value.toMillis(), iso: value.toDate().toISOString() };
  if (value instanceof admin.firestore.GeoPoint) return { __firestoreType: 'geopoint', latitude: value.latitude, longitude: value.longitude };
  if (value instanceof admin.firestore.DocumentReference) return { __firestoreType: 'reference', path: value.path };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __firestoreType: 'bytes', base64: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(convert);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [safeKey(k), convert(v)]));
  if (typeof value === 'number' && !Number.isFinite(value)) return { __firestoreType: 'number', value: String(value) };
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
  await rtdb.ref(archivePath).set({ sourcePath: docSnap.ref.path, data });
  counts.archiveWrites++;
  digest.update(docSnap.ref.path + '\n' + JSON.stringify(data) + '\n');
  if (rootCollection && rootCollection !== 'users') {
    const target = rtdb.ref(rootCollection + '/' + docSnap.id);
    await target.transaction(current => deepMerge(current, data), undefined, false);
    counts.operationalCollectionWrites++;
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
      for (const child of page.docs) {
        counts.nestedDocuments++;
        await writeArchive(sub.path, child, null);
      }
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
      for (const doc of page.docs) {
        counts.rootDocuments++;
        await writeArchive(col.id, doc, col.id);
      }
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
