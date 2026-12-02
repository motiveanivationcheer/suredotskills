import type { APIRoute } from 'astro';
import { handleVerifyPayment, PAYMENT_CORS_HEADERS } from '../../server/paymentProcessor';
import { resolveServerEnv } from '../../lib/database';

export const prerender = false;

export const OPTIONS: APIRoute = async () => {
  return new Response(null, { status: 204, headers: PAYMENT_CORS_HEADERS });
};

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    return await handleVerifyPayment(request, resolveServerEnv(locals));
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Verification failed.' }),
      { status: 500, headers: { ...PAYMENT_CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    return await handleVerifyPayment(request, resolveServerEnv(locals));
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Verification failed.' }),
      { status: 500, headers: { ...PAYMENT_CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }
};
