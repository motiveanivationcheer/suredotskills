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
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: 401, headers: CORS });
    }

    const body: any = await request.json().catch(() => ({}));
    const taskId = String(body.taskId || body.task_id || '').trim();
    if (!taskId) {
      return new Response(JSON.stringify({ success: false, error: 'Missing taskId.' }), { status: 400, headers: CORS });
    }

    await ensureDatabaseSchema(env.DB);
    const task: any = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
    if (!task || task.employer_id !== auth.user.uid) {
      return new Response(JSON.stringify({ success: false, error: 'Forbidden' }), { status: 403, headers: CORS });
    }

    await env.DB.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").bind(taskId).run();
    return new Response(JSON.stringify({ success: true, message: 'Task cancelled.' }), { headers: CORS });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || 'Failed to cancel task' }), {
      status: 500,
      headers: CORS,
    });
  }
};
