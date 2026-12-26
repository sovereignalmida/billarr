const path = require('path');
const fs = require('fs');

// Columns that arrived after the first pre-release ledger builds
// (accounts.due_day / skip_through, statements.absorbed_balance); 013 and 014
// both make sure they exist.
async function ensureAccountColumns(db) {
  const { dbAll, dbRun } = require('../db');
  const cols = new Set((await dbAll(db, 'PRAGMA table_info(accounts)')).map((c) => c.name));
  if (!cols.has('due_day')) await dbRun(db, 'ALTER TABLE accounts ADD COLUMN due_day INTEGER');
  if (!cols.has('skip_through')) await dbRun(db, 'ALTER TABLE accounts ADD COLUMN skip_through TEXT');
  const stCols = new Set((await dbAll(db, 'PRAGMA table_info(statements)')).map((c) => c.name));
  if (stCols.size && !stCols.has('absorbed_balance')) {
    await dbRun(db, 'ALTER TABLE statements ADD COLUMN absorbed_balance REAL');
  }
}

const MIGRATIONS = [
  {
    name: '001_initial_schema',
    sql: [
      `CREATE TABLE IF NOT EXISTS bills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        vendor TEXT NOT NULL,
        amount REAL NOT NULL,
        due_date TEXT NOT NULL,
        account_info TEXT,
        payment_method TEXT,
        category TEXT,
        notes TEXT,
        recurring TEXT DEFAULT 'none',
        reminder_days INTEGER DEFAULT 3,
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        notification_method TEXT DEFAULT 'none',
        telegram_chat_id TEXT,
        telegram_bot_token TEXT,
        whatsapp_number TEXT,
        google_calendar_sync INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `INSERT OR IGNORE INTO settings (id, notification_method)
       SELECT 1, 'none' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE id = 1)`
    ]
  },
  {
    name: '002_add_calendar_event_id',
    sql: [`ALTER TABLE bills ADD COLUMN calendar_event_id TEXT`]
  },
  {
    name: '003_add_last_notified_at',
    sql: [`ALTER TABLE bills ADD COLUMN last_notified_at DATETIME`]
  },
  {
    name: '004_categories_table',
    sql: [
      `CREATE TABLE IF NOT EXISTS categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `INSERT OR IGNORE INTO categories (name) VALUES
        ('utilities'),('rent'),('insurance'),('subscription'),
        ('credit-card'),('loan'),('other')`
    ]
  },
  {
    name: '005_payment_methods_table',
    sql: [
      `CREATE TABLE IF NOT EXISTS payment_methods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `INSERT OR IGNORE INTO payment_methods (name) VALUES
        ('credit-card'),('debit-card'),('bank-transfer'),('cash'),('check'),('direct-debit'),('paypal')`
    ]
  },
  {
    name: '006_users_table',
    sql: [
      `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    ]
  },
  {
    name: '007_bill_amount_history',
    sql: [
      `CREATE TABLE IF NOT EXISTS bill_amount_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bill_id INTEGER NOT NULL,
        old_amount REAL,
        new_amount REAL NOT NULL,
        changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
    ]
  },
  {
    name: '008_subscription_metadata',
    sql: [
      `ALTER TABLE bills ADD COLUMN auto_renew INTEGER DEFAULT 0`,
      `ALTER TABLE bills ADD COLUMN cancellation_url TEXT`
    ]
  },
  {
    name: '009_add_on_hold',
    sql: [`ALTER TABLE bills ADD COLUMN on_hold INTEGER DEFAULT 0`]
  },
  {
    name: '010_telegram_webhook_secret',
    sql: [`ALTER TABLE settings ADD COLUMN telegram_webhook_secret TEXT`]
  },
  {
    name: '011_add_snoozed_until',
    sql: [`ALTER TABLE bills ADD COLUMN snoozed_until TEXT`]
  },
  {
    // Accounts / statements / payments ledger. See docs/specs/accounts-and-email-ingest.md
    name: '012_accounts_statements_payments',
    sql: [
      `CREATE TABLE IF NOT EXISTS accounts (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        name             TEXT NOT NULL,
        vendor           TEXT NOT NULL,
        account_info     TEXT,
        account_ref      TEXT,
        category         TEXT,
        payment_method   TEXT,
        recurring        TEXT NOT NULL DEFAULT 'monthly',
        expected_amount  REAL,
        billing_mode     TEXT NOT NULL DEFAULT 'fixed',
        reminder_days    INTEGER NOT NULL DEFAULT 3,
        auto_renew       INTEGER DEFAULT 0,
        cancellation_url TEXT,
        notes            TEXT,
        archived         INTEGER NOT NULL DEFAULT 0,
        due_day          INTEGER,
        skip_through     TEXT,
        created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS statements (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id         INTEGER NOT NULL REFERENCES accounts(id),
        statement_date     TEXT NOT NULL,
        due_date           TEXT NOT NULL,
        previous_balance   REAL,
        payments_received  REAL,
        past_due_amount    REAL,
        new_charges        REAL,
        fees               REAL,
        total_due          REAL NOT NULL,
        minimum_due        REAL,
        source             TEXT NOT NULL DEFAULT 'manual',
        inbound_message_id INTEGER,
        notes              TEXT,
        absorbed_balance   REAL,
        created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (account_id, statement_date)
      )`,
      `CREATE TABLE IF NOT EXISTS payments (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id         INTEGER NOT NULL REFERENCES accounts(id),
        bill_id            INTEGER REFERENCES bills(id),
        split_of           INTEGER REFERENCES payments(id),
        amount             REAL NOT NULL CHECK (amount > 0),
        paid_on            TEXT NOT NULL,
        payment_method     TEXT,
        confirmation       TEXT,
        source             TEXT NOT NULL DEFAULT 'manual',
        inbound_message_id INTEGER,
        created_at         DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `ALTER TABLE bills ADD COLUMN account_id INTEGER REFERENCES accounts(id)`,
      `ALTER TABLE bills ADD COLUMN statement_id INTEGER REFERENCES statements(id)`,
      `ALTER TABLE bills ADD COLUMN past_due_amount REAL DEFAULT 0`,
      `ALTER TABLE bills ADD COLUMN cycle_charges REAL`,
      `ALTER TABLE bills ADD COLUMN superseded_by INTEGER REFERENCES bills(id)`,
      `CREATE INDEX IF NOT EXISTS idx_bills_account ON bills(account_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_account ON payments(account_id, paid_on)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_bill ON payments(bill_id)`,
      `CREATE INDEX IF NOT EXISTS idx_statements_account ON statements(account_id, statement_date)`
    ]
  },
  {
    // Turn existing bill rows into accounts + payments and collapse unpaid pile-ups.
    name: '013_backfill_accounts',
    sql: [],
    run: async (db) => {
      await ensureAccountColumns(db);
      const result = await require('./accountBackfill').backfillAccounts(db, { log: console.log });
      // Bills for one vendor with and without the account number can land on
      // the same account in two groups: reconcile those (one open cycle).
      const AccountService = require('../services/accountService');
      await new AccountService(db)._reconcileAccounts(result.existingAccountIds);
      return result;
    }
  },
  {
    // Pre-release builds of the ledger created the accounts table without
    // these columns. Fresh databases already have them from 012.
    name: '014_accounts_due_day',
    sql: [],
    run: (db) => ensureAccountColumns(db),
  },
  {
    // statements.absorbed_balance, for databases that already ran 014.
    name: '015_statements_absorbed_balance',
    sql: [],
    run: (db) => ensureAccountColumns(db),
  },
  {
    // Email ingest (Phase 2). See docs/specs/accounts-and-email-ingest.md §6
    name: '016_inbound_messages',
    sql: [
      `CREATE TABLE IF NOT EXISTS inbound_messages (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id      TEXT UNIQUE NOT NULL,
        from_address    TEXT NOT NULL,
        from_domain     TEXT NOT NULL,
        from_name       TEXT,
        original_from   TEXT,
        subject         TEXT,
        received_at     DATETIME NOT NULL,
        raw_path        TEXT NOT NULL,
        text_excerpt    TEXT,
        has_attachments INTEGER DEFAULT 0,
        account_id      INTEGER REFERENCES accounts(id),
        kind            TEXT,
        suggestion_json TEXT,
        state           TEXT NOT NULL DEFAULT 'new',
        extraction_json TEXT,
        confidence      REAL,
        error           TEXT,
        applied_ref     TEXT,
        created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inbound_state ON inbound_messages(state, received_at)`,
      `CREATE TABLE IF NOT EXISTS account_senders (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id  INTEGER NOT NULL REFERENCES accounts(id),
        pattern     TEXT NOT NULL,
        trusted     INTEGER NOT NULL DEFAULT 0,
        created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (pattern, account_id)
      )`,
      // Kept apart from \`settings\`, which GET /api/settings returns whole.
      `CREATE TABLE IF NOT EXISTS ingest_settings (
        id                    INTEGER PRIMARY KEY CHECK (id = 1),
        enabled               INTEGER NOT NULL DEFAULT 0,
        imap_host             TEXT,
        imap_port             INTEGER NOT NULL DEFAULT 993,
        imap_tls              INTEGER NOT NULL DEFAULT 1,
        imap_user             TEXT,
        imap_password_enc     TEXT,
        imap_folder           TEXT NOT NULL DEFAULT 'INBOX',
        imap_processed_folder TEXT,
        poll_minutes          INTEGER NOT NULL DEFAULT 10,
        last_poll_at          DATETIME,
        last_error            TEXT,
        last_notified_at      DATETIME
      )`,
      `INSERT OR IGNORE INTO ingest_settings (id) VALUES (1)`,
      `ALTER TABLE accounts ADD COLUMN at_risk INTEGER NOT NULL DEFAULT 0`,
    ]
  },
  {
    // Stretch: a flat fee the vendor charges once when a bill goes past due unpaid.
    name: '017_accounts_late_fee',
    sql: [`ALTER TABLE accounts ADD COLUMN late_fee REAL`],
  }
];

function backupBills(db, dataDir) {
  return new Promise((resolve) => {
    db.all('SELECT * FROM bills', [], (err, rows) => {
      if (err || !rows || rows.length === 0) return resolve();
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(dataDir, `bills-backup-${ts}.json`);
      fs.writeFile(file, JSON.stringify(rows, null, 2), (writeErr) => {
        if (!writeErr) console.log(`📦 Bills backed up to ${file}`);
        resolve();
      });
    });
  });
}

function exec(db, sql) {
  return new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
}

/** Run an async data migration atomically. Only safe at startup (no concurrent queries). */
async function runInTransaction(db, fn) {
  await exec(db, 'BEGIN');
  try {
    await fn();
    await exec(db, 'COMMIT');
  } catch (err) {
    await exec(db, 'ROLLBACK').catch(() => {});
    throw err;
  }
}

async function runMigrations(db, dbPath) {
  await new Promise((resolve, reject) => {
    db.run(
      `CREATE TABLE IF NOT EXISTS migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
      (err) => (err ? reject(err) : resolve())
    );
  });

  const applied = await new Promise((resolve, reject) => {
    db.all('SELECT name FROM migrations', [], (err, rows) =>
      err ? reject(err) : resolve(new Set(rows.map((r) => r.name)))
    );
  });

  const pending = MIGRATIONS.filter((m) => !applied.has(m.name));
  if (pending.length === 0) {
    console.log('✅ Database schema up to date');
    return;
  }

  const dataDir = path.dirname(dbPath);
  await backupBills(db, dataDir);

  let appliedCount = 0;
  for (const migration of pending) {
    console.log(`  Applying migration: ${migration.name}`);
    let failed = false;
    for (const sql of migration.sql) {
      await new Promise((resolve) => {
        db.run(sql, (err) => {
          if (err) {
            if (err.message.includes('duplicate column')) {
              // Idempotent — column already exists, not a real failure
            } else {
              console.error(`  ❌ Failed in ${migration.name}: ${err.message}`);
              failed = true;
            }
          }
          resolve();
        });
      });
      if (failed) break;
    }
    if (!failed && migration.run) {
      try {
        await runInTransaction(db, () => migration.run(db));
      } catch (err) {
        console.error(`  ❌ Failed in ${migration.name}: ${err.message}`);
        failed = true;
      }
    }
    if (failed) {
      console.error(`  Skipping migration record for ${migration.name} — will retry on next start`);
      continue;
    }
    await new Promise((resolve, reject) => {
      db.run(
        'INSERT OR IGNORE INTO migrations (name) VALUES (?)',
        [migration.name],
        (err) => (err ? reject(err) : resolve())
      );
    });
    appliedCount++;
  }
  console.log(`✅ Applied ${appliedCount} of ${pending.length} pending migration(s)`);
}

module.exports = { runMigrations, MIGRATIONS };
