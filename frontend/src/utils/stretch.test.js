import { buildPlans, stretchCandidates } from './stretch';

const TODAY = '2026-12-26';
const BILLS = [
  { id: 1, vendor: 'Power', amount: 60, balance: 60, due_date: '2026-12-05', status: 'overdue', at_risk: 1 },
  { id: 2, vendor: 'Phone', amount: 25, balance: 25, due_date: '2026-12-28', status: 'pending', late_fee: 10 },
  { id: 3, vendor: 'Gym', amount: 15, balance: 15, due_date: '2026-12-30', status: 'pending' },
  { id: 4, vendor: 'Internet', amount: 80, balance: 80, due_date: '2026-11-20', status: 'pending', late_fee: 8 },
  { id: 5, vendor: 'Rent', amount: 900, balance: 900, due_date: '2027-01-01', status: 'pending' },
  { id: 6, vendor: 'Paused', amount: 10, balance: 10, due_date: '2026-12-27', status: 'pending', on_hold: 1 },
  { id: 7, vendor: 'Water', amount: 20, balance: 0, due_date: '2026-12-10', status: 'paid' },
  { id: 8, vendor: 'Old', amount: 40, balance: 0, due_date: '2026-10-10', status: 'rolled_over', superseded_by: 4 },
];

const pays = (plan) => plan.items.map((i) => [i.bill.vendor, i.amount, i.full]);
const byKey = (r) => Object.fromEntries(r.plans.map((p) => [p.key, p]));

test('candidates: open, not on hold, overdue or due by month end', () => {
  expect(stretchCandidates(BILLS, TODAY).map((c) => c.bill.id)).toEqual([1, 2, 3, 4]);
  // An overdue bill's fee has already been charged: paying it now avoids nothing.
  expect(stretchCandidates(BILLS, TODAY).find((c) => c.bill.id === 4).avoidableFee).toBe(0);
  // Marked overdue by hand counts as overdue too.
  const flagged = stretchCandidates([{ ...BILLS[1], status: 'overdue' }], TODAY)[0];
  expect(flagged.overdue).toBe(true);
  expect(flagged.avoidableFee).toBe(0);
});

test('debt carried into a cycle due next month is overdue now, and only that part counts', () => {
  const bills = [
    { id: 1, vendor: 'Netstream', amount: 50, due_date: '2026-12-01', status: 'rolled_over', superseded_by: 2 },
    { id: 2, vendor: 'Netstream', amount: 100, balance: 100, past_due_amount: 50, past_due_remaining: 50,
      due_date: '2027-01-01', status: 'pending', late_fee: 9 },
    { id: 3, vendor: 'Rent', amount: 900, balance: 900, past_due_remaining: 0, due_date: '2027-01-01', status: 'pending' },
  ];
  const [c] = stretchCandidates(bills, TODAY);
  expect(stretchCandidates(bills, TODAY)).toHaveLength(1);
  expect(c.bill.id).toBe(2);
  expect(c.cents).toBe(5000);
  expect(c.overdue).toBe(true);
  expect(c.carried).toBe(true);
  expect(c.date).toBe('2026-12-01');
  expect(c.avoidableFee).toBe(0);

  // Paying the carried part covers it, but the bill isn't cleared.
  const r = buildPlans(bills, 50, { todayStr: TODAY });
  expect(r.coversAll).toBe(true);
  expect(r.plans[0].items[0]).toMatchObject({ amount: 50, full: true, carried: true });
  expect(r.plans[0].cleared).toBe(0);

  // Marked overdue by hand counts in full, even when due next month.
  const flagged = stretchCandidates([{ ...bills[2], status: 'overdue' }], TODAY);
  expect(flagged.map((x) => [x.cents, x.overdue, x.carried])).toEqual([[90000, true, false]]);
});

test('carried debt: ranks by its own age, and never ahead of bills that can be cleared', () => {
  const bills = [
    { id: 1, vendor: 'Netstream', amount: 40, due_date: '2026-11-28', status: 'rolled_over', superseded_by: 2 },
    { id: 2, vendor: 'Netstream', amount: 90, balance: 90, past_due_amount: 40, past_due_remaining: 40,
      due_date: '2026-12-28', status: 'pending' },
    { id: 3, vendor: 'Gym', amount: 30, balance: 30, due_date: '2026-12-20', status: 'overdue' },
    { id: 4, vendor: 'Power', amount: 5, due_date: '2026-12-01', status: 'rolled_over', superseded_by: 5 },
    { id: 5, vendor: 'Power', amount: 105, balance: 105, past_due_amount: 5, past_due_remaining: 5,
      due_date: '2027-01-01', status: 'pending' },
    { id: 6, vendor: 'Water', amount: 10, balance: 10, due_date: '2026-12-29', status: 'pending' },
  ];
  const p = byKey(buildPlans(bills, 200, { todayStr: TODAY }));
  // November's debt sits in the Dec 28 bill, so it comes before Gym (Dec 20).
  expect(p.oldest.items.map((i) => i.bill.vendor)).toEqual(['Netstream', 'Power', 'Gym', 'Water']);
  expect(p.cutoffs.items.slice(0, 3).map((i) => i.bill.vendor)).toEqual(['Netstream', 'Power', 'Gym']);
  // With $10, clear Water rather than pay Power's $5 of carried debt.
  expect(pays(byKey(buildPlans(bills, 10, { todayStr: TODAY })).most)).toEqual([['Water', 10, true]]);
});

test('carried debt is as old as the oldest cycle still owing, not one already paid off', () => {
  const bills = [
    { id: 1, vendor: 'Netstream', amount: 50, due_date: '2026-10-01', status: 'rolled_over', superseded_by: 2 },
    { id: 2, vendor: 'Netstream', amount: 50, due_date: '2026-11-01', status: 'rolled_over', superseded_by: 3 },
    { id: 3, vendor: 'Netstream', amount: 160, amount_paid: 90, balance: 70, past_due_amount: 100, past_due_remaining: 10,
      due_date: '2026-12-01', status: 'partial' },
  ];
  expect(stretchCandidates(bills, TODAY)[0].date).toBe('2026-11-01');
});

test('a plan never pays more bills than one request allows', () => {
  const many = Array.from({ length: 105 }, (_, i) => ({
    id: i + 1, vendor: `B${i}`, amount: 1, balance: 1, due_date: '2026-12-27', status: 'pending',
  }));
  const r = buildPlans(many, 500, { todayStr: TODAY });
  expect(r.coversAll).toBe(false);
  for (const p of r.plans) expect(p.items.length).toBeLessThanOrEqual(100);
  expect(r.plans[0].total).toBe(100);
});

test('four plans for $100, no partial payments', () => {
  const r = buildPlans(BILLS, 100, { todayStr: TODAY });
  expect(r.count).toBe(4);
  expect(r.owed).toBe(180);
  expect(r.coversAll).toBe(false);
  const p = byKey(r);
  // Oldest first skips Power ($60) once only $20 is left, and pays Gym instead.
  expect(pays(p.oldest)).toEqual([['Internet', 80, true], ['Gym', 15, true]]);
  expect(p.oldest.left).toBe(5);
  expect(p.oldest.feesAvoided).toBe(0);
  expect(pays(p.most)).toEqual([['Gym', 15, true], ['Phone', 25, true], ['Power', 60, true]]);
  expect(p.most.cleared).toBe(3);
  expect(p.most.feesAvoided).toBe(10);
  expect(pays(p.cutoffs)).toEqual([['Power', 60, true], ['Phone', 25, true], ['Gym', 15, true]]);
  expect(p.cutoffs.sameAs).toBe('most');
  expect(pays(p.fees)[0]).toEqual(['Phone', 25, true]);
  expect(p.fees.total).toBeLessThanOrEqual(100);
  for (const plan of r.plans) expect(plan.total + plan.left).toBeCloseTo(100);
});

test('partial payments: only the first bill that does not fit gets what is left', () => {
  const p = byKey(buildPlans(BILLS, 100, { partial: true, todayStr: TODAY }));
  expect(pays(p.oldest)).toEqual([['Internet', 80, true], ['Power', 20, false]]);
  expect(p.oldest.left).toBe(0);
  expect(p.oldest.cleared).toBe(1);
});

test('fewest late fees picks the set that saves the most, not the first that fits', () => {
  const bills = [
    { id: 1, vendor: 'Big', amount: 90, balance: 90, due_date: '2026-12-27', status: 'pending', late_fee: 15 },
    { id: 2, vendor: 'A', amount: 50, balance: 50, due_date: '2026-12-28', status: 'pending', late_fee: 10 },
    { id: 3, vendor: 'B', amount: 50, balance: 50, due_date: '2026-12-29', status: 'pending', late_fee: 10 },
  ];
  const p = byKey(buildPlans(bills, 100, { todayStr: TODAY }));
  expect(pays(p.fees)).toEqual([['A', 50, true], ['B', 50, true]]);
  expect(p.fees.feesAvoided).toBe(20);
  expect(p.fees.feesAhead).toBe(15);
});

test('cents stay exact and a budget that covers everything says so', () => {
  const bills = [
    { id: 1, vendor: 'A', amount: 0.1, balance: 0.1, due_date: '2026-12-27', status: 'pending' },
    { id: 2, vendor: 'B', amount: 0.2, balance: 0.2, due_date: '2026-12-28', status: 'pending' },
  ];
  const r = buildPlans(bills, 0.3, { todayStr: TODAY });
  expect(r.coversAll).toBe(true);
  expect(r.plans[0].total).toBe(0.3);
  expect(r.plans[0].left).toBe(0);
  expect(buildPlans(bills, 0, { todayStr: TODAY }).plans[0].items).toEqual([]);
});
