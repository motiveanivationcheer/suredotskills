import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv } from '../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const PUT: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), {
        status: 401,
        headers: CORS,
      });
    }

    const url = new URL(request.url);
    const key = String(url.searchParams.get('key') || '').trim();
    if (!key || key.includes('..') || !key.includes(auth.user.uid)) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid or unauthorized object key' }), {
        status: 400,
        headers: CORS,
      });
    }

    const contentType = request.headers.get('content-type') || 'image/jpeg';
    const bucket = env.PROOF_STORAGE || env.PROOFS;
    if (bucket && request.body) {
      await bucket.put(key, request.body, {
        httpMetadata: { contentType },
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        key,
        publicUrl: `/uploads/${key}`,
        message: 'Uploaded successfully',
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Upload failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
