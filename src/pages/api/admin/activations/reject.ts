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
    const { id, user_id, reason } = body;

    if (!id && !user_id) {
      return new Response(JSON.stringify({ success: false, error: 'Missing activation id or user_id' }), {
        status: 400,
        headers: CORS,
      });
    }

    const note = String(
      reason || 'Payment proof verification failed. Please check details and re-upload valid proof.'
    );

    if (id) {
      await env.DB.prepare(`UPDATE activation_payments SET status = 'rejected', admin_note = ? WHERE id = ?`)
        .bind(note, id)
        .run();
    }

    const targetUserId =
      user_id ||
      (await env.DB.prepare('SELECT user_id FROM activation_payments WHERE id = ?').bind(id).first())?.user_id;

    if (targetUserId) {
      await env.DB.prepare(`UPDATE users SET is_activated = 0, updated_at = ? WHERE id = ?`)
        .bind(new Date().toISOString(), targetUserId)
        .run();
    }

    return new Response(
      JSON.stringify({ success: true, message: 'Payment rejected. Earner notified with feedback note.' }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Server error' }), {
      status: 500,
      headers: CORS,
    });
  }
};
