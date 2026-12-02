import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, requireDatabaseResponse } from '../../../lib/database';
import { getWalletTransactions } from '../../../lib/wallet';

export const prerender = false;

const NO_CACHE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

export const OPTIONS: APIRoute = async () => {
  return new Response(null, { headers: NO_CACHE_HEADERS });
};

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    const auth = await verifyFirebaseToken(authHeader, env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error || 'Authentication required.' }), {
        status: 401,
        headers: NO_CACHE_HEADERS,
      });
    }

    if (!env.DB) {
      return requireDatabaseResponse(NO_CACHE_HEADERS);
    }

    const result = await getWalletTransactions(env.DB, auth.user.uid, auth.user.email);
    return new Response(
      JSON.stringify({
        success: true,
        ...result,
      }),
      { headers: NO_CACHE_HEADERS }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Unable to load wallet transactions.' }),
      { status: 500, headers: NO_CACHE_HEADERS }
    );
  }
};
