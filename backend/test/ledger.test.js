const test = require('node:test');
const assert = require('node:assert/strict');
const { dbAll, dbGet, dbRun } = require('../db');
const { makeDb, makeServices } = require('./helpers');
const { planBackfill } = require('../db/accountBackfill');

const TODAY = '2026-12-19';

async function billsOf(db, accountId) {
  return dbAll(db, 'SELECT * FROM bills WHERE account_id = ? ORDER BY due_date, id', [accountId]);
}

async function newFixedAccount(svc, { amount = 50, due = '2026-12-01', recurring = 'monthly' } = {}) {
  const r = await svc.bills.create({ vendor: 'Netstream', amount, due_date: due, recurring });
  return r;
}

// ─── Migration ────────────────────────────────────────────────────────────────

test('migration links bills to accounts, records payments and collapses pile-ups', async () => {
  const db = await makeDb({
    legacyBills: [
      { vendor: 'Duke Energy', amount: 90, due_date: '2026-10-05', status: 'paid', account_info: 'Acct 0012-4821' },
      { vendor: 'Duke Energy', amount: 98, due_date: '2026-11-05', status: 'overdue', account_info: 'Acct 0012-4821' },
      { vendor: 'duke energy ', amount: 114, due_date: '2026-12-05', status: 'pending', account_info: 'acct 0012-4821' },
      { vendor: 'Clinic', amount: 40, due_date: '2026-11-01', recurring: 'none' },
      { vendor: 'Clinic', amount: 60, due_date: '2026-12-01', recurring: 'none' },
    ],
  });

  const accounts = await dbAll(db, 'SELECT * FROM accounts ORDER BY id');
  assert.equal(accounts.length, 2);
  const duke = accounts.find((a) => a.vendor.toLowerCase().startsWith('duke'));
  assert.equal(duke.account_ref, '4821');

  const bills = await billsOf(db, duke.id);
  assert.deepEqual(bills.map((b) => b.status), ['paid', 'rolled_over', 'pending']);
  assert.equal(bills[1].superseded_by, bills[2].id);
  assert.equal(bills[2].amount, 212);
  assert.equal(bills[2].past_due_amount, 98);
  assert.equal(bills[2].cycle_charges, 114);

  const payments = await dbAll(db, 'SELECT * FROM payments WHERE account_id = ?', [duke.id]);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].amount, 90);
  assert.equal(payments[0].source, 'migrated');

  // Separate one-off debts from the same vendor are not merged.
  const clinic = accounts.find((a) => a.vendor === 'Clinic');
  assert.deepEqual((await billsOf(db, clinic.id)).map((b) => b.status), ['pending', 'pending']);
});

test('planBackfill is pure and reports collapses for the dry run', () => {
  const plan = planBackfill([
    { id: 1, vendor: 'Gas', amount: 30, due_date: '2026-10-01', status: 'pending', recurring: 'monthly' },
    { id: 2, vendor: 'Gas', amount: 35, due_date: '2026-11-01', status: 'pending', recurring: 'monthly' },
  ]);
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0].collapse.rolled.map((r) => r.id), [1]);
  assert.equal(plan[0].collapse.new_amount, 65);
});

// ─── Fixed-mode cycles (R3) ──────────────────────────────────────────────────

test('marking a fixed bill paid opens the next cycle at the expected amount', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);

  const result = await svc.bills.markPaid(id);
  assert.equal(result.nextBillCreated, true);

  const bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.due_date, b.status, b.amount]), [
    ['2026-12-01', 'paid', 50],
    ['2027-01-01', 'pending', 50],
  ]);
});

test('an unpaid fixed bill rolls into the next cycle within the lead window, once', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { account_id } = await newFixedAccount(svc);

  // 2027-01-01 minus 14 days is 2026-12-18: not yet.
  assert.equal((await svc.accounts.runCycleJob()).created, 0);

  svc.setToday(TODAY);
  assert.equal((await svc.accounts.runCycleJob()).created, 1);
  assert.equal((await svc.accounts.runCycleJob()).created, 0);

  const bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.due_date, b.status, b.amount, b.past_due_amount]), [
    ['2026-12-01', 'rolled_over', 50, 0],
    ['2027-01-01', 'pending', 100, 50],
  ]);

  // One reminder-able bill per account.
  const open = await dbAll(db, `SELECT * FROM bills WHERE account_id = ? AND status IN ('pending','overdue','partial')`, [account_id]);
  assert.equal(open.length, 1);
});

test('a long-stale account jumps to the current cycle instead of inventing months of charges', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-06-01');
  const { account_id } = await newFixedAccount(svc, { due: '2026-06-01' });

  svc.setToday(TODAY);
  await svc.accounts.runCycleJob();
  const bills = await billsOf(db, account_id);
  assert.equal(bills.length, 2);
  assert.equal(bills[1].due_date, '2027-01-01');
  assert.equal(bills[1].amount, 100);
});

// ─── Payments (R4, R6) ────────────────────────────────────────────────────────

test('partial payments, then overpayment becomes credit on the next cycle', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-20');
  const { id, account_id } = await newFixedAccount(svc, { amount: 100 });

  await svc.accounts.recordPayment(account_id, { amount: 40 });
  let bill = await svc.accounts.getBill(id);
  assert.equal(bill.status, 'partial');
  assert.equal(bill.balance, 60);

  const r = await svc.accounts.recordPayment(account_id, { amount: 75 });
  assert.equal(r.nextBillCreated, true);
  bill = await svc.accounts.getBill(id);
  assert.equal(bill.status, 'paid');

  const bills = (await svc.accounts.getAllBills()).filter((b) => b.account_id === account_id);
  const next = bills[bills.length - 1];
  assert.equal(next.due_date, '2027-01-01');
  assert.equal(next.amount_paid, 15);
  assert.equal(next.balance, 85);

  // The two rows of the second payment share a root and delete together.
  const rows = await dbAll(db, 'SELECT * FROM payments WHERE account_id = ? ORDER BY id', [account_id]);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].split_of, rows[1].id);
});

test('un-marking paid after the next cycle opened rolls the balance forward', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);
  await svc.bills.markPaid(id);

  const existing = await svc.accounts.getBill(id);
  await svc.bills.update(id, { ...existing, status: 'pending' }, existing);

  const bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.status, b.amount, b.past_due_amount]), [
    ['rolled_over', 50, 0],
    ['pending', 100, 50],
  ]);
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 0);
});

test('typing in the real bill for an auto-opened cycle replaces it instead of stacking', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);
  await svc.bills.markPaid(id); // opens 2027-01-01 at $50

  await svc.bills.create({ vendor: 'Netstream', amount: 57.5, due_date: '2027-01-03', recurring: 'monthly' });

  const bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.due_date, b.status, b.amount]), [
    ['2026-12-01', 'paid', 50],
    ['2027-01-03', 'pending', 57.5],
  ]);
  assert.equal((await svc.accounts.getAccount(account_id)).expected_amount, 57.5);
});

test('a new cycle typed while behind adds or includes the past due as asked', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-02');
  const { account_id } = await newFixedAccount(svc, { amount: 98, due: '2026-11-05' });

  await svc.bills.create({ vendor: 'Netstream', amount: 212, due_date: '2026-12-05', recurring: 'monthly', includes_past_due: true });
  let bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.status, b.amount, b.past_due_amount, b.cycle_charges]), [
    ['rolled_over', 98, 0, 98],
    ['pending', 212, 98, 114],
  ]);

  const db2 = await makeDb();
  const svc2 = makeServices(db2, '2026-12-02');
  const r = await newFixedAccount(svc2, { amount: 98, due: '2026-11-05' });
  await svc2.bills.create({ vendor: 'Netstream', amount: 114, due_date: '2026-12-05', recurring: 'monthly' });
  bills = await billsOf(db2, r.account_id);
  assert.equal(bills[1].amount, 212);
  assert.equal(bills[1].past_due_amount, 98);
});

// ─── Statements (R2) ──────────────────────────────────────────────────────────

test('a statement replaces the open cycle with the vendor total and switches the account to statement mode', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-01');
  const { id: novId, account_id } = await newFixedAccount(svc, { amount: 98, due: '2026-11-05' });

  // Paid $20 after the statement was cut: the vendor hasn't counted it.
  await svc.accounts.recordPayment(account_id, { amount: 20, paid_on: '2026-11-30' });

  const r = await svc.statements.record(account_id, {
    statement_date: '2026-11-28', due_date: '2026-12-20',
    previous_balance: 98, payments_received: 0, past_due_amount: 98, new_charges: 114, total_due: 212,
  });
  const bill = await svc.accounts.getBill(r.bill_id);
  assert.equal(bill.amount, 212);
  assert.equal(bill.amount_paid, 20);
  assert.equal(bill.balance, 192);
  assert.equal(bill.status, 'partial');
  assert.equal(bill.cycle_charges, 114);
  assert.equal((await svc.accounts.getBill(novId)).status, 'rolled_over');
  assert.equal((await svc.accounts.getAccount(account_id)).billing_mode, 'statement');

  // Statement accounts don't auto-generate cycles.
  svc.setToday('2027-01-30');
  assert.equal((await svc.accounts.runCycleJob()).created, 0);

  // Deleting the statement reopens the cycle it absorbed (the auto-opened
  // December cycle, which already carried November) with the real payment.
  await svc.statements.delete(r.id);
  const open = (await svc.accounts.getAllBills())
    .filter((b) => b.account_id === account_id && ['pending', 'partial', 'overdue'].includes(b.status));
  assert.equal(open.length, 1);
  assert.equal(open[0].due_date, '2026-12-05');
  assert.equal(open[0].status, 'partial');
  assert.equal(open[0].amount_paid, 20);
  assert.equal((await svc.accounts.getBill(novId)).status, 'rolled_over');
  assert.equal((await svc.accounts.getAccount(account_id)).billing_mode, 'fixed');
  assert.equal((await svc.accounts.getAccount(account_id)).billing_mode, 'fixed');
});

test('a credit-balance statement creates a paid zero cycle', async () => {
  const db = await makeDb();
  const svc = makeServices(db, TODAY);
  const account = await svc.accounts.createAccount({ name: 'Water' });
  const r = await svc.statements.record(account.id, { statement_date: '2026-12-01', due_date: '2026-12-21', total_due: -12.5 });
  const bill = await svc.accounts.getBill(r.bill_id);
  assert.equal(bill.amount, 0);
  assert.equal(bill.status, 'paid');
});

test('an older statement is stored as history without touching the open cycle', async () => {
  const db = await makeDb();
  const svc = makeServices(db, TODAY);
  const account = await svc.accounts.createAccount({ name: 'Water' });
  await svc.statements.record(account.id, { statement_date: '2026-12-01', due_date: '2026-12-21', total_due: 40 });
  const r = await svc.statements.record(account.id, { statement_date: '2026-11-01', due_date: '2026-11-21', total_due: 38 });
  assert.equal(r.historical, true);
  await assert.rejects(
    svc.statements.record(account.id, { statement_date: '2026-11-01', due_date: '2026-11-21', total_due: 38 }),
    (err) => err.status === 409
  );
});

// ─── Reports ──────────────────────────────────────────────────────────────────

test('reports count carried balances once and payments by payment date', async () => {
  const db = await makeDb();
  const svc = makeServices(db, TODAY);
  const { account_id } = await newFixedAccount(svc, { amount: 50, due: '2026-12-01' });
  await svc.accounts.runCycleJob(); // rolls into 2027-01-01 at $100
  await svc.accounts.recordPayment(account_id, { amount: 30, paid_on: '2026-12-19' });

  const billed = await dbGet(db, `SELECT SUM(COALESCE(cycle_charges, amount)) AS s FROM bills WHERE account_id = ?`, [account_id]);
  assert.equal(billed.s, 100); // 50 + 50, not 50 + 100

  // The $30 payment clears the oldest debt first: $50 carried in, $20 still past due.
  const pastDue = await svc.reports._pastDue();
  assert.equal(pastDue.total, 20);
  assert.equal(pastDue.account_count, 1);

  const trends = await svc.reports.getTrends();
  const sub = trends.subscriptions.find((s) => s.id === account_id);
  assert.equal(sub.amount, 50);
  assert.equal(sub.due_date, '2027-01-01');
});

test('a cycle paid after the statement date is absorbed so its payment is not double counted', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-01');
  const account = await svc.accounts.createAccount({ name: 'Duke', billing_mode: 'statement' });
  const first = await svc.statements.record(account.id, { statement_date: '2026-10-28', due_date: '2026-11-05', total_due: 98 });
  await svc.accounts.recordPayment(account.id, { amount: 98, paid_on: '2026-12-01' });
  assert.equal((await svc.accounts.getBill(first.bill_id)).status, 'paid');

  const r = await svc.statements.record(account.id, {
    statement_date: '2026-11-28', due_date: '2026-12-20', past_due_amount: 98, new_charges: 114, total_due: 212,
  });
  const bill = await svc.accounts.getBill(r.bill_id);
  assert.equal(bill.balance, 114);
  assert.equal((await svc.accounts.getBill(first.bill_id)).status, 'rolled_over');
});

test('changes: price changes, statements and payments after `since`, split payments counted once', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-01');
  const account = await svc.accounts.createAccount({ name: 'Vodafone', billing_mode: 'statement' });

  // Everything before `since` is old news.
  await dbRun(db, `INSERT INTO statements (account_id, statement_date, due_date, total_due, created_at)
                   VALUES (?, '2026-10-01', '2026-10-10', 70, '2026-11-01 10:00:00')`, [account.id]);

  const since = '2026-12-01T00:00:00.000Z';
  const st = await svc.statements.record(account.id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 88.06 });
  await svc.accounts.recordPayment(account.id, { amount: 40, paid_on: '2026-12-02' });
  await dbRun(db, `INSERT INTO bill_amount_history (bill_id, old_amount, new_amount) VALUES (?, 80.06, 88.06)`, [st.bill_id]);
  // A split payment: root + remainder row share split_of.
  const root = await dbGet(db, 'SELECT id FROM payments ORDER BY id DESC LIMIT 1');
  await dbRun(db, `INSERT INTO payments (account_id, bill_id, split_of, amount, paid_on) VALUES (?, ?, ?, 8.06, '2026-12-02')`,
    [account.id, st.bill_id, root.id]);
  // Pretend all of this happened after `since` (CURRENT_TIMESTAMP is real time).
  for (const t of ['statements', 'payments']) await dbRun(db, `UPDATE ${t} SET created_at = '2026-12-02 09:00:00' WHERE created_at > '2026-11-30'`);
  await dbRun(db, `UPDATE bill_amount_history SET changed_at = '2026-12-02 09:30:00'`);

  const { items } = await svc.reports.getChanges(since);
  const byType = (t) => items.filter((i) => i.type === t);
  assert.equal(byType('statement').length, 1);
  assert.equal(byType('statement')[0].amount, 88.06);
  assert.equal(byType('payment').length, 1, 'a split payment is one change');
  assert.equal(byType('payment')[0].amount, 48.06);
  assert.equal(byType('price').length, 1);
  assert.equal(items[0].type, 'price', 'newest first');
  assert.match(items[0].at, /Z$/);

  assert.equal((await svc.reports.getChanges(since)).truncated, false);

  const later = await svc.reports.getChanges('2026-12-03T00:00:00Z');
  assert.equal(later.items.length, 0);

  // More than one screen of changes: capped, and flagged so the UI says "and more".
  for (let i = 0; i < 25; i++) {
    await dbRun(db, `INSERT INTO payments (account_id, amount, paid_on, created_at) VALUES (?, 1, '2026-12-05', '2026-12-05 09:00:00')`, [account.id]);
  }
  const many = await svc.reports.getChanges(since);
  assert.equal(many.truncated, true);
  assert.ok(many.items.length <= 30);

  // This session's activity (from 12-05) can't crowd out earlier changes once
  // the caller passes its session start as `until`.
  const beforeSession = await svc.reports.getChanges(since, '2026-12-04T00:00:00Z');
  assert.equal(beforeSession.truncated, false);
  assert.equal(beforeSession.items.filter((i) => i.type === 'payment').length, 1);
  assert.equal(beforeSession.items.filter((i) => i.type === 'price').length, 1);
  await assert.rejects(svc.reports.getChanges(since, 'nope'), /until/);
  await assert.rejects(svc.reports.getChanges('not a date'), /ISO/);
  await assert.rejects(svc.reports.getChanges(undefined), /ISO/);
});

test('undo mark paid: removes the payment and the cycle it opened, and refuses once that cycle changed', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);

  const paid = await svc.bills.markPaid(id); // opens 2027-01-01
  assert.equal(paid.nextBillCreated, true);
  assert.ok(paid.nextBillId);
  await svc.bills.undoMarkPaid(id, paid.id, paid.nextBillId, paid.nextBillVersion);
  let bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.due_date, b.status, b.amount]), [['2026-12-01', 'pending', 50]]);
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 0);

  // Only a "mark paid" payment on this bill can be undone this way.
  await assert.rejects(svc.bills.undoMarkPaid(id, 9999), /not a "mark paid"/);

  // Once the opened cycle has money on it, Undo refuses and changes nothing.
  const again = await svc.bills.markPaid(id);
  await svc.accounts.recordPayment(account_id, { amount: 10, paid_on: '2026-11-26', bill_id: again.nextBillId });
  await assert.rejects(svc.bills.undoMarkPaid(id, again.id, again.nextBillId, again.nextBillVersion), /changed since/);
  bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => b.status), ['paid', 'partial']);
});

test('undo mark paid: refuses when the opened cycle was edited, or without its fingerprint', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);

  const paid = await svc.bills.markPaid(id);
  assert.match(paid.nextBillVersion, /^[0-9a-f]{32}$/);
  // A calendar sync or a reminder writing to the bill is not an edit.
  await dbRun(db, `UPDATE bills SET calendar_event_id = 'evt1', last_notified_at = '2026-11-25 10:00:00' WHERE id = ?`, [paid.nextBillId]);
  // Someone edits the new cycle's amount before pressing Undo.
  await dbRun(db, 'UPDATE bills SET amount = 75 WHERE id = ?', [paid.nextBillId]);
  await assert.rejects(svc.bills.undoMarkPaid(id, paid.id, paid.nextBillId, paid.nextBillVersion), /changed since/);
  await assert.rejects(svc.bills.undoMarkPaid(id, paid.id, paid.nextBillId), /changed since/);
  let bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.status, b.amount]), [['paid', 50], ['pending', 75]]);

  // Put the amount back: only the app-written columns differ, so Undo works.
  await dbRun(db, 'UPDATE bills SET amount = 50 WHERE id = ?', [paid.nextBillId]);
  await svc.bills.undoMarkPaid(id, paid.id, paid.nextBillId, paid.nextBillVersion);
  bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => b.status), ['pending']);
});

test('undo mark paid: an older bill or a one-off fee undoes without touching the newer cycle', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-11-25');
  const { id, account_id } = await newFixedAccount(svc);
  // A one-off fee on the same account (dated before the cycle).
  const { lastID: feeId } = await dbRun(db,
    `INSERT INTO bills (account_id, vendor, amount, due_date, recurring, status) VALUES (?, 'Netstream', 15, '2026-11-28', 'none', 'pending')`,
    [account_id]);

  const paid = await svc.bills.markPaid(feeId);
  assert.equal(paid.nextBillId, null, 'paying a fee opens no cycle');
  await svc.bills.undoMarkPaid(feeId, paid.id, paid.nextBillId, paid.nextBillVersion);
  const bills = await billsOf(db, account_id);
  assert.deepEqual(bills.map((b) => [b.id, b.status]), [[feeId, 'pending'], [id, 'pending']]);
});
