#!/usr/bin/env node
/**
 * Preview the accounts upgrade without touching your data.
 *
 *   node scripts/migrate-accounts-dryrun.js /path/to/bills.db
 *
 * Copies the database to a temp folder, runs the real migrations and the
 * billing-cycle job on the copy, and prints what changed: which unpaid bills
 * were merged into one, and which accounts got a new cycle on first start.
 * The original file is only read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { runMigrations } = require('../db/migrations');
const { dbAll } = require('../db');
const AccountService = require('../services/accountService');

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

async function main() {
  const src = process.argv[2] || process.env.DB_PATH;
  if (!src || !fs.existsSync(src)) {
    console.error('Usage: node scripts/migrate-accounts-dryrun.js /path/to/bills.db');
    process.exit(1);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billkeep-dryrun-'));
  const copy = path.join(dir, 'bills.db');
  fs.copyFileSync(src, copy);
  const db = new sqlite3.Database(copy);

  const log = console.log;
  console.log = () => {};
  try {
    await runMigrations(db, copy);
    const migrated = await dbAll(db, 'SELECT id FROM bills');
    const known = new Set(migrated.map((b) => b.id));
    await new AccountService(db).runCycleJob();
    console.log = log;

    const accounts = await dbAll(db, 'SELECT * FROM accounts ORDER BY name COLLATE NOCASE');
    const bills = await dbAll(db, 'SELECT * FROM bills ORDER BY due_date, id');
    const [{ n: paymentCount }] = await dbAll(db, `SELECT COUNT(*) AS n FROM payments WHERE source = 'migrated'`);
    const byId = new Map(bills.map((b) => [b.id, b]));
    const acctName = (id) => (accounts.find((a) => a.id === id) || {}).name || '?';

    console.log(`\nBillkeep accounts upgrade — dry run of ${src}\n`);
    console.log(`${migrated.length} bill(s) → ${accounts.length} account(s); ${paymentCount} paid bill(s) become payment records.\n`);

    // Bills the migration itself merged (the absorbing bill existed before the cycle job ran).
    const merged = new Map();
    for (const b of bills) {
      if (b.status !== 'rolled_over' || !known.has(b.superseded_by)) continue;
      if (!merged.has(b.superseded_by)) merged.set(b.superseded_by, []);
      merged.get(b.superseded_by).push(b);
    }
    console.log(merged.size ? 'Unpaid bills merged into one:' : 'No unpaid pile-ups to merge.');
    for (const [keepId, olds] of merged) {
      const keep = byId.get(keepId);
      console.log(`  • ${acctName(keep.account_id)}: ${olds.map((o) => `${o.due_date} ${money(o.amount)}`).join(', ')}`
        + `  →  due ${keep.due_date}: ${money(keep.amount)} (${money(keep.past_due_amount)} past due)`);
    }

    const created = bills.filter((b) => !known.has(b.id));
    console.log(created.length ? '\nNew cycles opened on first start:' : '\nNo new cycles opened on first start.');
    for (const b of created) {
      console.log(`  • ${acctName(b.account_id)}: due ${b.due_date} ${money(b.amount)}`
        + (b.past_due_amount > 0 ? ` (includes ${money(b.past_due_amount)} carried from an unpaid bill)` : ''));
    }

    console.log('\nIf a carried amount is wrong because a bill was paid but never marked paid, mark the new');
    console.log('bill paid or record the payment on the account after upgrading. Your database was not modified.\n');
  } finally {
    console.log = log;
    await new Promise((resolve) => db.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
