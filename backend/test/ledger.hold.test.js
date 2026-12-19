// Pause (on_hold) and snooze from main, running on the accounts ledger.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, makeServices } = require('./helpers');

test('a paused series does not open its next cycle when paid', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { id, account_id } = await svc.bills.create({ vendor: 'Gym', amount: 40, due_date: '2026-12-20', recurring: 'monthly' });
  const bill = await svc.bills.getById(id);
  await svc.bills.update(id, { ...bill, on_hold: true }, bill);
  const held = await svc.bills.getById(id);
  assert.equal(held.on_hold, 1);
  const { nextBillCreated } = await svc.bills.update(id, { ...held, status: 'paid' }, held);
  assert.equal(nextBillCreated, false);
  const detail = await svc.accounts.detail(account_id);
  assert.equal(detail.bills.length, 1);
  assert.equal(detail.bills[0].status, 'paid');
});

test('the cycle job skips a paused unpaid series', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2027-01-10');
  const { id, account_id } = await svc.bills.create({ vendor: 'Gym', amount: 40, due_date: '2026-12-20', recurring: 'monthly' });
  const bill = await svc.bills.getById(id);
  await svc.bills.update(id, { ...bill, on_hold: true }, bill);
  await svc.accounts.runCycleJob();
  assert.equal((await svc.accounts.detail(account_id)).bills.length, 1);

  const held = await svc.bills.getById(id);
  await svc.bills.update(id, { ...held, on_hold: false }, held);
  await svc.accounts.runCycleJob();
  const bills = (await svc.accounts.detail(account_id)).bills;
  assert.equal(bills.length, 2);
  assert.equal(bills.find((b) => b.id !== id).past_due_amount, 40);
});

test('snooze and hold survive an edit that does not mention them', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-19');
  const { id } = await svc.bills.create({ vendor: 'Gym', amount: 40, due_date: '2026-12-20', recurring: 'monthly', on_hold: true });
  let bill = await svc.bills.getById(id);
  assert.equal(bill.on_hold, 1);
  await svc.bills.update(id, { ...bill, snoozed_until: '2026-12-22' }, bill);
  bill = await svc.bills.getById(id);
  const { on_hold, snoozed_until, ...rest } = bill;
  await svc.bills.update(id, { ...rest, amount: 45 }, bill);
  bill = await svc.bills.getById(id);
  assert.equal(bill.amount, 45);
  assert.equal(bill.on_hold, 1);
  assert.equal(bill.snoozed_until, '2026-12-22');
});
