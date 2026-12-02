import type { APIRoute } from 'astro';
import { resolveServerEnv, getActivationFees } from '../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const GET: APIRoute = async ({ locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const fees = await getActivationFees(env.DB);
    return new Response(JSON.stringify({ success: true, ...fees }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to load fees' }), {
      status: 500,
      headers: CORS,
    });
  }
};
