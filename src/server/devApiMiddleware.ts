// Vite Dev Server Plugin: Real SQLite-persisted backend API for CDSure Tasks (mirrors Cloudflare D1/Workers)
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'http';
import { verifyFirebaseToken, requireAdmin, isAdminEmail } from './auth';
import { getLocalDb, getActivationFeeSettings } from './localDb';
import {
  nairaToKobo,
  koboToNaira,
  generatePaystackReference,
  getPaystackSecretKey,
  isUsablePaystackSecretKey,
  isUsablePaystackPublicKey,
  isTestEnvironment,
  initializePaystackTransaction,
  verifyPaystackTransaction,
  verifyPaystackWebhookSignature,
  formatPaystackErrorMessage,
} from './paystack';
import { MARKETPLACE_CATALOG, getCatalogProductById } from './marketplaceCatalog';
import {
  getCloudinaryConfig,
  resolveCloudinaryFolder,
  validateCloudinaryImageInput,
  signCloudinaryParams,
  destroyCloudinaryAssetOnCloud,
} from './cloudinary';
import { handleImageUpload, handleGetImage } from './imageProxy';
import { checkRateLimit, getClientIp } from './rateLimit';
import {
  calculateFeeBreakdown,
  roundCurrency,
  WORKER_ACTIVATION_FEE_NGN,
  EMPLOYER_ACTIVATION_FEE_NGN,
} from './fees';
import { fetchUnifiedWalletTransactions, buildPlatformEarningsReport } from './walletService';

// Load keys cleanly from .env if missing or placeholder in host process.env
try {
  const envPath = path.resolve('./.env');
  if (fs.existsSync(envPath)) {
    const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    for (const key of [
      'ADMIN_EMAILS',
      'CLOUDINARY_CLOUD_NAME',
      'CLOUDINARY_API_KEY',
      'CLOUDINARY_API_SECRET',
      'FIREBASE_PROJECT_ID',
      'PAYSTACK_SECRET_KEY',
      'PUBLIC_PAYSTACK_PUBLIC_KEY',
    ]) {
      const cur = (process.env[key] || '').trim();
      const fromEnv = (parsed[key] || '').trim();
      const isInvalidOrTest =
        !cur ||
        cur.includes('placeholder') ||
        cur.includes('REPLACE_WITH') ||
        (!isTestEnvironment() && (cur.startsWith('sk_test_') || cur.startsWith('pk_test_')));
      if (
        isInvalidOrTest &&
        fromEnv &&
        !fromEnv.includes('REPLACE_WITH') &&
        !fromEnv.includes('placeholder') &&
        (isTestEnvironment() || (!fromEnv.startsWith('sk_test_') && !fromEnv.startsWith('pk_test_')))
      ) {
        process.env[key] = fromEnv;
      }
    }
  }
} catch {}

function parseRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
  });
}

function parseRawBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function createLocalD1Adapter(sqliteDb: any) {
  return {
    prepare(sql: string) {
      let args: any[] = [];
      return {
        bind(...params: any[]) {
          args = params;
          return this;
        },
        async first() {
          return sqliteDb.prepare(sql).get(...args) ?? null;
        },
        async all() {
          return { results: sqliteDb.prepare(sql).all(...args) || [] };
        },
        async run() {
          const info = sqliteDb.prepare(sql).run(...args);
          return { success: true, meta: info };
        },
        _execSync() {
          const info = sqliteDb.prepare(sql).run(...args);
          return { success: true, meta: info };
        },
      };
    },
    async batch(stmts: any[]) {
      sqliteDb.exec('BEGIN IMMEDIATE');
      try {
        const results = stmts.map((item) => item._execSync());
        sqliteDb.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          sqliteDb.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    },
  };
}

async function sendWebResponse(res: ServerResponse, webRes: Response) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const ab = await webRes.arrayBuffer();
  res.end(Buffer.from(ab));
}

function parseJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, data: any) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.end(JSON.stringify(data));
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function devApiPlugin(): Plugin {
  return {
    name: 'vite-dev-cloudflare-api-middleware',
    configureServer(server) {
      server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const urlStr = req.url || '';
        const parsedUrl = new URL(urlStr, 'http://localhost:3000');
        const pathname = parsedUrl.pathname;
        const method = (req.method || 'GET').toUpperCase();

        if (method === 'OPTIONS' && pathname.startsWith('/api/')) {
          res.statusCode = 204;
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
          res.end();
          return;
        }

        if (!pathname.startsWith('/api/')) {
          return next();
        }

        const db = getLocalDb();
        const authHeader = (req.headers.authorization || req.headers.Authorization || null) as string | null;

        try {
          // =====================================================================
          // 1. PUBLIC SETTINGS, USER SYNC & ROLE SELECTION ROUTES
          // =====================================================================
          if (pathname === '/api/settings/activation-fees' && method === 'GET') {
            const fees = getActivationFeeSettings(db);
            return sendJson(res, 200, { success: true, ...fees });
          }

          if (pathname === '/api/users/sync' && method === 'POST') {
            const body = await parseJsonBody(req);
            const authRes = authHeader
              ? await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true })
              : null;
            if (authHeader && authRes && !authRes.success) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Unauthorized' });
            }

            const uid = authRes?.user?.uid || body.id || body.uid;
            if (!uid) {
              return sendJson(res, 400, { success: false, error: 'Missing user ID' });
            }

            const email = String(authRes?.user?.email || body.email || '').trim().toLowerCase();
            const incomingName = String(body.name || body.displayName || '').trim();
            const incomingPhone = String(body.phone || '').trim();
            const reqRoleInput =
              body.requested_role === 'employer' || body.role === 'employer'
                ? 'employer'
                : body.requested_role === 'earner' || body.role === 'earner'
                ? 'earner'
                : '';
            const nowIso = new Date().toISOString();

            let existing: any = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
            if (!existing && email) {
              existing = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
            }

            if (existing) {
              const nextName =
                incomingName && incomingName !== 'Member' ? incomingName : existing.name || incomingName || 'Member';
              const nextPhone = incomingPhone || existing.phone || '';
              const isPaid = existing.payment_status === 'paid' || Number(existing.is_activated) === 1;
              let nextRole = isPaid ? (existing.role === 'employer' ? 'employer' : 'earner') : 'pending';
              let nextRequestedRole = existing.requested_role || '';

              if (!isPaid && reqRoleInput) {
                nextRequestedRole = reqRoleInput;
              } else if (isPaid && body.explicitSwitch === true && (body.role === 'earner' || body.role === 'employer')) {
                if (body.role === 'earner') nextRole = 'earner';
                else if (Number(existing.employer_approved) === 1 || existing.requested_role === 'employer') {
                  nextRole = 'employer';
                }
              }

              db.prepare(
                `UPDATE users
                 SET name = ?, email = COALESCE(NULLIF(?, ''), email), phone = ?, role = ?, requested_role = ?,
                     is_activated = ?, status = ?, updated_at = ?
                 WHERE id = ?`
              ).run(nextName, email, nextPhone, nextRole, nextRequestedRole, isPaid ? 1 : 0, isPaid ? 'active' : 'pending', nowIso, existing.id);

              const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
              return sendJson(res, 200, { success: true, user: updated, created: false });
            }

            db.prepare(
              `INSERT INTO users (
                id, name, email, phone, role, requested_role, payment_status, status, employer_approved, employer_status,
                avatar_url, balance, total_deposited, total_withdrawn, total_earned, total_fees_paid,
                is_activated, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'pending', ?, 'unpaid', 'pending', 0, 'none', ?, 0, 0, 0, 0, 0, 0, ?, ?)`
            ).run(
              uid,
              incomingName || 'Member',
              email || `${uid}@user.cdsure`,
              incomingPhone,
              reqRoleInput,
              body.avatar_url || null,
              nowIso,
              nowIso
            );

            const created = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
            return sendJson(res, 200, { success: true, user: created, created: true });
          }

          if (pathname === '/api/users/requested-role' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const requestedRole =
              body.requested_role === 'employer' ? 'employer' : body.requested_role === 'earner' ? 'earner' : '';
            if (!requestedRole) {
              return sendJson(res, 400, { success: false, error: 'Choose earner or employer role.' });
            }

            const nowIso = new Date().toISOString();
            const existing: any = db.prepare('SELECT * FROM users WHERE id = ?').get(authRes.user.uid);
            if (!existing) {
              db.prepare(
                `INSERT INTO users (id, name, email, role, requested_role, payment_status, status, is_activated, created_at, updated_at)
                 VALUES (?, ?, ?, 'pending', ?, 'unpaid', 'pending', 0, ?, ?)`
              ).run(
                authRes.user.uid,
                authRes.user.email?.split('@')[0] || 'Member',
                authRes.user.email,
                requestedRole,
                nowIso,
                nowIso
              );
            } else if (existing.payment_status !== 'paid') {
              db.prepare(
                `UPDATE users SET requested_role = ?, role = 'pending', status = 'pending', is_activated = 0, updated_at = ? WHERE id = ?`
              ).run(requestedRole, nowIso, authRes.user.uid);
            }

            const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(authRes.user.uid);
            return sendJson(res, 200, { success: true, user: updated });
          }

          // Save Profile Avatar (Cloudinary secure_url in profiles folder)
          if (pathname === '/api/users/avatar' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const avatarUrl = String(body.avatar_url || '').trim();
            if (!avatarUrl || !avatarUrl.startsWith('http')) {
              return sendJson(res, 400, { success: false, error: 'Valid profile photo URL required.' });
            }
            db.prepare('UPDATE users SET avatar_url = ?, updated_at = ? WHERE id = ?').run(
              avatarUrl,
              new Date().toISOString(),
              authRes.user.uid
            );
            const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(authRes.user.uid);
            return sendJson(res, 200, { success: true, user: updated });
          }

          // =====================================================================
          // 2. ADMIN PORTAL ROUTES (STRICTLY bunnysusanfabio@gmail.com ONLY)
          // =====================================================================
          if (pathname.startsWith('/api/admin/')) {
            const adminCheck = await requireAdmin(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!adminCheck.success || !adminCheck.user) {
              return sendJson(res, adminCheck.status, { success: false, error: adminCheck.error });
            }
            const adminUser = adminCheck.user;

            // GET /api/admin/overview
            if (pathname === '/api/admin/overview' && method === 'GET') {
              const fees = getActivationFeeSettings(db);
              const users: any[] = db.prepare(
                `SELECT id, name, email, phone, role, requested_role, payment_status, activation_reference,
                        activation_amount, activation_paid_at, status, balance, created_at
                 FROM users
                 ORDER BY created_at DESC`
              ).all();

              const userList = users.map((u: any) => ({
                ...u,
                expected_fee: u.requested_role === 'employer' ? fees.employer_fee : fees.earner_fee,
              }));

              const deposits = db.prepare(
                `SELECT d.*, u.phone as user_phone
                 FROM deposits d
                 LEFT JOIN users u ON d.user_id = u.id
                 ORDER BY CASE WHEN d.status = 'Pending' THEN 0 ELSE 1 END, d.created_at DESC`
              ).all();

              const withdrawals = db.prepare(
                `SELECT w.*, u.balance as current_user_balance, u.phone as user_phone
                 FROM withdrawals w
                 LEFT JOIN users u ON w.user_id = u.id
                 ORDER BY CASE WHEN w.status = 'Pending' THEN 0 ELSE 1 END, w.created_at DESC`
              ).all();

              return sendJson(res, 200, {
                success: true,
                adminEmail: adminUser.email,
                fees,
                users: userList,
                deposits,
                withdrawals,
                counts: {
                  paidUsers: userList.filter((u: any) => u.payment_status === 'paid').length,
                  unpaidUsers: userList.filter((u: any) => u.payment_status !== 'paid').length,
                  pendingDeposits: deposits.filter((d: any) => d.status === 'Pending').length,
                  pendingWithdrawals: withdrawals.filter((w: any) => w.status === 'Pending').length,
                },
              });
            }

            // POST /api/admin/settings/fees
            if (pathname === '/api/admin/settings/fees' && method === 'POST') {
              const body = await parseJsonBody(req);
              const earnerFee = Math.max(100, Number(body.earner_fee ?? body.earnerFee ?? WORKER_ACTIVATION_FEE_NGN) || WORKER_ACTIVATION_FEE_NGN);
              const employerFee = Math.max(100, Number(body.employer_fee ?? body.employerFee ?? EMPLOYER_ACTIVATION_FEE_NGN) || EMPLOYER_ACTIVATION_FEE_NGN);
              const bonusEarner = Math.max(0, Number(body.activation_bonus_earner ?? 0) || 0);
              const bonusEmployer = Math.max(0, Number(body.activation_bonus_employer ?? 0) || 0);
              const nowIso = new Date().toISOString();

              const upsert = db.prepare(
                `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
              );
              upsert.run('earner_activation_fee', String(earnerFee), nowIso);
              upsert.run('employer_activation_fee', String(employerFee), nowIso);
              upsert.run('activation_bonus_earner', String(bonusEarner), nowIso);
              upsert.run('activation_bonus_employer', String(bonusEmployer), nowIso);

              const fees = getActivationFeeSettings(db);
              return sendJson(res, 200, { success: true, message: 'Activation fee settings saved.', fees });
            }

            // POST /api/admin/activation/mark-paid
            if (pathname === '/api/admin/activation/mark-paid' && method === 'POST') {
              const body = await parseJsonBody(req);
              const targetUserId = String(body.userId || body.user_id || '').trim();
              if (!targetUserId) {
                return sendJson(res, 400, { success: false, error: 'Missing userId.' });
              }
              const target: any = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
              if (!target) {
                return sendJson(res, 404, { success: false, error: 'User not found.' });
              }

              const fees = getActivationFeeSettings(db);
              const targetRole = target.requested_role === 'employer' ? 'employer' : 'earner';
              if (
                (target.payment_status === 'paid' || Number(target.is_activated) === 1) &&
                (targetRole === 'earner' || target.role === 'employer' || Number(target.employer_approved) === 1)
              ) {
                return sendJson(res, 409, { success: false, error: 'Account is already activated.' });
              }

              const feeAmount = targetRole === 'employer' ? fees.employer_fee : fees.earner_fee;
              const breakdown = calculateFeeBreakdown(feeAmount);
              const txType = targetRole === 'employer' ? 'employer_activation' : 'worker_activation';
              const nowIso = new Date().toISOString();
              const reference = target.activation_reference || `MANUAL-${targetUserId.slice(0, 8)}-${Date.now()}`;

              db.exec('BEGIN IMMEDIATE');
              try {
                db.prepare(
                  `UPDATE users
                   SET payment_status = 'paid',
                       activation_reference = ?,
                       activation_amount = ?,
                       activation_paid_at = ?,
                       role = ?,
                       requested_role = ?,
                       status = 'active',
                       is_activated = 1,
                       employer_approved = ?,
                       employer_status = ?,
                       total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                       updated_at = ?
                   WHERE id = ?`
                ).run(
                  reference,
                  breakdown.grossAmount,
                  nowIso,
                  targetRole,
                  targetRole,
                  targetRole === 'employer' ? 1 : 0,
                  targetRole === 'employer' ? 'approved' : 'none',
                  breakdown.platformFee,
                  nowIso,
                  targetUserId
                );

                db.prepare(
                  `INSERT OR IGNORE INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, admin_id, created_at, completed_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?, ?, ?)`
                ).run(
                  makeId('wtx'),
                  targetUserId,
                  `${reference}_manual`,
                  breakdown.grossAmount,
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  txType,
                  txType,
                  `Manual Activation Confirmed by Admin (${targetRole.toUpperCase()})`,
                  adminUser.uid,
                  nowIso,
                  nowIso
                );

                db.prepare(
                  `INSERT OR IGNORE INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount, currency, payment_gateway, status, transaction_type, created_at, verified_at, completed_at)
                   VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'NGN', 'manual', 'success', ?, ?, ?, ?)`
                ).run(
                  makeId('tx'),
                  `${reference}_manual`,
                  targetUserId,
                  target.email || '',
                  breakdown.grossAmount,
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  txType,
                  nowIso,
                  nowIso,
                  nowIso
                );
                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }

              const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
              return sendJson(res, 200, {
                success: true,
                message: `${updatedUser.name || updatedUser.email} marked as Paid & Activated (${targetRole.toUpperCase()}).`,
                user: updatedUser,
                gross_amount: breakdown.grossAmount,
                platform_fee: breakdown.platformFee,
                net_amount: breakdown.netAmount,
              });
            }

            // POST /api/admin/activation/refund
            if (pathname === '/api/admin/activation/refund' && method === 'POST') {
              const body = await parseJsonBody(req);
              const targetUserId = String(body.userId || body.user_id || '').trim();
              if (!targetUserId) {
                return sendJson(res, 400, { success: false, error: 'Missing userId.' });
              }
              const nowIso = new Date().toISOString();
              db.prepare(
                `UPDATE users
                 SET payment_status = 'unpaid',
                     role = 'pending',
                     status = 'pending',
                     is_activated = 0,
                     employer_approved = 0,
                     updated_at = ?
                 WHERE id = ?`
              ).run(nowIso, targetUserId);

              const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
              return sendJson(res, 200, {
                success: true,
                message: 'Activation revoked. User returned to Unpaid status.',
                user: updatedUser,
              });
            }

            // POST /api/admin/deposits/confirm
            if (pathname === '/api/admin/deposits/confirm' && method === 'POST') {
              const body = await parseJsonBody(req);
              const depositId = String(body.depositId || body.id || '').trim();
              if (!depositId) {
                return sendJson(res, 400, { success: false, error: 'Missing depositId.' });
              }
              const dep: any = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
              if (!dep) {
                return sendJson(res, 404, { success: false, error: 'Deposit record not found.' });
              }
              if (dep.status !== 'Pending') {
                return sendJson(res, 409, { success: false, error: `Deposit already ${dep.status}.` });
              }

              const breakdown = calculateFeeBreakdown(Number(dep.gross_amount || dep.amount || 0));
              const nowIso = new Date().toISOString();
              db.exec('BEGIN IMMEDIATE');
              try {
                const depUpdate = db.prepare(
                  `UPDATE deposits
                   SET status = 'Approved',
                       gross_amount = ?,
                       platform_fee = ?,
                       net_amount = ?,
                       transaction_type = 'deposit',
                       admin_id = ?,
                       reviewed_at = ?,
                       completed_at = ?
                   WHERE id = ? AND status = 'Pending'`
                ).run(
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  adminUser.uid,
                  nowIso,
                  nowIso,
                  depositId
                );

                if (Number(depUpdate?.changes || 0) !== 1) {
                  db.exec('ROLLBACK');
                  return sendJson(res, 409, { success: false, error: 'Deposit already processed.' });
                }

                db.prepare(
                  `UPDATE wallet_transactions
                   SET status = 'Approved',
                       gross_amount = ?,
                       fee_amount = ?,
                       platform_fee = ?,
                       net_amount = ?,
                       transaction_type = 'deposit',
                       admin_id = ?,
                       completed_at = ?
                   WHERE reference = ? AND status = 'Pending'`
                ).run(
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  adminUser.uid,
                  nowIso,
                  dep.reference
                );

                db.prepare(
                  `UPDATE users
                   SET balance = ROUND(COALESCE(balance, 0) + ?, 2),
                       total_deposited = ROUND(COALESCE(total_deposited, 0) + ?, 2),
                       total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                       updated_at = ?
                   WHERE id = ?`
                ).run(breakdown.netAmount, breakdown.netAmount, breakdown.platformFee, nowIso, dep.user_id);

                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }

              return sendJson(res, 200, {
                success: true,
                message: `Deposit confirmed. ₦${breakdown.netAmount.toLocaleString()} credited after ₦${breakdown.platformFee.toLocaleString()} (30%) platform fee.`,
                gross_amount: breakdown.grossAmount,
                platform_fee: breakdown.platformFee,
                net_amount: breakdown.netAmount,
              });
            }

            // POST /api/admin/deposits/reject
            if (pathname === '/api/admin/deposits/reject' && method === 'POST') {
              const body = await parseJsonBody(req);
              const depositId = String(body.depositId || body.id || '').trim();
              const reason = String(body.reason || 'Deposit proof rejected by admin.').trim();
              if (!depositId) {
                return sendJson(res, 400, { success: false, error: 'Missing depositId.' });
              }
              const dep: any = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
              if (!dep) {
                return sendJson(res, 404, { success: false, error: 'Deposit record not found.' });
              }
              if (dep.status !== 'Pending') {
                return sendJson(res, 409, { success: false, error: `Deposit already ${dep.status}.` });
              }
              const nowIso = new Date().toISOString();
              db.exec('BEGIN IMMEDIATE');
              try {
                db.prepare(
                  `UPDATE deposits SET status = 'Rejected', admin_id = ?, admin_note = ?, reviewed_at = ?, completed_at = ? WHERE id = ?`
                ).run(adminUser.uid, reason, nowIso, nowIso, depositId);
                db.prepare(
                  `UPDATE wallet_transactions SET status = 'Rejected', admin_id = ?, completed_at = ? WHERE reference = ?`
                ).run(adminUser.uid, nowIso, dep.reference);
                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }

              return sendJson(res, 200, { success: true, message: 'Deposit rejected.' });
            }

            // POST /api/admin/withdrawals/approve
            if (pathname === '/api/admin/withdrawals/approve' && method === 'POST') {
              const body = await parseJsonBody(req);
              const withdrawalId = String(body.withdrawalId || body.id || '').trim();
              if (!withdrawalId) {
                return sendJson(res, 400, { success: false, error: 'Missing withdrawalId.' });
              }
              const w: any = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
              if (!w) {
                return sendJson(res, 404, { success: false, error: 'Withdrawal request not found.' });
              }
              if (w.status !== 'Pending') {
                return sendJson(res, 409, { success: false, error: `Withdrawal already ${w.status}.` });
              }

              const breakdown = calculateFeeBreakdown(Number(w.gross_amount || w.amount || 0));
              const alreadyReserved = Number(w.funds_reserved || 0) === 1;
              const user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(w.user_id);
              if (!user) {
                return sendJson(res, 404, { success: false, error: 'User not found.' });
              }
              if (!alreadyReserved && Number(user.balance || 0) < breakdown.grossAmount) {
                return sendJson(res, 400, { success: false, error: 'Insufficient balance for this user.' });
              }

              const nowIso = new Date().toISOString();
              db.exec('BEGIN IMMEDIATE');
              try {
                const wUpdate = db.prepare(
                  `UPDATE withdrawals
                   SET status = 'Paid',
                       gross_amount = ?,
                       platform_fee = ?,
                       net_amount = ?,
                       transaction_type = 'withdrawal',
                       admin_id = ?,
                       reviewed_at = ?,
                       completed_at = ?
                   WHERE id = ? AND status = 'Pending'`
                ).run(
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  adminUser.uid,
                  nowIso,
                  nowIso,
                  withdrawalId
                );

                if (Number(wUpdate?.changes || 0) !== 1) {
                  db.exec('ROLLBACK');
                  return sendJson(res, 409, { success: false, error: 'Withdrawal already processed.' });
                }

                if (alreadyReserved) {
                  db.prepare(
                    `UPDATE users
                     SET total_withdrawn = ROUND(COALESCE(total_withdrawn, 0) + ?, 2),
                         total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                         updated_at = ?
                     WHERE id = ?`
                  ).run(breakdown.grossAmount, breakdown.platformFee, nowIso, w.user_id);
                } else {
                  db.prepare(
                    `UPDATE users
                     SET balance = ROUND(COALESCE(balance, 0) - ?, 2),
                         total_withdrawn = ROUND(COALESCE(total_withdrawn, 0) + ?, 2),
                         total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                         updated_at = ?
                     WHERE id = ?`
                  ).run(breakdown.grossAmount, breakdown.grossAmount, breakdown.platformFee, nowIso, w.user_id);
                }

                db.prepare(
                  `UPDATE wallet_transactions
                   SET status = 'Paid',
                       gross_amount = ?,
                       fee_amount = ?,
                       platform_fee = ?,
                       net_amount = ?,
                       transaction_type = 'withdrawal',
                       admin_id = ?,
                       completed_at = ?
                   WHERE reference = ?`
                ).run(
                  breakdown.grossAmount,
                  breakdown.platformFee,
                  breakdown.platformFee,
                  breakdown.netAmount,
                  adminUser.uid,
                  nowIso,
                  w.id
                );

                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }

              return sendJson(res, 200, {
                success: true,
                message: `Withdrawal approved. Payout ₦${breakdown.netAmount.toLocaleString()} (30% fee: ₦${breakdown.platformFee.toLocaleString()}).`,
                gross_amount: breakdown.grossAmount,
                platform_fee: breakdown.platformFee,
                net_amount: breakdown.netAmount,
              });
            }

            // POST /api/admin/withdrawals/reject
            if (pathname === '/api/admin/withdrawals/reject' && method === 'POST') {
              const body = await parseJsonBody(req);
              const withdrawalId = String(body.withdrawalId || body.id || '').trim();
              const reason = String(body.reason || 'Withdrawal request rejected by admin.').trim();
              const nextStatus = String(body.status || '').trim().toLowerCase() === 'failed' ? 'Failed' : 'Rejected';
              if (!withdrawalId) {
                return sendJson(res, 400, { success: false, error: 'Missing withdrawalId.' });
              }
              const w: any = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
              if (!w) {
                return sendJson(res, 404, { success: false, error: 'Withdrawal request not found.' });
              }
              if (w.status !== 'Pending') {
                return sendJson(res, 409, { success: false, error: `Withdrawal already ${w.status}.` });
              }

              const restoreAmount = Number(w.funds_reserved) === 1 && !w.restored_at ? roundCurrency(Number(w.gross_amount || w.amount || 0)) : 0;
              const nowIso = new Date().toISOString();
              db.exec('BEGIN IMMEDIATE');
              try {
                const wUpdate = db.prepare(
                  `UPDATE withdrawals
                   SET status = ?,
                       admin_id = ?,
                       admin_note = ?,
                       reviewed_at = ?,
                       completed_at = ?,
                       restored_at = CASE WHEN COALESCE(funds_reserved, 0) = 1 AND restored_at IS NULL THEN ? ELSE restored_at END
                   WHERE id = ? AND status = 'Pending'`
                ).run(nextStatus, adminUser.uid, reason, nowIso, nowIso, nowIso, withdrawalId);

                if (Number(wUpdate?.changes || 0) !== 1) {
                  db.exec('ROLLBACK');
                  return sendJson(res, 409, { success: false, error: 'Withdrawal already processed.' });
                }

                if (restoreAmount > 0) {
                  db.prepare(
                    `UPDATE users SET balance = ROUND(COALESCE(balance, 0) + ?, 2), updated_at = ? WHERE id = ?`
                  ).run(restoreAmount, nowIso, w.user_id);
                }

                db.prepare(
                  `UPDATE wallet_transactions SET status = ?, admin_id = ?, completed_at = ? WHERE reference = ?`
                ).run(nextStatus, adminUser.uid, nowIso, w.id);
                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                throw e;
              }
              return sendJson(res, 200, {
                success: true,
                status: nextStatus,
                restored_amount: restoreAmount,
                message:
                  restoreAmount > 0
                    ? `Withdrawal marked ${nextStatus} and ₦${restoreAmount.toLocaleString()} restored to wallet balance.`
                    : `Withdrawal marked ${nextStatus}.`,
              });
            }

            // Legacy /api/admin/activations GET (for backwards compatibility)
            if (pathname === '/api/admin/activations' && method === 'GET') {
              const txs = db.prepare('SELECT * FROM transactions ORDER BY created_at DESC').all();
              return sendJson(res, 200, { success: true, activations: txs, transactions: txs });
            }

            if (pathname === '/api/admin/platform-earnings' && method === 'GET') {
              const report = await buildPlatformEarningsReport(createLocalD1Adapter(db));
              return sendJson(res, 200, {
                success: true,
                adminEmail: adminUser.email,
                ...report,
              });
            }
          }

          // =====================================================================
          // 2B. WHITE-LABELED IMAGE UPLOAD & PROXY ROUTES
          // =====================================================================
          if (pathname === '/api/image/upload' && method === 'POST') {
            const rawBuf = await parseRawBuffer(req);
            const headers = new Headers();
            for (const [k, v] of Object.entries(req.headers)) {
              if (typeof v === 'string') headers.set(k, v);
              else if (Array.isArray(v)) headers.set(k, v.join(', '));
            }
            const webReq = new Request(`http://${req.headers.host || 'localhost:3000'}${urlStr}`, {
              method: 'POST',
              headers,
              body: rawBuf.length > 0 ? new Uint8Array(rawBuf) : undefined,
            });
            const webRes = await handleImageUpload(webReq, {
              ...process.env,
              DB: createLocalD1Adapter(db),
              ALLOW_DEV_SYNTHETIC: true,
            });
            return await sendWebResponse(res, webRes);
          }

          if (pathname.startsWith('/api/image/') && pathname !== '/api/image/upload' && method === 'GET') {
            const imageId = pathname.slice('/api/image/'.length);
            const webReq = new Request(`http://${req.headers.host || 'localhost:3000'}${urlStr}`, { method: 'GET' });
            const webRes = await handleGetImage(webReq, {
              ...process.env,
              DB: createLocalD1Adapter(db),
            }, imageId);
            return await sendWebResponse(res, webRes);
          }

          // =====================================================================
          // 3. WALLET, DEPOSIT & WITHDRAWAL ROUTES
          // =====================================================================
          if (pathname === '/api/wallet/balance' && method === 'GET') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const uid = authRes.user.uid;
            const email = String(authRes.user.email || '').trim().toLowerCase();
            let user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
            if (!user && email) {
              user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
            }
            return sendJson(res, 200, {
              success: true,
              user_id: user?.id || uid,
              balance: Number(user?.balance || 0),
              currency: 'NGN',
              total_deposited: Number(user?.total_deposited || 0),
              total_withdrawn: Number(user?.total_withdrawn || 0),
              total_earned: Number(user?.total_earned || 0),
              total_fees_paid: Number(user?.total_fees_paid || 0),
            });
          }

          if (pathname === '/api/wallet/transactions' && method === 'GET') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const uid = authRes.user.uid;
            const email = String(authRes.user.email || '').trim().toLowerCase();
            let user: any = db.prepare('SELECT id, balance FROM users WHERE id = ?').get(uid);
            if (!user && email) {
              user = db.prepare('SELECT id, balance FROM users WHERE LOWER(email) = ?').get(email);
            }
            const effectiveId = user?.id || uid;
            const transactions = await fetchUnifiedWalletTransactions(createLocalD1Adapter(db), effectiveId);
            return sendJson(res, 200, {
              success: true,
              user_id: effectiveId,
              balance: Number(user?.balance || 0),
              transactions,
            });
          }

          if (pathname === '/api/wallet/fund/initialize' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Unable to authenticate your account.' });
            }
            const userId = authRes.user.uid;
            const ip = req.socket?.remoteAddress || 'local';
            const rl = checkRateLimit(`wallet_init:${userId}:${ip}`, 15, 60_000);
            if (!rl.allowed) {
              return sendJson(res, 429, { success: false, error: 'Too many requests. Please wait a moment and try again.' });
            }

            const body = await parseJsonBody(req);
            const userEmail = String(authRes.user.email || body.email || '').trim();
            if (!userEmail || !userEmail.includes('@')) {
              return sendJson(res, 400, { success: false, error: 'Valid email is required for payment.' });
            }

            let amount = Number(body.amount ?? body.amountNaira);
            if (body.unit === 'kobo' && Number.isFinite(amount)) {
              amount = koboToNaira(amount);
            }
            if (!Number.isFinite(amount) || amount < 100 || amount > 10_000_000) {
              return sendJson(res, 400, { success: false, error: 'Invalid deposit amount.' });
            }
            const breakdown = calculateFeeBreakdown(amount);
            amount = breakdown.grossAmount;

            const secretKey = getPaystackSecretKey();
            if (!isUsablePaystackSecretKey(secretKey)) {
              return sendJson(res, 503, { success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' });
            }

            const reference = body.reference
              ? String(body.reference).trim()
              : generatePaystackReference('wallet_funding', userId);
            const amountInKobo = nairaToKobo(amount);
            const nowIso = new Date().toISOString();
            const depId = makeId('dep');
            const txId = makeId('tx');

            db.prepare(
              `INSERT OR IGNORE INTO users (id, firebase_uid, name, full_name, email, role, requested_role, payment_status, status, account_status, balance, is_activated)
               VALUES (?, ?, ?, ?, ?, 'pending', '', 'unpaid', 'pending', 'pending', 0, 0)`
            ).run(userId, userId, userEmail.split('@')[0] || 'Member', userEmail.split('@')[0] || 'Member', userEmail);
            db.prepare(
              `INSERT OR IGNORE INTO wallets (id, user_id, balance, currency, updated_at)
               VALUES (?, ?, 0, 'NGN', ?)`
            ).run(`wal_${userId.slice(0, 24)}`, userId, nowIso);

            const uRow: any = db.prepare('SELECT id, name FROM users WHERE id = ?').get(userId);
            const userName = uRow?.name || userEmail.split('@')[0] || 'Member';

            db.prepare(
              `INSERT INTO deposits (id, user_id, transaction_id, paystack_reference, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, payment_status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'paystack', 'pending', 'pending', ?)`
            ).run(
              depId,
              userId,
              txId,
              reference,
              userEmail,
              userEmail,
              userName,
              breakdown.grossAmount,
              breakdown.grossAmount,
              breakdown.platformFee,
              breakdown.netAmount,
              reference,
              nowIso
            );

            db.prepare(
              `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, description, status, transaction_type, created_at)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'NGN', 'paystack', 'paystack', ?, 'pending', 'deposit', ?)`
            ).run(
              txId,
              reference,
              userId,
              userEmail,
              breakdown.grossAmount,
              breakdown.grossAmount,
              breakdown.platformFee,
              breakdown.platformFee,
              breakdown.platformFee,
              breakdown.netAmount,
              `Wallet funding via Paystack (₦${breakdown.grossAmount.toLocaleString()})`,
              nowIso
            );

            const origin = `http://${req.headers.host || 'localhost:3000'}`;
            const callbackUrl =
              body.callback_url || `${origin}/verify-payment?type=wallet_funding&reference=${encodeURIComponent(reference)}`;

            const paystackRes = await initializePaystackTransaction(secretKey, {
              email: userEmail,
              amountInKobo,
              reference,
              callback_url: callbackUrl,
              metadata: {
                userId,
                email: userEmail,
                purpose: 'wallet_funding',
                expectedAmountNaira: breakdown.grossAmount,
                platformFeeNaira: breakdown.platformFee,
                netAmountNaira: breakdown.netAmount,
                brand: 'cdsure',
                custom_fields: [
                  { display_name: 'Platform', variable_name: 'platform', value: 'cdsure' },
                  { display_name: 'Description', variable_name: 'description', value: 'cdsure Wallet Funding' },
                ],
              },
            });

            if (!paystackRes.status || !paystackRes.data) {
              console.error('[Paystack wallet fund initialize error]', {
                reference,
                code: paystackRes.code || '',
                message: paystackRes.message || 'Unknown Paystack error',
              });
              db.prepare(`UPDATE deposits SET status = 'failed', payment_status = 'failed' WHERE reference = ?`).run(reference);
              db.prepare(`UPDATE transactions SET status = 'failed' WHERE reference = ?`).run(reference);
              return sendJson(res, 400, {
                success: false,
                error: formatPaystackErrorMessage(paystackRes, 'init'),
              });
            }

            const safePubKey = isUsablePaystackPublicKey(process.env.PUBLIC_PAYSTACK_PUBLIC_KEY)
              ? String(process.env.PUBLIC_PAYSTACK_PUBLIC_KEY).trim()
              : undefined;

            return sendJson(res, 200, {
              success: true,
              message: 'Checkout initialized - cdsure.',
              authorization_url: paystackRes.data.authorization_url,
              access_code: paystackRes.data.access_code,
              reference: paystackRes.data.reference,
              ...(safePubKey ? { public_key: safePubKey } : {}),
              amount: breakdown.grossAmount,
              gross_amount: breakdown.grossAmount,
              platform_fee: breakdown.platformFee,
              net_amount: breakdown.netAmount,
              amountInKobo,
              currency: 'NGN',
              purpose: 'wallet_funding',
            });
          }

          if (
            pathname.startsWith('/api/wallet/') &&
            pathname !== '/api/wallet/balance' &&
            pathname !== '/api/wallet/transactions' &&
            pathname !== '/api/wallet/verify' &&
            pathname !== '/api/wallet/deposit' &&
            pathname !== '/api/wallet/withdraw' &&
            pathname !== '/api/wallet/fund/initialize' &&
            pathname !== '/api/wallet/bank-accounts' &&
            method === 'GET'
          ) {
            const targetUserId = decodeURIComponent(pathname.replace('/api/wallet/', '')).trim();
            if (!targetUserId) {
              return sendJson(res, 400, { success: false, error: 'Missing userId.' });
            }
            let authEmail = '';
            if (authHeader) {
              const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true }).catch(() => null);
              if (authRes?.success && authRes.user?.email) {
                authEmail = String(authRes.user.email).trim().toLowerCase();
              }
            }
            let user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
            if (!user && authEmail) {
              user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(authEmail);
            }
            if (!user && targetUserId.includes('@')) {
              user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(targetUserId.toLowerCase());
            }

            if (!user) {
              return sendJson(res, 200, {
                success: true,
                wallet: {
                  user_id: targetUserId,
                  balance: 0,
                  total_deposited: 0,
                  total_withdrawn: 0,
                  total_earned: 0,
                  total_fees_paid: 0,
                },
                transactions: [],
                deposits: [],
                withdrawals: [],
              });
            }

            const effectiveId = user.id;
            const transactions = await fetchUnifiedWalletTransactions(createLocalD1Adapter(db), effectiveId);
            const deposits = db.prepare(`SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC`).all(effectiveId);
            const withdrawals = db.prepare(`SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC`).all(effectiveId);

            return sendJson(res, 200, {
              success: true,
              wallet: {
                user_id: effectiveId,
                balance: Number(user.balance || 0),
                total_deposited: Number(user.total_deposited || 0),
                total_withdrawn: Number(user.total_withdrawn || 0),
                total_earned: Number(user.total_earned || 0),
                total_fees_paid: Number(user.total_fees_paid || 0),
              },
              transactions,
              deposits,
              withdrawals,
            });
          }

          if (pathname === '/api/wallet/deposit' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const userId = authRes.user.uid;
            const amount = Number(body.amount);
            const proofUrl = String(body.proof_url || body.proofUrl || '').trim();
            const paymentMethod = String(body.payment_method || 'bank_transfer').trim();

            if (!amount || isNaN(amount) || amount <= 0) {
              return sendJson(res, 400, { success: false, error: 'Please enter a valid deposit amount greater than 0.' });
            }
            if (!proofUrl || !proofUrl.startsWith('http')) {
              return sendJson(res, 400, { success: false, error: 'Please upload your payment proof screenshot first.' });
            }

            const user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
            if (!user) {
              return sendJson(res, 404, { success: false, error: 'User account not found.' });
            }

            const breakdown = calculateFeeBreakdown(amount);
            const depositId = makeId('dep');
            const ref = body.reference ? String(body.reference).trim() : `DEP-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
            const nowIso = new Date().toISOString();

            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                `INSERT INTO deposits (id, user_id, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, proof_url, reference, payment_method, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', ?, ?, ?, 'Pending', ?)`
              ).run(
                depositId,
                userId,
                user.email,
                user.email,
                user.name || 'Member',
                breakdown.grossAmount,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.netAmount,
                proofUrl,
                ref,
                paymentMethod,
                nowIso
              );

              db.prepare(
                `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'deposit', ?, 'Pending', ?)`
              ).run(
                makeId('wtx'),
                userId,
                ref,
                breakdown.grossAmount,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.platformFee,
                breakdown.netAmount,
                `Deposit via ${paymentMethod} (Pending Confirmation • Net ₦${breakdown.netAmount.toLocaleString()} after 30% fee)`,
                nowIso
              );

              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }

            const deposit = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
            return sendJson(res, 200, {
              success: true,
              message: 'Deposit submitted and is Pending Admin confirmation.',
              deposit,
              gross_amount: breakdown.grossAmount,
              platform_fee: breakdown.platformFee,
              net_amount: breakdown.netAmount,
              balance: Number(user.balance || 0),
            });
          }

          if (pathname === '/api/wallet/withdraw' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const userId = authRes.user.uid;
            const rawAmount = Number(body.amount);
            const bankName = String(body.bank_name || body.bankName || '').trim();
            const accountNumber = String(body.account_number || body.accountNumber || '').trim();
            const accountName = String(body.account_name || body.accountName || '').trim();
            const requestedRef = body.reference ? String(body.reference).trim() : '';

            if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
              return sendJson(res, 400, { success: false, error: 'Please enter a valid withdrawal amount.' });
            }
            if (!bankName || !accountNumber || !accountName) {
              return sendJson(res, 400, { success: false, error: 'Bank name, account number, and account name are required.' });
            }

            const breakdown = calculateFeeBreakdown(rawAmount);
            const user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
            if (!user) {
              return sendJson(res, 404, { success: false, error: 'User account not found.' });
            }

            if (requestedRef) {
              const dupRef = db.prepare('SELECT id FROM withdrawals WHERE reference = ? OR id = ?').get(requestedRef, requestedRef);
              if (dupRef) {
                return sendJson(res, 409, { success: false, error: 'Duplicate withdrawal reference detected.' });
              }
            }
            const recentWindow = new Date(Date.now() - 10_000).toISOString();
            const recentDup = db
              .prepare(
                `SELECT id FROM withdrawals WHERE user_id = ? AND status = 'Pending' AND gross_amount = ? AND account_number = ? AND created_at >= ?`
              )
              .get(userId, breakdown.grossAmount, accountNumber, recentWindow);
            if (recentDup) {
              return sendJson(res, 409, {
                success: false,
                error: 'A duplicate withdrawal request was just submitted. Please wait a moment.',
              });
            }

            const balance = Number(user.balance || 0);
            const legacyPendingRow: any = db
              .prepare(
                `SELECT COALESCE(SUM(COALESCE(gross_amount, amount)), 0) as total_pending FROM withdrawals WHERE user_id = ? AND status = 'Pending' AND COALESCE(funds_reserved, 0) = 0`
              )
              .get(userId);
            const totalPending = Number(legacyPendingRow?.total_pending || 0);
            if (breakdown.grossAmount > balance || totalPending + breakdown.grossAmount > balance) {
              return sendJson(res, 400, { success: false, error: 'Insufficient wallet balance.' });
            }

            const withdrawalId = makeId('wdr');
            const reference = requestedRef || `WDR-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
            const nowIso = new Date().toISOString();

            db.exec('BEGIN IMMEDIATE');
            try {
              const balRes = db
                .prepare(
                  `UPDATE users
                   SET balance = ROUND(COALESCE(balance, 0) - ?, 2),
                       updated_at = ?
                   WHERE id = ? AND COALESCE(balance, 0) >= ?`
                )
                .run(breakdown.grossAmount, nowIso, userId, breakdown.grossAmount);

              if (Number(balRes?.changes || 0) !== 1) {
                db.exec('ROLLBACK');
                return sendJson(res, 400, { success: false, error: 'Insufficient wallet balance.' });
              }

              db.prepare(
                `INSERT INTO withdrawals (id, user_id, user_email, user_name, amount, gross_amount, platform_fee, fee, net_amount, transaction_type, reference, bank_name, account_number, account_name, status, funds_reserved, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'withdrawal', ?, ?, ?, ?, 'Pending', 1, ?, ?)`
              ).run(
                withdrawalId,
                userId,
                user.email,
                user.name || 'Member',
                breakdown.grossAmount,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.platformFee,
                breakdown.netAmount,
                reference,
                bankName,
                accountNumber,
                accountName,
                nowIso,
                nowIso
              );

              db.prepare(
                `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'withdrawal', 'withdrawal', ?, 'Pending', ?)`
              ).run(
                makeId('wtx'),
                userId,
                withdrawalId,
                breakdown.grossAmount,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.platformFee,
                breakdown.netAmount,
                `Withdrawal to ${bankName} (${accountNumber}) — Payout ₦${breakdown.netAmount.toLocaleString()} after 30% fee`,
                nowIso
              );

              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }

            const updatedUser: any = db.prepare('SELECT balance FROM users WHERE id = ?').get(userId);
            const nextBalance = Number(updatedUser?.balance ?? Math.max(0, balance - breakdown.grossAmount));
            db.prepare(
              `INSERT INTO wallets (id, user_id, balance, currency, updated_at)
               VALUES (?, ?, ?, 'NGN', ?)
               ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at`
            ).run(`wal_${userId.slice(0, 24)}`, userId, nextBalance, nowIso);
            db.prepare(
              `INSERT INTO bank_accounts (id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 1, ?, ?)
               ON CONFLICT(user_id, account_number) DO UPDATE SET
                 bank_name = excluded.bank_name,
                 account_name = excluded.account_name,
                 is_default = 1,
                 updated_at = excluded.updated_at`
            ).run(makeId('bnk'), userId, bankName, accountNumber, accountName, nowIso, nowIso);
            db.prepare(
              `INSERT INTO notifications (id, user_id, title, message, notification_type, is_read, created_at)
               VALUES (?, ?, ?, ?, 'withdrawal', 0, ?)`
            ).run(
              makeId('ntf'),
              userId,
              'Withdrawal Request Submitted',
              `₦${breakdown.grossAmount.toLocaleString()} reserved (30% fee: ₦${breakdown.platformFee.toLocaleString()}, Payout: ₦${breakdown.netAmount.toLocaleString()}) to ${bankName}.`,
              nowIso
            );

            const withdrawal = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId);
            return sendJson(res, 200, {
              success: true,
              message: `Withdrawal submitted. Net payout ₦${breakdown.netAmount.toLocaleString()} after 30% platform fee (₦${breakdown.platformFee.toLocaleString()}).`,
              withdrawal,
              gross_amount: breakdown.grossAmount,
              platform_fee: breakdown.platformFee,
              net_amount: breakdown.netAmount,
              balance: nextBalance,
            });
          }

          // =====================================================================
          // 4. TASKS & WORKER SUBMISSIONS ROUTES (REAL DB)
          // =====================================================================
          if (pathname === '/api/tasks' && method === 'GET') {
            const employerId = parsedUrl.searchParams.get('employer_id');
            const earnerId = parsedUrl.searchParams.get('earner_id');

            let tasks: any[];
            if (employerId) {
              tasks = db.prepare('SELECT * FROM tasks WHERE employer_id = ? ORDER BY created_at DESC').all(employerId);
            } else {
              tasks = db.prepare("SELECT * FROM tasks WHERE status = 'open' ORDER BY created_at DESC").all();
            }

            let applications: any[] = [];
            if (earnerId) {
              applications = db.prepare(
                `SELECT a.*, t.title, t.category, t.reward, t.employer_name, t.deadline, t.description, t.proof_required,
                        s.id as submission_id, s.proof_url, s.proof_link, s.proof_text, s.status as submission_status, s.created_at as submitted_at
                 FROM task_applications a
                 JOIN tasks t ON a.task_id = t.id
                 LEFT JOIN task_submissions s ON s.task_id = a.task_id AND s.earner_id = a.earner_id
                 WHERE a.earner_id = ?
                 ORDER BY a.created_at DESC`
              ).all(earnerId);
            }

            return sendJson(res, 200, { success: true, tasks, applications });
          }

          if (pathname === '/api/tasks' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const user: any = db.prepare('SELECT * FROM users WHERE id = ?').get(authRes.user.uid);
            if (!user || user.payment_status !== 'paid' || user.role !== 'employer') {
              return sendJson(res, 403, {
                success: false,
                error: 'Activation payment is required before you can post tasks.',
              });
            }

            const body = await parseJsonBody(req);
            const title = String(body.title || '').trim();
            const description = String(body.description || body.instructions || '').trim();
            const category = String(body.category || 'Social Media').trim();
            const reward = Number(body.reward || body.price || 0);
            const workersNeeded = Math.max(1, parseInt(body.workersNeeded || body.workers_needed || '10', 10) || 10);
            const deadline = String(body.deadline || '3 days').trim();
            const proofRequired = String(body.proofRequired || body.proof_required || 'Screenshot proof required').trim();
            const campaignImageUrl = String(body.campaign_image_url || body.campaignImageUrl || '').trim() || null;

            if (!title) {
              return sendJson(res, 400, { success: false, error: 'Task title is required.' });
            }
            if (!reward || isNaN(reward) || reward <= 0) {
              return sendJson(res, 400, { success: false, error: 'Valid reward amount is required.' });
            }

            const taskId = makeId('tsk');
            const nowIso = new Date().toISOString();
            db.prepare(
              `INSERT INTO tasks (id, employer_id, employer_name, title, description, category, reward, workers_needed, workers_completed, deadline, proof_required, campaign_image_url, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'open', ?)`
            ).run(taskId, user.id, user.name || 'Verified Employer', title, description, category, reward, workersNeeded, deadline, proofRequired, campaignImageUrl, nowIso);

            const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
            return sendJson(res, 200, { success: true, task });
          }

          if (pathname === '/api/tasks/apply' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const u: any = db.prepare('SELECT * FROM users WHERE id = ?').get(authRes.user.uid);
            if (!u || u.payment_status !== 'paid') {
              return sendJson(res, 403, { success: false, error: 'Activation payment required before accepting tasks.' });
            }
            const body = await parseJsonBody(req);
            const taskId = String(body.task_id || body.taskId || '').trim();
            const earnerId = authRes.user.uid;
            if (!taskId) {
              return sendJson(res, 400, { success: false, error: 'Missing task_id.' });
            }
            const task: any = db.prepare("SELECT * FROM tasks WHERE id = ? AND status = 'open'").get(taskId);
            if (!task) {
              return sendJson(res, 404, { success: false, error: 'Task not found or no longer open.' });
            }
            const appId = makeId('app');
            db.prepare(
              `INSERT OR IGNORE INTO task_applications (id, task_id, earner_id, status, created_at)
               VALUES (?, ?, ?, 'accepted', ?)`
            ).run(appId, taskId, earnerId, new Date().toISOString());

            return sendJson(res, 200, { success: true, message: 'Task accepted.' });
          }

          if (pathname === '/api/tasks/cancel' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const taskId = String(body.taskId || body.task_id || '').trim();
            const task: any = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
            if (!task || task.employer_id !== authRes.user.uid) {
              return sendJson(res, 403, { success: false, error: 'Not authorized to cancel this task.' });
            }
            db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
            return sendJson(res, 200, { success: true, message: 'Task cancelled.' });
          }

          if (pathname === '/api/submissions' && method === 'GET') {
            const employerId = parsedUrl.searchParams.get('employer_id');
            const earnerId = parsedUrl.searchParams.get('earner_id');
            const taskId = parsedUrl.searchParams.get('task_id');

            let rows: any[];
            if (employerId) {
              rows = db.prepare(
                `SELECT s.*, COALESCE(s.task_title, t.title) as task_title, COALESCE(s.reward, t.reward) as reward
                 FROM task_submissions s
                 LEFT JOIN tasks t ON s.task_id = t.id
                 WHERE s.employer_id = ? OR t.employer_id = ?
                 ORDER BY CASE WHEN s.status = 'pending' THEN 0 ELSE 1 END, s.created_at DESC`
              ).all(employerId, employerId);
            } else if (earnerId) {
              rows = db.prepare(
                `SELECT s.*, COALESCE(s.task_title, t.title) as task_title, COALESCE(s.reward, t.reward) as reward
                 FROM task_submissions s
                 LEFT JOIN tasks t ON s.task_id = t.id
                 WHERE s.earner_id = ?
                 ORDER BY s.created_at DESC`
              ).all(earnerId);
            } else if (taskId) {
              rows = db.prepare('SELECT * FROM task_submissions WHERE task_id = ? ORDER BY created_at DESC').all(taskId);
            } else {
              rows = db.prepare('SELECT * FROM task_submissions ORDER BY created_at DESC').all();
            }
            return sendJson(res, 200, { success: true, submissions: rows });
          }

          if (pathname === '/api/submissions' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const earnerId = authRes.user.uid;
            const worker: any = db.prepare('SELECT * FROM users WHERE id = ?').get(earnerId);
            if (!worker || worker.payment_status !== 'paid') {
              return sendJson(res, 403, { success: false, error: 'Activation payment required before submitting task proof.' });
            }

            const body = await parseJsonBody(req);
            const taskId = String(body.task_id || body.taskId || '').trim();
            const proofUrl = String(body.proof_url || body.proofUrl || '').trim();
            const proofLink = String(body.proof_link || body.proofLink || '').trim();
            const proofText = String(body.proof_text || body.proofText || '').trim();

            if (!taskId) {
              return sendJson(res, 400, { success: false, error: 'Missing task_id.' });
            }
            if (!proofUrl && !proofLink) {
              return sendJson(res, 400, { success: false, error: 'Please upload a proof screenshot or provide a proof link.' });
            }

            const task: any = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
            if (!task) {
              return sendJson(res, 404, { success: false, error: 'Task not found.' });
            }

            const subId = makeId('sub');
            const nowIso = new Date().toISOString();

            db.exec('BEGIN');
            try {
              db.prepare(
                `INSERT OR IGNORE INTO task_applications (id, task_id, earner_id, status, created_at)
                 VALUES (?, ?, ?, 'submitted', ?)`
              ).run(makeId('app'), taskId, earnerId, nowIso);

              db.prepare(
                `UPDATE task_applications SET status = 'submitted' WHERE task_id = ? AND earner_id = ?`
              ).run(taskId, earnerId);

              db.prepare(
                `INSERT INTO task_submissions (id, task_id, task_title, employer_id, earner_id, earner_name, earner_email, proof_url, proof_link, proof_text, reward, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
              ).run(
                subId,
                taskId,
                task.title,
                task.employer_id,
                earnerId,
                worker?.name || 'Worker',
                worker?.email || authRes.user.email || '',
                proofUrl || null,
                proofLink || null,
                proofText || '',
                Number(task.reward || 0),
                nowIso
              );
              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }

            const submission = db.prepare('SELECT * FROM task_submissions WHERE id = ?').get(subId);
            return sendJson(res, 200, { success: true, submission });
          }

          if (pathname === '/api/submissions/approve' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const submissionId = String(body.submissionId || body.id || '').trim();
            const sub: any = db.prepare('SELECT * FROM task_submissions WHERE id = ?').get(submissionId);
            if (!sub) {
              return sendJson(res, 404, { success: false, error: 'Submission not found.' });
            }
            if (sub.employer_id && sub.employer_id !== authRes.user.uid && !isAdminEmail(authRes.user.email)) {
              return sendJson(res, 403, { success: false, error: 'Only the task employer can approve this submission.' });
            }
            if (sub.status !== 'pending') {
              return sendJson(res, 409, { success: false, error: `Submission already ${sub.status}.` });
            }

            const reward = Number(sub.reward || 0);
            const nowIso = new Date().toISOString();

            db.exec('BEGIN');
            try {
              db.prepare(
                `UPDATE task_submissions SET status = 'approved', reviewed_at = ? WHERE id = ?`
              ).run(nowIso, submissionId);

              db.prepare(
                `UPDATE task_applications SET status = 'approved' WHERE task_id = ? AND earner_id = ?`
              ).run(sub.task_id, sub.earner_id);

              db.prepare(
                `UPDATE tasks SET workers_completed = COALESCE(workers_completed, 0) + 1 WHERE id = ?`
              ).run(sub.task_id);

              db.prepare(
                `UPDATE users
                 SET balance = COALESCE(balance, 0) + ?,
                     total_earned = COALESCE(total_earned, 0) + ?,
                     updated_at = ?
                 WHERE id = ?`
              ).run(reward, reward, nowIso, sub.earner_id);

              db.prepare(
                `INSERT INTO wallet_transactions (id, user_id, reference, amount, fee_amount, net_amount, type, description, status, created_at)
                 VALUES (?, ?, ?, ?, 0, ?, 'task_earning', ?, 'Approved', ?)`
              ).run(
                makeId('wtx'),
                sub.earner_id,
                `task_${sub.id}`,
                reward,
                reward,
                `Task approved: ${sub.task_title || sub.task_id}`,
                nowIso
              );

              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }

            return sendJson(res, 200, {
              success: true,
              message: `Submission approved and ₦${reward.toLocaleString()} credited to worker wallet.`,
            });
          }

          if (pathname === '/api/submissions/reject' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const submissionId = String(body.submissionId || body.id || '').trim();
            const sub: any = db.prepare('SELECT * FROM task_submissions WHERE id = ?').get(submissionId);
            if (!sub) {
              return sendJson(res, 404, { success: false, error: 'Submission not found.' });
            }
            if (sub.employer_id && sub.employer_id !== authRes.user.uid && !isAdminEmail(authRes.user.email)) {
              return sendJson(res, 403, { success: false, error: 'Only the task employer can reject this submission.' });
            }
            const nowIso = new Date().toISOString();
            db.prepare("UPDATE task_submissions SET status = 'rejected', reviewed_at = ? WHERE id = ?").run(nowIso, submissionId);
            db.prepare("UPDATE task_applications SET status = 'rejected' WHERE task_id = ? AND earner_id = ?").run(sub.task_id, sub.earner_id);
            return sendJson(res, 200, { success: true, message: 'Submission rejected.' });
          }

          // =====================================================================
          // 5. MARKETPLACE & PAYSTACK ROUTES (PERSISTED IN SQLITE)
          // =====================================================================
          if (pathname === '/api/marketplace/products' && method === 'GET') {
            let authUid: string | null = null;
            if (authHeader) {
              const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
              if (authRes.success && authRes.user) {
                authUid = authRes.user.uid;
              }
            }
            const userOrders = authUid
              ? db.prepare('SELECT * FROM marketplace_orders WHERE user_id = ? ORDER BY created_at DESC').all(authUid)
              : [];
            return sendJson(res, 200, { success: true, products: MARKETPLACE_CATALOG, orders: userOrders });
          }

          if (pathname === '/api/marketplace/deliver' && method === 'GET') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: 'Authentication required.' });
            }
            const reference = parsedUrl.searchParams.get('reference');
            const productId = parsedUrl.searchParams.get('productId');

            let order: any = null;
            if (reference) {
              order = db.prepare(
                'SELECT * FROM marketplace_orders WHERE reference = ? AND user_id = ? AND delivery_unlocked = 1'
              ).get(reference, authRes.user.uid);
            } else if (productId) {
              order = db.prepare(
                'SELECT * FROM marketplace_orders WHERE product_id = ? AND user_id = ? AND delivery_unlocked = 1 ORDER BY verified_at DESC LIMIT 1'
              ).get(productId, authRes.user.uid);
            }
            if (!order) {
              return sendJson(res, 403, { success: false, error: 'Access Denied: Product delivery is locked until payment verification succeeds.' });
            }
            const product = getCatalogProductById(order.product_id);
            return sendJson(res, 200, {
              success: true,
              delivered: true,
              reference: order.reference,
              product: {
                id: order.product_id,
                title: order.product_title,
                category: order.category,
                delivery_type: product?.delivery_type || 'download',
                r2_file_key: product?.r2_file_key || null,
                vendor_name: product?.vendor_name || 'cdsure',
              },
              accessPayload: {
                licenseKey: `CDSURE-${String(order.reference).toUpperCase()}`,
                unlockedAt: order.verified_at,
                instructions: 'Your digital package has been verified and unlocked.',
              },
            });
          }

          if ((pathname === '/api/payments/initialize' || pathname === '/api/paystack/initialize') && method === 'GET') {
            return sendJson(res, 405, {
              success: false,
              endpoint: pathname,
              method: 'GET',
              error: `Method GET not allowed. Send POST ${pathname} with JSON payload and Authorization Bearer token.`,
            });
          }

          if ((pathname === '/api/payments/initialize' || pathname === '/api/paystack/initialize') && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Unable to authenticate your account.' });
            }
            const userId = authRes.user.uid;
            const body = await parseJsonBody(req);
            const userEmail = authRes.user.email || body.email;
            if (!userEmail || !String(userEmail).includes('@')) {
              return sendJson(res, 400, { success: false, error: 'Valid email is required for payment.' });
            }

            const requestedRole: 'earner' | 'employer' =
              body.requested_role === 'employer' || body.role === 'employer' ? 'employer' : 'earner';
            const productId = body.productId ? String(body.productId).trim() : null;
            const hasExplicitAmount =
              body.amount !== undefined || body.amountNaira !== undefined;
            const hasActivationRole = Boolean(body.requested_role || body.role);
            let purpose = String(
              body.purpose ||
                (productId
                  ? 'marketplace_purchase'
                  : hasExplicitAmount && !hasActivationRole
                  ? 'wallet_funding'
                  : 'activation')
            );
            let amount = parseFloat(body.amount);
            const resolvedProduct = productId ? getCatalogProductById(productId) : undefined;
            const fees = getActivationFeeSettings(db);

            if (productId) {
              if (!resolvedProduct) {
                return sendJson(res, 404, { success: false, error: 'Selected marketplace product not found.' });
              }
              amount = resolvedProduct.price_ngn;
              purpose = resolvedProduct.category === 'subscription' ? 'subscription' : 'marketplace_purchase';
            } else if (purpose === 'activation') {
              amount = requestedRole === 'employer' ? fees.employer_fee : fees.earner_fee;
            } else if (purpose === 'subscription') {
              amount = isNaN(amount) || amount < 3500 ? 3500 : amount;
            } else {
              if (!isNaN(Number(body.amountNaira)) && Number(body.amountNaira) >= 100) {
                amount = Number(body.amountNaira);
              } else if (body.unit === 'kobo' && !isNaN(amount)) {
                amount = koboToNaira(amount);
              }
              if (isNaN(amount) || amount < 100 || amount > 10_000_000) {
                return sendJson(res, 400, { success: false, error: 'Invalid deposit amount.' });
              }
            }

            if (purpose === 'activation') {
              const existingUser: any = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
              if (
                existingUser &&
                (existingUser.payment_status === 'paid' || Number(existingUser.is_activated) === 1) &&
                (requestedRole === 'earner' || existingUser.role === 'employer' || Number(existingUser.employer_approved) === 1)
              ) {
                return sendJson(res, 409, { success: false, error: 'Your account is already activated.' });
              }
            }

            const secretKey = getPaystackSecretKey();
            if (!isUsablePaystackSecretKey(secretKey)) {
              return sendJson(res, 503, { success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' });
            }

            const reference = body.reference
              ? String(body.reference).trim()
              : generatePaystackReference(purpose, userId);
            const existingTx = db.prepare('SELECT id FROM transactions WHERE reference = ?').get(reference);
            if (existingTx) {
              return sendJson(res, 409, { success: false, error: 'Transaction already processed.' });
            }

            const breakdown = calculateFeeBreakdown(amount);
            const txTypeStored =
              purpose === 'activation'
                ? requestedRole === 'employer'
                  ? 'employer_activation'
                  : 'worker_activation'
                : purpose === 'wallet_funding' || purpose === 'deposit'
                ? 'deposit'
                : purpose;
            const amountInKobo = nairaToKobo(breakdown.grossAmount);
            const nowIso = new Date().toISOString();
            const txId = makeId('tx');
            const depId = makeId('dep');

            db.prepare(
              `INSERT OR IGNORE INTO users (id, firebase_uid, name, full_name, email, role, requested_role, payment_status, status, account_status, balance, is_activated)
               VALUES (?, ?, ?, ?, ?, 'pending', ?, 'unpaid', 'pending', 'pending', 0, 0)`
            ).run(userId, userId, userEmail.split('@')[0] || 'Member', userEmail.split('@')[0] || 'Member', userEmail, requestedRole);
            db.prepare(
              `INSERT OR IGNORE INTO wallets (id, user_id, balance, currency, updated_at)
               VALUES (?, ?, 0, 'NGN', ?)`
            ).run(`wal_${userId.slice(0, 24)}`, userId, nowIso);

            const uRow: any = db.prepare('SELECT name, email FROM users WHERE id = ?').get(userId);
            const registeredEmail = uRow?.email || userEmail;
            const registeredName = uRow?.name || registeredEmail.split('@')[0] || 'Member';
            const txDescription =
              purpose === 'wallet_funding' || purpose === 'deposit'
                ? `Wallet funding via Paystack (₦${breakdown.grossAmount.toLocaleString()})`
                : purpose === 'activation'
                ? `${requestedRole === 'employer' ? 'Employer' : 'Worker'} Account Activation`
                : resolvedProduct?.title || purpose;

            db.prepare(
              `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, description, status, transaction_type, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NGN', 'paystack', 'paystack', ?, 'pending', ?, ?)`
            ).run(
              txId,
              reference,
              userId,
              registeredEmail,
              resolvedProduct?.id || null,
              breakdown.grossAmount,
              breakdown.grossAmount,
              breakdown.platformFee,
              breakdown.platformFee,
              breakdown.platformFee,
              breakdown.netAmount,
              txDescription,
              txTypeStored,
              nowIso
            );

            if (purpose === 'wallet_funding' || purpose === 'deposit') {
              db.prepare(
                `INSERT OR IGNORE INTO deposits (id, user_id, transaction_id, paystack_reference, email, user_email, user_name, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, payment_status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'paystack', 'pending', 'pending', ?)`
              ).run(
                depId,
                userId,
                txId,
                reference,
                registeredEmail,
                registeredEmail,
                registeredName,
                breakdown.grossAmount,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.netAmount,
                reference,
                nowIso
              );
            }

            if (purpose === 'activation') {
              db.prepare(`UPDATE users SET requested_role = ?, activation_reference = ?, updated_at = ? WHERE id = ?`).run(
                requestedRole,
                reference,
                nowIso,
                userId
              );
            }

            if (resolvedProduct) {
              db.prepare(
                `INSERT INTO marketplace_orders (id, reference, user_id, email, product_id, product_title, category, amount, platform_fee, vendor_amount, vendor_id, status, delivery_unlocked, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`
              ).run(
                makeId('ord'),
                reference,
                userId,
                registeredEmail,
                resolvedProduct.id,
                resolvedProduct.title,
                resolvedProduct.category,
                breakdown.grossAmount,
                breakdown.platformFee,
                breakdown.netAmount,
                resolvedProduct.vendor_id,
                nowIso
              );
            }

            const origin = `http://${req.headers.host || 'localhost:3000'}`;
            const defaultCallback =
              purpose === 'activation'
                ? `${origin}/activate?verify=${encodeURIComponent(reference)}`
                : `${origin}/verify-payment?reference=${encodeURIComponent(reference)}`;
            const callbackUrl = body.callback_url || defaultCallback;

            const paystackRes = await initializePaystackTransaction(secretKey, {
              email: userEmail,
              amountInKobo,
              reference,
              callback_url: callbackUrl,
              metadata: {
                userId,
                email: userEmail,
                purpose,
                role: requestedRole,
                requested_role: requestedRole,
                expectedAmountNaira: breakdown.grossAmount,
                platformFeeNaira: breakdown.platformFee,
                netAmountNaira: breakdown.netAmount,
                productId: resolvedProduct?.id,
                productTitle: resolvedProduct?.title,
                category: resolvedProduct?.category,
                brand: 'cdsure',
                custom_fields: [
                  { display_name: 'Platform', variable_name: 'platform', value: 'cdsure' },
                ],
              },
            });

            if (!paystackRes.status || !paystackRes.data) {
              console.error('[Paystack initialize error]', {
                purpose,
                reference,
                code: paystackRes.code || '',
                message: paystackRes.message || 'Unknown Paystack error',
              });
              if (purpose === 'wallet_funding' || purpose === 'deposit') {
                db.prepare(`UPDATE deposits SET status = 'failed', payment_status = 'failed' WHERE reference = ?`).run(reference);
              }
              db.prepare(`UPDATE transactions SET status = 'failed' WHERE reference = ?`).run(reference);
              return sendJson(res, 400, {
                success: false,
                error: formatPaystackErrorMessage(paystackRes, 'init'),
              });
            }

            const safePubKey = isUsablePaystackPublicKey(process.env.PUBLIC_PAYSTACK_PUBLIC_KEY)
              ? String(process.env.PUBLIC_PAYSTACK_PUBLIC_KEY).trim()
              : undefined;

            return sendJson(res, 200, {
              success: true,
              message: 'Checkout initialized - cdsure.',
              authorization_url: paystackRes.data.authorization_url,
              access_code: paystackRes.data.access_code,
              reference: paystackRes.data.reference,
              ...(safePubKey ? { public_key: safePubKey } : {}),
              amount: breakdown.grossAmount,
              gross_amount: breakdown.grossAmount,
              platform_fee: breakdown.platformFee,
              net_amount: breakdown.netAmount,
              amountInKobo,
              currency: 'NGN',
              purpose,
              requested_role: requestedRole,
              productId: resolvedProduct?.id || null,
            });
          }

          if (
            (pathname === '/api/payments/verify' ||
              pathname === '/api/paystack/verify' ||
              pathname === '/api/verify-payment' ||
              pathname === '/api/wallet/verify') &&
            (method === 'GET' || method === 'POST')
          ) {
            const secretKey = getPaystackSecretKey();
            if (!isUsablePaystackSecretKey(secretKey)) {
              return sendJson(res, 503, { success: false, error: 'Paystack secret key is not configured in Cloudflare runtime.' });
            }
            let authUid: string | null = null;
            if (authHeader) {
              const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
              if (!authRes.success || !authRes.user) {
                return sendJson(res, 401, { success: false, error: authRes.error || 'Unable to authenticate your account.' });
              }
              authUid = authRes.user.uid;
            } else if (method === 'POST') {
              return sendJson(res, 401, { success: false, error: 'Unable to authenticate your account.' });
            }
            let reference = parsedUrl.searchParams.get('reference') || parsedUrl.searchParams.get('trxref');
            if (!reference && method === 'POST') {
              const b = await parseJsonBody(req);
              reference = b.reference || b.trxref;
            }
            if (!reference) {
              return sendJson(res, 400, { success: false, error: 'Transaction reference is required.' });
            }
            reference = String(reference).trim();

            const tx: any = db.prepare('SELECT * FROM transactions WHERE reference = ?').get(reference);
            const dep: any = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
            const wtxExisting: any = db
              .prepare('SELECT * FROM wallet_transactions WHERE reference = ? OR reference = ?')
              .get(reference, `${reference}_act`);
            const ownerCandidate = tx?.user_id || dep?.user_id;
            if (authUid && ownerCandidate && ownerCandidate !== authUid) {
              return sendJson(res, 403, { success: false, error: 'Forbidden: Transaction does not belong to you.' });
            }

            const verifyRes = await verifyPaystackTransaction(secretKey, reference);
            if (!verifyRes.status || !verifyRes.data) {
              console.error('[Paystack verify error]', {
                reference,
                code: verifyRes.code || '',
                message: verifyRes.message || 'Unknown Paystack verification error',
              });
              return sendJson(res, 400, {
                success: false,
                status: 'failed',
                error: formatPaystackErrorMessage(verifyRes, 'verify'),
              });
            }

            const pData = verifyRes.data;
            if (!isTestEnvironment() && pData.domain && String(pData.domain).toLowerCase() !== 'live') {
              return sendJson(res, 400, { success: false, status: 'failed', error: 'Test-mode transactions are rejected in LIVE production.' });
            }
            if (pData.status !== 'success') {
              if (tx && tx.status !== 'success') {
                db.prepare(`UPDATE transactions SET status = ?, gateway_response = ? WHERE reference = ?`).run(
                  pData.status === 'abandoned' ? 'abandoned' : 'failed',
                  pData.gateway_response || pData.status,
                  reference
                );
              }
              if (dep && dep.status === 'pending') {
                const st = pData.status === 'abandoned' ? 'abandoned' : 'failed';
                db.prepare(`UPDATE deposits SET status = ?, payment_status = ? WHERE reference = ?`).run(
                  st,
                  st,
                  reference
                );
              }
              return sendJson(res, 400, {
                success: false,
                status: pData.status,
                reference,
                error: 'Payment verification failed.',
              });
            }

            const metadata = pData.metadata || {};
            let targetUserId = tx?.user_id || dep?.user_id || metadata.userId || authUid;
            if (!targetUserId && (pData.customer?.email || metadata.email)) {
              const emailMatch: any = db
                .prepare('SELECT id FROM users WHERE LOWER(email) = ?')
                .get(String(pData.customer?.email || metadata.email).trim().toLowerCase());
              if (emailMatch?.id) targetUserId = emailMatch.id;
            }
            const paidNaira = roundCurrency(koboToNaira(pData.amount));
            const rawPurpose =
              tx?.transaction_type ||
              (dep ? 'wallet_funding' : null) ||
              metadata.purpose ||
              (reference.startsWith('CDSURE-') && !reference.startsWith('CDSURE-DEP') && !reference.startsWith('CDSURE-MKT')
                ? 'activation'
                : 'wallet_funding');
            const purpose =
              rawPurpose === 'worker_activation' || rawPurpose === 'employer_activation'
                ? 'activation'
                : rawPurpose === 'deposit'
                ? 'wallet_funding'
                : rawPurpose;
            const requestedRole: 'earner' | 'employer' =
              metadata.requested_role === 'employer' || metadata.role === 'employer' || rawPurpose === 'employer_activation'
                ? 'employer'
                : 'earner';

            const fees = getActivationFeeSettings(db);
            let expectedNaira = tx?.amount
              ? Number(tx.amount)
              : dep?.amount
              ? Number(dep.amount)
              : metadata.expectedAmountNaira
              ? Number(metadata.expectedAmountNaira)
              : 0;
            if (purpose === 'activation' && expectedNaira <= 0) {
              expectedNaira = requestedRole === 'employer' ? fees.employer_fee : fees.earner_fee;
            }
            if (expectedNaira > 0 && pData.amount < nairaToKobo(expectedNaira)) {
              return sendJson(res, 400, { success: false, error: 'Payment verification failed.' });
            }

            const depAlreadyCompleted = dep && ['completed', 'approved'].includes(String(dep.status || '').toLowerCase());
            const alreadyVerified = tx?.status === 'success' || Boolean(depAlreadyCompleted) || Boolean(wtxExisting);
            const nowIso = new Date().toISOString();
            const productId = tx?.product_id || metadata.productId || null;
            const breakdown = alreadyVerified
              ? {
                  grossAmount: roundCurrency(Number(dep?.gross_amount || tx?.gross_amount || paidNaira)),
                  platformFee: roundCurrency(Number(dep?.platform_fee ?? tx?.platform_fee ?? calculateFeeBreakdown(paidNaira).platformFee)),
                  netAmount: roundCurrency(Number(dep?.net_amount ?? tx?.net_amount ?? calculateFeeBreakdown(paidNaira).netAmount)),
                }
              : calculateFeeBreakdown(paidNaira);

            if (!alreadyVerified && targetUserId) {
              db.exec('BEGIN IMMEDIATE');
              try {
                const txTypeStored =
                  purpose === 'activation'
                    ? requestedRole === 'employer'
                      ? 'employer_activation'
                      : 'worker_activation'
                    : purpose === 'wallet_funding' || purpose === 'deposit'
                    ? 'deposit'
                    : purpose;

                const txId = tx?.id || makeId('tx');
                if (tx) {
                  db.prepare(
                    `UPDATE transactions
                     SET status = 'success',
                         gross_amount = ?,
                         fee_amount = ?,
                         platform_fee = ?,
                         fee = ?,
                         net_amount = ?,
                         transaction_type = ?,
                         payment_method = 'paystack',
                         verified_at = ?,
                         completed_at = ?,
                         gateway_response = ?
                     WHERE reference = ?`
                  ).run(
                    breakdown.grossAmount,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.netAmount,
                    txTypeStored,
                    nowIso,
                    nowIso,
                    pData.gateway_response || 'Successful',
                    reference
                  );
                } else {
                  db.prepare(
                    `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, fee, net_amount, currency, payment_gateway, payment_method, status, transaction_type, created_at, verified_at, completed_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NGN', 'paystack', 'paystack', 'success', ?, ?, ?, ?)`
                  ).run(
                    txId,
                    reference,
                    targetUserId,
                    pData.customer?.email || '',
                    productId,
                    breakdown.grossAmount,
                    breakdown.grossAmount,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.netAmount,
                    txTypeStored,
                    nowIso,
                    nowIso,
                    nowIso
                  );
                }

                if (purpose === 'activation') {
                  const uRow: any = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
                  const targetRole =
                    requestedRole === 'employer' || uRow?.requested_role === 'employer' ? 'employer' : 'earner';
                  const actTxType = targetRole === 'employer' ? 'employer_activation' : 'worker_activation';

                  db.prepare(
                    `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?, ?)`
                  ).run(
                    makeId('wtx'),
                    targetUserId,
                    `${reference}_act`,
                    breakdown.grossAmount,
                    breakdown.grossAmount,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.netAmount,
                    actTxType,
                    actTxType,
                    `Account Activation (${targetRole.toUpperCase()}) via cdsure — 30% platform fee ₦${breakdown.platformFee.toLocaleString()}`,
                    nowIso,
                    nowIso
                  );

                  db.prepare(
                    `UPDATE users
                     SET payment_status = 'paid',
                         activation_reference = ?,
                         activation_amount = ?,
                         activation_paid_at = ?,
                         role = ?,
                         requested_role = ?,
                         status = 'active',
                         account_status = 'active',
                         is_activated = 1,
                         employer_approved = ?,
                         employer_status = ?,
                         total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                         updated_at = ?
                     WHERE id = ?`
                  ).run(
                    reference,
                    breakdown.grossAmount,
                    nowIso,
                    targetRole,
                    targetRole,
                    targetRole === 'employer' ? 1 : 0,
                    targetRole === 'employer' ? 'approved' : 'none',
                    breakdown.platformFee,
                    nowIso,
                    targetUserId
                  );

                  db.prepare(
                    `INSERT INTO worker_activations (id, user_id, amount, transaction_reference, status, activated_at, created_at)
                     VALUES (?, ?, ?, ?, 'active', ?, ?)
                     ON CONFLICT(transaction_reference) DO UPDATE SET
                       amount = excluded.amount,
                       status = excluded.status,
                       activated_at = COALESCE(excluded.activated_at, worker_activations.activated_at)`
                  ).run(makeId('wact'), targetUserId, breakdown.grossAmount, reference, nowIso, nowIso);

                  db.prepare(
                    `INSERT INTO notifications (id, user_id, title, message, notification_type, is_read, created_at)
                     VALUES (?, ?, ?, ?, 'activation', 0, ?)`
                  ).run(
                    makeId('ntf'),
                    targetUserId,
                    'Account Activated',
                    `Your ${targetRole === 'employer' ? 'Employer' : 'Worker'} account is now active. Ref: ${reference}`,
                    nowIso
                  );
                } else if (purpose === 'wallet_funding' || purpose === 'deposit') {
                  db.prepare(
                    `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'deposit', ?, 'completed', ?, ?)`
                  ).run(
                    makeId('wtx'),
                    targetUserId,
                    reference,
                    breakdown.grossAmount,
                    breakdown.grossAmount,
                    breakdown.platformFee,
                    breakdown.platformFee,
                    breakdown.netAmount,
                    `Wallet funding via cdsure (Net ₦${breakdown.netAmount.toLocaleString()} after 30% fee)`,
                    nowIso,
                    nowIso
                  );

                  db.prepare(
                    `UPDATE users
                     SET balance = ROUND(COALESCE(balance, 0) + ?, 2),
                         total_deposited = ROUND(COALESCE(total_deposited, 0) + ?, 2),
                         total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                         updated_at = ?
                     WHERE id = ?`
                  ).run(breakdown.netAmount, breakdown.netAmount, breakdown.platformFee, nowIso, targetUserId);

                  const updatedBalRow: any = db.prepare('SELECT balance FROM users WHERE id = ?').get(targetUserId);
                  db.prepare(
                    `INSERT INTO wallets (id, user_id, balance, currency, updated_at)
                     VALUES (?, ?, ?, 'NGN', ?)
                     ON CONFLICT(user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at`
                  ).run(`wal_${targetUserId.slice(0, 24)}`, targetUserId, Number(updatedBalRow?.balance || 0), nowIso);

                  if (dep) {
                    db.prepare(
                      `UPDATE deposits
                       SET status = 'completed',
                           payment_status = 'verified',
                           paystack_reference = ?,
                           transaction_id = COALESCE(transaction_id, ?),
                           amount = ?,
                           gross_amount = ?,
                           platform_fee = ?,
                           net_amount = ?,
                           transaction_type = 'deposit',
                           email = COALESCE(NULLIF(email, ''), ?),
                           currency = 'NGN',
                           verified_at = ?,
                           completed_at = ?,
                           reviewed_at = ?
                       WHERE reference = ?`
                    ).run(
                      reference,
                      txId,
                      breakdown.grossAmount,
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      pData.customer?.email || '',
                      nowIso,
                      nowIso,
                      nowIso,
                      reference
                    );
                  } else {
                    db.prepare(
                      `INSERT OR IGNORE INTO deposits (id, user_id, transaction_id, paystack_reference, email, user_email, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, payment_status, created_at, verified_at, completed_at, reviewed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'paystack', 'completed', 'verified', ?, ?, ?, ?)`
                    ).run(
                      makeId('dep'),
                      targetUserId,
                      txId,
                      reference,
                      pData.customer?.email || '',
                      pData.customer?.email || '',
                      breakdown.grossAmount,
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      reference,
                      nowIso,
                      nowIso,
                      nowIso,
                      nowIso
                    );
                  }

                  db.prepare(
                    `INSERT INTO notifications (id, user_id, title, message, notification_type, is_read, created_at)
                     VALUES (?, ?, ?, ?, 'wallet', 0, ?)`
                  ).run(
                    makeId('ntf'),
                    targetUserId,
                    'Wallet Funded Successfully',
                    `₦${breakdown.netAmount.toLocaleString()} net credit (after 30% platform fee of ₦${breakdown.platformFee.toLocaleString()} on ₦${breakdown.grossAmount.toLocaleString()}) added to your wallet. Ref: ${reference}`,
                    nowIso
                  );
                } else if (productId) {
                  db.prepare(
                    `UPDATE marketplace_orders
                     SET status = 'delivered',
                         platform_fee = ?,
                         vendor_amount = ?,
                         delivery_unlocked = 1,
                         verified_at = ?,
                         download_url = ?
                     WHERE reference = ?`
                  ).run(
                    breakdown.platformFee,
                    breakdown.netAmount,
                    nowIso,
                    `/api/marketplace/deliver?reference=${encodeURIComponent(reference)}`,
                    reference
                  );
                }

                db.exec('COMMIT');
              } catch (e) {
                db.exec('ROLLBACK');
                const msg = String((e as any)?.message || '');
                if (!msg.toLowerCase().includes('unique')) {
                  throw e;
                }
              }
            }

            const u: any = targetUserId ? db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) : null;
            const amountCredited = purpose === 'wallet_funding' || purpose === 'deposit' ? breakdown.netAmount : 0;
            return sendJson(res, 200, {
              success: true,
              alreadyVerified,
              message: alreadyVerified ? 'Transaction already processed.' : 'Payment Received - cdsure',
              reference,
              amount: breakdown.grossAmount,
              gross_amount: breakdown.grossAmount,
              platform_fee: breakdown.platformFee,
              net_amount: breakdown.netAmount,
              amount_credited: amountCredited,
              currency: pData.currency,
              status: 'success',
              payment_status: 'paid',
              purpose,
              transaction_type:
                purpose === 'activation'
                  ? requestedRole === 'employer'
                    ? 'employer_activation'
                    : 'worker_activation'
                  : purpose === 'wallet_funding'
                  ? 'deposit'
                  : purpose,
              role: u?.role || requestedRole,
              user: u,
              sender_name: u?.name || dep?.user_name || (pData.customer?.email || '').split('@')[0] || 'cdsure Member',
              sender_email: u?.email || pData.customer?.email || '',
              productId,
              delivered: Boolean(productId),
              delivery_url: productId ? `/api/marketplace/deliver?reference=${encodeURIComponent(reference)}` : null,
              userId: targetUserId,
              is_activated: u?.is_activated || 0,
              balance: Number(u?.balance || 0),
              verified_at: nowIso,
            });
          }

          if (
            (pathname === '/api/payments/webhook' ||
              pathname === '/api/paystack/webhook' ||
              pathname === '/api/webhook/paystack') &&
            method === 'POST'
          ) {
            const secretKey = getPaystackSecretKey();
            if (!isUsablePaystackSecretKey(secretKey)) {
              res.statusCode = 500;
              res.end('Paystack secret key not configured');
              return;
            }
            const signature = (req.headers['x-paystack-signature'] || null) as string | null;
            const rawBody = await parseRawBody(req);
            const isValid = await verifyPaystackWebhookSignature(rawBody, signature, secretKey);
            if (!isValid) {
              res.statusCode = 401;
              res.end('Invalid webhook signature');
              return;
            }
            const body = JSON.parse(rawBody);
            const data = body?.data;
            const reference = data?.reference ? String(data.reference).trim() : '';
            const eventType = body?.event;
            const currency = String(data?.currency || 'NGN').toUpperCase();
            const nowIso = data?.paid_at || new Date().toISOString();

            if (reference && eventType === 'charge.success' && currency === 'NGN') {
              const seen = db.prepare('SELECT id FROM payment_events WHERE reference = ? AND event_type = ?').get(reference, eventType);
              if (seen) {
                return sendJson(res, 200, { status: true, message: 'Already processed' });
              }

              const metadata = data.metadata || {};
              let verifiedAmountKobo = Number(data.amount || 0);
              let verifiedGatewayResponse = data.gateway_response || 'Approved via Webhook';
              let verifiedCustomerEmail = String(data?.customer?.email || metadata.email || '').trim().toLowerCase();

              if (isUsablePaystackSecretKey(secretKey)) {
                const apiVerify = await verifyPaystackTransaction(secretKey, reference).catch(() => null);
                if (apiVerify?.status && apiVerify.data) {
                  const v = apiVerify.data;
                  if (v.status !== 'success' || v.reference !== reference || String(v.currency).toUpperCase() !== 'NGN') {
                    return sendJson(res, 400, { status: false, message: 'Transaction did not verify as successful NGN charge.' });
                  }
                  if (!isTestEnvironment() && v.domain && String(v.domain).toLowerCase() !== 'live') {
                    return sendJson(res, 400, { status: false, message: 'Test-mode webhook events are ignored.' });
                  }
                  verifiedAmountKobo = Number(v.amount || verifiedAmountKobo);
                  verifiedGatewayResponse = v.gateway_response || verifiedGatewayResponse;
                  verifiedCustomerEmail = String(v.customer?.email || verifiedCustomerEmail).trim().toLowerCase();
                }
              }

              const tx: any = db.prepare('SELECT * FROM transactions WHERE reference = ?').get(reference);
              const dep: any = db.prepare('SELECT * FROM deposits WHERE reference = ?').get(reference);
              const wtxExisting: any = db
                .prepare('SELECT * FROM wallet_transactions WHERE reference = ? OR reference = ?')
                .get(reference, `${reference}_act`);
              const storedExpectedAmount = Number(dep?.amount || tx?.amount || 0);
              if (storedExpectedAmount > 0 && verifiedAmountKobo < nairaToKobo(storedExpectedAmount)) {
                return sendJson(res, 400, { status: false, message: 'Webhook amount is less than stored deposit amount.' });
              }

              let targetUserId = tx?.user_id || dep?.user_id || metadata.userId || '';
              if (!targetUserId && verifiedCustomerEmail) {
                const emailUser: any = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(verifiedCustomerEmail);
                targetUserId = emailUser?.id || '';
              }

              const paidNaira = roundCurrency(koboToNaira(verifiedAmountKobo));
              const breakdown = calculateFeeBreakdown(paidNaira);

              const evtInsert = db.prepare(
                'INSERT OR IGNORE INTO payment_events (id, event_type, reference, user_id, amount, payload, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
              ).run(makeId('evt'), eventType, reference, targetUserId || null, paidNaira, rawBody, nowIso);

              if (Number(evtInsert?.changes || 0) === 0) {
                return sendJson(res, 200, { status: true, message: 'Already processed' });
              }

              const depCompleted = dep && ['completed', 'approved'].includes(String(dep.status || '').toLowerCase());
              const alreadyCredited = tx?.status === 'success' || Boolean(depCompleted) || Boolean(wtxExisting);

              if (!alreadyCredited && targetUserId) {
                const rawPurpose =
                  tx?.transaction_type ||
                  (dep ? 'wallet_funding' : null) ||
                  metadata.purpose ||
                  (reference.startsWith('CDSURE-') && !reference.startsWith('CDSURE-DEP') && !reference.startsWith('CDSURE-MKT')
                    ? 'activation'
                    : 'wallet_funding');
                const purpose =
                  rawPurpose === 'worker_activation' || rawPurpose === 'employer_activation'
                    ? 'activation'
                    : rawPurpose === 'deposit'
                    ? 'wallet_funding'
                    : rawPurpose;
                const requestedRole: 'earner' | 'employer' =
                  metadata.requested_role === 'employer' || metadata.role === 'employer' || rawPurpose === 'employer_activation'
                    ? 'employer'
                    : 'earner';
                const txTypeStored =
                  purpose === 'activation'
                    ? requestedRole === 'employer'
                      ? 'employer_activation'
                      : 'worker_activation'
                    : purpose === 'wallet_funding' || purpose === 'deposit'
                    ? 'deposit'
                    : purpose;

                db.exec('BEGIN IMMEDIATE');
                try {
                  if (tx) {
                    db.prepare(
                      `UPDATE transactions
                       SET status = 'success',
                           gross_amount = ?,
                           fee_amount = ?,
                           platform_fee = ?,
                           net_amount = ?,
                           transaction_type = ?,
                           verified_at = ?,
                           completed_at = ?,
                           gateway_response = ?
                       WHERE reference = ?`
                    ).run(
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      txTypeStored,
                      nowIso,
                      nowIso,
                      verifiedGatewayResponse,
                      reference
                    );
                  } else {
                    db.prepare(
                      `INSERT INTO transactions (id, reference, user_id, email, product_id, amount, gross_amount, fee_amount, platform_fee, net_amount, currency, payment_gateway, status, transaction_type, created_at, verified_at, completed_at)
                       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'NGN', 'cdsure', 'success', ?, ?, ?, ?)`
                    ).run(
                      makeId('tx'),
                      reference,
                      targetUserId,
                      verifiedCustomerEmail,
                      breakdown.grossAmount,
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      txTypeStored,
                      nowIso,
                      nowIso,
                      nowIso
                    );
                  }

                  if (purpose === 'activation') {
                    const uRow: any = db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId);
                    const targetRole = requestedRole === 'employer' || uRow?.requested_role === 'employer' ? 'employer' : 'earner';
                    const actTxType = targetRole === 'employer' ? 'employer_activation' : 'worker_activation';

                    db.prepare(
                      `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?, ?)`
                    ).run(
                      makeId('wtx'),
                      targetUserId,
                      `${reference}_act`,
                      breakdown.grossAmount,
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      actTxType,
                      actTxType,
                      `Account Activation (${targetRole.toUpperCase()}) via cdsure — 30% platform fee ₦${breakdown.platformFee.toLocaleString()}`,
                      nowIso,
                      nowIso
                    );

                    db.prepare(
                      `UPDATE users
                       SET payment_status = 'paid', activation_reference = ?, activation_amount = ?, activation_paid_at = ?,
                           role = ?, requested_role = ?, status = 'active', is_activated = 1,
                           employer_approved = ?, employer_status = ?, total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2), updated_at = ?
                       WHERE id = ?`
                    ).run(
                      reference,
                      breakdown.grossAmount,
                      nowIso,
                      targetRole,
                      targetRole,
                      targetRole === 'employer' ? 1 : 0,
                      targetRole === 'employer' ? 'approved' : 'none',
                      breakdown.platformFee,
                      nowIso,
                      targetUserId
                    );
                  } else if (purpose === 'wallet_funding' || purpose === 'deposit') {
                    db.prepare(
                      `INSERT INTO wallet_transactions (id, user_id, reference, amount, gross_amount, fee_amount, platform_fee, net_amount, type, transaction_type, description, status, created_at, completed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'deposit', ?, 'completed', ?, ?)`
                    ).run(
                      makeId('wtx'),
                      targetUserId,
                      reference,
                      breakdown.grossAmount,
                      breakdown.grossAmount,
                      breakdown.platformFee,
                      breakdown.platformFee,
                      breakdown.netAmount,
                      `Wallet funding via cdsure (Net ₦${breakdown.netAmount.toLocaleString()} after 30% fee)`,
                      nowIso,
                      nowIso
                    );

                    db.prepare(
                      `UPDATE users
                       SET balance = ROUND(COALESCE(balance, 0) + ?, 2),
                           total_deposited = ROUND(COALESCE(total_deposited, 0) + ?, 2),
                           total_fees_paid = ROUND(COALESCE(total_fees_paid, 0) + ?, 2),
                           updated_at = ?
                       WHERE id = ?`
                    ).run(breakdown.netAmount, breakdown.netAmount, breakdown.platformFee, nowIso, targetUserId);

                    if (dep) {
                      db.prepare(
                        `UPDATE deposits
                         SET status = 'completed',
                             amount = ?,
                             gross_amount = ?,
                             platform_fee = ?,
                             net_amount = ?,
                             transaction_type = 'deposit',
                             email = COALESCE(NULLIF(email, ''), ?),
                             currency = 'NGN',
                             completed_at = ?,
                             reviewed_at = ?
                         WHERE reference = ?`
                      ).run(
                        breakdown.grossAmount,
                        breakdown.grossAmount,
                        breakdown.platformFee,
                        breakdown.netAmount,
                        verifiedCustomerEmail,
                        nowIso,
                        nowIso,
                        reference
                      );
                    } else {
                      db.prepare(
                        `INSERT OR IGNORE INTO deposits (id, user_id, email, user_email, amount, gross_amount, platform_fee, net_amount, transaction_type, currency, reference, payment_method, status, created_at, completed_at, reviewed_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deposit', 'NGN', ?, 'cdsure_checkout', 'completed', ?, ?, ?)`
                      ).run(
                        makeId('dep'),
                        targetUserId,
                        verifiedCustomerEmail,
                        verifiedCustomerEmail,
                        breakdown.grossAmount,
                        breakdown.grossAmount,
                        breakdown.platformFee,
                        breakdown.netAmount,
                        reference,
                        nowIso,
                        nowIso,
                        nowIso
                      );
                    }
                  }
                  db.exec('COMMIT');
                } catch (e) {
                  db.exec('ROLLBACK');
                  const msg = String((e as any)?.message || '');
                  if (!msg.toLowerCase().includes('unique')) {
                    throw e;
                  }
                }
              }
            }
            return sendJson(res, 200, { status: true, message: 'Webhook processed' });
          }

          if ((pathname === '/api/payments/status' || pathname === '/api/paystack/status') && method === 'GET') {
            let targetUserId = parsedUrl.searchParams.get('userId') || parsedUrl.searchParams.get('user_id');
            if (!targetUserId && authHeader) {
              const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
              if (authRes.success && authRes.user) {
                targetUserId = authRes.user.uid;
              }
            }
            const u: any = targetUserId ? db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) : null;
            const isPaid = u?.payment_status === 'paid' || u?.is_activated === 1;
            return sendJson(res, 200, {
              success: true,
              userId: targetUserId || null,
              is_activated: isPaid ? 1 : 0,
              requested_role: u?.requested_role || '',
              status: isPaid ? 'active' : 'pending',
              balance: Number(u?.balance || 0),
              role: isPaid ? (u?.role || 'earner') : 'pending',
              payment_status: isPaid ? 'paid' : 'unpaid',
              activation_reference: u?.activation_reference || null,
              activation_amount: Number(u?.activation_amount || 0),
              activation_paid_at: u?.activation_paid_at || null,
            });
          }

          // =====================================================================
          // 7. CLOUDINARY SIGNED UPLOAD, RECORD, DELETE & ADMIN REVIEW ROUTES
          // =====================================================================
          if (pathname === '/api/cloudinary/sign' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required before uploading.' });
            }
            const body = await parseJsonBody(req);
            const validation = validateCloudinaryImageInput({
              fileName: body.fileName || body.file_name,
              fileType: body.fileType || body.file_type || body.mimeType,
              fileSize: body.fileSize ?? body.file_size,
            });
            if (!validation.valid) {
              return sendJson(res, 400, { success: false, error: validation.error });
            }
            const { category, folder } = resolveCloudinaryFolder(body.category || body.folder);
            const config = getCloudinaryConfig();
            if (!config.apiKey || !config.apiSecret) {
              return sendJson(res, 503, {
                success: false,
                error: 'Cloudinary signed upload credentials (CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET) are not configured on the backend.',
              });
            }
            const timestamp = Math.floor(Date.now() / 1000);
            const signature = await signCloudinaryParams({ folder, timestamp }, config.apiSecret);
            return sendJson(res, 200, {
              success: true,
              signed: true,
              cloud_name: config.cloudName,
              api_key: config.apiKey,
              timestamp,
              signature,
              folder,
              category,
              upload_url: `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/image/upload`,
            });
          }

          if (pathname === '/api/cloudinary/record' && method === 'POST') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const publicId = String(body.public_id || body.publicId || '').trim();
            const secureUrl = String(body.secure_url || body.secureUrl || '').trim();
            if (!publicId) {
              return sendJson(res, 400, { success: false, error: 'Cloudinary public_id is required.' });
            }
            if (!secureUrl || secureUrl.startsWith('data:') || !secureUrl.startsWith('https://res.cloudinary.com/')) {
              return sendJson(res, 400, { success: false, error: 'Only HTTPS Cloudinary image URLs are allowed (Base64 is rejected).' });
            }
            const { category, folder } = resolveCloudinaryFolder(body.category || body.folder);
            const defaultStatus =
              category === 'profile-images' || category === 'campaign-images' || category === 'product-images'
                ? 'approved'
                : 'pending';
            const nowIso = new Date().toISOString();
            const id = makeId('img');
            const uRow: any = db.prepare('SELECT name, email FROM users WHERE id = ?').get(authRes.user.uid);

            db.prepare(
              `INSERT INTO cloudinary_images
               (id, user_id, user_email, user_name, category, folder, public_id, secure_url, format, bytes, width, height, status, related_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(public_id) DO UPDATE SET
                 secure_url = excluded.secure_url,
                 category = excluded.category,
                 folder = excluded.folder,
                 related_id = COALESCE(excluded.related_id, cloudinary_images.related_id)`
            ).run(
              id,
              authRes.user.uid,
              authRes.user.email || uRow?.email || '',
              uRow?.name || authRes.user.name || 'Member',
              category,
              folder,
              publicId,
              secureUrl,
              String(body.format || '').toLowerCase(),
              Number(body.bytes || 0),
              Number(body.width || 0),
              Number(body.height || 0),
              defaultStatus,
              body.related_id ? String(body.related_id) : null,
              nowIso
            );

            if (category === 'profile-images') {
              db.prepare('UPDATE users SET avatar_url = ?, updated_at = ? WHERE id = ?').run(secureUrl, nowIso, authRes.user.uid);
            } else if (category === 'verification') {
              db.prepare('UPDATE users SET activation_proof_url = ?, updated_at = ? WHERE id = ?').run(secureUrl, nowIso, authRes.user.uid);
            }

            return sendJson(res, 200, {
              success: true,
              image: {
                id,
                user_id: authRes.user.uid,
                user_email: authRes.user.email,
                category,
                folder,
                public_id: publicId,
                secure_url: secureUrl,
                status: defaultStatus,
                created_at: nowIso,
              },
            });
          }

          if (pathname === '/api/cloudinary/delete' && (method === 'POST' || method === 'DELETE')) {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const body = await parseJsonBody(req);
            const publicId = String(body.public_id || body.publicId || '').trim();
            if (!publicId) {
              return sendJson(res, 400, { success: false, error: 'public_id is required to delete an image.' });
            }
            const admin = isAdminEmail(authRes.user.email);
            const existing: any = db.prepare('SELECT * FROM cloudinary_images WHERE public_id = ?').get(publicId);
            if (existing && existing.user_id !== authRes.user.uid && !admin) {
              return sendJson(res, 403, { success: false, error: 'Forbidden: You cannot delete another user’s image.' });
            }
            if (!existing && !admin && !publicId.startsWith('cdsure/')) {
              return sendJson(res, 403, { success: false, error: 'Forbidden: Unauthorized image deletion attempt.' });
            }
            const config = getCloudinaryConfig();
            if (!config.apiKey || !config.apiSecret) {
              return sendJson(res, 503, { success: false, error: 'Cloudinary API credentials are not configured on the backend.' });
            }
            const destroyRes = await destroyCloudinaryAssetOnCloud(config, publicId);
            if (!destroyRes.success) {
              return sendJson(res, 400, { success: false, error: destroyRes.error || 'Failed to delete from Cloudinary.' });
            }
            if (existing) {
              db.prepare('DELETE FROM cloudinary_images WHERE public_id = ?').run(publicId);
            }
            return sendJson(res, 200, { success: true, deleted: true, public_id: publicId, result: destroyRes.result });
          }

          if (pathname === '/api/cloudinary/images' && method === 'GET') {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            const admin = isAdminEmail(authRes.user.email);
            const categoryFilter = parsedUrl.searchParams.get('category');
            const statusFilter = parsedUrl.searchParams.get('status');
            const clauses: string[] = [];
            const params: any[] = [];
            if (!admin) {
              if (categoryFilter === 'product-images') {
                clauses.push("(status = 'approved' OR user_id = ?)");
                params.push(authRes.user.uid);
              } else {
                clauses.push('user_id = ?');
                params.push(authRes.user.uid);
              }
            }
            if (categoryFilter && categoryFilter !== 'all') {
              clauses.push('category = ?');
              params.push(categoryFilter);
            }
            if (statusFilter && statusFilter !== 'all') {
              clauses.push('status = ?');
              params.push(statusFilter);
            }
            const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
            const images = db.prepare(`SELECT * FROM cloudinary_images ${whereSql} ORDER BY created_at DESC LIMIT 200`).all(...params);
            const taskSubmissions = admin
              ? db
                  .prepare(
                    `SELECT id, task_id, task_title, employer_id, earner_id, earner_name, earner_email, proof_url, proof_link, proof_text, reward, status, created_at
                     FROM task_submissions
                     WHERE proof_url IS NOT NULL AND proof_url != ''
                     ORDER BY created_at DESC
                     LIMIT 100`
                  )
                  .all()
              : [];
            return sendJson(res, 200, { success: true, images, task_submissions: taskSubmissions });
          }

          if (pathname === '/api/cloudinary/review' && method === 'POST') {
            const adminCheck = await requireAdmin(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!adminCheck.success || !adminCheck.user) {
              return sendJson(res, adminCheck.status, { success: false, error: adminCheck.error });
            }
            const body = await parseJsonBody(req);
            const id = String(body.id || '').trim();
            const publicId = String(body.public_id || body.publicId || '').trim();
            const status = body.status === 'approved' ? 'approved' : body.status === 'rejected' ? 'rejected' : '';
            const reviewNote = String(body.review_note || body.note || '').trim();
            if ((!id && !publicId) || !status) {
              return sendJson(res, 400, { success: false, error: 'Image identifier and valid status are required.' });
            }
            const nowIso = new Date().toISOString();
            if (id) {
              db.prepare('UPDATE cloudinary_images SET status = ?, review_note = ?, reviewed_at = ? WHERE id = ?').run(status, reviewNote, nowIso, id);
            } else {
              db.prepare('UPDATE cloudinary_images SET status = ?, review_note = ?, reviewed_at = ? WHERE public_id = ?').run(status, reviewNote, nowIso, publicId);
            }
            return sendJson(res, 200, { success: true, status, review_note: reviewNote, reviewed_at: nowIso });
          }

          if (pathname === '/api/notifications' && (method === 'GET' || method === 'POST')) {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Authentication required.' });
            }
            if (method === 'GET') {
              const notifications = db
                .prepare(
                  `SELECT id, user_id, title, message, notification_type, is_read, created_at
                   FROM notifications
                   WHERE user_id = ?
                   ORDER BY created_at DESC
                   LIMIT 50`
                )
                .all(authRes.user.uid) as any[];
              const unreadCount = notifications.filter((n) => Number(n.is_read) === 0).length;
              return sendJson(res, 200, { success: true, notifications, unreadCount });
            }
            const body = await parseJsonBody(req);
            const notificationId = String(body.id || body.notificationId || '').trim();
            if (notificationId) {
              db.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`).run(
                notificationId,
                authRes.user.uid
              );
            } else {
              db.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ?`).run(authRes.user.uid);
            }
            return sendJson(res, 200, { success: true });
          }

          if (pathname === '/api/wallet/bank-accounts' && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
            const authRes = await verifyFirebaseToken(authHeader, 'cdsure-c360f', { allowDevSynthetic: true });
            if (!authRes.success || !authRes.user) {
              return sendJson(res, 401, { success: false, error: authRes.error || 'Unable to authenticate your account.' });
            }
            const userId = authRes.user.uid;
            if (method === 'GET') {
              const bankAccounts = db
                .prepare(
                  `SELECT id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at
                   FROM bank_accounts
                   WHERE user_id = ?
                   ORDER BY is_default DESC, updated_at DESC`
                )
                .all(userId);
              return sendJson(res, 200, { success: true, bank_accounts: bankAccounts });
            }
            if (method === 'DELETE') {
              const body = await parseJsonBody(req).catch(() => ({}));
              const id = String(parsedUrl.searchParams.get('id') || body.id || '').trim();
              if (!id) {
                return sendJson(res, 400, { success: false, error: 'Bank account id is required.' });
              }
              db.prepare('DELETE FROM bank_accounts WHERE id = ? AND user_id = ?').run(id, userId);
              return sendJson(res, 200, { success: true });
            }
            const body = await parseJsonBody(req);
            const bankName = String(body.bank_name || body.bankName || '').trim();
            const accountNumber = String(body.account_number || body.accountNumber || '').trim();
            const accountName = String(body.account_name || body.accountName || '').trim();
            const isDefault = body.is_default === true || body.is_default === 1;
            if (!bankName || !accountNumber || !accountName) {
              return sendJson(res, 400, { success: false, error: 'Bank name, account number, and account name are required.' });
            }
            const nowIso = new Date().toISOString();
            if (isDefault) {
              db.prepare('UPDATE bank_accounts SET is_default = 0 WHERE user_id = ?').run(userId);
            }
            db.prepare(
              `INSERT INTO bank_accounts (id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(user_id, account_number) DO UPDATE SET
                 bank_name = excluded.bank_name,
                 account_name = excluded.account_name,
                 is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE bank_accounts.is_default END,
                 updated_at = excluded.updated_at`
            ).run(makeId('bnk'), userId, bankName, accountNumber, accountName, isDefault ? 1 : 0, nowIso, nowIso);
            const bankAccounts = db
              .prepare(
                `SELECT id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at
                 FROM bank_accounts
                 WHERE user_id = ?
                 ORDER BY is_default DESC, updated_at DESC`
              )
              .all(userId);
            return sendJson(res, 200, { success: true, bank_accounts: bankAccounts });
          }

          return sendJson(res, 404, { success: false, error: `API endpoint not found: ${pathname}` });
        } catch (err: any) {
          console.error('Dev API middleware error:', err);
          return sendJson(res, 500, { success: false, error: err.message || 'Internal server error' });
        }
      });
    },
    transform(code: string, id: string) {
      if (id.replace(/\\/g, '/').endsWith('/vite/dist/client/client.mjs') && code.includes('ws.send(JSON.stringify(data));')) {
        return {
          code: code.replace(
            'ws.send(JSON.stringify(data));',
            'if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));'
          ),
          map: null,
        };
      }
      return null;
    },
  };
}
