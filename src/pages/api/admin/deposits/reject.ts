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
    const depositId = String(body.depositId || body.id || '').trim();
    const reason = String(body.reason || 'Deposit proof rejected by admin.').trim();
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

    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE deposits SET status = 'Rejected', admin_id = ?, admin_note = ?, reviewed_at = ? WHERE id = ?`
      ).bind(admin.user.uid, reason, nowIso, depositId),
      env.DB.prepare(`UPDATE wallet_transactions SET status = 'Rejected', admin_id = ? WHERE reference = ?`).bind(
        admin.user.uid,
        dep.reference
      ),
    ]);

    return new Response(JSON.stringify({ success: true, message: 'Deposit rejected.' }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to reject deposit' }), {
      status: 500,
      headers: CORS,
    });
  }
};
