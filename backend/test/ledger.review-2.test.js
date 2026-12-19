// Regressions for the second review round of the accounts ledger (Codex + /code-review, 2026-12-19).
const test = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const { makeDb, makeServices } = require('./helpers');
const { dbAll, dbRun } = require('../db');
const { MIGRATIONS } = require('../db/migrations');
const { planBackfill } = require('../db/accountBackfill');

const account = async (svc, id) => (await svc.accounts.list({ includeArchived: true })).find((a) => a.id === id);

test('re-importing an export keeps partial and rolled-over bills', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-10');
  const r = await svc.bills.importRows([
    { vendor: 'Gym', amount: 50, due_date: '2026-12-20', recurring: 'monthly', status: 'rolled_over', past_due_amount: '0' },
    { vendor: 'Gym', amount: 100, due_date: '2027-01-20', recurring: 'monthly', status: 'partial', past_due_amount: '50' },
  ]);
  assert.equal(r.imported, 2);
  const [acct] = await svc.accounts.list();
  assert.equal(acct.balance, 100);
  const bills = (await svc.accounts.detail(acct.id)).bills;
  const jan = bills.find((b) => b.due_date === '2027-01-20');
  assert.equal(jan.status, 'pending');
  assert.equal(jan.cycle_charges, 50);
  assert.equal(bills.find((b) => b.due_date === '2026-12-20').status, 'rolled_over');
});

test('replacing the recurring bill never overwrites an open one-off fee', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-05');
  const { account_id } = await svc.bills.create({ vendor: 'Comcast', amount: 80, due_date: '2027-01-12', recurring: 'monthly' });
  const fee = await svc.bills.create({ vendor: 'Comcast', amount: 50, due_date: '2027-01-14', recurring: 'none' });
  await svc.bills.create({ vendor: 'Comcast', amount: 85, due_date: '2027-01-12', recurring: 'monthly' });
  const feeAfter = await svc.accounts.getBill(fee.id);
  assert.equal(feeAfter.amount, 50);
  assert.equal(feeAfter.recurring, 'none');
  assert.equal(feeAfter.status, 'pending');
  assert.equal((await account(svc, account_id)).balance, 135);
});

test('deleting a rolled-over cycle settles the bill its payments land on', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-10-01');
  const { id: oct, account_id } = await svc.bills.create({ vendor: 'Gym', amount: 100, due_date: '2026-10-20', recurring: 'monthly' });
  await svc.accounts.recordPayment(account_id, { amount: 60, paid_on: '2026-10-05', bill_id: oct });
  svc.setToday('2026-11-10');
  await svc.accounts.runCycleJob();
  const nov = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2026-11-20');
  assert.equal(nov.amount, 140);
  await svc.accounts.recordPayment(account_id, { amount: 40, paid_on: '2026-11-10', bill_id: nov.id });

  await svc.bills.delete(oct);
  const after = await svc.accounts.getBill(nov.id);
  assert.equal(after.amount, 100);
  assert.equal(after.amount_paid, 100);
  assert.equal(after.status, 'paid');
});

test('a statement with only credit to absorb leaves the last paid bill paid', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const first = await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  await svc.accounts.recordPayment(acct.id, { amount: 120, paid_on: '2026-12-10' });
  assert.equal((await account(svc, acct.id)).credit, 20);

  const second = await svc.statements.record(acct.id, { statement_date: '2026-12-28', due_date: '2027-01-20', total_due: 80 });
  const nov = await svc.accounts.getBill(first.bill_id);
  assert.equal(nov.status, 'paid');
  assert.equal(nov.replaced_by_statement, 0);
  const a = await account(svc, acct.id);
  assert.equal(a.balance, 80);
  assert.equal(a.credit, 0);

  await svc.statements.delete(second.id);
  assert.equal((await account(svc, acct.id)).credit, 20);
  assert.equal((await svc.accounts.getBill(first.bill_id)).status, 'paid');
});

test('a vendor lands on one account whichever bill comes first', async () => {
  const db = await makeDb({
    legacyBills: [
      { vendor: 'Comcast', amount: 80, due_date: '2027-01-01', status: 'paid' },
      { vendor: 'Comcast', account_info: 'acct 1234', amount: 80, due_date: '2027-02-01', status: 'pending' },
    ],
  });
  const accounts = await dbAll(db, 'SELECT * FROM accounts');
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].account_info, 'acct 1234');
  assert.equal(accounts[0].account_ref, '1234');
});

test('due_day must be a day of the month and can be corrected', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-10');
  assert.equal((await svc.accounts.validateAccount({ name: 'X', due_day: 'abc' })).length, 1);
  assert.equal((await svc.accounts.validateAccount({ name: 'X', due_day: 32 })).length, 1);
  assert.deepEqual(await svc.accounts.validateAccount({ name: 'X', due_day: 15 }), []);
  const acct = await svc.accounts.createAccount({ name: 'X', vendor: 'X', due_day: '5' });
  assert.equal(acct.due_day, 5);
  assert.equal((await svc.accounts.updateAccount(acct.id, { due_day: 31 })).due_day, 31);
});

test('the backfill anchors a month-end series on its latest day', () => {
  const plan = planBackfill([
    { id: 1, vendor: 'Rent', amount: 1000, due_date: '2027-01-31', status: 'paid', recurring: 'monthly' },
    { id: 2, vendor: 'Rent', amount: 1000, due_date: '2027-02-28', status: 'pending', recurring: 'monthly' },
  ], { today: '2027-02-10' });
  assert.equal(plan[0].account.due_day, 31);
});

test('a statement still within its payment terms keeps its charges in reports', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-01');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const dec = await svc.statements.record(acct.id, { statement_date: '2026-12-01', due_date: '2027-01-15', total_due: 100, new_charges: 100 });
  svc.setToday('2027-01-01');
  await svc.statements.record(acct.id, { statement_date: '2027-01-01', due_date: '2027-02-15', total_due: 150, new_charges: 50 });
  assert.equal((await svc.accounts.getBill(dec.bill_id)).replaced_by_statement, 0);
});

test('migration 014 adds the account columns a pre-release database lacks', async () => {
  const db = new sqlite3.Database(':memory:');
  await dbRun(db, 'CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT)');
  const m = MIGRATIONS.find((x) => x.name === '014_accounts_due_day');
  await m.run(db);
  await m.run(db); // safe to run on a database that has them
  const cols = (await dbAll(db, 'PRAGMA table_info(accounts)')).map((c) => c.name);
  assert.ok(cols.includes('due_day') && cols.includes('skip_through'));
});
