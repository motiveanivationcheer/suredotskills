import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../../server/auth';
import {
  resolveServerEnv,
  ensureDatabaseSchema,
  requireDatabaseResponse,
  syncUserWallet,
  createNotification,
  recordAdminLog,
} from '../../../../lib/database';
import { calculateFeeBreakdown } from '../../../../server/fees';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const admin = await requireAdmin(request.headers.get('Authorization'), env);
    if (!admin.success || !admin.user) {
      return new Response(JSON.stringify({ success: false, error: admin.error }), { status: admin.status, headers: CORS });
    }

    await ensureDatabaseSchema(env.DB);

    const body: any = await request.json().catch(() => ({}));
    const withdrawalId = String(body.withdrawalId || body.id || '').trim();
    const w: any = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ?').bind(withdrawalId).first();
    if (!w) {
      return new Response(JSON.stringify({ success: false, error: 'Withdrawal not found.' }), {
        status: 404,
        headers: CORS,
      });
    }
    if (String(w.status || '').toLowerCase() !== 'pending') {
      return new Response(JSON.stringify({ success: false, error: `Withdrawal already ${w.status}.` }), {
        status: 409,
        headers: CORS,
      });
    }

    const breakdown = calculateFeeBreakdown(Number(w.gross_amount || w.amount || 0));
    const alreadyReserved = Number(w.funds_reserved || 0) === 1;
    const user: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(w.user_id).first();
    if (!user) {
      return new Response(JSON.stringify({ success: false, error: 'User not found.' }), { status: 404, headers: CORS });
    }
    if (!alreadyReserved && Number(user.balance || 0) < breakdown.grossAmount) {
      return new Response(JSON.stringify({ success: false, error: 'Insufficient balance for this user.' }), {
        status: 400,
        headers: CORS,
      });
    }

    const nowIso = new Date().toISOString();
    const batchRes = await env.DB.batch([
      env.DB.prepare(
        `UPDATE withdrawals
         SET status = 'Paid',
             gross_amount = ?,
             fee = ?,
             platform_fee = ?,
             net_amount = ?,
             transaction_type = 'withdrawal',
             admin_id = ?,
             reviewed_at = ?,
             updated_at = ?,
             completed_at = ?
         WHERE id = ? AND LOWER(status) = 'pending'`
      ).bind(
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        admin.user.uid,
        nowIso,
        nowIso,
        nowIso,
        withdrawalId
      ),
      env.DB.prepare(
        `UPDATE users
         SET balance = CASE
               WHEN ? = 1 THEN COALESCE(balance, 0)
               ELSE ROUND(COALESCE(balance, 0) - ?, 2)
             END,
             total_withdrawn = ROUND(COALESCE(total_withdrawn, 0) + ?, 2),
             total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
             updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM withdrawals WHERE id = ? AND status = 'Paid' AND completed_at = ?)`
      ).bind(
        alreadyReserved ? 1 : 0,
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        nowIso,
        w.user_id,
        withdrawalId,
        nowIso
      ),
      env.DB.prepare(
        `UPDATE wallet_transactions
         SET status = 'Paid',
             gross_amount = ?,
             fee_amount = ?,
             platform_fee = ?,
             net_amount = ?,
             transaction_type = 'withdrawal',
             admin_id = ?,
             completed_at = ?
         WHERE reference = ?`
      ).bind(
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        admin.user.uid,
        nowIso,
        w.id
      ),
    ]);

    if (Number(batchRes?.[0]?.meta?.changes ?? 0) !== 1) {
      return new Response(JSON.stringify({ success: false, error: 'Withdrawal already processed.' }), {
        status: 409,
        headers: CORS,
      });
    }

    await syncUserWallet(env.DB, w.user_id);
    await createNotification(
      env.DB,
      w.user_id,
      'Withdrawal Paid',
      `Your withdrawal of ₦${breakdown.grossAmount.toLocaleString()} (₦${breakdown.netAmount.toLocaleString()} payout after 30% fee) has been marked paid.`,
      'wallet'
    );
    await recordAdminLog(
      env.DB,
      admin.user.uid,
      'approve_withdrawal',
      `Approved withdrawal ${withdrawalId} for user ${w.user_id}: ₦${breakdown.netAmount} payout`
    );

    return new Response(
      JSON.stringify({
        success: true,
        message: `Withdrawal approved. Payout ₦${breakdown.netAmount.toLocaleString()} (30% fee: ₦${breakdown.platformFee.toLocaleString()}).`,
        gross_amount: breakdown.grossAmount,
        platform_fee: breakdown.platformFee,
        net_amount: breakdown.netAmount,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Withdrawal approval failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
