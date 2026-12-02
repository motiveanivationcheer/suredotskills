import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../lib/database';
import { calculateFeeBreakdown } from '../../../server/fees';

export const prerender = false;

const CORS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

export const OPTIONS: APIRoute = async () => {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });
};

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: 401, headers: CORS });
    }
    if (!env.DB) {
      return requireDatabaseResponse(CORS);
    }

    await ensureDatabaseSchema(env.DB);

    const body: any = await request.json().catch(() => ({}));
    const amount = Number(body.amount);
    const proofUrl = String(body.proof_url || body.proofUrl || '').trim();
    const paymentMethod = String(body.payment_method || 'bank_transfer').trim();

    if (!amount || Number.isNaN(amount) || amount <= 0) {
      return new Response(JSON.stringify({ success: false, error: 'Valid deposit amount is required.' }), {
        status: 400,
        headers: CORS,
      });
    }
    if (!proofUrl || !proofUrl.startsWith('http')) {
      return new Response(
        JSON.stringify({ success: false, error: 'Payment proof screenshot URL is required.' }),
        { status: 400, headers: CORS }
      );
    }

    const user: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(auth.user.uid).first();
    if (!user) {
      return new Response(JSON.stringify({ success: false, error: 'User not found.' }), {
        status: 404,
        headers: CORS,
      });
    }

    const breakdown = calculateFeeBreakdown(amount);
    const depositId = 'dep_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const ref = `DEP-${Date.now()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const nowIso = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO deposits (id, user_id, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, proof_url, reference, payment_method, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', ?, ?, ?, 'Pending', ?)`
      ).bind(
        depositId,
        user.id,
        user.email,
        user.email,
        user.name || 'Member',
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.netAmount,
        proofUrl,
        ref,
        paymentMethod,
        nowIso
      ),
      env.DB.prepare(
        `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'deposit', ?, 'Pending', ?)`
      ).bind(
        'wtx_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        user.id,
        ref,
        breakdown.grossAmount,
        breakdown.grossAmount,
        breakdown.platformFee,
        breakdown.platformFee,
        breakdown.netAmount,
        `Deposit via ${paymentMethod} (Pending Confirmation • Net ₦${breakdown.netAmount.toLocaleString()} after 30% fee)`,
        nowIso
      ),
    ]);

    const deposit = await env.DB.prepare('SELECT * FROM deposits WHERE id = ?').bind(depositId).first();
    return new Response(
      JSON.stringify({
        success: true,
        deposit,
        gross_amount: breakdown.grossAmount,
        platform_fee: breakdown.platformFee,
        net_amount: breakdown.netAmount,
        balance: Number(user.balance || 0),
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message }), { status: 500, headers: CORS });
  }
};
