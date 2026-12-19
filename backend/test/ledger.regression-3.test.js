// Regression: ISSUE-006 — bill typed without account info split a vendor into a duplicate account
// Found by /qa on 2026-12-19
// Report: .gstack/qa-reports/qa-report-localhost-2026-12-19.md
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, makeServices } = require('./helpers');

test('a blank account info joins the vendor\'s only account and carries its balance', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const first = await svc.bills.create({ vendor: 'Duke Energy', account_info: 'Acct 0012-4821', amount: 82.4, due_date: '2027-01-10', recurring: 'monthly' });
  const second = await svc.bills.create({ vendor: 'duke energy ', amount: 170, due_date: '2027-02-10', recurring: 'monthly', cycle_mode: 'new', includes_past_due: true });
  assert.equal(second.account_id, first.account_id);
  const accounts = await svc.accounts.list();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].open_bills.length, 1);
  assert.equal(accounts[0].balance, 170);
  assert.equal(accounts[0].past_due, 82.4);
});

test('a blank account info stays separate when the vendor has several accounts', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  await svc.bills.create({ vendor: 'Chase', account_info: 'card 1111', amount: 40, due_date: '2027-01-10', recurring: 'monthly' });
  await svc.bills.create({ vendor: 'Chase', account_info: 'card 2222', amount: 60, due_date: '2027-01-12', recurring: 'monthly' });
  const r = await svc.bills.create({ vendor: 'Chase', amount: 25, due_date: '2027-01-15', recurring: 'monthly' });
  const accounts = await svc.accounts.list();
  assert.equal(accounts.length, 3);
  assert.ok(accounts.find((a) => a.id === r.account_id && !a.account_info));
});

test('a different account info never joins another account', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const a = await svc.bills.create({ vendor: 'Chase', account_info: 'card 1111', amount: 40, due_date: '2027-01-10', recurring: 'monthly' });
  const b = await svc.bills.create({ vendor: 'Chase', account_info: 'card 9999', amount: 60, due_date: '2027-01-12', recurring: 'monthly' });
  assert.notEqual(a.account_id, b.account_id);
});
