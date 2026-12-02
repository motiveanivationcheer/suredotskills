import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../../lib/database';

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
    const userId = String(body.userId || body.user_id || '').trim();
    const bonusAmount = Math.max(0, Number(body.bonusAmount ?? body.bonus ?? 0) || 0);
    if (!userId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing userId.' }), { status: 400, headers: CORS });
    }

    const target: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    if (!target) {
      return new Response(JSON.stringify({ success: false, error: 'User not found.' }), { status: 404, headers: CORS });
    }
    if (Number(target.employer_approved) === 1) {
      return new Response(JSON.stringify({ success: false, error: 'Employer is already approved.' }), {
        status: 409,
        headers: CORS,
      });
    }

    const nowIso = new Date().toISOString();
    const txId = 'wtx_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const txRef = `act_credit_${Date.now()}_${crypto.randomUUID().slice(0, 4)}`;

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE users
         SET role = 'employer', requested_role = 'employer', employer_approved = 1,
             employer_status = 'approved', employer_approved_at = ?, employer_rejection_reason = NULL,
             is_activated = 1, payment_status = 'paid', status = 'active', activation_paid_at = ?,
             balance = COALESCE(balance, 0) + ?, updated_at = ?
         WHERE id = ?`
      ).bind(nowIso, nowIso, bonusAmount, nowIso, userId),
      env.DB.prepare(
        `INSERT INTO wallet_transactions (id, user_id, reference, amount, fee_amount, net_amount, type, description, status, admin_id, created_at)
         VALUES (?, ?, ?, ?, 0, ?, 'activation_credit', ?, 'Approved', ?, ?)`
      ).bind(
        txId,
        userId,
        txRef,
        bonusAmount,
        bonusAmount,
        bonusAmount > 0
          ? `Employer activation approved with ₦${bonusAmount.toLocaleString()} credit`
          : 'Employer activation approved by Admin',
        admin.user.uid,
        nowIso
      ),
    ]);

    const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    return new Response(JSON.stringify({ success: true, user: updated }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Employer approval failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
