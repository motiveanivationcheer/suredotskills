// Shared Server-Side Payment & Fulfillment Processor for cdsure
// Used by Astro SSR routes (src/pages/api/*)
// SECURITY: Secret keys are resolved ONLY on the server and NEVER returned or logged.

import { verifyFirebaseToken } from './auth';
import {
  isTestEnvironment,
  nairaToKobo,
  koboToNaira,
  generatePaystackReference,
  getPaystackSecretKey,
  isUsablePaystackPublicKey,
  initializePaystackTransaction,
  verifyPaystackTransaction,
  verifyPaystackWebhookSignature,
  formatPaystackErrorMessage,
} from '../lib/paystack';
import { resolveProductFromDbOrCatalog } from './marketplaceCatalog';
import { checkRateLimit, getClientIp } from './rateLimit';
import { calculateFeeBreakdown, roundCurrency, WORKER_ACTIVATION_FEE_NGN, EMPLOYER_ACTIVATION_FEE_NGN } from './fees';
import {
  ensureDatabaseSchema,
  ensureUserRecord,
  syncUserWallet,
  createNotification,
  upsertWorkerActivation,
} from '../lib/database';

export const PAYMENT_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonResponse(payload: any, status: number = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...PAYMENT_CORS_HEADERS,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    },
  });
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').substring(0, 16)}`;
}

export async function ensureD1WalletSchema(db: any) {
  await ensureDatabaseSchema(db);
}

async function ensureD1User(db: any, userId: string, email: string, requestedRole: string = '') {
  await ensureUserRecord(db, userId, email, requestedRole);
}

export async function readD1FeeSettings(db: any) {
  let earner_fee = WORKER_ACTIVATION_FEE_NGN;
  let employer_fee = EMPLOYER_ACTIVATION_FEE_NGN;
  let activation_bonus_earner = 0;
  let activation_bonus_employer = 0;

  if (db) {
    await ensureD1WalletSchema(db);
    const res = await db.prepare('SELECT key, value FROM app_settings').all().catch(() => null);
    const map: Record<string, string> = {};
    for (const r of res?.results || []) {
      map[r.key] = r.value;
    }
    if (map.earner_activation_fee) earner_fee = Math.max(100, Number(map.earner_activation_fee) || WORKER_ACTIVATION_FEE_NGN);
    if (map.employer_activation_fee) employer_fee = Math.max(100, Number(map.employer_activation_fee) || EMPLOYER_ACTIVATION_FEE_NGN);
    if (map.activation_bonus_earner) activation_bonus_earner = Math.max(0, Number(map.activation_bonus_earner) || 0);
    if (map.activation_bonus_employer) activation_bonus_employer = Math.max(0, Number(map.activation_bonus_employer) || 0);
  }

  return { earner_fee, employer_fee, activation_bonus_earner, activation_bonus_employer };
}

export async function markPaymentVerifiedInD1(
  db: any,
  params: {
    reference: string;
    userId: string;
    email: string;
    paidNaira: number;
    currency: string;
    purpose: string;
    requestedRole?: string;
    productId?: string | null;
    productTitle?: string | null;
    category?: string | null;
    vendorId?: string | null;
    gatewayResponse: string;
    nowIso: string;
  }
): Promise<{
  alreadyProcessed: boolean;
  balance?: number;
  is_activated?: number;
  role?: string;
  deliveryUrl?: string;
  user?: any;
  gross_amount?: number;
  platform_fee?: number;
  net_amount?: number;
  transaction_type?: string;
}> {
  const {
    reference,
    userId,
    email,
    paidNaira,
    currency,
    purpose,
    requestedRole,
    productId,
    productTitle,
    category,
    vendorId,
    gatewayResponse,
    nowIso,
  } = params;

  const initialBreakdown = calculateFeeBreakdown(paidNaira);

  if (!db) {
    return {
      alreadyProcessed: false,
      is_activated: purpose === 'activation' ? 1 : undefined,
      role: requestedRole === 'employer' ? 'employer' : 'earner',
      deliveryUrl: productId ? `/api/marketplace/deliver?reference=${encodeURIComponent(reference)}` : undefined,
      gross_amount: initialBreakdown.grossAmount,
      platform_fee: initialBreakdown.platformFee,
      net_amount: initialBreakdown.netAmount,
      transaction_type: purpose,
    };
  }

  await ensureD1WalletSchema(db);

  const existingTx: any = await db
    .prepare('SELECT id, user_id, status, transaction_type, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount FROM transactions WHERE reference = ?')
    .bind(reference)
    .first()
    .catch(() => null);

  const existingDeposit: any = await db
    .prepare('SELECT id, user_id, status, amount, gross_amount, platform_fee, net_amount FROM deposits WHERE reference = ?')
    .bind(reference)
    .first()
    .catch(() => null);

  const existingWalletTx: any = await db
    .prepare('SELECT id, user_id, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type FROM wallet_transactions WHERE reference = ? OR reference = ?')
    .bind(reference, `${reference}_act`)
    .first()
    .catch(() => null);

  const depositAlreadyCompleted =
    existingDeposit &&
    ['completed', 'approved'].includes(String(existingDeposit.status || '').toLowerCase());

  if (existingTx?.status === 'success' || depositAlreadyCompleted || existingWalletTx) {
    const resolvedUid = existingTx?.user_id || existingDeposit?.user_id || existingWalletTx?.user_id || userId;
    const uRow: any = await db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(resolvedUid)
      .first()
      .catch(() => null);

    // Return stored amounts WITHOUT recalculating or deducting 30% again
    const storedGross = roundCurrency(
      Number(
        existingWalletTx?.gross_amount ||
          existingDeposit?.gross_amount ||
          existingTx?.gross_amount ||
          existingWalletTx?.amount ||
          existingDeposit?.amount ||
          existingTx?.amount ||
          paidNaira
      )
    );
    const storedFee = roundCurrency(
      Number(
        existingWalletTx?.platform_fee ??
          existingWalletTx?.fee_amount ??
          existingDeposit?.platform_fee ??
          existingTx?.platform_fee ??
          existingTx?.fee_amount ??
          initialBreakdown.platformFee
      )
    );
    const storedNet = roundCurrency(
      Number(
        existingWalletTx?.net_amount ??
          existingDeposit?.net_amount ??
          existingTx?.net_amount ??
          Math.max(0, storedGross - storedFee)
      )
    );

    return {
      alreadyProcessed: true,
      balance: uRow ? Number(uRow.balance) : undefined,
      is_activated: uRow ? Number(uRow.is_activated) : undefined,
      role: uRow?.role,
      user: uRow,
      gross_amount: storedGross,
      platform_fee: storedFee,
      net_amount: storedNet,
      transaction_type:
        existingWalletTx?.transaction_type || existingTx?.transaction_type || purpose,
      deliveryUrl:
        existingTx?.product_id || productId
          ? `/api/marketplace/deliver?reference=${encodeURIComponent(reference)}`
          : undefined,
    };
  }

  const effectiveUserId = existingTx?.user_id || existingDeposit?.user_id || userId;
  const effectiveProductId = existingTx?.product_id || productId || null;
  const rawTxType = existingTx?.transaction_type || (existingDeposit ? 'wallet_funding' : purpose);
  const effectivePurpose =
    rawTxType === 'worker_activation' || rawTxType === 'employer_activation'
      ? 'activation'
      : rawTxType;

  await ensureD1User(db, effectiveUserId, email, requestedRole || '');

  let deliveryUrl: string | undefined;

  if (effectivePurpose === 'wallet_funding' || effectivePurpose === 'deposit') {
    const { grossAmount, platformFee, netAmount } = calculateFeeBreakdown(paidNaira);
    const wtxId = makeId('wtx');
    const txId = makeId('tx');
    const depId = makeId('dep');

    // Atomic D1 batch transaction:
    // Statement 1 inserts into wallet_transactions with a UNIQUE reference (NO OR IGNORE).
    // If a concurrent verify/webhook already processed this reference, statement 1 fails and D1
    // rolls back the entire batch so users.balance is NEVER credited twice and 30% is NEVER deducted twice.
    const statements = [
      db
        .prepare(
          `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'deposit', ?, 'completed', ?, ?)`
        )
        .bind(
          wtxId,
          effectiveUserId,
          reference,
          grossAmount,
          grossAmount,
          platformFee,
          platformFee,
          netAmount,
          `Wallet funding via cdsure (Gross: ₦${grossAmount.toLocaleString()}, 30% Fee: ₦${platformFee.toLocaleString()}, Credited: ₦${netAmount.toLocaleString()})`,
          nowIso,
          nowIso
        ),
      db
        .prepare(
          `UPDATE users
           SET balance = COALESCE(balance, 0) + ?,
               total_deposited = COALESCE(total_deposited, 0) + ?,
               total_fees_paid = COALESCE(total_fees_paid, 0) + ?,
               updated_at = ?
           WHERE id = ?`
        )
        .bind(netAmount, netAmount, platformFee, nowIso, effectiveUserId),
      existingDeposit
        ? db
            .prepare(
              `UPDATE deposits
               SET status = 'completed',
                   amount = ?,
                   gross_amount = ?,
                   platform_fee = ?,
                   net_amount = ?,
                   transaction_type = 'deposit',
                   currency = ?,
                   email = COALESCE(email, ?),
                   completed_at = ?,
                   reviewed_at = ?
               WHERE reference = ?`
            )
            .bind(
              grossAmount,
              grossAmount,
              platformFee,
              netAmount,
              currency || 'NGN',
              email || '',
              nowIso,
              nowIso,
              reference
            )
        : db
            .prepare(
              `INSERT INTO deposits (id, user_id, email, user_email, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, created_at, completed_at, reviewed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', ?, ?, 'paystack', 'completed', ?, ?, ?)`
            )
            .bind(
              depId,
              effectiveUserId,
              email,
              email,
              grossAmount,
              grossAmount,
              platformFee,
              netAmount,
              currency || 'NGN',
              reference,
              nowIso,
              nowIso,
              nowIso
            ),
      existingTx
        ? db
            .prepare(
              `UPDATE transactions
               SET status = 'success',
                   amount = ?,
                   gross_amount = ?,
                   fee_amount = ?,
                   platform_fee = ?,
                   fee = ?,
                   net_amount = ?,
                   payment_method = 'paystack',
                   description = ?,
                   gateway_response = ?,
                   verified_at = ?,
                   completed_at = ?
               WHERE reference = ?`
            )
            .bind(
              grossAmount,
              grossAmount,
              platformFee,
              platformFee,
              platformFee,
              netAmount,
              `Wallet funding via Paystack (Net ₦${netAmount.toLocaleString()} after 30% fee)`,
              gatewayResponse,
              nowIso,
              nowIso,
              reference
            )
        : db
            .prepare(
              `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, description, status, transaction_type, gateway_response, created_at, verified_at, completed_at)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'paystack', 'paystack', ?, 'success', 'deposit', ?, ?, ?, ?)`
            )
            .bind(
              txId,
              reference,
              effectiveUserId,
              email,
              grossAmount,
              grossAmount,
              platformFee,
              platformFee,
              platformFee,
              netAmount,
              currency || 'NGN',
              `Wallet funding via Paystack (Net ₦${netAmount.toLocaleString()} after 30% fee)`,
              gatewayResponse,
              nowIso,
              nowIso,
              nowIso
            ),
    ];

    try {
      if (typeof db.batch === 'function') {
        await db.batch(statements);
      } else {
        for (const stmt of statements) {
          await stmt.run();
        }
      }
    } catch {
      const uRow: any = await db
        .prepare('SELECT * FROM users WHERE id = ?')
        .bind(effectiveUserId)
        .first()
        .catch(() => null);
      return {
        alreadyProcessed: true,
        balance: uRow ? Number(uRow.balance) : undefined,
        is_activated: uRow ? Number(uRow.is_activated) : undefined,
        role: uRow?.role,
        user: uRow,
        gross_amount: grossAmount,
        platform_fee: platformFee,
        net_amount: netAmount,
        transaction_type: 'deposit',
      };
    }

    const updatedUser: any = await db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(effectiveUserId)
      .first()
      .catch(() => null);

    await syncUserWallet(db, effectiveUserId, updatedUser ? Number(updatedUser.balance || 0) : undefined, currency || 'NGN');
    await db
      .prepare(
        `UPDATE deposits
         SET paystack_reference = ?,
             payment_status = 'verified',
             verified_at = ?,
             transaction_id = COALESCE(transaction_id, ?)
         WHERE reference = ?`
      )
      .bind(reference, nowIso, existingTx?.id || txId, reference)
      .run()
      .catch(() => {});
    await createNotification(
      db,
      effectiveUserId,
      'Wallet Funded Successfully',
      `₦${netAmount.toLocaleString()} net credit (after 30% platform fee of ₦${platformFee.toLocaleString()} on ₦${grossAmount.toLocaleString()}) added to your wallet. Ref: ${reference}`,
      'wallet'
    );

    return {
      alreadyProcessed: false,
      balance: updatedUser ? Number(updatedUser.balance) : undefined,
      is_activated: updatedUser ? Number(updatedUser.is_activated) : undefined,
      role: updatedUser?.role,
      user: updatedUser,
      gross_amount: grossAmount,
      platform_fee: platformFee,
      net_amount: netAmount,
      transaction_type: 'deposit',
    };
  }

  if (effectivePurpose === 'activation') {
    const { grossAmount, platformFee, netAmount } = calculateFeeBreakdown(paidNaira);
    const uRow: any = await db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(effectiveUserId)
      .first()
      .catch(() => null);
    const targetRole =
      requestedRole === 'employer' || uRow?.requested_role === 'employer' ? 'employer' : 'earner';
    const actTxType = targetRole === 'employer' ? 'employer_activation' : 'worker_activation';

    // Prevent duplicate activation if user is already activated in this exact role
    if (
      uRow &&
      Number(uRow.is_activated) === 1 &&
      uRow.payment_status === 'paid' &&
      uRow.role === targetRole
    ) {
      return {
        alreadyProcessed: true,
        balance: Number(uRow.balance || 0),
        is_activated: 1,
        role: uRow.role,
        user: uRow,
        gross_amount: grossAmount,
        platform_fee: platformFee,
        net_amount: netAmount,
        transaction_type: actTxType,
      };
    }

    // Activation payment must NEVER be credited to worker wallet balance.
    // Bonus stays 0 unless explicitly configured by admin.
    const fees = await readD1FeeSettings(db);
    const bonus = targetRole === 'employer' ? fees.activation_bonus_employer : fees.activation_bonus_earner;

    const actStatements = [
      db
        .prepare(
          `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)`
        )
        .bind(
          makeId('wtx'),
          effectiveUserId,
          `${reference}_act`,
          grossAmount,
          grossAmount,
          platformFee,
          platformFee,
          netAmount,
          actTxType,
          actTxType,
          `${targetRole === 'employer' ? 'Employer' : 'Worker'} Account Activation via cdsure (Gross: ₦${grossAmount.toLocaleString()}, 30% Fee: ₦${platformFee.toLocaleString()}, Allocation: ₦${netAmount.toLocaleString()})`,
          nowIso,
          nowIso
        ),
      existingTx
        ? db
            .prepare(
              `UPDATE transactions
               SET status = 'success',
                   amount = ?,
                   gross_amount = ?,
                   fee_amount = ?,
                   platform_fee = ?,
                   net_amount = ?,
                   transaction_type = ?,
                   gateway_response = ?,
                   verified_at = ?,
                   completed_at = ?
               WHERE reference = ?`
            )
            .bind(
              grossAmount,
              grossAmount,
              platformFee,
              platformFee,
              netAmount,
              actTxType,
              gatewayResponse,
              nowIso,
              nowIso,
              reference
            )
        : db
            .prepare(
              `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount, currency, payment_gateway, status, transaction_type, gateway_response, created_at, verified_at, completed_at)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'paystack', 'success', ?, ?, ?, ?, ?)`
            )
            .bind(
              makeId('tx'),
              reference,
              effectiveUserId,
              email,
              grossAmount,
              grossAmount,
              platformFee,
              platformFee,
              netAmount,
              currency || 'NGN',
              actTxType,
              gatewayResponse,
              nowIso,
              nowIso,
              nowIso
            ),
      db
        .prepare(
          `UPDATE users
           SET payment_status = 'paid',
               activation_reference = ?,
               activation_amount = ?,
               activation_paid_at = ?,
               role = ?,
               requested_role = ?,
               status = 'active',
               is_activated = 1,
               employer_approved = ?,
               employer_status = ?,
               total_fees_paid = COALESCE(total_fees_paid, 0) + ?,
               balance = COALESCE(balance, 0) + ?,
               updated_at = ?
           WHERE id = ?`
        )
        .bind(
          reference,
          grossAmount,
          nowIso,
          targetRole,
          targetRole,
          targetRole === 'employer' ? 1 : 0,
          targetRole === 'employer' ? 'approved' : 'none',
          platformFee,
          bonus,
          nowIso,
          effectiveUserId
        ),
    ];

    try {
      if (typeof db.batch === 'function') {
        await db.batch(actStatements);
      } else {
        for (const stmt of actStatements) {
          await stmt.run();
        }
      }
    } catch {
      const updatedExisting: any = await db
        .prepare('SELECT * FROM users WHERE id = ?')
        .bind(effectiveUserId)
        .first()
        .catch(() => null);
      return {
        alreadyProcessed: true,
        balance: updatedExisting ? Number(updatedExisting.balance) : undefined,
        is_activated: updatedExisting ? Number(updatedExisting.is_activated) : undefined,
        role: updatedExisting?.role,
        user: updatedExisting,
        gross_amount: grossAmount,
        platform_fee: platformFee,
        net_amount: netAmount,
        transaction_type: actTxType,
      };
    }

    const updatedUser: any = await db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(effectiveUserId)
      .first()
      .catch(() => null);

    await syncUserWallet(db, effectiveUserId, updatedUser ? Number(updatedUser.balance || 0) : undefined, currency || 'NGN');
    await db
      .prepare(`UPDATE users SET account_status = 'active' WHERE id = ?`)
      .bind(effectiveUserId)
      .run()
      .catch(() => {});
    await upsertWorkerActivation(db, {
      userId: effectiveUserId,
      amount: grossAmount,
      transactionReference: reference,
      status: 'active',
      activatedAt: nowIso,
    });
    await createNotification(
      db,
      effectiveUserId,
      'Account Activated',
      `Your ${targetRole === 'employer' ? 'Employer' : 'Worker'} account is now active. Ref: ${reference}`,
      'activation'
    );

    return {
      alreadyProcessed: false,
      balance: updatedUser ? Number(updatedUser.balance) : undefined,
      is_activated: updatedUser ? Number(updatedUser.is_activated) : undefined,
      role: updatedUser?.role,
      user: updatedUser,
      gross_amount: grossAmount,
      platform_fee: platformFee,
      net_amount: netAmount,
      transaction_type: actTxType,
    };
  }

  // Non-wallet-funding / non-activation flows (marketplace / subscription)
  const { grossAmount, platformFee, netAmount } = calculateFeeBreakdown(paidNaira);
  if (existingTx) {
    await db
      .prepare(
        `UPDATE transactions
         SET status = 'success',
             amount = ?,
             gross_amount = ?,
             fee_amount = ?,
             platform_fee = ?,
             net_amount = ?,
             gateway_response = ?,
             verified_at = ?,
             completed_at = ?
         WHERE reference = ?`
      )
      .bind(grossAmount, grossAmount, platformFee, platformFee, netAmount, gatewayResponse, nowIso, nowIso, reference)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount, currency, payment_gateway, status, transaction_type, gateway_response, created_at, verified_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paystack', 'success', ?, ?, ?, ?, ?)`
      )
      .bind(
        makeId('tx'),
        reference,
        effectiveUserId,
        email,
        effectiveProductId,
        grossAmount,
        grossAmount,
        platformFee,
        platformFee,
        netAmount,
        currency,
        effectivePurpose,
        gatewayResponse,
        nowIso,
        nowIso,
        nowIso
      )
      .run()
      .catch(() => {});
  }

  if (effectiveProductId || effectivePurpose === 'marketplace_purchase' || effectivePurpose === 'subscription') {
    const product = effectiveProductId ? await resolveProductFromDbOrCatalog(db, effectiveProductId) : null;
    const resolvedTitle = product?.title || productTitle || 'cdsure Premium Package';
    const resolvedCategory = product?.category || category || (effectivePurpose === 'subscription' ? 'subscription' : 'digital_product');
    const resolvedVendorId = product?.vendor_id || vendorId || 'vendor_cdsure_official';
    const commRate = product?.commission_rate ?? 0.30;
    const platformFee = Math.round(paidNaira * commRate * 100) / 100;
    const vendorNet = Math.round((paidNaira - platformFee) * 100) / 100;
    deliveryUrl = `/api/marketplace/deliver?reference=${encodeURIComponent(reference)}`;

    await db
      .prepare(
        `INSERT INTO marketplace_orders (id, reference, user_id, email, product_id, product_title, category, amount, platform_fee, vendor_amount, vendor_id, status, delivery_unlocked, download_url, created_at, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'delivered', 1, ?, ?, ?)
         ON CONFLICT(reference) DO UPDATE SET
           status = 'delivered',
           delivery_unlocked = 1,
           download_url = excluded.download_url,
           verified_at = excluded.verified_at`
      )
      .bind(
        makeId('ord'),
        reference,
        effectiveUserId,
        email,
        effectiveProductId || 'prod_sub_pro',
        resolvedTitle,
        resolvedCategory,
        paidNaira,
        platformFee,
        vendorNet,
        resolvedVendorId,
        deliveryUrl,
        nowIso,
        nowIso
      )
      .run()
      .catch(() => {});

    if (effectivePurpose === 'subscription' || resolvedCategory === 'subscription') {
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      await db
        .prepare(`UPDATE users SET subscription_tier = 'pro', subscription_expires_at = ?, updated_at = ? WHERE id = ?`)
        .bind(expiresAt, nowIso, effectiveUserId)
        .run()
        .catch(() => {});
    }
  }

  const finalUser: any = await db
    .prepare('SELECT * FROM users WHERE id = ?')
    .bind(effectiveUserId)
    .first()
    .catch(() => null);

  return {
    alreadyProcessed: false,
    balance: finalUser ? Number(finalUser.balance) : undefined,
    is_activated: finalUser ? Number(finalUser.is_activated) : undefined,
    role: finalUser?.role,
    user: finalUser,
    deliveryUrl,
    gross_amount: grossAmount,
    platform_fee: platformFee,
    net_amount: netAmount,
    transaction_type: effectivePurpose,
  };
}

/**
 * POST /api/payments/initialize
 */
export async function handleInitializePayment(request: Request, env: any): Promise<Response> {
  try {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    const authResult = await verifyFirebaseToken(authHeader, env?.FIREBASE_PROJECT_ID || 'cdsure-c360f');
    if (!authResult.success || !authResult.user) {
      return jsonResponse({ success: false, error: authResult.error || 'Unable to authenticate your account.' }, 401);
    }

    const userId = authResult.user.uid;
    const rl = checkRateLimit(`pay_init:${userId}:${getClientIp(request)}`, 20, 60_000);
    if (!rl.allowed) {
      return jsonResponse({ success: false, error: 'Too many payment requests. Please wait a moment and try again.' }, 429);
    }

    const body: any = await request.json().catch(() => ({}));
    const db = env?.DB;
    await ensureD1WalletSchema(db);

    let dbEmail = '';
    let userName = 'Member';
    if (db) {
      const existingUser: any = await db
        .prepare('SELECT id, name, email FROM users WHERE id = ?')
        .bind(userId)
        .first()
        .catch(() => null);
      if (existingUser) {
        dbEmail = existingUser.email || '';
        userName = existingUser.name || userName;
      }
    }

    const userEmail = String(authResult.user.email || dbEmail || body.email || '').trim();
    if (!userEmail || !userEmail.includes('@')) {
      return jsonResponse({ success: false, error: 'Valid email address is required to continue.' }, 400);
    }

    const productId = body.productId ? String(body.productId).trim() : null;
    const rawBodyAmount = Number(body.amount ?? body.amountNaira);
    let purpose = String(
      body.purpose ||
        (productId
          ? 'marketplace_purchase'
          : Number.isFinite(rawBodyAmount) && rawBodyAmount > 0 && !body.role && !body.requested_role
          ? 'wallet_funding'
          : 'activation')
    ).trim();
    if (purpose === 'deposit') purpose = 'wallet_funding';

    let amount = parseFloat(body.amount);
    let resolvedProduct: any = null;
    const requestedRole: 'earner' | 'employer' =
      body.requested_role === 'employer' || body.role === 'employer' ? 'employer' : 'earner';

    if (productId) {
      resolvedProduct = await resolveProductFromDbOrCatalog(db, productId);
      if (!resolvedProduct) {
        return jsonResponse({ success: false, error: 'Selected marketplace product not found or inactive.' }, 404);
      }
      amount = resolvedProduct.price_ngn;
      purpose = resolvedProduct.category === 'subscription' ? 'subscription' : 'marketplace_purchase';
    } else if (purpose === 'activation') {
      const fees = await readD1FeeSettings(db);
      amount = requestedRole === 'employer' ? fees.employer_fee : fees.earner_fee;
    } else if (purpose === 'subscription') {
      amount = isNaN(amount) || amount < 3500 ? 3500 : amount;
    } else {
      if (!isNaN(Number(body.amountNaira)) && Number(body.amountNaira) >= 100) {
        amount = Number(body.amountNaira);
      } else if (body.unit === 'kobo' && !isNaN(amount)) {
        amount = koboToNaira(amount);
      }
      if (!Number.isFinite(amount) || amount < 100 || amount > 10_000_000) {
        return jsonResponse({ success: false, error: 'Invalid deposit amount.' }, 400);
      }
      amount = Math.round(amount * 100) / 100;
    }

    const reference = body.reference ? String(body.reference).trim() : generatePaystackReference(purpose, userId);

    if (db) {
      if (purpose === 'activation') {
        const existingUser: any = await db
          .prepare('SELECT id, payment_status, is_activated, role FROM users WHERE id = ?')
          .bind(userId)
          .first()
          .catch(() => null);
        if (
          existingUser &&
          Number(existingUser.is_activated) === 1 &&
          existingUser.payment_status === 'paid' &&
          existingUser.role === requestedRole
        ) {
          return jsonResponse({ success: false, error: 'Your account is already activated.' }, 409);
        }
      }
      const duplicate = await db
        .prepare('SELECT id, status FROM transactions WHERE reference = ?')
        .bind(reference)
        .first()
        .catch(() => null);
      if (duplicate) {
        return jsonResponse({ success: false, error: 'Transaction already processed.' }, 409);
      }
    }

    const secretKey = getPaystackSecretKey(env);
    if (!secretKey) {
      return jsonResponse({ success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' }, 503);
    }

    const feeBreakdown = calculateFeeBreakdown(amount);
    const amountInKobo = nairaToKobo(feeBreakdown.grossAmount);
    const nowIso = new Date().toISOString();
    const txType =
      purpose === 'activation'
        ? requestedRole === 'employer'
          ? 'employer_activation'
          : 'worker_activation'
        : purpose === 'wallet_funding'
        ? 'deposit'
        : purpose;

    const depId = makeId('dep');
    const txId = makeId('tx');
    const txDescription =
      purpose === 'wallet_funding'
        ? `Wallet funding via Paystack (₦${feeBreakdown.grossAmount.toLocaleString()})`
        : purpose === 'activation'
        ? `${requestedRole === 'employer' ? 'Employer' : 'Worker'} Account Activation`
        : resolvedProduct?.title || purpose;

    if (db) {
      await ensureD1User(db, userId, userEmail, requestedRole);
      if (purpose === 'wallet_funding') {
        await db
          .prepare(
            `INSERT INTO deposits (id, user_id, transaction_id, paystack_reference, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, payment_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'paystack', 'pending', 'pending', ?)`
          )
          .bind(
            depId,
            userId,
            txId,
            reference,
            userEmail,
            userEmail,
            userName || userEmail.split('@')[0],
            feeBreakdown.grossAmount,
            feeBreakdown.grossAmount,
            feeBreakdown.platformFee,
            feeBreakdown.netAmount,
            reference,
            nowIso
          )
          .run()
          .catch(() => {});
      }

      await db
        .prepare(
          `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, description, status, transaction_type, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NGN', 'paystack', 'paystack', ?, 'pending', ?, ?)`
        )
        .bind(
          txId,
          reference,
          userId,
          userEmail,
          resolvedProduct?.id || null,
          feeBreakdown.grossAmount,
          feeBreakdown.grossAmount,
          feeBreakdown.platformFee,
          feeBreakdown.platformFee,
          feeBreakdown.platformFee,
          feeBreakdown.netAmount,
          txDescription,
          txType,
          nowIso
        )
        .run()
        .catch(() => {});

      if (purpose === 'activation') {
        await db
          .prepare(`UPDATE users SET requested_role = ?, activation_reference = ?, updated_at = ? WHERE id = ?`)
          .bind(requestedRole, reference, nowIso, userId)
          .run()
          .catch(() => {});
      }

      if (resolvedProduct) {
        const commRate = resolvedProduct.commission_rate ?? 0.30;
        const pFee = Math.round(amount * commRate * 100) / 100;
        const vNet = Math.round((amount - pFee) * 100) / 100;
        await db
          .prepare(
            `INSERT INTO marketplace_orders (id, reference, user_id, email, product_id, product_title, category, amount, platform_fee, vendor_amount, vendor_id, status, delivery_unlocked, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
          )
          .bind(
            makeId('ord'),
            reference,
            userId,
            userEmail,
            resolvedProduct.id,
            resolvedProduct.title,
            resolvedProduct.category,
            amount,
            pFee,
            vNet,
            resolvedProduct.vendor_id,
            nowIso
          )
          .run()
          .catch(() => {});
      }
    }

    const url = new URL(request.url);
    const origin = url.origin;
    const defaultCallback =
      purpose === 'activation'
        ? `${origin}/activate?verify=${encodeURIComponent(reference)}`
        : purpose === 'wallet_funding'
        ? `${origin}/verify-payment?type=wallet_funding&reference=${encodeURIComponent(reference)}`
        : `${origin}/verify-payment?reference=${encodeURIComponent(reference)}`;
    const callbackUrl = body.callback_url || defaultCallback;

    const paystackRes = await initializePaystackTransaction(secretKey, {
      email: userEmail,
      amountInKobo,
      reference,
      callback_url: callbackUrl,
      metadata: {
        userId,
        email: userEmail,
        brand: 'cdsure',
        business_name: 'cdsure',
        purpose,
        role: requestedRole,
        requested_role: requestedRole,
        expectedAmountNaira: feeBreakdown.grossAmount,
        platformFeeNaira: feeBreakdown.platformFee,
        netAmountNaira: feeBreakdown.netAmount,
        productId: resolvedProduct?.id || undefined,
        productTitle: resolvedProduct?.title || undefined,
        category: resolvedProduct?.category || undefined,
        vendorId: resolvedProduct?.vendor_id || undefined,
        custom_fields: [
          { display_name: 'Platform', variable_name: 'platform', value: 'cdsure' },
        ],
      },
    });

    if (!paystackRes.status || !paystackRes.data) {
      console.error('[Paystack initialize error]', {
        purpose,
        reference,
        code: paystackRes.code || '',
        message: paystackRes.message || 'Unknown Paystack error',
      });
      if (db) {
        if (purpose === 'wallet_funding') {
          await db
            .prepare(`UPDATE deposits SET status = 'failed', payment_status = 'failed' WHERE reference = ?`)
            .bind(reference)
            .run()
            .catch(() => {});
        }
        await db.prepare(`UPDATE transactions SET status = 'failed' WHERE reference = ?`).bind(reference).run().catch(() => {});
      }
      return jsonResponse(
        { success: false, error: formatPaystackErrorMessage(paystackRes, 'init') },
        400
      );
    }

    const safePublicKey = isUsablePaystackPublicKey(env?.PUBLIC_PAYSTACK_PUBLIC_KEY)
      ? env.PUBLIC_PAYSTACK_PUBLIC_KEY.trim()
      : undefined;

    return jsonResponse({
      success: true,
      message: 'Secure payment initialized.',
      authorization_url: paystackRes.data.authorization_url,
      access_code: paystackRes.data.access_code,
      reference: paystackRes.data.reference,
      ...(safePublicKey ? { public_key: safePublicKey } : {}),
      amount: feeBreakdown.grossAmount,
      gross_amount: feeBreakdown.grossAmount,
      platform_fee: feeBreakdown.platformFee,
      net_amount: feeBreakdown.netAmount,
      amountInKobo,
      currency: 'NGN',
      purpose,
      requested_role: requestedRole,
      productId: resolvedProduct?.id || null,
    });
  } catch (err: any) {
    return jsonResponse({ success: false, error: err?.message || 'Payment initialization failed.' }, 500);
  }
}

/**
 * POST /api/wallet/fund/initialize
 * Initializes dynamic wallet funding for any amount entered by the user (minimum ₦100).
 * Saves a pending record in deposits + transactions, then returns authorization_url + reference + amount.
 */
export async function handleInitializeWalletFunding(request: Request, env: any): Promise<Response> {
  try {
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    const authResult = await verifyFirebaseToken(authHeader, env?.FIREBASE_PROJECT_ID || 'cdsure-c360f');
    if (!authResult.success || !authResult.user) {
      return jsonResponse({ success: false, error: authResult.error || 'Unable to authenticate your account.' }, 401);
    }

    const userId = authResult.user.uid;
    const rl = checkRateLimit(`wallet_init:${userId}:${getClientIp(request)}`, 20, 60_000);
    if (!rl.allowed) {
      return jsonResponse({ success: false, error: 'Too many funding requests. Please wait a moment and try again.' }, 429);
    }

    const body: any = await request.json().catch(() => ({}));
    const db = env?.DB;
    await ensureD1WalletSchema(db);

    let dbEmail = '';
    let userName = 'Member';
    if (db) {
      const existingUser: any = await db
        .prepare('SELECT id, name, email FROM users WHERE id = ?')
        .bind(userId)
        .first()
        .catch(() => null);
      if (existingUser) {
        dbEmail = existingUser.email || '';
        userName = existingUser.name || userName;
      }
    }

    const userEmail = String(authResult.user.email || dbEmail || body.email || '').trim();
    if (!userEmail || !userEmail.includes('@')) {
      return jsonResponse({ success: false, error: 'Valid email address on your account is required.' }, 400);
    }

    let amount = Number(body.amount ?? body.amountNaira);
    if (body.unit === 'kobo' && Number.isFinite(amount)) {
      amount = koboToNaira(amount);
    }
    if (!Number.isFinite(amount) || amount < 100 || amount > 10_000_000) {
      return jsonResponse({ success: false, error: 'Invalid deposit amount.' }, 400);
    }
    amount = Math.round(amount * 100) / 100;

    const secretKey = getPaystackSecretKey(env);
    if (!secretKey) {
      return jsonResponse({ success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' }, 503);
    }

    const feeBreakdown = calculateFeeBreakdown(amount);
    const reference = generatePaystackReference('wallet_funding', userId);
    const amountInKobo = nairaToKobo(feeBreakdown.grossAmount);
    const nowIso = new Date().toISOString();
    const depId = makeId('dep');
    const txId = makeId('tx');

    if (db) {
      await ensureD1User(db, userId, userEmail, '');
      await db
        .prepare(
          `INSERT INTO deposits (id, user_id, transaction_id, paystack_reference, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, payment_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'paystack', 'pending', 'pending', ?)`
        )
        .bind(
          depId,
          userId,
          txId,
          reference,
          userEmail,
          userEmail,
          userName || userEmail.split('@')[0],
          feeBreakdown.grossAmount,
          feeBreakdown.grossAmount,
          feeBreakdown.platformFee,
          feeBreakdown.netAmount,
          reference,
          nowIso
        )
        .run();

      await db
        .prepare(
          `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, description, status, transaction_type, created_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'NGN', 'paystack', 'paystack', ?, 'pending', 'deposit', ?)`
        )
        .bind(
          txId,
          reference,
          userId,
          userEmail,
          feeBreakdown.grossAmount,
          feeBreakdown.grossAmount,
          feeBreakdown.platformFee,
          feeBreakdown.platformFee,
          feeBreakdown.platformFee,
          feeBreakdown.netAmount,
          `Wallet funding via Paystack (₦${feeBreakdown.grossAmount.toLocaleString()})`,
          nowIso
        )
        .run()
        .catch(() => {});
    }

    const url = new URL(request.url);
    const origin = url.origin;
    const callbackUrl = body.callback_url || `${origin}/verify-payment?type=wallet_funding&reference=${encodeURIComponent(reference)}`;

    const paystackRes = await initializePaystackTransaction(secretKey, {
      email: userEmail,
      amountInKobo,
      reference,
      callback_url: callbackUrl,
      channels: ['card', 'bank', 'bank_transfer', 'ussd', 'qr', 'mobile_money'],
      metadata: {
        userId,
        email: userEmail,
        brand: 'cdsure',
        business_name: 'cdsure',
        purpose: 'wallet_funding',
        expectedAmountNaira: feeBreakdown.grossAmount,
        platformFeeNaira: feeBreakdown.platformFee,
        netWalletCreditNaira: feeBreakdown.netAmount,
        custom_fields: [
          { display_name: 'Service', variable_name: 'service', value: 'cdsure Wallet Funding' },
        ],
      },
    });

    if (!paystackRes.status || !paystackRes.data) {
      console.error('[Paystack wallet fund initialize error]', {
        reference,
        code: paystackRes.code || '',
        message: paystackRes.message || 'Unknown Paystack error',
      });
      if (db) {
        await db
          .prepare(`UPDATE deposits SET status = 'failed', payment_status = 'failed' WHERE reference = ?`)
          .bind(reference)
          .run()
          .catch(() => {});
        await db.prepare(`UPDATE transactions SET status = 'failed' WHERE reference = ?`).bind(reference).run().catch(() => {});
      }
      return jsonResponse(
        { success: false, error: formatPaystackErrorMessage(paystackRes, 'init') },
        400
      );
    }

    const safePublicKey = isUsablePaystackPublicKey(env?.PUBLIC_PAYSTACK_PUBLIC_KEY)
      ? env.PUBLIC_PAYSTACK_PUBLIC_KEY.trim()
      : undefined;

    return jsonResponse({
      success: true,
      message: 'Secure wallet funding initialized.',
      authorization_url: paystackRes.data.authorization_url,
      access_code: paystackRes.data.access_code,
      reference: paystackRes.data.reference,
      ...(safePublicKey ? { public_key: safePublicKey } : {}),
      amount: feeBreakdown.grossAmount,
      gross_amount: feeBreakdown.grossAmount,
      platform_fee: feeBreakdown.platformFee,
      net_amount: feeBreakdown.netAmount,
      amountInKobo,
      currency: 'NGN',
      purpose: 'wallet_funding',
    });
  } catch (err: any) {
    return jsonResponse({ success: false, error: err?.message || 'Wallet funding initialization failed.' }, 500);
  }
}

/**
 * GET / POST /api/verify-payment & /api/payments/verify & /api/wallet/verify
 */
export async function handleVerifyPayment(request: Request, env: any): Promise<Response> {
  try {
    const secretKey = getPaystackSecretKey(env);
    if (!secretKey) {
      return jsonResponse({ success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' }, 503);
    }

    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    let authenticatedUid: string | null = null;
    let authenticatedEmail = '';
    if (request.method === 'POST' || authHeader) {
      const authResult = await verifyFirebaseToken(authHeader, env?.FIREBASE_PROJECT_ID || 'cdsure-c360f');
      if (!authResult.success || !authResult.user) {
        return jsonResponse({ success: false, error: authResult.error || 'Unable to authenticate your account.' }, 401);
      }
      authenticatedUid = authResult.user.uid;
      authenticatedEmail = String(authResult.user.email || '').trim().toLowerCase();
    }

    const rl = checkRateLimit(`pay_ver:${authenticatedUid || getClientIp(request)}`, 30, 60_000);
    if (!rl.allowed) {
      return jsonResponse({ success: false, error: 'Too many verification attempts. Please wait a moment.' }, 429);
    }

    const url = new URL(request.url);
    let reference = url.searchParams.get('reference') || url.searchParams.get('trxref');
    if (!reference && request.method === 'POST') {
      const body: any = await request.json().catch(() => ({}));
      reference = body.reference || body.trxref;
    }

    if (!reference || !String(reference).trim()) {
      return jsonResponse({ success: false, error: 'Transaction reference is required.' }, 400);
    }
    reference = String(reference).trim();

    const db = env?.DB;
    await ensureD1WalletSchema(db);

    const existingTx: any = db
      ? await db
          .prepare('SELECT id, user_id, email, product_id, amount, status, transaction_type FROM transactions WHERE reference = ?')
          .bind(reference)
          .first()
          .catch(() => null)
      : null;

    const existingDep: any = db
      ? await db
          .prepare('SELECT id, user_id, email, user_email, user_name, amount, currency, status FROM deposits WHERE reference = ?')
          .bind(reference)
          .first()
          .catch(() => null)
      : null;

    const ownerCandidate = existingTx?.user_id || existingDep?.user_id;
    if (authenticatedUid && ownerCandidate && ownerCandidate !== authenticatedUid) {
      return jsonResponse({ success: false, error: 'Forbidden: Transaction does not belong to your account.' }, 403);
    }

    const verifyRes = await verifyPaystackTransaction(secretKey, reference);
    if (!verifyRes.status || !verifyRes.data) {
      console.error('[Paystack verify error]', {
        reference,
        code: verifyRes.code || '',
        message: verifyRes.message || 'Unknown Paystack verification error',
      });
      return jsonResponse(
        {
          success: false,
          status: 'failed',
          error: formatPaystackErrorMessage(verifyRes, 'verify'),
        },
        400
      );
    }

    const pData = verifyRes.data;

    if (pData.reference !== reference) {
      return jsonResponse({ success: false, error: 'Payment verification failed.' }, 400);
    }
    if (pData.domain && String(pData.domain).toLowerCase() !== 'live' && !isTestEnvironment()) {
      return jsonResponse({ success: false, status: 'failed', error: 'Test-mode transactions are rejected in production.' }, 400);
    }
    if (String(pData.currency).toUpperCase() !== 'NGN') {
      return jsonResponse({ success: false, error: `Invalid currency ${pData.currency}. Expected NGN.` }, 400);
    }

    const metadata = pData.metadata || {};
    let txOwnerId = existingTx?.user_id || existingDep?.user_id || metadata.userId || authenticatedUid;
    if (!txOwnerId && db && (pData.customer?.email || metadata.email)) {
      const lookupEmail = String(pData.customer?.email || metadata.email).trim().toLowerCase();
      const matchedUser: any = await db
        .prepare('SELECT id FROM users WHERE LOWER(email) = ?')
        .bind(lookupEmail)
        .first()
        .catch(() => null);
      if (matchedUser?.id) txOwnerId = matchedUser.id;
    }

    if (authenticatedUid && txOwnerId && txOwnerId !== authenticatedUid) {
      return jsonResponse({ success: false, error: 'Forbidden: Transaction ownership verification failed.' }, 403);
    }
    if (!authenticatedUid && !txOwnerId) {
      return jsonResponse({ success: false, error: 'Unable to authenticate your account.' }, 401);
    }

    if (pData.status !== 'success') {
      if (db && existingTx && existingTx.status !== 'success') {
        const mappedStatus = pData.status === 'abandoned' ? 'abandoned' : 'failed';
        await db
          .prepare(`UPDATE transactions SET status = ?, gateway_response = ? WHERE reference = ?`)
          .bind(mappedStatus, pData.gateway_response || pData.status, reference)
          .run()
          .catch(() => {});
      }
      if (db && existingDep && existingDep.status === 'pending') {
        const mappedStatus = pData.status === 'abandoned' ? 'abandoned' : 'failed';
        await db
          .prepare(`UPDATE deposits SET status = ?, payment_status = ? WHERE reference = ?`)
          .bind(mappedStatus, mappedStatus, reference)
          .run()
          .catch(() => {});
      }

      return jsonResponse(
        {
          success: false,
          status: pData.status,
          reference,
          error: 'Payment verification failed.',
        },
        400
      );
    }

    const paidNaira = koboToNaira(pData.amount);
    const rawPurpose =
      existingTx?.transaction_type ||
      (existingDep ? 'wallet_funding' : null) ||
      metadata.purpose ||
      (reference.startsWith('CDSURE-') && !reference.startsWith('CDSURE-DEP') && !reference.startsWith('CDSURE-MKT')
        ? 'activation'
        : reference.includes('mkt')
        ? 'marketplace_purchase'
        : 'wallet_funding');
    const purpose =
      rawPurpose === 'worker_activation' || rawPurpose === 'employer_activation'
        ? 'activation'
        : rawPurpose;

    const requestedRole = metadata.requested_role === 'employer' || metadata.role === 'employer' ? 'employer' : 'earner';

    let expectedNaira = existingDep?.amount
      ? Number(existingDep.amount)
      : existingTx?.amount
      ? Number(existingTx.amount)
      : metadata.expectedAmountNaira
      ? Number(metadata.expectedAmountNaira)
      : 0;

    if (purpose === 'activation' && expectedNaira <= 0) {
      const fees = await readD1FeeSettings(db);
      expectedNaira = requestedRole === 'employer' ? fees.employer_fee : fees.earner_fee;
    }

    if (expectedNaira > 0 && pData.amount < nairaToKobo(expectedNaira)) {
      return jsonResponse(
        {
          success: false,
          error: 'Paid amount does not match the expected deposit amount.',
        },
        400
      );
    }

    const nowIso = pData.paid_at || new Date().toISOString();
    const resolvedEmail =
      existingTx?.email ||
      existingDep?.email ||
      existingDep?.user_email ||
      pData.customer?.email ||
      metadata.email ||
      authenticatedEmail ||
      '';

    const fulfillment = await markPaymentVerifiedInD1(db, {
      reference,
      userId: txOwnerId || authenticatedUid || 'unknown',
      email: resolvedEmail,
      paidNaira,
      currency: pData.currency,
      purpose,
      requestedRole,
      productId: existingTx?.product_id || metadata.productId || null,
      productTitle: metadata.productTitle || null,
      category: metadata.category || null,
      vendorId: metadata.vendorId || null,
      gatewayResponse: pData.gateway_response || 'Approved',
      nowIso,
    });

    const respGross = fulfillment.gross_amount ?? paidNaira;
    const respFee = fulfillment.platform_fee ?? calculateFeeBreakdown(paidNaira).platformFee;
    const respNet = fulfillment.net_amount ?? calculateFeeBreakdown(paidNaira).netAmount;
    const creditedToWallet =
      purpose === 'wallet_funding' || purpose === 'deposit' ? respNet : 0;

    return jsonResponse({
      success: true,
      alreadyVerified: fulfillment.alreadyProcessed,
      message: fulfillment.alreadyProcessed
        ? 'Transaction already processed.'
        : 'Payment Received - cdsure',
      reference,
      amount: respGross,
      gross_amount: respGross,
      platform_fee: respFee,
      net_amount: respNet,
      amount_credited: creditedToWallet,
      currency: pData.currency,
      status: 'success',
      payment_status: 'paid',
      purpose,
      transaction_type: fulfillment.transaction_type || rawPurpose,
      role: fulfillment.role,
      user: fulfillment.user,
      sender_name: fulfillment.user?.name || existingDep?.user_name || resolvedEmail.split('@')[0] || 'cdsure Member',
      sender_email: fulfillment.user?.email || resolvedEmail,
      productId: existingTx?.product_id || metadata.productId || null,
      delivered: Boolean(fulfillment.deliveryUrl),
      delivery_url: fulfillment.deliveryUrl || null,
      userId: txOwnerId || authenticatedUid,
      is_activated: fulfillment.is_activated,
      balance: fulfillment.balance,
      verified_at: nowIso,
    });
  } catch {
    return jsonResponse({ success: false, error: 'Payment verification failed.' }, 500);
  }
}

/**
 * GET / POST /api/wallet/verify?reference=xxx
 */
export async function handleVerifyWalletFunding(request: Request, env: any): Promise<Response> {
  return handleVerifyPayment(request, env);
}

/**
 * POST /api/payments/webhook & /api/webhook/paystack
 * Reads raw request body, verifies HMAC SHA-512 x-paystack-signature,
 * re-verifies the transaction directly with the payment gateway API,
 * matches reference + amount against D1, and atomically credits the wallet.
 */
export async function handlePaystackWebhook(request: Request, env: any): Promise<Response> {
  try {
    const secretKey = getPaystackSecretKey(env);
    if (!secretKey) {
      return new Response('Paystack secret key not configured', { status: 500 });
    }

    const signature = request.headers.get('x-paystack-signature');
    const rawBody = await request.text();
    if (!rawBody) {
      return new Response('Empty body', { status: 400 });
    }

    const isValid = await verifyPaystackWebhookSignature(rawBody, signature, secretKey);
    if (!isValid) {
      return new Response('Invalid webhook signature', { status: 401 });
    }

    const eventPayload: any = JSON.parse(rawBody);
    const eventType = eventPayload.event;
    const data = eventPayload.data;

    if (!data || !data.reference) {
      return jsonResponse({ status: true, message: 'No reference in payload; ignored.' }, 200);
    }

    const db = env?.DB;
    await ensureD1WalletSchema(db);

    const reference = String(data.reference).trim();
    const currency = String(data.currency || 'NGN').toUpperCase();
    const metadata = data.metadata || {};
    const nowIso = data.paid_at || new Date().toISOString();

    if (eventType === 'charge.success' && currency === 'NGN') {
      if (db) {
        const existingEvent = await db
          .prepare('SELECT id FROM payment_events WHERE reference = ? AND event_type = ?')
          .bind(reference, eventType)
          .first()
          .catch(() => null);

        if (existingEvent) {
          return jsonResponse({ status: true, message: 'Webhook event already processed' }, 200);
        }
      }

      // Verify transaction directly with Paystack API when sk_live_ key is configured
      let verifiedAmountKobo = Number(data.amount || 0);
      let verifiedGatewayResponse = data.gateway_response || 'Approved via Webhook';
      let verifiedCustomerEmail = String(data.customer?.email || metadata.email || '').trim().toLowerCase();

      if (secretKey && secretKey.startsWith('sk_live_')) {
        const apiVerify = await verifyPaystackTransaction(secretKey, reference).catch(() => null);
        if (apiVerify?.status && apiVerify.data) {
          const v = apiVerify.data;
          if (v.status !== 'success' || v.reference !== reference || String(v.currency).toUpperCase() !== 'NGN') {
            return jsonResponse({ status: false, message: 'Transaction did not verify as successful NGN charge.' }, 400);
          }
          if (v.domain && String(v.domain).toLowerCase() !== 'live') {
            return jsonResponse({ status: false, message: 'Test-mode webhook events are ignored.' }, 400);
          }
          verifiedAmountKobo = Number(v.amount || verifiedAmountKobo);
          verifiedGatewayResponse = v.gateway_response || verifiedGatewayResponse;
          verifiedCustomerEmail = String(v.customer?.email || verifiedCustomerEmail).trim().toLowerCase();
        }
      }

      const amountNaira = koboToNaira(verifiedAmountKobo);
      let resolvedUserId = metadata.userId || '';
      let storedDepAmount = 0;

      if (db) {
        const depRow: any = await db
          .prepare('SELECT user_id, amount, status FROM deposits WHERE reference = ?')
          .bind(reference)
          .first()
          .catch(() => null);
        const txRow: any = await db
          .prepare('SELECT user_id, amount FROM transactions WHERE reference = ?')
          .bind(reference)
          .first()
          .catch(() => null);

        if (depRow) {
          storedDepAmount = Number(depRow.amount || 0);
          if (!resolvedUserId) resolvedUserId = depRow.user_id || '';
        }
        if (txRow && !resolvedUserId) {
          resolvedUserId = txRow.user_id || '';
          if (!storedDepAmount) storedDepAmount = Number(txRow.amount || 0);
        }

        if (storedDepAmount > 0 && verifiedAmountKobo < nairaToKobo(storedDepAmount)) {
          return jsonResponse({ status: false, message: 'Webhook paid amount is less than stored deposit amount.' }, 400);
        }

        if (!resolvedUserId && verifiedCustomerEmail) {
          const userByEmail: any = await db
            .prepare('SELECT id FROM users WHERE LOWER(email) = ?')
            .bind(verifiedCustomerEmail)
            .first()
            .catch(() => null);
          resolvedUserId = userByEmail?.id || '';
        }

        await db
          .prepare(
            `INSERT OR IGNORE INTO payment_events (id, event_type, reference, user_id, amount, payload, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(makeId('evt'), eventType, reference, resolvedUserId || 'unknown', amountNaira, rawBody, nowIso)
          .run()
          .catch(() => {});
      }

      const purpose =
        metadata.purpose ||
        (reference.startsWith('CDSURE-') && !reference.startsWith('CDSURE-DEP') && !reference.startsWith('CDSURE-MKT')
          ? 'activation'
          : 'wallet_funding');
      const requestedRole = metadata.requested_role === 'employer' || metadata.role === 'employer' ? 'employer' : 'earner';

      if (resolvedUserId) {
        await markPaymentVerifiedInD1(db, {
          reference,
          userId: resolvedUserId,
          email: verifiedCustomerEmail,
          paidNaira: amountNaira,
          currency,
          purpose,
          requestedRole,
          productId: metadata.productId || null,
          productTitle: metadata.productTitle || null,
          category: metadata.category || null,
          vendorId: metadata.vendorId || null,
          gatewayResponse: verifiedGatewayResponse,
          nowIso,
        });
      }
    }

    return jsonResponse({ status: true, message: 'Webhook processed successfully' }, 200);
  } catch {
    return new Response('Webhook processing error', { status: 500 });
  }
}
