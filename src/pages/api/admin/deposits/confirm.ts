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
    const depositId = String(body.depositId || body.id || '').trim();
    const dep: any = await env.DB.prepare('SELECT * FROM deposits WHERE id = ?').bind(depositId).first();
    if (!dep) {
      return new Response(JSON.stringify({ success: false, error: 'Deposit not found.' }), {
        status: 404,
        headers: CORS,
      });
    }
    if (String(dep.status || '').toLowerCase() !== 'pending') {
      return new Response(JSON.stringify({ success: false, error: `Deposit already ${dep.status}.` }), {
        status: 409,
        headers: CORS,
      });
    }

    const breakdown = calculateFeeBreakdown(Number(dep.gross_amount || dep.amount || 0));
    const nowIso = new Date().toISOString();

    const batchRes = await env.DB.batch([
      env.DB.prepare(
        `UPDATE deposits
         SET status = 'Approved',
             payment_status = 'verified',
             gross_amount = ?,
             platform_fee = ?,
             net_amount = ?,
             transaction_type = 'deposit',
             admin_id = ?,
             reviewed_at = ?,
             verified_at = ?,
             completed_at = ?
         WHERE id = ? AND LOWER(status) = 'pending'`
      ).bind(
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.netAmount,
        admin.user.uid,
        nowIso,
        nowIso,
        nowIso,
        depositId
      ),
      env.DB.prepare(
        `UPDATE wallet_transactions
         SET status = 'Approved',
             gross_amount = ?,
             fee_amount = ?,
             platform_fee = ?,
             net_amount = ?,
             transaction_type = 'deposit',
             admin_id = ?,
             completed_at = ?
         WHERE reference = ? AND LOWER(status) = 'pending'`
      ).bind(
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        admin.user.uid,
        nowIso,
        dep.reference
      ),
      env.DB.prepare(
        `UPDATE users
         SET balance = ROUND(COALESCE(balance, 0) + ?, 2),
             total_deposited = ROUND(COALESCE(total_deposited, 0) + ?, 2),
             total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
             updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM deposits WHERE id = ? AND status = 'Approved' AND completed_at = ?)`
      ).bind(breakdown.netAmount, breakdown.netAmount, breakdown.platformFee, nowIso, dep.user_id, depositId, nowIso),
    ]);

    if (Number(batchRes?.[0]?.meta?.changes ?? 0) !== 1) {
      return new Response(JSON.stringify({ success: false, error: 'Deposit already processed.' }), {
        status: 409,
        headers: CORS,
      });
    }

    await syncUserWallet(env.DB, dep.user_id);
    await createNotification(
      env.DB,
      dep.user_id,
      'Deposit Approved',
      `Your deposit of ₦${breakdown.grossAmount.toLocaleString()} was approved. ₦${breakdown.netAmount.toLocaleString()} net credited to your wallet.`,
      'wallet'
    );
    await recordAdminLog(
      env.DB,
      admin.user.uid,
      'confirm_deposit',
      `Confirmed deposit ${depositId} for user ${dep.user_id}: ₦${breakdown.netAmount} credited (30% fee ₦${breakdown.platformFee})`
    );

    return new Response(
      JSON.stringify({
        success: true,
        message: `Deposit confirmed. ₦${breakdown.netAmount.toLocaleString()} credited after ₦${breakdown.platformFee.toLocaleString()} (30%) platform fee.`,
        gross_amount: breakdown.grossAmount,
        platform_fee: breakdown.platformFee,
        net_amount: breakdown.netAmount,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to confirm deposit' }), {
      status: 500,
      headers: CORS,
    });
  }
};
