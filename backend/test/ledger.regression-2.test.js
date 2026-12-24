// Regression: ISSUE-003 — statement with blank "past due" invented a past-due amount
// Found by /qa on 2026-12-19
// Report: .gstack/qa-reports/qa-report-localhost-2026-12-19.md
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, makeServices } = require('./helpers');

async function setup() {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  // Dec 5 bill $212.40, paid with $250 → Dec paid, Jan 5 cycle auto-opens with $37.60 credit.
  const { account_id } = await svc.bills.create({ vendor: 'Duke', amount: 212.4, due_date: '2026-12-05', recurring: 'monthly' });
  await svc.accounts.updateAccount(account_id, { expected_amount: 114.3 });
  await svc.accounts.recordPayment(account_id, { amount: 250, paid_on: '2026-12-19' });
  return { svc, account_id };
}

test('statement derives past due from previous balance minus payments when the field is blank', async () => {
  const { svc, account_id } = await setup();
  const r = await svc.statements.record(account_id, {
    statement_date: '2026-12-19', due_date: '2027-01-10', total_due: 82.4,
    new_charges: 120, previous_balance: 212.4, payments_received: 250,
  });
  const bill = await svc.accounts.getBill(r.bill_id);
  assert.equal(bill.amount, 82.4);
  assert.equal(bill.past_due_amount, 0);
  assert.equal((await svc.accounts.list())[0].past_due, 0);
});

test('a not-yet-due cycle Billkeep opened itself is not counted as past due', async () => {
  const { svc, account_id } = await setup();
  const r = await svc.statements.record(account_id, { statement_date: '2026-12-19', due_date: '2027-01-10', total_due: 82.4 });
  assert.equal((await svc.accounts.getBill(r.bill_id)).past_due_amount, 0);
});

test('a genuinely overdue cycle still counts as past due, capped at the statement total', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { account_id } = await svc.bills.create({ vendor: 'Gas', amount: 98, due_date: '2026-11-05', recurring: 'none' });
  const r = await svc.statements.record(account_id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 212 });
  assert.equal((await svc.accounts.getBill(r.bill_id)).past_due_amount, 98);

  const db2 = await makeDb();
  const svc2 = makeServices(db2, '2026-12-19');
  const g = await svc2.bills.create({ vendor: 'Gas', amount: 98, due_date: '2026-11-05', recurring: 'none' });
  const r2 = await svc2.statements.record(g.account_id, { statement_date: '2026-11-28', due_date: '2026-12-20', total_due: 60 });
  assert.equal((await svc2.accounts.getBill(r2.bill_id)).past_due_amount, 60);
});
