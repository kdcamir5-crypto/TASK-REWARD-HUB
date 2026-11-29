const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp({ databaseURL: "https://reward-hub-bd-default-rtdb.firebaseio.com/" });
const db = getDatabase();
const firestore = getFirestore();

const PACKAGES = {
  "220": { debit: 220, payout: 200 },
  "260": { debit: 260, payout: 250 },
  "550": { debit: 550, payout: 530 },
  "640": { debit: 640, payout: 600 }
};

exports.getMyBalance = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Authentication required.");
  const uid = request.auth.uid;
  const snap = await db.ref("users/" + uid + "/balance").get();
  const value = snap.val();
  return { balance: (typeof value === "number" && Number.isFinite(value) && value >= 0) ? value : 0 };
});

exports.submitWithdrawal = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Authentication required.");
  const uid = request.auth.uid;
  const { packageId, method, accountName, accountNumber } = request.data || {};
  const pack = PACKAGES[String(packageId)];
  if (!pack || !["bkash", "nagad"].includes(method) ||
      typeof accountName !== "string" || accountName.trim().length < 2 ||
      typeof accountNumber !== "string" || !/^01[3-9][0-9]{8}$/.test(accountNumber)) {
    throw new HttpsError("invalid-argument", "Invalid withdrawal details.");
  }
  const balanceRef = db.ref("users/" + uid + "/balance");
  const transaction = await balanceRef.transaction(current => {
    if (typeof current !== "number" || !Number.isFinite(current) || current < pack.debit) return;
    return Number((current - pack.debit).toFixed(2));
  });
  if (!transaction.committed) throw new HttpsError("failed-precondition", "Insufficient balance.");
  try {
    const withdrawalRef = firestore.collection("withdrawals").doc();
    await withdrawalRef.set({
      uid, method, accountName: accountName.trim(), accountNumber,
      packageId: String(packageId), debitAmount: pack.debit, payoutAmount: pack.payout,
      status: "pending", createdAt: require("firebase-admin/firestore").FieldValue.serverTimestamp()
    });
    return { success: true, requestId: withdrawalRef.id };
  } catch (err) {
    await balanceRef.transaction(current => (typeof current === "number" ? Number((current + pack.debit).toFixed(2)) : current));
    throw new HttpsError("internal", "Withdrawal request failed; balance rollback attempted.");
  }
});

exports.adminAdjustBalance = onCall(async (request) => {
  if (!request.auth || request.auth.token.admin !== true)
    throw new HttpsError("permission-denied", "Admin access required.");
  const { uid, amount, reason } = request.data || {};
  if (typeof uid !== "string" || !uid || typeof amount !== "number" ||
      !Number.isFinite(amount) || typeof reason !== "string" || reason.trim().length < 3)
    throw new HttpsError("invalid-argument", "Invalid adjustment.");
  const ref = db.ref("users/" + uid + "/balance");
  const tx = await ref.transaction(current => {
    const existing = typeof current === "number" && Number.isFinite(current) ? current : 0;
    const updated = Number((existing + amount).toFixed(2));
    if (updated < 0) return;
    return updated;
  });
  if (!tx.committed) throw new HttpsError("failed-precondition", "Adjustment would create an invalid balance.");
  await firestore.collection("balanceAudit").add({
    uid, amount, reason: reason.trim(), adminUid: request.auth.uid,
    balanceAfter: tx.snapshot.val(), createdAt: require("firebase-admin/firestore").FieldValue.serverTimestamp()
  });
  return { success: true, balance: tx.snapshot.val() };
});
