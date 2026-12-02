import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, getActivationFees, requireDatabaseResponse } from '../../../../lib/database';
import { WORKER_ACTIVATION_FEE_NGN, EMPLOYER_ACTIVATION_FEE_NGN } from '../../../../server/fees';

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
    const earnerFee = Math.max(
      100,
      Number(body.earner_fee ?? body.earnerFee ?? WORKER_ACTIVATION_FEE_NGN) || WORKER_ACTIVATION_FEE_NGN
    );
    const employerFee = Math.max(
      100,
      Number(body.employer_fee ?? body.employerFee ?? EMPLOYER_ACTIVATION_FEE_NGN) || EMPLOYER_ACTIVATION_FEE_NGN
    );
    const bonusEarner = Math.max(0, Number(body.activation_bonus_earner ?? 0) || 0);
    const bonusEmployer = Math.max(0, Number(body.activation_bonus_employer ?? 0) || 0);
    const nowIso = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('earner_activation_fee', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(earnerFee), nowIso),
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('employer_activation_fee', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(employerFee), nowIso),
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('activation_bonus_earner', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(bonusEarner), nowIso),
      env.DB.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('activation_bonus_employer', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(String(bonusEmployer), nowIso),
    ]);

    const fees = await getActivationFees(env.DB);
    return new Response(JSON.stringify({ success: true, message: 'Activation fee settings saved.', fees }), {
      headers: CORS,
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to save fee settings' }), {
      status: 500,
      headers: CORS,
    });
  }
};
