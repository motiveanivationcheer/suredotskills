import type { APIRoute } from 'astro';
import { verifyFirebaseToken } from '../../../server/auth';
import {
  resolveServerEnv,
  ensureDatabaseSchema,
  requireDatabaseResponse,
  ensureUserRecord,
  upsertBankAccount,
} from '../../../lib/database';

export const prerender = false;

const CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export const OPTIONS: APIRoute = async () => new Response(null, { status: 204, headers: CORS });

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: 'Unable to authenticate your account.' }), {
        status: 401,
        headers: CORS,
      });
    }

    await ensureDatabaseSchema(env.DB);
    const res = await env.DB.prepare(
      `SELECT id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at
       FROM bank_accounts
       WHERE user_id = ?
       ORDER BY is_default DESC, updated_at DESC`
    )
      .bind(auth.user.uid)
      .all()
      .catch(() => ({ results: [] }));

    return new Response(JSON.stringify({ success: true, bank_accounts: res?.results || [] }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Could not load bank accounts.' }), {
      status: 500,
      headers: CORS,
    });
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: 'Unable to authenticate your account.' }), {
        status: 401,
        headers: CORS,
      });
    }

    await ensureDatabaseSchema(env.DB);
    await ensureUserRecord(env.DB, auth.user.uid, auth.user.email || '');

    const body: any = await request.json().catch(() => ({}));
    const bankName = String(body.bank_name || body.bankName || '').trim();
    const accountNumber = String(body.account_number || body.accountNumber || '').trim();
    const accountName = String(body.account_name || body.accountName || '').trim();
    const isDefault = body.is_default === true || body.is_default === 1;

    if (!bankName || !accountNumber || !accountName) {
      return new Response(
        JSON.stringify({ success: false, error: 'Bank name, account number, and account name are required.' }),
        { status: 400, headers: CORS }
      );
    }

    if (isDefault) {
      await env.DB.prepare('UPDATE bank_accounts SET is_default = 0 WHERE user_id = ?')
        .bind(auth.user.uid)
        .run()
        .catch(() => {});
    }

    await upsertBankAccount(env.DB, {
      userId: auth.user.uid,
      bankName,
      accountNumber,
      accountName,
      isDefault,
    });

    const list = await env.DB.prepare(
      `SELECT id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at
       FROM bank_accounts
       WHERE user_id = ?
       ORDER BY is_default DESC, updated_at DESC`
    )
      .bind(auth.user.uid)
      .all()
      .catch(() => ({ results: [] }));

    return new Response(JSON.stringify({ success: true, bank_accounts: list?.results || [] }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Could not save bank account.' }), {
      status: 500,
      headers: CORS,
    });
  }
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  try {
    const env = resolveServerEnv(locals);
    const missingDb = requireDatabaseResponse(env, CORS);
    if (missingDb) return missingDb;

    const auth = await verifyFirebaseToken(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
    if (!auth.success || !auth.user) {
      return new Response(JSON.stringify({ success: false, error: 'Unable to authenticate your account.' }), {
        status: 401,
        headers: CORS,
      });
    }

    await ensureDatabaseSchema(env.DB);
    const url = new URL(request.url);
    let id = url.searchParams.get('id') || '';
    if (!id) {
      const body: any = await request.json().catch(() => ({}));
      id = String(body.id || '').trim();
    }
    if (!id) {
      return new Response(JSON.stringify({ success: false, error: 'Bank account id is required.' }), {
        status: 400,
        headers: CORS,
      });
    }

    await env.DB.prepare('DELETE FROM bank_accounts WHERE id = ? AND user_id = ?')
      .bind(id, auth.user.uid)
      .run();

    return new Response(JSON.stringify({ success: true }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Could not remove bank account.' }), {
      status: 500,
      headers: CORS,
    });
  }
};
