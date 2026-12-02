import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, requireDatabaseResponse } from '../../../lib/database';
import { createWithdrawalRequest } from '../../../lib/wallet';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
};

export const OPTIONS: APIRoute = async () => {
  return new Response(null, { status: 204, headers: CORS });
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

    const body: any = await request.json().catch(() => ({}));
    const result = await createWithdrawalRequest(env.DB, auth.user.uid, {
      amount: Number(body.amount),
      bankName: String(body.bank_name || body.bankName || ''),
      accountNumber: String(body.account_number || body.accountNumber || ''),
      accountName: String(body.account_name || body.accountName || ''),
      reference: body.reference ? String(body.reference) : undefined,
    });

    if (!result.success) {
      return new Response(JSON.stringify({ success: false, error: result.error }), {
        status: result.status,
        headers: CORS,
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        withdrawal: result.withdrawal,
        gross_amount: result.gross_amount,
        platform_fee: result.platform_fee,
        net_amount: result.net_amount,
        balance: result.balance,
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Withdrawal failed.' }), {
      status: 500,
      headers: CORS,
    });
  }
};
