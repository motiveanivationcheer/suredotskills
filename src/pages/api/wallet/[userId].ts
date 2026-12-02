import type { APIRoute } from 'astro';
import { verifyFirebaseToken, isAdminEmail } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../lib/database';
import { fetchUnifiedWalletTransactions } from '../../../lib/wallet';

export const prerender = false;

const NO_CACHE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

export const GET: APIRoute = async ({ request, params, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const userId = decodeURIComponent(String(params?.userId || '')).trim();
    if (!userId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing userId parameter' }), {
        status: 400,
        headers: NO_CACHE_HEADERS,
      });
    }

    const authHeader = request?.headers?.get('Authorization') || request?.headers?.get('authorization');
    const auth = await verifyFirebaseToken(authHeader, env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error || 'Authentication required.' }), {
        status: 401,
        headers: NO_CACHE_HEADERS,
      });
    }

    if (auth.user.uid !== userId && auth.user.email !== userId.toLowerCase() && !isAdminEmail(auth.user.email, env)) {
      return new Response(JSON.stringify({ success: false, error: 'Forbidden' }), {
        status: 403,
        headers: NO_CACHE_HEADERS,
      });
    }

    if (!env.DB) {
      return requireDatabaseResponse(NO_CACHE_HEADERS);
    }

    await ensureDatabaseSchema(env.DB);

    const authEmail = String(auth.user.email || '').trim().toLowerCase();
    let user: any = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    if (!user && authEmail) {
      user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?').bind(authEmail).first();
    }
    if (!user && userId.includes('@')) {
      user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?')
        .bind(userId.toLowerCase())
        .first();
    }

    const effectiveId = user?.id || userId;
    const [transactions, depositsRes, withdrawalsRes] = await Promise.all([
      fetchUnifiedWalletTransactions(env.DB, effectiveId),
      env.DB.prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC')
        .bind(effectiveId)
        .all(),
      env.DB.prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC')
        .bind(effectiveId)
        .all(),
    ]);

    return new Response(
      JSON.stringify({
        success: true,
        wallet: {
          user_id: effectiveId,
          balance: Number(user?.balance || 0),
          total_deposited: Number(user?.total_deposited || 0),
          total_withdrawn: Number(user?.total_withdrawn || 0),
          total_earned: Number(user?.total_earned || 0),
          total_fees_paid: Number(user?.total_fees_paid || 0),
        },
        transactions: transactions || [],
        deposits: depositsRes?.results || [],
        withdrawals: withdrawalsRes?.results || [],
      }),
      { headers: NO_CACHE_HEADERS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err.message || 'Server error' }), {
      status: 500,
      headers: NO_CACHE_HEADERS,
    });
  }
};
