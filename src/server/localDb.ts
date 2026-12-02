import path from 'path';
import { DatabaseSync } from 'node:sqlite';

const DB_FILE = path.resolve('./.cdsure-dev.sqlite');

let dbInstance: DatabaseSync | null = null;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function getLocalDb(): DatabaseSync {
  if (dbInstance) return dbInstance;

  const db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT,
      email TEXT UNIQUE,
      phone TEXT,
      role TEXT DEFAULT 'pending',
      requested_role TEXT DEFAULT '',
      payment_status TEXT DEFAULT 'unpaid',
      activation_reference TEXT,
      activation_amount REAL DEFAULT 0,
      activation_paid_at TEXT,
      status TEXT DEFAULT 'pending',
      employer_approved INTEGER DEFAULT 0,
      employer_approved_at TEXT,
      employer_status TEXT DEFAULT 'none',
      employer_rejection_reason TEXT,
      activation_proof_url TEXT,
      avatar_url TEXT,
      balance REAL DEFAULT 0,
      total_deposited REAL DEFAULT 0,
      total_withdrawn REAL DEFAULT 0,
      total_earned REAL DEFAULT 0,
      total_fees_paid REAL DEFAULT 0,
      is_activated INTEGER DEFAULT 0,
      subscription_tier TEXT DEFAULT 'free',
      subscription_expires_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS deposits (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT,
      user_email TEXT,
      user_name TEXT,
      amount REAL NOT NULL,
      gross_amount REAL DEFAULT 0,
      platform_fee REAL DEFAULT 0,
      net_amount REAL DEFAULT 0,
      transaction_type TEXT DEFAULT 'deposit',
      currency TEXT DEFAULT 'NGN',
      proof_url TEXT,
      reference TEXT UNIQUE,
      payment_method TEXT DEFAULT 'bank_transfer',
      status TEXT DEFAULT 'Pending',
      admin_id TEXT,
      admin_note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_email TEXT,
      user_name TEXT,
      amount REAL NOT NULL,
      gross_amount REAL DEFAULT 0,
      platform_fee REAL DEFAULT 0,
      net_amount REAL DEFAULT 0,
      transaction_type TEXT DEFAULT 'withdrawal',
      reference TEXT UNIQUE,
      bank_name TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      status TEXT DEFAULT 'Pending',
      funds_reserved INTEGER DEFAULT 0,
      restored_at TEXT,
      admin_id TEXT,
      admin_note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      reference TEXT UNIQUE NOT NULL,
      amount REAL NOT NULL,
      gross_amount REAL DEFAULT 0,
      fee_amount REAL DEFAULT 0,
      platform_fee REAL DEFAULT 0,
      net_amount REAL NOT NULL,
      type TEXT NOT NULL,
      transaction_type TEXT,
      description TEXT,
      status TEXT DEFAULT 'Pending',
      admin_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL,
      employer_name TEXT,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT DEFAULT 'Social Media',
      reward REAL DEFAULT 1000,
      workers_needed INTEGER DEFAULT 10,
      workers_completed INTEGER DEFAULT 0,
      deadline TEXT,
      proof_required TEXT,
      status TEXT DEFAULT 'open',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS task_applications (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      earner_id TEXT NOT NULL,
      status TEXT DEFAULT 'accepted',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(task_id, earner_id)
    );

    CREATE TABLE IF NOT EXISTS task_submissions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      task_title TEXT,
      employer_id TEXT,
      earner_id TEXT NOT NULL,
      earner_name TEXT,
      earner_email TEXT,
      proof_url TEXT,
      proof_link TEXT,
      proof_text TEXT,
      reward REAL DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      reference TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT,
      product_id TEXT,
      amount REAL NOT NULL,
      gross_amount REAL DEFAULT 0,
      fee_amount REAL DEFAULT 0,
      platform_fee REAL DEFAULT 0,
      net_amount REAL NOT NULL,
      currency TEXT DEFAULT 'NGN',
      payment_gateway TEXT DEFAULT 'paystack',
      status TEXT DEFAULT 'pending',
      transaction_type TEXT NOT NULL,
      gateway_response TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      verified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS payment_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      reference TEXT UNIQUE NOT NULL,
      user_id TEXT,
      amount REAL NOT NULL,
      payload TEXT,
      processed_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS marketplace_orders (
      id TEXT PRIMARY KEY,
      reference TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT,
      product_id TEXT NOT NULL,
      product_title TEXT NOT NULL,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      platform_fee REAL DEFAULT 0,
      vendor_amount REAL DEFAULT 0,
      vendor_id TEXT,
      status TEXT DEFAULT 'pending',
      delivery_unlocked INTEGER DEFAULT 0,
      download_url TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      verified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      role TEXT DEFAULT 'superadmin',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Safe migrations for pre-existing local SQLite databases
  ensureColumn(db, 'users', 'phone', 'TEXT');
  ensureColumn(db, 'users', 'requested_role', "TEXT DEFAULT ''");
  ensureColumn(db, 'users', 'payment_status', "TEXT DEFAULT 'unpaid'");
  ensureColumn(db, 'users', 'activation_reference', 'TEXT');
  ensureColumn(db, 'users', 'activation_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'users', 'activation_paid_at', 'TEXT');
  ensureColumn(db, 'users', 'status', "TEXT DEFAULT 'pending'");
  ensureColumn(db, 'users', 'employer_approved', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'users', 'employer_approved_at', 'TEXT');
  ensureColumn(db, 'users', 'employer_status', "TEXT DEFAULT 'none'");
  ensureColumn(db, 'users', 'employer_rejection_reason', 'TEXT');
  ensureColumn(db, 'users', 'activation_proof_url', 'TEXT');
  ensureColumn(db, 'users', 'avatar_url', 'TEXT');
  ensureColumn(db, 'users', 'total_deposited', 'REAL DEFAULT 0');
  ensureColumn(db, 'users', 'total_withdrawn', 'REAL DEFAULT 0');
  ensureColumn(db, 'users', 'total_earned', 'REAL DEFAULT 0');
  ensureColumn(db, 'users', 'total_fees_paid', 'REAL DEFAULT 0');
  ensureColumn(db, 'wallet_transactions', 'admin_id', 'TEXT');
  ensureColumn(db, 'wallet_transactions', 'gross_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'wallet_transactions', 'platform_fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'wallet_transactions', 'transaction_type', 'TEXT');
  ensureColumn(db, 'wallet_transactions', 'completed_at', 'TEXT');
  ensureColumn(db, 'deposits', 'email', 'TEXT');
  ensureColumn(db, 'deposits', 'currency', "TEXT DEFAULT 'NGN'");
  ensureColumn(db, 'deposits', 'completed_at', 'TEXT');
  ensureColumn(db, 'users', 'firebase_uid', 'TEXT');
  ensureColumn(db, 'users', 'full_name', 'TEXT');
  ensureColumn(db, 'users', 'account_status', "TEXT DEFAULT 'pending'");
  ensureColumn(db, 'deposits', 'gross_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'deposits', 'platform_fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'deposits', 'net_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'deposits', 'transaction_type', "TEXT DEFAULT 'deposit'");
  ensureColumn(db, 'deposits', 'transaction_id', 'TEXT');
  ensureColumn(db, 'deposits', 'paystack_reference', 'TEXT');
  ensureColumn(db, 'deposits', 'payment_status', "TEXT DEFAULT 'pending'");
  ensureColumn(db, 'deposits', 'verified_at', 'TEXT');
  ensureColumn(db, 'withdrawals', 'gross_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'withdrawals', 'platform_fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'withdrawals', 'fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'withdrawals', 'net_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'withdrawals', 'transaction_type', "TEXT DEFAULT 'withdrawal'");
  ensureColumn(db, 'withdrawals', 'reference', 'TEXT');
  ensureColumn(db, 'withdrawals', 'completed_at', 'TEXT');
  ensureColumn(db, 'withdrawals', 'updated_at', 'TEXT');
  ensureColumn(db, 'withdrawals', 'funds_reserved', 'INTEGER DEFAULT 0');
  ensureColumn(db, 'withdrawals', 'restored_at', 'TEXT');
  ensureColumn(db, 'transactions', 'gross_amount', 'REAL DEFAULT 0');
  ensureColumn(db, 'transactions', 'platform_fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'transactions', 'fee', 'REAL DEFAULT 0');
  ensureColumn(db, 'transactions', 'payment_method', "TEXT DEFAULT 'paystack'");
  ensureColumn(db, 'transactions', 'description', 'TEXT');
  ensureColumn(db, 'transactions', 'completed_at', 'TEXT');
  ensureColumn(db, 'task_submissions', 'proof_url', 'TEXT');
  ensureColumn(db, 'task_submissions', 'user_id', 'TEXT');
  ensureColumn(db, 'task_submissions', 'screenshot_url', 'TEXT');
  ensureColumn(db, 'task_submissions', 'submission_text', 'TEXT');
  ensureColumn(db, 'task_submissions', 'admin_note', 'TEXT');
  ensureColumn(db, 'task_submissions', 'submitted_at', 'TEXT');
  ensureColumn(db, 'tasks', 'campaign_image_url', 'TEXT');

  db.exec(`
    CREATE TABLE IF NOT EXISTS wallets (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      balance REAL DEFAULT 0,
      currency TEXT DEFAULT 'NGN',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS referrals (
      id TEXT PRIMARY KEY,
      referrer_id TEXT NOT NULL,
      referred_user_id TEXT UNIQUE NOT NULL,
      referral_code TEXT NOT NULL,
      reward REAL DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (referrer_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      notification_type TEXT DEFAULT 'info',
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS worker_activations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      transaction_reference TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'pending',
      activated_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS admin_logs (
      id TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      action TEXT NOT NULL,
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS bank_accounts (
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
    );

    CREATE TABLE IF NOT EXISTS activation_payments (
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
    );

    CREATE TABLE IF NOT EXISTS cloudinary_assets (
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
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase_uid ON users(firebase_uid);
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_deposits_reference ON deposits(reference);
    CREATE INDEX IF NOT EXISTS idx_deposits_paystack_ref ON deposits(paystack_reference);
    CREATE INDEX IF NOT EXISTS idx_deposits_user_id ON deposits(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_withdrawals_reference ON withdrawals(reference);
    CREATE INDEX IF NOT EXISTS idx_withdrawals_user_id ON withdrawals(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_transactions_reference ON wallet_transactions(reference);
    CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_id ON wallet_transactions(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_reference ON transactions(reference);
    CREATE INDEX IF NOT EXISTS idx_transactions_user_id ON transactions(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_reference ON payment_events(reference);
    CREATE INDEX IF NOT EXISTS idx_tasks_employer_id ON tasks(employer_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_task_submissions_task_id ON task_submissions(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_submissions_earner_id ON task_submissions(earner_id);
    CREATE INDEX IF NOT EXISTS idx_task_submissions_user_id ON task_submissions(user_id);
    CREATE INDEX IF NOT EXISTS idx_referrals_referrer_id ON referrals(referrer_id);
    CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals(referral_code);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read, created_at);
    CREATE INDEX IF NOT EXISTS idx_worker_activations_user_id ON worker_activations(user_id);
    CREATE INDEX IF NOT EXISTS idx_admin_logs_admin_id ON admin_logs(admin_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_bank_accounts_user_id ON bank_accounts(user_id);

    UPDATE users SET firebase_uid = COALESCE(NULLIF(firebase_uid, ''), id), full_name = COALESCE(NULLIF(full_name, ''), name), account_status = COALESCE(NULLIF(account_status, ''), status);
    INSERT OR IGNORE INTO wallets (id, user_id, balance, currency, updated_at)
      SELECT 'wal_' || SUBSTR(id, 1, 24), id, COALESCE(balance, 0), 'NGN', COALESCE(updated_at, CURRENT_TIMESTAMP) FROM users;
    UPDATE deposits SET gross_amount = amount WHERE gross_amount IS NULL OR gross_amount = 0;
    UPDATE deposits SET net_amount = amount WHERE net_amount IS NULL OR net_amount = 0;
    UPDATE deposits SET paystack_reference = COALESCE(NULLIF(paystack_reference, ''), reference), payment_status = COALESCE(NULLIF(payment_status, ''), LOWER(status), 'pending'), verified_at = COALESCE(verified_at, completed_at);
    UPDATE withdrawals SET gross_amount = amount WHERE gross_amount IS NULL OR gross_amount = 0;
    UPDATE withdrawals SET net_amount = amount WHERE net_amount IS NULL OR net_amount = 0;
    UPDATE withdrawals SET fee = COALESCE(NULLIF(fee, 0), platform_fee, 0);
    UPDATE withdrawals SET reference = id WHERE reference IS NULL OR reference = '';
    UPDATE wallet_transactions SET gross_amount = amount WHERE gross_amount IS NULL OR gross_amount = 0;
    UPDATE wallet_transactions SET platform_fee = COALESCE(fee_amount, 0) WHERE platform_fee IS NULL;
    UPDATE wallet_transactions SET transaction_type = type WHERE transaction_type IS NULL OR transaction_type = '';
    UPDATE transactions SET gross_amount = amount WHERE gross_amount IS NULL OR gross_amount = 0;
    UPDATE transactions SET platform_fee = COALESCE(fee_amount, 0) WHERE platform_fee IS NULL;
    UPDATE transactions SET fee = COALESCE(NULLIF(fee, 0), platform_fee, fee_amount, 0);
    UPDATE task_submissions SET user_id = COALESCE(NULLIF(user_id, ''), earner_id), screenshot_url = COALESCE(NULLIF(screenshot_url, ''), proof_url), submission_text = COALESCE(NULLIF(submission_text, ''), proof_text), submitted_at = COALESCE(submitted_at, created_at);

    CREATE TABLE IF NOT EXISTS cloudinary_images (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      user_email TEXT,
      user_name TEXT,
      category TEXT NOT NULL,
      folder TEXT NOT NULL,
      public_id TEXT UNIQUE NOT NULL,
      secure_url TEXT NOT NULL,
      format TEXT,
      bytes INTEGER DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      related_id TEXT,
      review_note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    );
  `);

  // Seed default activation fee settings (₦5,000 for workers & employers)
  const nowIso = new Date().toISOString();
  const insertSetting = db.prepare(`INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`);
  insertSetting.run('earner_activation_fee', '5000', nowIso);
  insertSetting.run('employer_activation_fee', '5000', nowIso);
  insertSetting.run('activation_bonus_earner', '0', nowIso);
  insertSetting.run('activation_bonus_employer', '0', nowIso);

  // One-time upgrade from legacy 2000 default to 5000
  const upgraded = db.prepare(`SELECT value FROM app_settings WHERE key = 'migration_earner_fee_5000'`).get() as { value?: string } | undefined;
  if (!upgraded) {
    db.prepare(`UPDATE app_settings SET value = '5000', updated_at = ? WHERE key = 'earner_activation_fee' AND value = '2000'`).run(nowIso);
    insertSetting.run('migration_earner_fee_5000', '1', nowIso);
  }

  // Enforce sole admin email
  db.exec(`DELETE FROM admin_users WHERE LOWER(email) != 'bunnysusanfabio@gmail.com'`);
  db.prepare(`INSERT OR IGNORE INTO admin_users (id, email, role) VALUES (?, ?, ?)`).run(
    'admin_primary',
    'bunnysusanfabio@gmail.com',
    'superadmin'
  );

  dbInstance = db;
  return dbInstance;
}

export function getActivationFeeSettings(db: DatabaseSync) {
  const rows = db.prepare('SELECT key, value FROM app_settings').all() as Array<{ key: string; value: string }>;
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  return {
    earner_fee: Math.max(100, Number(map.earner_activation_fee) || 5000),
    employer_fee: Math.max(100, Number(map.employer_activation_fee) || 5000),
    activation_bonus_earner: Math.max(0, Number(map.activation_bonus_earner) || 0),
    activation_bonus_employer: Math.max(0, Number(map.activation_bonus_employer) || 0),
  };
}
