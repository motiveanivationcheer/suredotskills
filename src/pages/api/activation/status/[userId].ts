import type { APIRoute } from 'astro';
import { verifyFirebaseToken, isAdminEmail } from '../../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const GET: APIRoute = async ({ request, params, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const userId = String(params?.userId || '').trim();
    if (!userId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing userId parameter' }), {
        status: 400,
        headers: CORS,
      });
    }

    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    if (authHeader) {
      const auth = await verifyFirebaseToken(authHeader, env.FIREBASE_PROJECT_ID);
      if (auth.success && auth.user && auth.user.uid !== userId && !isAdminEmail(auth.user.email, env)) {
        return new Response(JSON.stringify({ success: false, error: 'Forbidden' }), { status: 403, headers: CORS });
      }
    }

    await ensureDatabaseSchema(env.DB);
    const user: any = await env.DB.prepare(
      'SELECT id, role, is_activated, activation_paid_at FROM users WHERE id = ?'
    )
      .bind(userId)
      .first();

    const payment: any = await env.DB.prepare(
      'SELECT id, amount, proof_image, status, admin_note, created_at FROM activation_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
    )
      .bind(userId)
      .first();

    const isActivated =
      Boolean(user && (user.role === 'employer' || user.is_activated === 1 || user.is_activated === true)) ||
      Boolean(payment && payment.status === 'approved');

    return new Response(
      JSON.stringify({
        success: true,
        is_activated: isActivated,
        role: user ? user.role : 'earner',
        activation_paid_at: user ? user.activation_paid_at : payment?.status === 'approved' ? payment?.created_at : null,
        payment_status: payment ? payment.status : 'not_submitted',
        proof_image: payment ? payment.proof_image : null,
        admin_note: payment ? payment.admin_note : null,
        created_at: payment ? payment.created_at : null,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Server error' }), {
      status: 500,
      headers: CORS,
    });
  }
};
