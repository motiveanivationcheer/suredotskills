import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, getActivationFees, requireDatabaseResponse } from '../../../../lib/database';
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
    const targetUserId = String(body.userId || body.user_id || '').trim();
    if (!targetUserId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing userId.' }), { status: 400, headers: CORS });
    }

    const user: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(targetUserId).first();
    if (!user) {
      return new Response(JSON.stringify({ success: false, error: 'User not found.' }), { status: 404, headers: CORS });
    }

    const fees = await getActivationFees(env.DB);
    const targetRole = user.requested_role === 'employer' ? 'employer' : 'earner';
    if (
      (user.payment_status === 'paid' || Number(user.is_activated) === 1) &&
      (targetRole === 'earner' || user.role === 'employer' || Number(user.employer_approved) === 1)
    ) {
      return new Response(JSON.stringify({ success: false, error: 'Account is already activated.' }), {
        status: 409,
        headers: CORS,
      });
    }

    const feeAmount = targetRole === 'employer' ? fees.employer_fee : fees.earner_fee;
    const breakdown = calculateFeeBreakdown(feeAmount);
    const txType = targetRole === 'employer' ? 'employer_activation' : 'worker_activation';
    const nowIso = new Date().toISOString();
    const reference = user.activation_reference || `MANUAL-${targetUserId.slice(0, 8)}-${Date.now()}`;

    await env.DB.batch([
      env.DB.prepare(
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
             total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
             updated_at = ?
         WHERE id = ?`
      ).bind(
        reference,
        breakdown.grossAmount,
        nowIso,
        targetRole,
        targetRole,
        targetRole === 'employer' ? 1 : 0,
        targetRole === 'employer' ? 'approved' : 'none',
        breakdown.platformFee,
        nowIso,
        targetUserId
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, admin_id, created_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?, ?, ?)`
      ).bind(
        'wtx_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        targetUserId,
        `${reference}_manual`,
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        txType,
        txType,
        `Manual Activation Confirmed by Admin (${targetRole.toUpperCase()})`,
        admin.user.uid,
        nowIso,
        nowIso
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount, currency, payment_gateway, status, transaction_type, created_at, verified_at, completed_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'NGN', 'manual', 'success', ?, ?, ?, ?)`
      ).bind(
        'tx_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        `${reference}_manual`,
        targetUserId,
        user.email || '',
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        txType,
        nowIso,
        nowIso,
        nowIso
      ),
    ]);

    const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(targetUserId).first();
    return new Response(
      JSON.stringify({
        success: true,
        user: updated,
        gross_amount: breakdown.grossAmount,
        platform_fee: breakdown.platformFee,
        net_amount: breakdown.netAmount,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to mark paid' }), {
      status: 500,
      headers: CORS,
    });
  }
};
