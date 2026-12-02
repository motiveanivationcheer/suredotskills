import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../lib/database';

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

    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: 401, headers: CORS });
    }

    const body: any = await request.json().catch(() => ({}));
    const proofUrl = String(body.proof_url || '').trim();
    if (!proofUrl || !proofUrl.startsWith('https://')) {
      return new Response(JSON.stringify({ success: false, error: 'Valid HTTPS proof URL required.' }), {
        status: 400,
        headers: CORS,
      });
    }

    await ensureDatabaseSchema(env.DB);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `UPDATE users
       SET activation_proof_url = ?,
           requested_role = 'employer',
           employer_status = CASE WHEN employer_approved = 1 THEN 'approved' ELSE 'pending' END,
           employer_rejection_reason = NULL,
           updated_at = ?
       WHERE id = ?`
    )
      .bind(proofUrl, nowIso, auth.user.uid)
      .run();

    const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(auth.user.uid).first();
    return new Response(JSON.stringify({ success: true, user: updated }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to save proof' }), {
      status: 500,
      headers: CORS,
    });
  }
};
