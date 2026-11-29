const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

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
  const snap = await db.ref("users/" + request.auth.uid + "/balance").get();
  const value = snap.val();
  return { balance: (typeof value === "number" && Number.isFinite(value) && value >= 0) ? value : 0 };
});

exports.submitWithdrawal = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Authentication required.");
  const uid = request.auth.uid;
  const { packageId, method, accountName, accountNumber } = request.data || {};
  const pack = PACKAGES[String(packageId)];
  const normalizedMethod = typeof method === "string" ? method.toLowerCase() : "";
  const normalizedName = typeof accountName === "string" ? accountName.trim() : "";
  const normalizedNumber = typeof accountNumber === "string" ? accountNumber.trim() : "";

  if (!pack || !["bkash", "nagad"].includes(normalizedMethod) ||
      normalizedName.length < 2 || normalizedName.length > 80 ||
      !/^01[3-9][0-9]{8}$/.test(normalizedNumber)) {
    throw new HttpsError("invalid-argument", "Invalid withdrawal details.");
  }

  // Create the request before debiting. If a later step fails, the request remains
  // visible as processing for reconciliation; never blindly refund a possibly-spent balance.
  const withdrawalRef = firestore.collection("withdrawals").doc();
  await withdrawalRef.create({
    uid, method: normalizedMethod, accountName: normalizedName, accountNumber: normalizedNumber,
    packageId: String(packageId), debitAmount: pack.debit, payoutAmount: pack.payout,
    status: "processing", createdAt: FieldValue.serverTimestamp()
  });

  const balanceRef = db.ref("users/" + uid + "/balance");
  let transaction;
  try {
    transaction = await balanceRef.transaction(current => {
      if (typeof current !== "number" || !Number.isFinite(current) || current < pack.debit) return;
      return Number((current - pack.debit).toFixed(2));
    });
  } catch (error) {
    await withdrawalRef.update({ status: "processing", lastError: "balance_transaction_failed" });
    throw new HttpsError("unavailable", "Withdrawal is being checked. Contact support if it remains processing.");
  }

  if (!transaction.committed) {
    await withdrawalRef.update({ status: "rejected", rejectionReason: "insufficient_balance", resolvedAt: FieldValue.serverTimestamp() });
    throw new HttpsError("failed-precondition", "Insufficient balance.");
  }

  // If this update fails, the document stays processing and can be reconciled safely.
  await withdrawalRef.update({
    status: "pending",
    balanceAfter: transaction.snapshot.val(),
    debitedAt: FieldValue.serverTimestamp()
  });
  return { success: true, requestId: withdrawalRef.id };
});

exports.adminAdjustBalance = onCall(async (request) => {
  if (!request.auth || request.auth.token.admin !== true)
    throw new HttpsError("permission-denied", "Admin access required.");

  const { uid, amount, reason } = request.data || {};
  if (typeof uid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(uid) ||
      typeof amount !== "number" || !Number.isFinite(amount) || amount === 0 ||
      Math.abs(amount) > 1000000 ||
      typeof reason !== "string" || reason.trim().length < 3 || reason.trim().length > 300) {
    throw new HttpsError("invalid-argument", "Invalid adjustment.");
  }

  // Write an audit intent first. A pending audit record is recoverable if a later
  // Firestore update fails; the balance mutation is never silently unaudited.
  const auditRef = firestore.collection("balanceAudit").doc();
  await auditRef.create({
    uid, amount, reason: reason.trim(), adminUid: request.auth.uid,
    status: "processing", createdAt: FieldValue.serverTimestamp()
  });

  const ref = db.ref("users/" + uid + "/balance");
  let tx;
  try {
    tx = await ref.transaction(current => {
      const existing = typeof current === "number" && Number.isFinite(current) && current >= 0 ? current : 0;
      const updated = Number((existing + amount).toFixed(2));
      if (!Number.isFinite(updated) || updated < 0) return;
      return updated;
    });
  } catch (error) {
    await auditRef.update({ status: "processing", lastError: "balance_transaction_failed" });
    throw new HttpsError("unavailable", "Adjustment is being checked; inspect the audit record.");
  }

  if (!tx.committed) {
    await auditRef.update({ status: "rejected", rejectionReason: "invalid_or_negative_balance", resolvedAt: FieldValue.serverTimestamp() });
    throw new HttpsError("failed-precondition", "Adjustment would create an invalid balance.");
  }

  await auditRef.update({
    status: "applied", balanceAfter: tx.snapshot.val(),
    appliedAt: FieldValue.serverTimestamp()
  });
  return { success: true, balance: tx.snapshot.val(), auditId: auditRef.id };
});
