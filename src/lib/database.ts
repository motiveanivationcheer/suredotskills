// Unified Database & Cloudflare Environment Resolver for cdsure
// Supports Cloudflare Pages D1 bindings + Node SQLite dev adapter seamlessly.
import {
  WORKER_ACTIVATION_FEE_NGN,
  EMPLOYER_ACTIVATION_FEE_NGN,
} from '../server/fees';

export interface ServerRuntimeEnv {
  DB?: any;
  PROOF_STORAGE?: any;
  PROOFS?: any;
  ADMIN_EMAILS: string;
  CLOUDINARY_CLOUD_NAME: string;
  CLOUDINARY_API_KEY: string;
  CLOUDINARY_API_SECRET: string;
  FIREBASE_PROJECT_ID: string;
  PAYSTACK_SECRET_KEY: string;
  PUBLIC_PAYSTACK_PUBLIC_KEY: string;
  [key: string]: any;
}

export function resolveServerEnv(localsOrEnv?: any): ServerRuntimeEnv {
  const runtimeEnv = (localsOrEnv as any)?.runtime?.env || localsOrEnv || {};
  const procEnv = typeof process !== 'undefined' ? process.env : {};

  return {
    ...runtimeEnv,
    ADMIN_EMAILS: String(
      runtimeEnv.ADMIN_EMAILS ||
        procEnv.ADMIN_EMAILS ||
        import.meta.env?.ADMIN_EMAILS ||
        'bunnysusanfabio@gmail.com'
    ).trim(),
    CLOUDINARY_CLOUD_NAME: String(
      runtimeEnv.CLOUDINARY_CLOUD_NAME ||
        procEnv.CLOUDINARY_CLOUD_NAME ||
        import.meta.env?.CLOUDINARY_CLOUD_NAME ||
        'yojvb8cn'
    ).trim(),
    CLOUDINARY_API_KEY: String(
      runtimeEnv.CLOUDINARY_API_KEY ||
        procEnv.CLOUDINARY_API_KEY ||
        ''
    ).trim(),
    CLOUDINARY_API_SECRET: String(
      runtimeEnv.CLOUDINARY_API_SECRET ||
        procEnv.CLOUDINARY_API_SECRET ||
        ''
    ).trim(),
    FIREBASE_PROJECT_ID: String(
      runtimeEnv.FIREBASE_PROJECT_ID ||
        procEnv.FIREBASE_PROJECT_ID ||
        import.meta.env?.FIREBASE_PROJECT_ID ||
        'cdsure-c360f'
    ).trim(),
    PAYSTACK_SECRET_KEY: String(
      runtimeEnv.PAYSTACK_SECRET_KEY ||
        procEnv.PAYSTACK_SECRET_KEY ||
        ''
    ).trim(),
    PUBLIC_PAYSTACK_PUBLIC_KEY: String(
      runtimeEnv.PUBLIC_PAYSTACK_PUBLIC_KEY ||
        procEnv.PUBLIC_PAYSTACK_PUBLIC_KEY ||
        import.meta.env?.PUBLIC_PAYSTACK_PUBLIC_KEY ||
        ''
    ).trim(),
  };
}

let schemaMigrated = false;

export async function ensureDatabaseSchema(db: any): Promise<void> {
  if (!db || schemaMigrated) return;
  schemaMigrated = true;
  const statements = [
    // Ensure new core tables exist
    `CREATE TABLE IF NOT EXISTS wallets (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      balance REAL DEFAULT 0,
      currency TEXT DEFAULT 'NGN',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS referrals (
      id TEXT PRIMARY KEY,
      referrer_id TEXT NOT NULL,
      referred_user_id TEXT UNIQUE NOT NULL,
      referral_code TEXT NOT NULL,
      reward REAL DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (referrer_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      notification_type TEXT DEFAULT 'info',
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS worker_activations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      transaction_reference TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'pending',
      activated_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS admin_logs (
      id TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      action TEXT NOT NULL,
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS bank_accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      bank_name TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      is_default INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, account_number),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS activation_payments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT,
      role TEXT DEFAULT 'earner',
      amount REAL NOT NULL,
      method TEXT DEFAULT 'paystack',
      reference TEXT UNIQUE,
      proof_image TEXT,
      sender_name TEXT,
      sender_number TEXT,
      status TEXT DEFAULT 'pending',
      admin_note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS cloudinary_assets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_email TEXT,
      folder TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      public_id TEXT UNIQUE NOT NULL,
      secure_url TEXT NOT NULL,
      resource_type TEXT DEFAULT 'image',
      format TEXT,
      bytes INTEGER DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      reference_id TEXT,
      review_status TEXT DEFAULT 'pending',
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    // Additive column alignments for existing tables
    `ALTER TABLE users ADD COLUMN firebase_uid TEXT`,
    `ALTER TABLE users ADD COLUMN full_name TEXT`,
    `ALTER TABLE users ADD COLUMN account_status TEXT DEFAULT 'pending'`,
    `ALTER TABLE deposits ADD COLUMN email TEXT`,
    `ALTER TABLE deposits ADD COLUMN currency TEXT DEFAULT 'NGN'`,
    `ALTER TABLE deposits ADD COLUMN completed_at TEXT`,
    `ALTER TABLE deposits ADD COLUMN gross_amount REAL DEFAULT 0`,
    `ALTER TABLE deposits ADD COLUMN platform_fee REAL DEFAULT 0`,
    `ALTER TABLE deposits ADD COLUMN net_amount REAL DEFAULT 0`,
    `ALTER TABLE deposits ADD COLUMN transaction_type TEXT DEFAULT 'deposit'`,
    `ALTER TABLE deposits ADD COLUMN transaction_id TEXT`,
    `ALTER TABLE deposits ADD COLUMN paystack_reference TEXT`,
    `ALTER TABLE deposits ADD COLUMN payment_status TEXT DEFAULT 'pending'`,
    `ALTER TABLE deposits ADD COLUMN verified_at TEXT`,
    `ALTER TABLE withdrawals ADD COLUMN gross_amount REAL DEFAULT 0`,
    `ALTER TABLE withdrawals ADD COLUMN platform_fee REAL DEFAULT 0`,
    `ALTER TABLE withdrawals ADD COLUMN fee REAL DEFAULT 0`,
    `ALTER TABLE withdrawals ADD COLUMN net_amount REAL DEFAULT 0`,
    `ALTER TABLE withdrawals ADD COLUMN transaction_type TEXT DEFAULT 'withdrawal'`,
    `ALTER TABLE withdrawals ADD COLUMN reference TEXT`,
    `ALTER TABLE withdrawals ADD COLUMN completed_at TEXT`,
    `ALTER TABLE withdrawals ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP`,
    `ALTER TABLE withdrawals ADD COLUMN funds_reserved INTEGER DEFAULT 0`,
    `ALTER TABLE withdrawals ADD COLUMN restored_at TEXT`,
    `ALTER TABLE wallet_transactions ADD COLUMN gross_amount REAL DEFAULT 0`,
    `ALTER TABLE wallet_transactions ADD COLUMN platform_fee REAL DEFAULT 0`,
    `ALTER TABLE wallet_transactions ADD COLUMN transaction_type TEXT`,
    `ALTER TABLE wallet_transactions ADD COLUMN completed_at TEXT`,
    `ALTER TABLE transactions ADD COLUMN gross_amount REAL DEFAULT 0`,
    `ALTER TABLE transactions ADD COLUMN platform_fee REAL DEFAULT 0`,
    `ALTER TABLE transactions ADD COLUMN fee REAL DEFAULT 0`,
    `ALTER TABLE transactions ADD COLUMN payment_method TEXT DEFAULT 'paystack'`,
    `ALTER TABLE transactions ADD COLUMN description TEXT`,
    `ALTER TABLE transactions ADD COLUMN completed_at TEXT`,
    `ALTER TABLE task_submissions ADD COLUMN user_id TEXT`,
    `ALTER TABLE task_submissions ADD COLUMN screenshot_url TEXT`,
    `ALTER TABLE task_submissions ADD COLUMN submission_text TEXT`,
    `ALTER TABLE task_submissions ADD COLUMN admin_note TEXT`,
    `ALTER TABLE task_submissions ADD COLUMN submitted_at TEXT DEFAULT CURRENT_TIMESTAMP`,
    // Indexes
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase_uid ON users(firebase_uid)`,
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_deposits_reference ON deposits(reference)`,
    `CREATE INDEX IF NOT EXISTS idx_deposits_paystack_ref ON deposits(paystack_reference)`,
    `CREATE INDEX IF NOT EXISTS idx_deposits_user_id ON deposits(user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_reference ON withdrawals(reference)`,
    `CREATE INDEX IF NOT EXISTS idx_withdrawals_user_id ON withdrawals(user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_transactions_reference ON wallet_transactions(reference)`,
    `CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_id ON wallet_transactions(user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_reference ON transactions(reference)`,
    `CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_reference ON payment_events(reference)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_employer_id ON tasks(employer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)`,
    `CREATE INDEX IF NOT EXISTS idx_task_submissions_task_id ON task_submissions(task_id)`,
    `CREATE INDEX IF NOT EXISTS idx_task_submissions_earner_id ON task_submissions(earner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_task_submissions_user_id ON task_submissions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_referrer_id ON referrals(referrer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals(referral_code)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_worker_activations_user_id ON worker_activations(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_admin_logs_admin_id ON admin_logs(admin_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_bank_accounts_user_id ON bank_accounts(user_id)`,
    `UPDATE app_settings SET value = '5000', updated_at = CURRENT_TIMESTAMP WHERE key = 'earner_activation_fee' AND value = '2000'`,
  ];
  for (const sql of statements) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Column or index may already exist
    }
  }
}

export async function syncUserWallet(
  db: any,
  userId: string,
  explicitBalance?: number,
  currency: string = 'NGN'
): Promise<void> {
  if (!db || !userId) return;
  let balance = explicitBalance;
  if (typeof balance !== 'number' || !Number.isFinite(balance)) {
    const row: any = await db.prepare('SELECT balance FROM users WHERE id = ?').bind(userId).first().catch(() => null);
    balance = Number(row?.balance || 0);
  }
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO wallets (id, user_id, balance, currency, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         balance = excluded.balance,
         currency = excluded.currency,
         updated_at = excluded.updated_at`
    )
    .bind(`wal_${userId.slice(0, 24)}`, userId, balance, currency, nowIso)
    .run()
    .catch(() => {});
}

export async function createNotification(
  db: any,
  userId: string,
  title: string,
  message: string,
  notificationType: string = 'info'
): Promise<void> {
  if (!db || !userId) return;
  const id = `ntf_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  await db
    .prepare(
      `INSERT INTO notifications (id, user_id, title, message, notification_type, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`
    )
    .bind(id, userId, title, message, notificationType, new Date().toISOString())
    .run()
    .catch(() => {});
}

export async function recordAdminLog(
  db: any,
  adminId: string,
  action: string,
  description: string
): Promise<void> {
  if (!db || !adminId) return;
  const id = `alog_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  await db
    .prepare(
      `INSERT INTO admin_logs (id, admin_id, action, description, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(id, adminId, action, description, new Date().toISOString())
    .run()
    .catch(() => {});
}

export async function upsertWorkerActivation(
  db: any,
  params: {
    userId: string;
    amount: number;
    transactionReference: string;
    status: string;
    activatedAt?: string | null;
  }
): Promise<void> {
  if (!db || !params.userId || !params.transactionReference) return;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO worker_activations (id, user_id, amount, transaction_reference, status, activated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(transaction_reference) DO UPDATE SET
         amount = excluded.amount,
         status = excluded.status,
         activated_at = COALESCE(excluded.activated_at, worker_activations.activated_at)`
    )
    .bind(
      `wact_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      params.userId,
      params.amount,
      params.transactionReference,
      params.status,
      params.activatedAt ?? null,
      nowIso
    )
    .run()
    .catch(() => {});
}

export async function upsertBankAccount(
  db: any,
  params: {
    userId: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    isDefault?: boolean;
  }
): Promise<void> {
  if (!db || !params.userId || !params.accountNumber) return;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_number, account_name, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, account_number) DO UPDATE SET
         bank_name = excluded.bank_name,
         account_name = excluded.account_name,
         is_default = CASE WHEN excluded.is_default = 1 THEN 1 ELSE bank_accounts.is_default END,
         updated_at = excluded.updated_at`
    )
    .bind(
      `bnk_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      params.userId,
      params.bankName,
      params.accountNumber,
      params.accountName,
      params.isDefault ? 1 : 0,
      nowIso,
      nowIso
    )
    .run()
    .catch(() => {});
}

export async function ensureUserRecord(
  db: any,
  userId: string,
  email: string,
  requestedRole: string = ''
): Promise<void> {
  if (!db || !userId) return;
  const displayName = email?.split('@')[0] || 'Member';
  const safeEmail = email || `${userId}@cdsure.user`;
  await db
    .prepare(
      `INSERT OR IGNORE INTO users (id, firebase_uid, name, full_name, email, role, requested_role, payment_status, status, account_status, balance, is_activated)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, 'unpaid', 'pending', 'pending', 0, 0)`
    )
    .bind(userId, userId, displayName, displayName, safeEmail, requestedRole)
    .run()
    .catch(() => {});
  await db
    .prepare(
      `INSERT OR IGNORE INTO wallets (id, user_id, balance, currency, updated_at)
       VALUES (?, ?, 0, 'NGN', ?)`
    )
    .bind(`wal_${userId.slice(0, 24)}`, userId, new Date().toISOString())
    .run()
    .catch(() => {});
}

export async function getActivationFees(db: any) {
  let earner_fee = WORKER_ACTIVATION_FEE_NGN;
  let employer_fee = EMPLOYER_ACTIVATION_FEE_NGN;
  let activation_bonus_earner = 0;
  let activation_bonus_employer = 0;

  if (db) {
    await ensureDatabaseSchema(db);
    const res = await db.prepare('SELECT key, value FROM app_settings').all().catch(() => null);
    const map: Record<string, string> = {};
    for (const r of res?.results || []) {
      map[r.key] = r.value;
    }
    if (map.earner_activation_fee) {
      earner_fee = Math.max(100, Number(map.earner_activation_fee) || WORKER_ACTIVATION_FEE_NGN);
    }
    if (map.employer_activation_fee) {
      employer_fee = Math.max(100, Number(map.employer_activation_fee) || EMPLOYER_ACTIVATION_FEE_NGN);
    }
    if (map.activation_bonus_earner) {
      activation_bonus_earner = Math.max(0, Number(map.activation_bonus_earner) || 0);
    }
    if (map.activation_bonus_employer) {
      activation_bonus_employer = Math.max(0, Number(map.activation_bonus_employer) || 0);
    }
  }

  return { earner_fee, employer_fee, activation_bonus_earner, activation_bonus_employer };
}

export function requireDatabaseResponse(corsHeaders: Record<string, string>): Response;
export function requireDatabaseResponse(
  env: ServerRuntimeEnv | any,
  corsHeaders: Record<string, string>
): Response | null;
export function requireDatabaseResponse(
  envOrCors: any,
  maybeCors?: Record<string, string>
): Response | null {
  if (maybeCors !== undefined) {
    if (envOrCors?.DB) return null;
    return new Response(
      JSON.stringify({
        success: false,
        error: 'Cloudflare D1 binding (DB) is not configured.',
      }),
      {
        status: 503,
        headers: { ...maybeCors, 'Content-Type': 'application/json' },
      }
    );
  }

  return new Response(
    JSON.stringify({
      success: false,
      error: 'Cloudflare D1 binding (DB) is not configured.',
    }),
    {
      status: 503,
      headers: { ...(envOrCors || {}), 'Content-Type': 'application/json' },
    }
  );
}
