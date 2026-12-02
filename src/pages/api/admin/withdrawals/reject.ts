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
import { roundCurrency } from '../../../../server/fees';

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
    const reason = String(body.reason || 'Withdrawal rejected by admin.').trim();
    const nextStatus = String(body.status || '').trim().toLowerCase() === 'failed' ? 'Failed' : 'Rejected';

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

    const restoreAmount =
      Number(w.funds_reserved) === 1 && !w.restored_at ? roundCurrency(Number(w.gross_amount || w.amount || 0)) : 0;
    const nowIso = new Date().toISOString();

    const batchRes = await env.DB.batch([
      env.DB.prepare(
        `UPDATE withdrawals
         SET status = ?,
             admin_id = ?,
             admin_note = ?,
             reviewed_at = ?,
             completed_at = ?,
             updated_at = ?,
             restored_at = CASE WHEN COALESCE(funds_reserved, 0) = 1 AND restored_at IS NULL THEN ? ELSE restored_at END
         WHERE id = ? AND LOWER(status) = 'pending'`
      ).bind(nextStatus, admin.user.uid, reason, nowIso, nowIso, nowIso, nowIso, withdrawalId),
      env.DB.prepare(
        `UPDATE users
         SET balance = ROUND(COALESCE(balance, 0) + ?, 2),
             updated_at = ?
         WHERE id = ? AND ? > 0 AND EXISTS (SELECT 1 FROM withdrawals WHERE id = ? AND status = ? AND restored_at = ?)`
      ).bind(restoreAmount, nowIso, w.user_id, restoreAmount, withdrawalId, nextStatus, nowIso),
      env.DB.prepare(
        `UPDATE wallet_transactions
         SET status = ?,
             admin_id = ?,
             completed_at = ?
         WHERE reference = ?`
      ).bind(nextStatus, admin.user.uid, nowIso, w.id),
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
      `Withdrawal ${nextStatus}`,
      restoreAmount > 0
        ? `Your withdrawal request was marked ${nextStatus} and ₦${restoreAmount.toLocaleString()} was restored to your wallet. Note: ${reason}`
        : `Your withdrawal request was marked ${nextStatus}. Note: ${reason}`,
      'withdrawal'
    );
    await recordAdminLog(
      env.DB,
      admin.user.uid,
      `withdrawal_${nextStatus.toLowerCase()}`,
      `Marked withdrawal ${withdrawalId} as ${nextStatus}; restored ₦${restoreAmount.toLocaleString()} to ${w.user_id}`
    );

    return new Response(
      JSON.stringify({
        success: true,
        status: nextStatus,
        restored_amount: restoreAmount,
        message:
          restoreAmount > 0
            ? `Withdrawal marked ${nextStatus} and ₦${restoreAmount.toLocaleString()} restored to wallet balance.`
            : `Withdrawal marked ${nextStatus}.`,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Withdrawal rejection failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
