// Unified Wallet Operations Library for cdsure (D1 & SQLite)
import {
  ensureDatabaseSchema,
  syncUserWallet,
  createNotification,
  upsertBankAccount,
} from './database';
import { calculateFeeBreakdown } from '../server/fees';
import {
  fetchUnifiedWalletTransactions,
  buildPlatformEarningsReport,
  type UnifiedWalletTransaction,
} from '../server/walletService';

export { fetchUnifiedWalletTransactions, buildPlatformEarningsReport, type UnifiedWalletTransaction };

export async function getWalletBalance(db: any, userId: string, email?: string) {
  if (!db) {
    return {
      user_id: userId,
      balance: 0,
      currency: 'NGN',
      total_deposited: 0,
      total_withdrawn: 0,
      total_earned: 0,
      total_fees_paid: 0,
    };
  }

  let user: any = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first().catch(() => null);
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!user && normalizedEmail) {
    user = await db
      .prepare('SELECT * FROM users WHERE LOWER(email) = ?')
      .bind(normalizedEmail)
      .first()
      .catch(() => null);
  }

  return {
    user_id: user?.id || userId,
    balance: Number(user?.balance || 0),
    currency: 'NGN',
    total_deposited: Number(user?.total_deposited || 0),
    total_withdrawn: Number(user?.total_withdrawn || 0),
    total_earned: Number(user?.total_earned || 0),
    total_fees_paid: Number(user?.total_fees_paid || 0),
  };
}

export async function getWalletTransactions(db: any, userId: string, email?: string) {
  if (!db) {
    return { user_id: userId, balance: 0, transactions: [] as UnifiedWalletTransaction[] };
  }

  await ensureDatabaseSchema(db);
  const normalizedEmail = String(email || '').trim().toLowerCase();

  let user: any = await db
    .prepare('SELECT id, balance FROM users WHERE id = ?')
    .bind(userId)
    .first()
    .catch(() => null);
  if (!user && normalizedEmail) {
    user = await db
      .prepare('SELECT id, balance FROM users WHERE LOWER(email) = ?')
      .bind(normalizedEmail)
      .first()
      .catch(() => null);
  }

  const effectiveId = user?.id || userId;
  const transactions = await fetchUnifiedWalletTransactions(db, effectiveId);

  return {
    user_id: effectiveId,
    balance: Number(user?.balance || 0),
    transactions,
  };
}

export async function createWithdrawalRequest(
  db: any,
  uid: string,
  params: {
    amount: number;
    bankName: string;
    accountNumber: string;
    accountName: string;
    reference?: string;
  }
): Promise<{
  success: boolean;
  status: number;
  error?: string;
  withdrawal?: any;
  gross_amount?: number;
  platform_fee?: number;
  net_amount?: number;
  balance?: number;
}> {
  if (!db) {
    return { success: false, status: 503, error: 'Database binding is not available.' };
  }

  await ensureDatabaseSchema(db);

  const rawAmount = Number(params.amount);
  const bankName = String(params.bankName || '').trim();
  const accountNumber = String(params.accountNumber || '').trim();
  const accountName = String(params.accountName || '').trim();
  const requestedRef = params.reference ? String(params.reference).trim() : '';

  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    return { success: false, status: 400, error: 'Valid withdrawal amount is required.' };
  }
  if (!bankName || !accountNumber || !accountName) {
    return { success: false, status: 400, error: 'Bank details are required.' };
  }

  const breakdown = calculateFeeBreakdown(rawAmount);
  const user: any = await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  if (!user) {
    return { success: false, status: 404, error: 'User not found.' };
  }

  if (requestedRef) {
    const dupRef = await db
      .prepare('SELECT id FROM withdrawals WHERE reference = ? OR id = ?')
      .bind(requestedRef, requestedRef)
      .first()
      .catch(() => null);
    if (dupRef) {
      return { success: false, status: 409, error: 'Duplicate withdrawal reference detected.' };
    }
  }

  const recentWindow = new Date(Date.now() - 10_000).toISOString();
  const recentDup = await db
    .prepare(
      `SELECT id FROM withdrawals
       WHERE user_id = ? AND status = 'Pending' AND gross_amount = ? AND account_number = ? AND created_at >= ?`
    )
    .bind(user.id, breakdown.grossAmount, accountNumber, recentWindow)
    .first()
    .catch(() => null);
  if (recentDup) {
    return {
      success: false,
      status: 409,
      error: 'A duplicate withdrawal request was just submitted. Please wait a moment.',
    };
  }

  const balance = Number(user.balance || 0);
  const legacyPendingRow: any = await db
    .prepare(
      "SELECT COALESCE(SUM(COALESCE(gross_amount, amount)), 0) as total_pending FROM withdrawals WHERE user_id = ? AND status = 'Pending' AND COALESCE(funds_reserved, 0) = 0"
    )
    .bind(user.id)
    .first();
  const legacyPending = Number(legacyPendingRow?.total_pending || 0);

  if (breakdown.grossAmount > balance || legacyPending + breakdown.grossAmount > balance) {
    return { success: false, status: 400, error: 'Insufficient wallet balance.' };
  }

  const withdrawalId = 'wdr_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const reference = requestedRef || `WDR-${Date.now()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
  const nowIso = new Date().toISOString();

  const batchRes = await db.batch([
    db
      .prepare(
        `UPDATE users
         SET balance = ROUND(COALESCE(balance, 0) - ?, 2),
             updated_at = ?
         WHERE id = ? AND COALESCE(balance, 0) >= ?`
      )
      .bind(breakdown.grossAmount, nowIso, user.id, breakdown.grossAmount),
    db
      .prepare(
        `INSERT INTO withdrawals (id, user_id, user_email, user_name, amount, gross_amount, platform_fee, fee, net_amount, transaction_type, reference, bank_name, account_number, account_name, status, funds_reserved, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'withdrawal', ?, ?, ?, ?, 'Pending', 1, ?, ?
         WHERE changes() = 1`
      )
      .bind(
        withdrawalId,
        user.id,
        user.email,
        user.name || 'Member',
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        reference,
        bankName,
        accountNumber,
        accountName,
        nowIso,
        nowIso
      ),
    db
      .prepare(
        `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'withdrawal', 'withdrawal', ?, 'Pending', ?
         WHERE EXISTS (SELECT 1 FROM withdrawals WHERE id = ?)`
      )
      .bind(
        'wtx_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        user.id,
        withdrawalId,
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        `Withdrawal to ${bankName} (${accountNumber}) — Payout ₦${breakdown.netAmount.toLocaleString()} after 30% fee`,
        nowIso,
        withdrawalId
      ),
  ]);

  const updatedRows = Number(batchRes?.[0]?.meta?.changes ?? 0);
  if (updatedRows !== 1) {
    return { success: false, status: 400, error: 'Insufficient wallet balance.' };
  }

  const updatedUser: any = await db.prepare('SELECT balance FROM users WHERE id = ?').bind(user.id).first();
  const nextBalance = Number(updatedUser?.balance ?? Math.max(0, balance - breakdown.grossAmount));
  await syncUserWallet(db, user.id, nextBalance, 'NGN');
  await upsertBankAccount(db, {
    userId: user.id,
    bankName,
    accountNumber,
    accountName,
    isDefault: true,
  });
  await createNotification(
    db,
    user.id,
    'Withdrawal Request Submitted',
    `₦${breakdown.grossAmount.toLocaleString()} reserved (30% fee: ₦${breakdown.platformFee.toLocaleString()}, Payout: ₦${breakdown.netAmount.toLocaleString()}) to ${bankName}.`,
    'withdrawal'
  );
  const withdrawal = await db.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(withdrawalId).first();

  return {
    success: true,
    status: 200,
    withdrawal,
    gross_amount: breakdown.grossAmount,
    platform_fee: breakdown.platformFee,
    net_amount: breakdown.netAmount,
    balance: nextBalance,
  };
}
