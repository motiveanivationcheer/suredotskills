import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, getActivationFees, requireDatabaseResponse } from '../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const admin = await requireAdmin(request.headers.get('Authorization'), env);
    if (!admin.success || !admin.user) {
      return new Response(JSON.stringify({ success: false, error: admin.error }), { status: admin.status, headers: CORS });
    }

    await ensureDatabaseSchema(env.DB);
    const fees = await getActivationFees(env.DB);

    const { results: users } = await env.DB.prepare(
      `SELECT id, name, email, phone, role, requested_role, payment_status, activation_reference,
              activation_amount, activation_paid_at, status, balance, created_at
       FROM users
       ORDER BY created_at DESC`
    ).all();

    const { results: deposits } = await env.DB.prepare(
      `SELECT d.*, u.phone as user_phone
       FROM deposits d
       LEFT JOIN users u ON d.user_id = u.id
       ORDER BY CASE WHEN LOWER(d.status) = 'pending' THEN 0 ELSE 1 END, d.created_at DESC`
    ).all();

    const { results: withdrawals } = await env.DB.prepare(
      `SELECT w.*, u.balance as current_user_balance, u.phone as user_phone
       FROM withdrawals w
       LEFT JOIN users u ON w.user_id = u.id
       ORDER BY CASE WHEN LOWER(w.status) = 'pending' THEN 0 ELSE 1 END, w.created_at DESC`
    ).all();

    const userList = (users || []).map((u: any) => ({
      ...u,
      expected_fee: u.requested_role === 'employer' ? fees.employer_fee : fees.earner_fee,
    }));
    const depList = deposits || [];
    const wdrList = withdrawals || [];

    return new Response(
      JSON.stringify({
        success: true,
        adminEmail: admin.user.email,
        fees,
        users: userList,
        deposits: depList,
        withdrawals: wdrList,
        counts: {
          paidUsers: userList.filter((u: any) => u.payment_status === 'paid').length,
          unpaidUsers: userList.filter((u: any) => u.payment_status !== 'paid').length,
          pendingDeposits: depList.filter((d: any) => String(d.status || '').toLowerCase() === 'pending').length,
          pendingWithdrawals: wdrList.filter((w: any) => String(w.status || '').toLowerCase() === 'pending').length,
        },
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to load admin overview' }), {
      status: 500,
      headers: CORS,
    });
  }
};
