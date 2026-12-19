// Regressions for the pre-merge review of the accounts ledger (Codex + /code-review, 2026-12-19).
// One test per finding; the name says what must hold.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, makeServices } = require('./helpers');
const { dbAll, dbGet, dbRun } = require('../db');
const AccountService = require('../services/accountService');
const { planBackfill } = require('../db/accountBackfill');
const { todayStr, addDaysStr } = require('../utils/dates');

const paymentsTotal = async (db, accountId) =>
  (await dbGet(db, 'SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE account_id = ?', [accountId])).s;
const account = async (svc, id) => (await svc.accounts.list({ includeArchived: true })).find((a) => a.id === id);

test('an overpayment larger than the next cycle keeps the rest as credit', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { account_id } = await svc.bills.create({ vendor: 'Gym', amount: 100, due_date: '2026-12-20', recurring: 'monthly' });
  await svc.accounts.recordPayment(account_id, { amount: 350, paid_on: '2026-12-19' });

  const a = await account(svc, account_id);
  assert.equal(await paymentsTotal(db, account_id), 350);
  assert.equal(a.credit, 150);
  assert.equal(a.balance, -150);
  const jan = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2027-01-20');
  assert.equal(jan.status, 'paid');
  assert.equal(jan.amount_paid, 100);
});

test('credit from before a statement is not taken off the statement total again', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  await svc.accounts.recordPayment(acct.id, { amount: 150, paid_on: '2026-12-10' });
  assert.equal((await account(svc, acct.id)).credit, 50);

  const r = await svc.statements.record(acct.id, { statement_date: '2026-12-28', due_date: '2027-01-20', total_due: 70 });
  const a = await account(svc, acct.id);
  assert.equal(a.balance, 70);
  assert.equal(a.credit, 0);
  assert.equal((await svc.accounts.getBill(r.bill_id)).balance, 70);
  assert.equal(await paymentsTotal(db, acct.id), 150);

  // Deleting that statement gives the credit back.
  await svc.statements.delete(r.id);
  assert.equal((await account(svc, acct.id)).credit, 50);
});

test('credit from after the statement date still pays the statement bill', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  await svc.accounts.recordPayment(acct.id, { amount: 150, paid_on: '2026-12-30' });
  await svc.statements.record(acct.id, { statement_date: '2026-12-28', due_date: '2027-01-20', total_due: 170 });
  // The vendor's $170 counted Dec as unpaid; the Dec 30 payment of $150 came after it.
  assert.equal((await account(svc, acct.id)).balance, 20);
});

test('deleting a payment on a rolled-over cycle puts the debt back on the bill that carried it', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { id, account_id } = await svc.bills.create({ vendor: 'Gym', amount: 100, due_date: '2026-12-20', recurring: 'monthly' });
  const pay = await svc.accounts.recordPayment(account_id, { amount: 40, paid_on: '2026-12-19', bill_id: id });
  svc.setToday('2027-01-10');
  await svc.accounts.runCycleJob();
  const jan = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2027-01-20');
  assert.equal(jan.amount, 160);

  await svc.accounts.deletePayment(pay.id);
  const after = await svc.accounts.getBill(jan.id);
  assert.equal(after.amount, 200);
  assert.equal(after.past_due_amount, 100);
  assert.equal((await account(svc, account_id)).balance, 200);
});

test('deleting a rolled-over cycle in the middle of a chain removes only its own charges', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-10-01');
  const { account_id } = await svc.bills.create({ vendor: 'Gym', amount: 50, due_date: '2026-10-20', recurring: 'monthly' });
  svc.setToday('2026-11-10');
  await svc.accounts.runCycleJob();
  svc.setToday('2026-12-10');
  await svc.accounts.runCycleJob();
  assert.equal((await account(svc, account_id)).balance, 150);

  const bills = (await svc.accounts.detail(account_id)).bills;
  const nov = bills.find((b) => b.due_date === '2026-11-20');
  const dec = bills.find((b) => b.due_date === '2026-12-20');
  const oct = bills.find((b) => b.due_date === '2026-10-20');
  await svc.bills.delete(nov.id);

  assert.equal((await account(svc, account_id)).balance, 100);
  assert.equal((await svc.accounts.getBill(dec.id)).past_due_amount, 50);
  assert.equal((await svc.accounts.getBill(oct.id)).superseded_by, dec.id);
  assert.equal((await svc.accounts.getBill(oct.id)).status, 'rolled_over');
});

test('a statement replacing an estimated cycle is not billed twice in reports', async () => {
  const db = await makeDb();
  const month = todayStr().slice(0, 7);
  const svc = makeServices(db, `${month}-01`);
  const { id, account_id } = await svc.bills.create({ vendor: 'Power', amount: 50, due_date: `${month}-16`, recurring: 'monthly' });
  await svc.statements.record(account_id, {
    statement_date: `${month}-02`, due_date: `${month}-20`, total_due: 60, new_charges: 60,
  });
  assert.equal((await svc.accounts.getBill(id)).replaced_by_statement, 1);
  const summary = await svc.reports.getSummary();
  assert.equal(summary.thisMonth.total, 60);
});

test('editing the newest cycle and marking it paid opens the next one from the edited values', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { id, account_id } = await svc.bills.create({ vendor: 'Gym', amount: 50, due_date: '2026-12-20', recurring: 'monthly' });
  let bill = await svc.bills.getById(id);
  const r = await svc.bills.update(id, { ...bill, amount: 60, status: 'paid' }, bill);
  assert.equal(r.nextBillCreated, true);
  const next = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2027-01-20');
  assert.equal(next.amount, 60);

  // Turning it into a one-off while paying it ends the series.
  const db2 = await makeDb();
  const svc2 = makeServices(db2, '2026-12-19');
  const two = await svc2.bills.create({ vendor: 'Gym', amount: 50, due_date: '2026-12-20', recurring: 'monthly' });
  bill = await svc2.bills.getById(two.id);
  const r2 = await svc2.bills.update(two.id, { ...bill, amount: 60, recurring: 'none', status: 'paid' }, bill);
  assert.equal(r2.nextBillCreated, false);
  assert.equal((await svc2.accounts.detail(two.account_id)).bills.length, 1);
  assert.equal((await svc2.accounts.getAccount(two.account_id)).recurring, 'none');
});

test('CSV import joins an existing account and rolls its open cycle forward', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-20');
  const { account_id } = await svc.bills.create({ vendor: 'PG&E', account_info: '1234', amount: 80, due_date: '2027-02-01', recurring: 'monthly' });
  const r = await svc.bills.importRows([{ vendor: 'PG&E', amount: 90, due_date: '2027-03-01', recurring: 'monthly', status: 'pending' }]);
  assert.equal(r.imported, 1);
  const accounts = await svc.accounts.list();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, account_id);
  assert.equal(accounts[0].open_bills.length, 1);
  assert.equal(accounts[0].open_bills[0].amount, 170);
  assert.equal(accounts[0].past_due, 80);
});

test('CSV import rejects the ledger-only statuses', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const r = await svc.bills.importRows([
    { vendor: 'A', amount: 80, due_date: '2026-12-01', status: 'rolled_over' },
    { vendor: 'B', amount: 80, due_date: '2026-12-01', status: 'partial' },
  ]);
  assert.equal(r.imported, 0);
  assert.equal(r.skipped, 2);
  // The bill form may echo a bill's current derived status back unchanged.
  const bill = { status: 'partial' };
  assert.deepEqual(await svc.bills.validate({ vendor: 'B', amount: 5, due_date: '2026-12-01', status: 'partial' }, bill), []);
  assert.equal((await svc.bills.validate({ vendor: 'B', amount: 5, due_date: '2026-12-01', status: 'rolled_over' }, bill)).length, 1);
});

test('payments move Google Calendar events to their new status', async () => {
  const db = await makeDb();
  const calls = [];
  const gcal = { syncBill: async (bill, action) => { calls.push({ action, status: bill.status }); return 'evt-1'; } };
  const accounts = new AccountService(db, gcal, { today: () => '2026-12-19' });
  const log = console.log;
  console.log = () => {};
  try {
    const { id, account_id } = await accounts.createBillFromForm({ vendor: 'Gym', amount: 50, due_date: '2026-12-20', recurring: 'none' });
    calls.length = 0;
    await accounts.recordPayment(account_id, { amount: 50, paid_on: '2026-12-19', bill_id: id });
    assert.ok(calls.some((c) => c.action === 'update' && c.status === 'paid'), JSON.stringify(calls));
  } finally {
    console.log = log;
  }
});

test('a statement correction with bad numbers or dates is rejected', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const acct = await svc.accounts.createAccount({ name: 'Visa', vendor: 'Visa', recurring: 'monthly' });
  const r = await svc.statements.record(acct.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 100 });
  await assert.rejects(svc.statements.update(r.id, { total_due: 'abc' }), (e) => e.status === 400);
  await assert.rejects(svc.statements.update(r.id, { due_date: 'tomorrow' }), (e) => e.status === 400);
  const bill = await svc.accounts.getBill(r.bill_id);
  assert.equal(bill.amount, 100);
  assert.equal(bill.status, 'pending');
});

test('a deleted cycle is not opened again by the cycle job', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { id, account_id } = await svc.bills.create({ vendor: 'Netflix', amount: 15, due_date: '2026-12-01', recurring: 'monthly' });
  await svc.bills.markPaid(id);
  const jan = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2027-01-01');
  await svc.bills.delete(jan.id);
  await svc.accounts.runCycleJob();
  assert.deepEqual((await svc.accounts.detail(account_id)).bills.map((b) => b.due_date), ['2026-12-01']);

  // The next cycle still opens on the normal schedule.
  svc.setToday('2027-01-20');
  await svc.accounts.runCycleJob();
  assert.deepEqual((await svc.accounts.detail(account_id)).bills.map((b) => b.due_date), ['2027-02-01', '2026-12-01']);
});

test('a one-off bill for a recurring vendor leaves the series alone', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-05');
  const { account_id } = await svc.bills.create({ vendor: 'Comcast', amount: 100, due_date: '2027-01-15', recurring: 'monthly' });
  const fee = await svc.bills.create({ vendor: 'Comcast', amount: 50, due_date: '2027-01-20', recurring: 'none' });
  assert.equal(fee.account_id, account_id);
  const acct = await svc.accounts.getAccount(account_id);
  assert.equal(acct.recurring, 'monthly');
  assert.equal(acct.expected_amount, 100);

  svc.setToday('2027-02-02');
  await svc.accounts.runCycleJob();
  const bills = (await svc.accounts.detail(account_id)).bills;
  const feb = bills.find((b) => b.due_date === '2027-02-15');
  assert.equal(feb.amount, 200);
  assert.equal(bills.find((b) => b.id === fee.id).status, 'pending');
});

test('a series due on the 31st keeps its day after a short month', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-20');
  const { id, account_id } = await svc.bills.create({ vendor: 'Rent', amount: 1000, due_date: '2027-01-31', recurring: 'monthly' });
  await svc.bills.markPaid(id);
  const feb = (await svc.accounts.detail(account_id)).bills.find((b) => b.due_date === '2027-02-28');
  assert.ok(feb);
  await svc.bills.markPaid(feb.id);
  const dates = (await svc.accounts.detail(account_id)).bills.map((b) => b.due_date);
  assert.ok(dates.includes('2027-03-31'), dates.join(','));
});

test('migrated payments are never dated after the upgrade', () => {
  const plan = planBackfill([
    { id: 1, vendor: 'Gym', amount: 50, due_date: '2027-03-20', status: 'paid', recurring: 'monthly' },
    { id: 2, vendor: 'Gym', amount: 50, due_date: '2027-02-20', status: 'paid', recurring: 'monthly' },
  ], { today: '2027-03-05' });
  const byBill = Object.fromEntries(plan[0].payments.map((p) => [p.bill_id, p.paid_on]));
  assert.equal(byBill[1], '2027-03-05');
  assert.equal(byBill[2], '2027-02-20');
});

test('a bill flagged overdue by hand counts as overdue before its due date', async () => {
  const db = await makeDb();
  const svc = makeServices(db, todayStr());
  await svc.bills.create({ vendor: 'Gym', amount: 50, due_date: addDaysStr(todayStr(), 7), recurring: 'none', status: 'overdue' });
  assert.equal((await svc.reports.getSummary()).overdueCount, 1);
});

test('migration reconciles legacy bills that land on one account', async () => {
  const db = await makeDb({
    legacyBills: [
      { vendor: 'PG&E', account_info: '1234', amount: 80, due_date: '2027-01-01', status: 'pending' },
      { vendor: 'PG&E', amount: 90, due_date: '2027-02-01', status: 'pending' },
    ],
  });
  const accounts = await dbAll(db, 'SELECT id FROM accounts');
  assert.equal(accounts.length, 1);
  const open = await dbAll(db, `SELECT * FROM bills WHERE status IN ('pending', 'overdue', 'partial')`);
  assert.equal(open.length, 1);
  assert.equal(open[0].amount, 170);
  await dbRun(db, 'SELECT 1');
});
