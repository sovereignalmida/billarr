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

test('a statement that only absorbs credit keeps its total when that payment is deleted', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const first = await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  const pay = await svc.accounts.recordPayment(acct.id, { amount: 120, paid_on: '2026-12-10' });
  assert.equal((await account(svc, acct.id)).credit, 20);

  const second = await svc.statements.record(acct.id, { statement_date: '2026-12-28', due_date: '2027-01-20', total_due: 80 });
  let a = await account(svc, acct.id);
  assert.equal(a.balance, 80);
  assert.equal(a.credit, 0);
  // The paid statement bill is behind the new statement, charges intact.
  assert.equal((await svc.accounts.getBill(first.bill_id)).replaced_by_statement, 0);

  await svc.accounts.deletePayment(pay.id);
  a = await account(svc, acct.id);
  assert.equal((await svc.accounts.getBill(second.bill_id)).amount, 80);
  assert.equal(a.balance, 80);
});

test('deleting a statement gives back the credit it absorbed from a paid bill', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const first = await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  await svc.accounts.recordPayment(acct.id, { amount: 120, paid_on: '2026-12-10' });
  const second = await svc.statements.record(acct.id, { statement_date: '2026-12-28', due_date: '2027-01-20', total_due: 80 });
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

test('bills typed with two different account numbers never share an account', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-05');
  const a = await svc.bills.create({ vendor: 'Comcast', amount: 80, due_date: '2027-01-12', recurring: 'monthly' });
  const b = await svc.bills.create({ vendor: 'Comcast', account_info: 'acct 1234', amount: 60, due_date: '2027-02-12', recurring: 'monthly' });
  const c = await svc.bills.create({ vendor: 'Comcast', account_info: 'acct 5678', amount: 40, due_date: '2027-02-14', recurring: 'monthly' });
  assert.notEqual(b.account_id, c.account_id);
  assert.notEqual(a.account_id, c.account_id);
});

test('a statement with only a total counts each charge once in reports', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-01');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const dec = await svc.statements.record(acct.id, { statement_date: '2026-12-01', due_date: '2027-01-15', total_due: 100 });
  svc.setToday('2027-01-01');
  const jan = await svc.statements.record(acct.id, { statement_date: '2027-01-01', due_date: '2027-02-15', total_due: 150 });
  const d = await svc.accounts.getBill(dec.bill_id);
  const j = await svc.accounts.getBill(jan.bill_id);
  assert.equal(d.replaced_by_statement, 0);
  assert.equal(d.cycle_charges + j.cycle_charges, 150);

  // Correcting the total keeps the earlier statement's charges out of it.
  await svc.statements.update(jan.id, { total_due: 160 });
  assert.equal((await svc.accounts.getBill(jan.bill_id)).cycle_charges, 60);
});

test('an imported rolled-over bill stays linked to the bill that carries it', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-10');
  await svc.bills.importRows([
    { vendor: 'Gym', amount: 50, due_date: '2026-12-20', recurring: 'monthly', status: 'rolled_over', past_due_amount: '0' },
    { vendor: 'Gym', amount: 100, due_date: '2027-01-20', recurring: 'monthly', status: 'pending', past_due_amount: '50' },
  ]);
  const [acct] = await svc.accounts.list();
  assert.equal(acct.expected_amount, 50);
  const bills = (await svc.accounts.detail(acct.id)).bills;
  const dec = bills.find((b) => b.due_date === '2026-12-20');
  const jan = bills.find((b) => b.due_date === '2027-01-20');
  assert.equal(dec.superseded_by, jan.id);
  await svc.bills.delete(dec.id);
  assert.equal((await svc.accounts.getBill(jan.id)).amount, 50);
});

test('an imported rolled-over row with nothing after it stays owed', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-10');
  await svc.bills.importRows([
    { vendor: 'Shop', amount: 500, due_date: '2026-12-20', status: 'rolled_over', past_due_amount: '-40' },
  ]);
  const [acct] = await svc.accounts.list();
  assert.equal(acct.balance, 500);
  const [bill] = (await svc.accounts.detail(acct.id)).bills;
  assert.equal(bill.past_due_amount, 0);
  assert.equal(bill.cycle_charges, 500);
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

test('the backfill anchors a month-end series on its recent cycles only', () => {
  const plan = planBackfill([
    { id: 1, vendor: 'Rent', amount: 1000, due_date: '2027-01-31', status: 'paid', recurring: 'monthly' },
    { id: 2, vendor: 'Rent', amount: 1000, due_date: '2027-02-28', status: 'pending', recurring: 'monthly' },
  ], { today: '2027-02-10' });
  assert.equal(plan[0].account.due_day, 31);
  const moved = planBackfill([
    { id: 1, vendor: 'Rent', amount: 1000, due_date: '2026-01-31', status: 'paid', recurring: 'monthly' },
    { id: 2, vendor: 'Rent', amount: 1000, due_date: '2026-04-15', status: 'paid', recurring: 'monthly' },
    { id: 3, vendor: 'Rent', amount: 1000, due_date: '2026-05-15', status: 'paid', recurring: 'monthly' },
    { id: 4, vendor: 'Rent', amount: 1000, due_date: '2026-06-30', status: 'pending', recurring: 'monthly' },
  ], { today: '2026-06-10' });
  assert.equal(moved[0].account.due_day, 30);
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
