import type { APIRoute } from 'astro';
import { getSecret } from 'astro:env/server';
import { handlePaystackWebhook, PAYMENT_CORS_HEADERS } from '../../../server/paymentProcessor';
import { resolveServerEnv } from '../../../lib/database';

export const prerender = false;

export const OPTIONS: APIRoute = async () => {
  return new Response(null, { status: 204, headers: PAYMENT_CORS_HEADERS });
};

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const resolved = resolveServerEnv(locals);
    if (!resolved.PAYSTACK_SECRET_KEY) {
      resolved.PAYSTACK_SECRET_KEY = String(getSecret('PAYSTACK_SECRET_KEY') || '').trim();
    }
    return await handlePaystackWebhook(request, resolved);
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Webhook processing error.' }),
      { status: 500, headers: { ...PAYMENT_CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }
};
