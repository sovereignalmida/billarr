const test = require('node:test');
const assert = require('node:assert/strict');
const { dbAll, dbRun } = require('../db');
const { makeDb, makeServices } = require('./helpers');

async function twoBills(svc) {
  const a = await svc.bills.create({ vendor: 'Netstream', amount: 50, due_date: '2026-12-01', recurring: 'monthly' });
  const b = await svc.bills.create({ vendor: 'Water', amount: 30, due_date: '2026-12-20', recurring: 'none' });
  return { a, b };
}

test('late fee: accounts store it, validate it, and bills carry it with at_risk', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { a } = await twoBills(svc);
  assert.deepEqual(await svc.accounts.validateAccount({ late_fee: -1 }, { partial: true }), ['late_fee must be a non-negative number']);
  assert.deepEqual(await svc.accounts.validateAccount({ late_fee: '' }, { partial: true }), []);
  await svc.accounts.updateAccount(a.account_id, { late_fee: '12.5', at_risk: 1 });
  const bill = (await svc.bills.getAll()).find((x) => x.id === a.id);
  assert.equal(bill.late_fee, 12.5);
  assert.equal(bill.at_risk, 1);
  await svc.accounts.updateAccount(a.account_id, { late_fee: '' });
  assert.equal((await svc.accounts.getAccount(a.account_id)).late_fee, null);
  const created = await svc.accounts.createAccount({ name: 'Gym', late_fee: 5 });
  assert.equal(created.late_fee, 5);
});

test('pay plan: pays each bill the planned amount as plan payments; undo removes them all', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { a, b } = await twoBills(svc);

  const r = await svc.accounts.payPlan([{ bill_id: a.id, amount: 50 }, { bill_id: b.id, amount: 10 }]);
  assert.equal(r.total, 60);
  assert.equal(r.payments.length, 2);
  const payments = await dbAll(db, 'SELECT * FROM payments ORDER BY id');
  assert.deepEqual(payments.map((p) => [p.bill_id, p.amount, p.source]), [[a.id, 50, 'plan'], [b.id, 10, 'plan']]);
  let bills = await svc.bills.getAll();
  assert.equal(bills.find((x) => x.id === a.id).status, 'paid');
  assert.equal(bills.find((x) => x.id === b.id).status, 'partial');
  const opened = r.payments[0].nextBillId;
  assert.ok(opened, 'paying the monthly bill opens its next cycle');

  const undo = await svc.accounts.undoPlan(r.payments.map((p) => ({
    bill_id: p.bill_id, payment_id: p.payment_id, next_bill_id: p.nextBillId, next_bill_version: p.nextBillVersion,
  })));
  assert.deepEqual(undo, { undone: 2, kept: [] });
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 0);
  bills = await svc.bills.getAll();
  assert.deepEqual(bills.map((x) => [x.vendor, x.status]).sort(), [['Netstream', 'pending'], ['Water', 'pending']]);
});

test('pay plan: a stale plan pays nothing', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { a, b } = await twoBills(svc);
  await svc.bills.markPaid(b.id);
  await assert.rejects(svc.accounts.payPlan([{ bill_id: a.id, amount: 50 }, { bill_id: b.id, amount: 30 }]), /already settled/);
  await assert.rejects(svc.accounts.payPlan([{ bill_id: a.id, amount: 60 }]), /less left to pay/);
  await dbRun(db, 'UPDATE bills SET on_hold = 1 WHERE id = ?', [a.id]);
  await assert.rejects(svc.accounts.payPlan([{ bill_id: a.id, amount: 50 }]), /on hold/);
  await assert.rejects(svc.accounts.payPlan([]), /at least one/);
  await assert.rejects(svc.accounts.payPlan([{ bill_id: a.id, amount: 1 }, { bill_id: a.id, amount: 1 }]), /only once/);
  await assert.rejects(svc.accounts.payPlan([{ bill_id: a.id, amount: 0 }]), /positive/);
  const plan = (await dbAll(db, `SELECT * FROM payments WHERE source = 'plan'`));
  assert.equal(plan.length, 0);
});

test('undo plan: keeps a payment whose next bill was edited, undoes the rest', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { a, b } = await twoBills(svc);
  const r = await svc.accounts.payPlan([{ bill_id: a.id, amount: 50 }, { bill_id: b.id, amount: 30 }]);
  await dbRun(db, 'UPDATE bills SET amount = 99 WHERE id = ?', [r.payments[0].nextBillId]);
  const undo = await svc.accounts.undoPlan(r.payments.map((p) => ({
    bill_id: p.bill_id, payment_id: p.payment_id, next_bill_id: p.nextBillId, next_bill_version: p.nextBillVersion,
  })));
  assert.equal(undo.undone, 1);
  assert.equal(undo.kept.length, 1);
  assert.equal(undo.kept[0].bill_id, a.id);
  assert.match(undo.kept[0].reason, /changed since/);
  const left = await dbAll(db, 'SELECT bill_id FROM payments');
  assert.deepEqual(left.map((p) => p.bill_id), [a.id]);
});

test('undo plan: only removes plan payments; mark paid undo also accepts plan payments', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { b } = await twoBills(svc);
  const quick = await svc.bills.markPaid(b.id);
  const undo = await svc.accounts.undoPlan([{ bill_id: b.id, payment_id: quick.id }]);
  assert.equal(undo.undone, 0);
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 1);

  await svc.bills.undoMarkPaid(b.id, quick.id);
  const plan = await svc.accounts.payPlan([{ bill_id: b.id, amount: 30 }]);
  await svc.bills.undoMarkPaid(b.id, plan.payments[0].payment_id);
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 0);
});

test('deleting a bill keeps a partial plan payment, moved like any payment you made', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-10');
  const { b } = await twoBills(svc);
  await svc.accounts.payPlan([{ bill_id: b.id, amount: 10 }]);
  await svc.bills.delete(b.id);
  const left = await dbAll(db, `SELECT bill_id, amount, source FROM payments`);
  assert.deepEqual(left, [{ bill_id: null, amount: 10, source: 'plan' }]);
});

test('pay plan: paying a one-off first does not roll the cycle the plan also pays', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-26');
  const cycle = await svc.bills.create({ vendor: 'Netstream', amount: 50, due_date: '2026-12-01', recurring: 'monthly' });
  const fee = await svc.bills.create({ vendor: 'Netstream', amount: 10, due_date: '2026-12-15', recurring: 'none', account_id: cycle.account_id });

  const r = await svc.accounts.payPlan([{ bill_id: fee.id, amount: 10 }, { bill_id: cycle.id, amount: 50 }]);
  assert.equal(r.total, 60);
  assert.deepEqual(r.payments.map((p) => [p.bill_id, p.amount]), [[fee.id, 10], [cycle.id, 50]]);
  const bills = await svc.bills.getAll();
  assert.equal(bills.find((b) => b.id === cycle.id).status, 'paid');
  assert.equal(bills.find((b) => b.id === fee.id).status, 'paid');
  // The January cycle opened because December got paid: Undo takes it back too.
  assert.ok(r.payments[1].nextBillId);
  assert.equal(r.payments[0].nextBillId, null);
  const undo = await svc.accounts.undoPlan(r.payments.map((p) => ({
    bill_id: p.bill_id, payment_id: p.payment_id, next_bill_id: p.nextBillId, next_bill_version: p.nextBillVersion,
  })));
  assert.deepEqual(undo, { undone: 2, kept: [] });
  assert.deepEqual((await svc.bills.getAll()).map((b) => [b.due_date, b.status]), [['2026-12-01', 'pending'], ['2026-12-15', 'pending']]);
});

test('undo plan: a partial payment that let the cycle roll over undoes cleanly', async () => {
  const db = await makeDb();
  const svc = makeServices(db, '2026-12-26');
  const cycle = await svc.bills.create({ vendor: 'Netstream', amount: 50, due_date: '2026-12-01', recurring: 'monthly' });
  const r = await svc.accounts.payPlan([{ bill_id: cycle.id, amount: 20 }]);
  let bills = await svc.bills.getAll();
  const jan = bills.find((b) => b.due_date === '2027-01-01');
  assert.ok(jan, 'the December cycle rolled into January');
  assert.equal(jan.balance, 80);
  assert.equal(r.payments[0].nextBillId, null);

  const undo = await svc.accounts.undoPlan([{ bill_id: cycle.id, payment_id: r.payments[0].payment_id }]);
  assert.deepEqual(undo, { undone: 1, kept: [] });
  bills = await svc.bills.getAll();
  assert.equal(bills.find((b) => b.id === jan.id).balance, 100);
  assert.equal((await dbAll(db, 'SELECT * FROM payments')).length, 0);
});
