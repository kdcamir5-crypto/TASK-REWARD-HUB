const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase, ServerValue } = require("firebase-admin/database");

initializeApp({ databaseURL: "https://reward-hub-bd-default-rtdb.firebaseio.com/" });
const db = getDatabase();

const PACKAGES = {
  "220": { debit: 220, payout: 200 },
  "260": { debit: 260, payout: 250 },
  "550": { debit: 550, payout: 530 },
  "640": { debit: 640, payout: 600 }
};

function makeRecord(data) {
  const ref = db.ref("withdrawals").push();
  return { ref, data: { ...data, createdAt: ServerValue.TIMESTAMP } };
}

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

  const withdrawal = makeRecord({
    uid, method: normalizedMethod, accountName: normalizedName, accountNumber: normalizedNumber,
    packageId: String(packageId), debitAmount: pack.debit, payoutAmount: pack.payout,
    status: "processing"
  });
  await withdrawal.ref.set(withdrawal.data);

  const balanceRef = db.ref("users/" + uid + "/balance");
  let transaction;
  try {
    transaction = await balanceRef.transaction(current => {
      if (typeof current !== "number" || !Number.isFinite(current) || current < pack.debit) return;
      return Number((current - pack.debit).toFixed(2));
    });
  } catch (error) {
    await withdrawal.ref.update({ status: "processing", lastError: "balance_transaction_failed" });
    throw new HttpsError("unavailable", "Withdrawal is being checked. Contact support if it remains processing.");
  }

  if (!transaction.committed) {
    await withdrawal.ref.update({ status: "rejected", rejectionReason: "insufficient_balance", resolvedAt: Date.now() });
    throw new HttpsError("failed-precondition", "Insufficient balance.");
  }

  await withdrawal.ref.update({
    status: "pending",
    balanceAfter: transaction.snapshot.val(),
    debitedAt: Date.now()
  });
  return { success: true, requestId: withdrawal.ref.key };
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

  const auditRef = db.ref("balanceAudit").push();
  await auditRef.set({
    uid, amount, reason: reason.trim(), adminUid: request.auth.uid,
    status: "processing", createdAt: ServerValue.TIMESTAMP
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
    await auditRef.update({ status: "rejected", rejectionReason: "invalid_or_negative_balance", resolvedAt: Date.now() });
    throw new HttpsError("failed-precondition", "Adjustment would create an invalid balance.");
  }

  await auditRef.update({
    status: "applied", balanceAfter: tx.snapshot.val(),
    appliedAt: Date.now()
  });
  return { success: true, balance: tx.snapshot.val(), auditId: auditRef.key };
});
