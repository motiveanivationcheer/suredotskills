import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv } from '../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), {
        status: 401,
        headers: CORS,
      });
    }

    const body: any = await request.json().catch(() => ({}));
    const rawFolder = String(body.folder || 'activation').replace(/[^a-zA-Z0-9_-]/g, '');
    const folder = rawFolder || 'activation';
    const contentType = String(body.contentType || 'image/jpeg');
    const ext = String(body.filename || 'file.jpg').split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'jpg';

    const cleanKey = `${folder}/${auth.user.uid}-${Date.now()}.${ext}`;
    return new Response(
      JSON.stringify({
        success: true,
        uploadUrl: `/api/upload/direct?key=${encodeURIComponent(cleanKey)}`,
        publicUrl: `/uploads/${cleanKey}`,
        key: cleanKey,
        method: 'PUT',
        headers: { 'Content-Type': contentType },
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to generate upload URL' }), {
      status: 500,
      headers: CORS,
    });
  }
};
