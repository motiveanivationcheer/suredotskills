import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../server/auth';
import {
  resolveServerEnv,
  ensureDatabaseSchema,
  requireDatabaseResponse,
  upsertWorkerActivation,
  createNotification,
  recordAdminLog,
} from '../../../lib/database';

export const prerender = false;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS_HEADERS });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
    if (missingDb) return missingDb;

    const admin = await requireAdmin(request.headers.get('Authorization'), env);
    if (!admin.success || !admin.user) {
      return new Response(JSON.stringify({ success: false, error: admin.error }), {
        status: admin.status,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    await ensureDatabaseSchema(env.DB);
    const body: any = await request.json().catch(() => ({}));
    const { id, user_id, amount } = body;

    if (!id && !user_id) {
      return new Response(JSON.stringify({ success: false, error: 'Missing payment id or user_id' }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const nowIso = new Date().toISOString();
    let targetUserId = user_id;
    let paymentAmount = Number(amount || 5000);

    if (!targetUserId && id) {
      const pRecord: any = await env.DB.prepare('SELECT user_id, amount FROM activation_payments WHERE id = ?')
        .bind(id)
        .first();
      if (pRecord) {
        targetUserId = pRecord.user_id;
        paymentAmount = Number(pRecord.amount || paymentAmount);
      }
    }

    if (id) {
      await env.DB.prepare(
        `UPDATE activation_payments SET status = 'approved', admin_note = 'Approved by Administrator', reviewed_at = ? WHERE id = ?`
      )
        .bind(nowIso, id)
        .run()
        .catch(() => {});

      await env.DB.prepare(
        `UPDATE payment_proofs SET status = 'approved', admin_note = 'Approved by Administrator' WHERE id = ?`
      )
        .bind(id)
        .run()
        .catch(() => {});
    }

    if (targetUserId) {
      await env.DB.prepare(
        `UPDATE users SET is_activated = 1, payment_status = 'paid', status = 'active', account_status = 'active', activation_paid_at = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nowIso, nowIso, targetUserId)
        .run()
        .catch(() => {});

      await upsertWorkerActivation(env.DB, {
        userId: targetUserId,
        amount: paymentAmount,
        transactionReference: String(id || `adm_${targetUserId}_${Date.now()}`),
        status: 'active',
        activatedAt: nowIso,
      });

      await createNotification(
        env.DB,
        targetUserId,
        'Account Activated',
        'Your activation payment has been approved by an administrator.',
        'activation'
      );
    }

    await recordAdminLog(
      env.DB,
      admin.user.uid,
      'approve_payment',
      `Approved activation payment ${id || ''} for user ${targetUserId || 'unknown'} (₦${paymentAmount})`
    );

    const fee30 = Math.round(paymentAmount * 0.3 * 100) / 100;
    const net70 = Math.round((paymentAmount - fee30) * 100) / 100;

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Payment approved. Earner account activated successfully.',
        status: 'approved',
        fee_amount: fee30,
        net_amount: net70,
      }),
      { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Error approving payment' }), {
      status: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }
};
