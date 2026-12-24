const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const { runMigrations, MIGRATIONS } = require('../db/migrations');
const { dbRun } = require('../db');
const AccountService = require('../services/accountService');
const StatementService = require('../services/statementService');
const BillService = require('../services/billService');
const ReportService = require('../services/reportService');

const quiet = (fn) => async (...args) => {
  const log = console.log;
  console.log = () => {};
  try { return await fn(...args); } finally { console.log = log; }
};

/**
 * Fresh in-memory database. `legacyBills` are inserted after the pre-ledger
 * migrations (001–011) and before 012/013, simulating an upgrade.
 */
const makeDb = quiet(async ({ legacyBills = [] } = {}) => {
  const db = new sqlite3.Database(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billkeep-test-'));
  const dbPath = path.join(dir, 'bills.db');

  await dbRun(db, `CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
                   applied_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  const ledgerStart = MIGRATIONS.findIndex((m) => m.name.startsWith('012'));
  for (const m of MIGRATIONS.slice(0, ledgerStart)) {
    for (const sql of m.sql) await dbRun(db, sql);
    await dbRun(db, 'INSERT INTO migrations (name) VALUES (?)', [m.name]);
  }
  for (const b of legacyBills) {
    await dbRun(
      db,
      `INSERT INTO bills (vendor, amount, due_date, account_info, category, recurring, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [b.vendor, b.amount, b.due_date, b.account_info || null, b.category || null, b.recurring || 'monthly', b.status || 'pending']
    );
  }
  await runMigrations(db, dbPath);
  return db;
});

function makeServices(db, today) {
  let clock = today;
  const accounts = new AccountService(db, null, { today: () => clock });
  const wrap = (obj) => new Proxy(obj, {
    get(target, prop) {
      const v = target[prop];
      return typeof v === 'function' ? quiet(v.bind(target)) : v;
    },
  });
  return {
    accounts: wrap(accounts),
    statements: wrap(new StatementService(db, accounts)),
    bills: wrap(new BillService(db, accounts)),
    reports: new ReportService(db),
    setToday: (d) => { clock = d; },
  };
}

module.exports = { makeDb, makeServices };
