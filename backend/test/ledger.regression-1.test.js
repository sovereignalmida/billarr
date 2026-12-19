// Regression: ISSUE-001 — past due never shrank when paying toward it
// Found by /qa on 2026-12-19
// Report: .gstack/qa-reports/qa-report-localhost-2026-12-19.md
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, makeServices } = require('./helpers');

test('payments reduce the past-due portion first, everywhere it is reported', async () => {
  const db = await makeDb({
    legacyBills: [
      { vendor: 'Duke Energy', amount: 98.1, due_date: '2026-11-05', status: 'overdue' },
      { vendor: 'Duke Energy', amount: 114.3, due_date: '2026-12-05', status: 'pending' },
    ],
  });
  const svc = makeServices(db, '2026-12-19');
  const [account] = await svc.accounts.list();
  assert.equal(account.past_due, 98.1);

  await svc.accounts.recordPayment(account.id, { amount: 50 });
  let [after] = await svc.accounts.list();
  assert.equal(after.balance, 162.4);
  assert.equal(after.past_due, 48.1);
  assert.equal(after.open_bills[0].past_due_remaining, 48.1);
  assert.equal((await svc.reports._pastDue()).total, 48.1);

  // Paying past the carried amount clears past due entirely; the account no longer counts as behind.
  await svc.accounts.recordPayment(account.id, { amount: 60 });
  [after] = await svc.accounts.list();
  assert.equal(after.past_due, 0);
  const pd = await svc.reports._pastDue();
  assert.equal(pd.total, 0);
  assert.equal(pd.account_count, 0);
});
