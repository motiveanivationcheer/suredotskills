import type { APIRoute } from 'astro';
import { handlePaystackWebhook, PAYMENT_CORS_HEADERS } from '../../../server/paymentProcessor';
import { resolveServerEnv } from '../../../lib/database';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    return await handlePaystackWebhook(request, resolveServerEnv(locals));
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Webhook processing error.' }),
      { status: 500, headers: { ...PAYMENT_CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }
};
