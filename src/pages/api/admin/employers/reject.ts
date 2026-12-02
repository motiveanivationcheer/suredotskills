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
    const reason = String(body.reason || 'Activation payment proof could not be verified.').trim();
    if (!userId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing userId.' }), { status: 400, headers: CORS });
    }

    await env.DB.prepare(
      `UPDATE users SET role = 'earner', employer_approved = 0, employer_status = 'rejected', employer_rejection_reason = ?, updated_at = ? WHERE id = ?`
    )
      .bind(reason, new Date().toISOString(), userId)
      .run();

    return new Response(JSON.stringify({ success: true, message: 'Employer request rejected.' }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Employer rejection failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
