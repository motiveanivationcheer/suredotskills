import { calculateFeeBreakdown, roundCurrency } from './fees';

export interface UnifiedWalletTransaction {
  id: string;
  user_id: string;
  transaction_type: string;
  type: string;
  gross_amount: number;
  amount: number;
  platform_fee: number;
  fee_amount: number;
  net_amount: number;
  reference: string;
  status: string;
  created_at: string;
  completed_at: string | null;
  description: string;
}

export function normalizeTransactionType(rawType?: string | null, description?: string | null): string {
  const t = String(rawType || '').trim().toLowerCase();
  const desc = String(description || '').toLowerCase();
  if (t === 'credit' || t === 'deposit' || t === 'wallet_funding') return 'deposit';
  if (t === 'withdrawal') return 'withdrawal';
  if (t === 'worker_activation' || t === 'earner_activation') return 'worker_activation';
  if (t === 'employer_activation') return 'employer_activation';
  if (t === 'activation_payment' || t === 'activation') {
    return desc.includes('employer') ? 'employer_activation' : 'worker_activation';
  }
  if (t === 'task_earning') return 'task_earning';
  if (t === 'marketplace_purchase' || t === 'subscription') return t;
  return t || 'transaction';
}

function baseReferenceKey(ref?: string | null): string {
  return String(ref || '')
    .trim()
    .replace(/(_act|_manual)$/i, '');
}

function isSuccessStatus(status?: string | null): boolean {
  const s = String(status || '').trim().toLowerCase();
  return ['success', 'completed', 'approved', 'paid', 'delivered'].includes(s);
}

function isPendingStatus(status?: string | null): boolean {
  return String(status || '').trim().toLowerCase() === 'pending';
}

function isFailedStatus(status?: string | null): boolean {
  const s = String(status || '').trim().toLowerCase();
  return ['failed', 'rejected', 'abandoned', 'cancelled'].includes(s);
}

export async function fetchUnifiedWalletTransactions(
  db: any,
  userId: string
): Promise<UnifiedWalletTransaction[]> {
  if (!db || !userId) return [];

  const [wtxRes, depRes, wdrRes, txRes] = await Promise.all([
    db
      .prepare('SELECT * FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC')
      .bind(userId)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC')
      .bind(userId)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC')
      .bind(userId)
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC')
      .bind(userId)
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const seenRefs = new Set<string>();
  const items: UnifiedWalletTransaction[] = [];

  for (const row of wtxRes?.results || []) {
    const txType = normalizeTransactionType(row.transaction_type || row.type, row.description);
    const gross = roundCurrency(Number(row.gross_amount || row.amount || 0));
    const fee = roundCurrency(Number(row.platform_fee ?? row.fee_amount ?? 0));
    const net = roundCurrency(
      row.net_amount !== undefined && row.net_amount !== null
        ? Number(row.net_amount)
        : Math.max(0, gross - fee)
    );
    const ref = String(row.reference || row.id);
    seenRefs.add(ref);
    seenRefs.add(baseReferenceKey(ref));

    items.push({
      id: row.id,
      user_id: row.user_id,
      transaction_type: txType,
      type: txType,
      gross_amount: gross,
      amount: gross,
      platform_fee: fee,
      fee_amount: fee,
      net_amount: net,
      reference: ref,
      status: String(row.status || 'Pending'),
      created_at: row.created_at || new Date().toISOString(),
      completed_at:
        row.completed_at || (isSuccessStatus(row.status) ? row.created_at || null : null),
      description: String(row.description || ref),
    });
  }

  for (const w of wdrRes?.results || []) {
    const ref = String(w.reference || w.id);
    if (seenRefs.has(ref) || seenRefs.has(w.id)) continue;
    seenRefs.add(ref);
    seenRefs.add(w.id);

    const gross = roundCurrency(Number(w.gross_amount || w.amount || 0));
    const breakdown = calculateFeeBreakdown(gross);
    const fee = Number(w.platform_fee || 0) > 0 ? roundCurrency(w.platform_fee) : breakdown.platformFee;
    const net = Number(w.net_amount || 0) > 0 ? roundCurrency(w.net_amount) : breakdown.netAmount;

    items.push({
      id: w.id,
      user_id: w.user_id,
      transaction_type: 'withdrawal',
      type: 'withdrawal',
      gross_amount: gross,
      amount: gross,
      platform_fee: fee,
      fee_amount: fee,
      net_amount: net,
      reference: ref,
      status: String(w.status || 'Pending'),
      created_at: w.created_at || new Date().toISOString(),
      completed_at: w.completed_at || w.reviewed_at || null,
      description: `Withdrawal to ${w.bank_name} (${w.account_number})`,
    });
  }

  for (const d of depRes?.results || []) {
    const ref = String(d.reference || d.id);
    if (seenRefs.has(ref) || seenRefs.has(baseReferenceKey(ref))) continue;
    seenRefs.add(ref);
    seenRefs.add(baseReferenceKey(ref));

    const gross = roundCurrency(Number(d.gross_amount || d.amount || 0));
    const breakdown = calculateFeeBreakdown(gross);
    const fee =
      d.platform_fee !== undefined && d.platform_fee !== null && Number(d.platform_fee) > 0
        ? roundCurrency(d.platform_fee)
        : breakdown.platformFee;
    const net =
      d.net_amount !== undefined && d.net_amount !== null && Number(d.net_amount) > 0
        ? roundCurrency(d.net_amount)
        : breakdown.netAmount;

    items.push({
      id: d.id,
      user_id: d.user_id,
      transaction_type: 'deposit',
      type: 'deposit',
      gross_amount: gross,
      amount: gross,
      platform_fee: fee,
      fee_amount: fee,
      net_amount: net,
      reference: ref,
      status: String(d.status || 'Pending'),
      created_at: d.created_at || new Date().toISOString(),
      completed_at: d.completed_at || d.reviewed_at || null,
      description:
        d.payment_method === 'bank_transfer'
          ? 'Bank Transfer Deposit'
          : 'Wallet funding via cdsure',
    });
  }

  for (const tx of txRes?.results || []) {
    const ref = String(tx.reference || tx.id);
    const baseRef = baseReferenceKey(ref);
    if (seenRefs.has(ref) || seenRefs.has(baseRef)) continue;
    seenRefs.add(ref);
    seenRefs.add(baseRef);

    const txType = normalizeTransactionType(tx.transaction_type, tx.gateway_response);
    const gross = roundCurrency(Number(tx.gross_amount || tx.amount || 0));
    const fee = roundCurrency(Number(tx.platform_fee ?? tx.fee_amount ?? 0));
    const net = roundCurrency(
      tx.net_amount !== undefined && tx.net_amount !== null
        ? Number(tx.net_amount)
        : Math.max(0, gross - fee)
    );

    items.push({
      id: tx.id,
      user_id: tx.user_id,
      transaction_type: txType,
      type: txType,
      gross_amount: gross,
      amount: gross,
      platform_fee: fee,
      fee_amount: fee,
      net_amount: net,
      reference: ref,
      status: String(tx.status || 'pending'),
      created_at: tx.created_at || new Date().toISOString(),
      completed_at: tx.completed_at || tx.verified_at || null,
      description:
        txType === 'worker_activation'
          ? 'Worker Account Activation'
          : txType === 'employer_activation'
          ? 'Employer Account Activation'
          : txType === 'deposit'
          ? 'Wallet funding via cdsure'
          : tx.transaction_type || 'Transaction',
    });
  }

  items.sort((a, b) => {
    const da = new Date(a.created_at || 0).getTime();
    const dbTime = new Date(b.created_at || 0).getTime();
    return dbTime - da;
  });

  return items;
}

export async function buildPlatformEarningsReport(db: any) {
  if (!db) {
    return {
      total_deposits_gross: 0,
      total_deposits_net: 0,
      total_deposits_fees: 0,
      total_withdrawals_gross: 0,
      total_withdrawals_payout: 0,
      total_withdrawals_fees: 0,
      total_activation_payments_gross: 0,
      total_activation_fees: 0,
      total_activation_net: 0,
      total_marketplace_fees: 0,
      total_platform_fees_collected: 0,
      fee_breakdown_30_percent: {
        deposits: 0,
        withdrawals: 0,
        activations: 0,
        marketplace: 0,
        total: 0,
      },
      successful_transactions_count: 0,
      pending_transactions_count: 0,
      failed_transactions_count: 0,
      recent_transactions: [],
      totalCombined: 0,
      totalEmployer: 0,
      totalEarner: 0,
      recentEarnings: [],
    };
  }

  const [depRes, wdrRes, txRes, wtxRes, ordRes] = await Promise.all([
    db.prepare('SELECT * FROM deposits ORDER BY created_at DESC').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM withdrawals ORDER BY created_at DESC').all().catch(() => ({ results: [] })),
    db.prepare('SELECT * FROM transactions ORDER BY created_at DESC').all().catch(() => ({ results: [] })),
    db
      .prepare('SELECT * FROM wallet_transactions ORDER BY created_at DESC')
      .all()
      .catch(() => ({ results: [] })),
    db
      .prepare('SELECT * FROM marketplace_orders ORDER BY created_at DESC')
      .all()
      .catch(() => ({ results: [] })),
  ]);

  const deposits: any[] = depRes?.results || [];
  const withdrawals: any[] = wdrRes?.results || [];
  const transactions: any[] = txRes?.results || [];
  const walletTx: any[] = wtxRes?.results || [];
  const orders: any[] = ordRes?.results || [];

  let totalDepositsGross = 0;
  let totalDepositsNet = 0;
  let totalDepositsFees = 0;

  for (const d of deposits) {
    if (!isSuccessStatus(d.status)) continue;
    const gross = roundCurrency(Number(d.gross_amount || d.amount || 0));
    const fee = roundCurrency(Number(d.platform_fee || 0));
    const net = roundCurrency(
      Number(d.net_amount || 0) > 0 ? Number(d.net_amount) : Math.max(0, gross - fee)
    );
    totalDepositsGross = roundCurrency(totalDepositsGross + gross);
    totalDepositsFees = roundCurrency(totalDepositsFees + fee);
    totalDepositsNet = roundCurrency(totalDepositsNet + net);
  }

  let totalWithdrawalsGross = 0;
  let totalWithdrawalsPayout = 0;
  let totalWithdrawalsFees = 0;

  for (const w of withdrawals) {
    if (!isSuccessStatus(w.status)) continue;
    const gross = roundCurrency(Number(w.gross_amount || w.amount || 0));
    const fee = roundCurrency(Number(w.platform_fee || 0));
    const net = roundCurrency(
      Number(w.net_amount || 0) > 0 ? Number(w.net_amount) : Math.max(0, gross - fee)
    );
    totalWithdrawalsGross = roundCurrency(totalWithdrawalsGross + gross);
    totalWithdrawalsFees = roundCurrency(totalWithdrawalsFees + fee);
    totalWithdrawalsPayout = roundCurrency(totalWithdrawalsPayout + net);
  }

  let totalActivationGross = 0;
  let totalActivationFees = 0;
  let totalActivationNet = 0;
  let totalEarnerFees = 0;
  let totalEmployerFees = 0;
  const countedActivationRefs = new Set<string>();

  for (const t of transactions) {
    const normType = normalizeTransactionType(t.transaction_type);
    if (normType !== 'worker_activation' && normType !== 'employer_activation') continue;
    if (!isSuccessStatus(t.status)) continue;

    const baseRef = baseReferenceKey(t.reference);
    if (countedActivationRefs.has(baseRef)) continue;
    countedActivationRefs.add(baseRef);

    const gross = roundCurrency(Number(t.gross_amount || t.amount || 0));
    const fee = roundCurrency(Number(t.platform_fee ?? t.fee_amount ?? 0));
    const net = roundCurrency(
      t.net_amount !== undefined && t.net_amount !== null
        ? Number(t.net_amount)
        : Math.max(0, gross - fee)
    );
    totalActivationGross = roundCurrency(totalActivationGross + gross);
    totalActivationFees = roundCurrency(totalActivationFees + fee);
    totalActivationNet = roundCurrency(totalActivationNet + net);
    if (normType === 'employer_activation') {
      totalEmployerFees = roundCurrency(totalEmployerFees + fee);
    } else {
      totalEarnerFees = roundCurrency(totalEarnerFees + fee);
    }
  }

  // Also include manual admin activations recorded in wallet_transactions if not in transactions
  for (const wt of walletTx) {
    const normType = normalizeTransactionType(wt.transaction_type || wt.type, wt.description);
    if (normType !== 'worker_activation' && normType !== 'employer_activation') continue;
    if (!isSuccessStatus(wt.status)) continue;

    const baseRef = baseReferenceKey(wt.reference);
    if (countedActivationRefs.has(baseRef)) continue;
    countedActivationRefs.add(baseRef);

    const gross = roundCurrency(Number(wt.gross_amount || wt.amount || 0));
    const fee = roundCurrency(Number(wt.platform_fee ?? wt.fee_amount ?? 0));
    const net = roundCurrency(
      wt.net_amount !== undefined && wt.net_amount !== null
        ? Number(wt.net_amount)
        : Math.max(0, gross - fee)
    );
    totalActivationGross = roundCurrency(totalActivationGross + gross);
    totalActivationFees = roundCurrency(totalActivationFees + fee);
    totalActivationNet = roundCurrency(totalActivationNet + net);
    if (normType === 'employer_activation') {
      totalEmployerFees = roundCurrency(totalEmployerFees + fee);
    } else {
      totalEarnerFees = roundCurrency(totalEarnerFees + fee);
    }
  }

  let totalMarketplaceFees = 0;
  for (const ord of orders) {
    if (!isSuccessStatus(ord.status)) continue;
    totalMarketplaceFees = roundCurrency(totalMarketplaceFees + Number(ord.platform_fee || 0));
  }

  const totalPlatformFeesCollected = roundCurrency(
    totalDepositsFees + totalWithdrawalsFees + totalActivationFees + totalMarketplaceFees
  );

  // Deduplicated transaction status counts across deposits, withdrawals, and Paystack transactions
  const statusMap = new Map<string, string>();
  for (const t of transactions) {
    const key = baseReferenceKey(t.reference || t.id);
    statusMap.set(key, String(t.status || 'pending'));
  }
  for (const d of deposits) {
    const key = baseReferenceKey(d.reference || d.id);
    const cur = statusMap.get(key);
    if (!cur || isSuccessStatus(d.status) || isFailedStatus(d.status)) {
      statusMap.set(key, String(d.status || 'Pending'));
    }
  }
  for (const w of withdrawals) {
    const key = baseReferenceKey(w.reference || w.id);
    statusMap.set(key, String(w.status || 'Pending'));
  }

  let successfulCount = 0;
  let pendingCount = 0;
  let failedCount = 0;

  for (const st of statusMap.values()) {
    if (isSuccessStatus(st)) successfulCount += 1;
    else if (isPendingStatus(st)) pendingCount += 1;
    else if (isFailedStatus(st)) failedCount += 1;
  }

  // Recent platform financial transactions (unified ledger preview for Admin report)
  const ledgerMap = new Map<string, any>();

  for (const t of transactions) {
    const key = baseReferenceKey(t.reference || t.id);
    const normType = normalizeTransactionType(t.transaction_type);
    const gross = roundCurrency(Number(t.gross_amount || t.amount || 0));
    const fee = roundCurrency(Number(t.platform_fee ?? t.fee_amount ?? 0));
    const net = roundCurrency(Number(t.net_amount ?? Math.max(0, gross - fee)));
    ledgerMap.set(key, {
      id: t.id,
      reference: t.reference,
      user_id: t.user_id,
      user_email: t.email || '',
      transaction_type: normType,
      gross_amount: gross,
      platform_fee: fee,
      net_amount: net,
      status: t.status,
      created_at: t.created_at,
      completed_at: t.completed_at || t.verified_at || null,
    });
  }

  for (const d of deposits) {
    const key = baseReferenceKey(d.reference || d.id);
    const gross = roundCurrency(Number(d.gross_amount || d.amount || 0));
    const fee = roundCurrency(Number(d.platform_fee || 0));
    const net = roundCurrency(Number(d.net_amount || Math.max(0, gross - fee)));
    ledgerMap.set(key, {
      id: d.id,
      reference: d.reference || d.id,
      user_id: d.user_id,
      user_email: d.user_email || d.email || '',
      transaction_type: 'deposit',
      gross_amount: gross,
      platform_fee: fee,
      net_amount: net,
      status: d.status,
      created_at: d.created_at,
      completed_at: d.completed_at || d.reviewed_at || null,
    });
  }

  for (const w of withdrawals) {
    const key = baseReferenceKey(w.reference || w.id);
    const gross = roundCurrency(Number(w.gross_amount || w.amount || 0));
    const fee = roundCurrency(Number(w.platform_fee || 0));
    const net = roundCurrency(Number(w.net_amount || Math.max(0, gross - fee)));
    ledgerMap.set(key, {
      id: w.id,
      reference: w.reference || w.id,
      user_id: w.user_id,
      user_email: w.user_email || '',
      transaction_type: 'withdrawal',
      gross_amount: gross,
      platform_fee: fee,
      net_amount: net,
      status: w.status,
      created_at: w.created_at,
      completed_at: w.completed_at || w.reviewed_at || null,
    });
  }

  const recentTransactions = Array.from(ledgerMap.values())
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
    .slice(0, 50);

  return {
    total_deposits_gross: totalDepositsGross,
    total_deposits_net: totalDepositsNet,
    total_deposits_fees: totalDepositsFees,
    total_withdrawals_gross: totalWithdrawalsGross,
    total_withdrawals_payout: totalWithdrawalsPayout,
    total_withdrawals_fees: totalWithdrawalsFees,
    total_activation_payments_gross: totalActivationGross,
    total_activation_fees: totalActivationFees,
    total_activation_net: totalActivationNet,
    total_marketplace_fees: totalMarketplaceFees,
    total_platform_fees_collected: totalPlatformFeesCollected,
    fee_breakdown_30_percent: {
      deposits: totalDepositsFees,
      withdrawals: totalWithdrawalsFees,
      activations: totalActivationFees,
      marketplace: totalMarketplaceFees,
      total: totalPlatformFeesCollected,
    },
    successful_transactions_count: successfulCount,
    pending_transactions_count: pendingCount,
    failed_transactions_count: failedCount,
    recent_transactions: recentTransactions,
    // Legacy compatibility keys
    totalCombined: totalPlatformFeesCollected,
    totalEmployer: totalEmployerFees,
    totalEarner: totalEarnerFees,
    recentEarnings: recentTransactions.filter((tx) => Number(tx.platform_fee || 0) > 0),
  };
}
