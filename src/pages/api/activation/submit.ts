import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../lib/database';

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
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), {
        status: 401,
        headers: CORS,
      });
    }

    await ensureDatabaseSchema(env.DB);
    const contentType = request.headers.get('content-type') || '';
    const userId = auth.user.uid;
    let email = auth.user.email || '';
    let proofImageUrl = '';

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      email = String(formData.get('email') || email);
      proofImageUrl = String(formData.get('proof_image') || '');
      const file = formData.get('proof') as File | null;
      const bucket = env.PROOF_STORAGE || env.PROOFS;
      if (file && file.size > 0 && bucket) {
        const ext = file.name.split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'jpg';
        const objectKey = `activation/${userId}-${Date.now()}.${ext}`;
        await bucket.put(objectKey, await file.arrayBuffer(), {
          httpMetadata: { contentType: file.type || 'image/jpeg' },
        });
        proofImageUrl = `/uploads/${objectKey}`;
      }
    } else {
      const body: any = await request.json().catch(() => ({}));
      email = String(body.email || email);
      proofImageUrl = String(body.proof_image || body.proof || '');
    }

    if (!proofImageUrl) {
      return new Response(JSON.stringify({ success: false, error: 'Please upload a proof of payment screenshot' }), {
        status: 400,
        headers: CORS,
      });
    }

    const paymentId = 'act_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const nowIso = new Date().toISOString();
    const existing: any = await env.DB.prepare(
      'SELECT id FROM activation_payments WHERE user_id = ? ORDER BY created_at DESC'
    )
      .bind(userId)
      .first();

    if (existing) {
      await env.DB.prepare(
        `UPDATE activation_payments SET proof_image = ?, status = 'pending', admin_note = NULL, created_at = ? WHERE id = ?`
      )
        .bind(proofImageUrl, nowIso, existing.id)
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO activation_payments (id, user_id, email, amount, proof_image, status, admin_note, created_at)
         VALUES (?, ?, ?, 1500, ?, 'pending', NULL, ?)`
      )
        .bind(paymentId, userId, email, proofImageUrl, nowIso)
        .run();
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Proof submitted successfully. Awaiting admin approval.',
        proof_image: proofImageUrl,
        status: 'pending',
      }),
      { headers: CORS }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Submission failed' }), {
      status: 500,
      headers: CORS,
    });
  }
};
