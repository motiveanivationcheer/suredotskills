import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import { resolveServerEnv, ensureDatabaseSchema, requireDatabaseResponse } from '../../../lib/database';

export const prerender = false;

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS_HEADERS });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS_HEADERS);
    if (missingDb) return missingDb;

    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    const authResult = await verifyFirebaseToken(authHeader, env.FIREBASE_PROJECT_ID);
    if (!authResult.success || !authResult.user) {
      return new Response(
        JSON.stringify({ success: false, error: 'Authentication required. Please sign in.' }),
        { status: 401, headers: CORS_HEADERS }
      );
    }

    await ensureDatabaseSchema(env.DB);

    const contentType = request.headers.get('content-type') || '';
    const userId = authResult.user.uid;
    let email = authResult.user.email || '';
    let amount = 1500;
    let senderName = '';
    let senderNumber = '';
    let reference = '';
    let proofImageUrl = '';
    let method = 'cdsure';

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      email = String(formData.get('email') || email);
      senderName = String(formData.get('sender_name') || formData.get('senderName') || '');
      senderNumber = String(formData.get('sender_number') || formData.get('senderNumber') || '');
      reference = String(formData.get('reference') || formData.get('txRef') || '');
      amount = parseFloat(String(formData.get('amount') || '1500')) || 1500;
      method = String(formData.get('method') || 'cdsure');
      proofImageUrl = String(formData.get('proof_image') || formData.get('proofImageUrl') || '');

      const file = (formData.get('proof') as File) || (formData.get('file') as File);
      if (file && file.size > 0) {
        const bucket = env.PROOF_STORAGE || env.PROOFS;
        const ext = file.name.split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'jpg';
        const objectKey = `proofs/${userId}/${Date.now()}_${crypto.randomUUID().substring(0, 8)}.${ext}`;
        if (bucket) {
          await bucket.put(objectKey, await file.arrayBuffer(), {
            httpMetadata: { contentType: file.type || 'image/jpeg' },
          });
          proofImageUrl = `/uploads/${objectKey}`;
        }
      }
    } else {
      const body: any = await request.json().catch(() => ({}));
      email = String(body.email || email);
      amount = Number(body.amount) || 1500;
      senderName = String(body.sender_name || body.senderName || '');
      senderNumber = String(body.sender_number || body.senderNumber || '');
      reference = String(body.reference || body.txRef || '');
      proofImageUrl = String(body.proof_image || body.proofImageUrl || '');
      method = String(body.method || 'cdsure');
    }

    if (!reference.trim()) {
      return new Response(
        JSON.stringify({ success: false, error: 'Transaction reference / Session ID is required.' }),
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const nowIso = new Date().toISOString();
    const paymentId = 'pay_' + crypto.randomUUID().replace(/-/g, '').substring(0, 16);

    const existingRef = await env.DB.prepare('SELECT id FROM payment_proofs WHERE reference = ? AND user_id != ?')
      .bind(reference.trim(), userId)
      .first();

    if (existingRef) {
      return new Response(
        JSON.stringify({
          success: false,
          error: 'This transaction reference has already been used. Please check your receipt.',
        }),
        { status: 409, headers: CORS_HEADERS }
      );
    }

    const existing: any = await env.DB.prepare('SELECT id FROM activation_payments WHERE user_id = ?')
      .bind(userId)
      .first();

    if (existing) {
      await env.DB.prepare(
        `UPDATE activation_payments
         SET amount = ?, proof_image = ?, status = 'pending', sender_name = ?, sender_number = ?, reference = ?, method = ?, admin_note = NULL, created_at = ?
         WHERE id = ?`
      )
        .bind(amount, proofImageUrl, senderName.trim(), senderNumber.trim(), reference.trim(), method, nowIso, existing.id)
        .run();
    } else {
      await env.DB.prepare(
        `INSERT INTO activation_payments (id, user_id, email, amount, proof_image, status, sender_name, sender_number, reference, method, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`
      )
        .bind(paymentId, userId, email, amount, proofImageUrl, senderName.trim(), senderNumber.trim(), reference.trim(), method, nowIso)
        .run();
    }

    await env.DB.prepare(
      `INSERT INTO payment_proofs (id, user_id, email, reference, amount, file_url, sender_name, sender_number, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
      .bind(paymentId, userId, email, reference.trim(), amount, proofImageUrl, senderName.trim(), senderNumber.trim(), nowIso)
      .run()
      .catch(() => {});

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Payment submitted successfully. Awaiting administrator verification.',
        paymentId,
        status: 'pending',
        proofImageUrl,
      }),
      { headers: CORS_HEADERS }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, error: err?.message || 'Payment submission failed' }),
      { status: 500, headers: CORS_HEADERS }
    );
  }
};
