import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import ListView from './ListView';
import { monthFigures } from '../utils/billState';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TODAY = '2026-12-24';
// November's $50 rolled into December's bill ($80 own + $50 past due, unpaid).
const BILLS = [
  { id: 1, vendor: 'Netstream', amount: 50, due_date: '2026-11-10', status: 'rolled_over', superseded_by: 2 },
  { id: 2, vendor: 'Netstream', amount: 130, past_due_amount: 50, amount_paid: 0, due_date: '2026-12-10', status: 'pending' },
  { id: 3, vendor: 'Water', amount: 20, due_date: '2026-11-15', status: 'paid' },
];

function render(ui) {
  const el = document.createElement('div');
  const root = createRoot(el);
  act(() => root.render(ui));
  return { el, unmount: () => act(() => root.unmount()) };
}

test('the unpaid link shows the bills behind "still unpaid", rolled-over ones included', () => {
  const figures = monthFigures(BILLS, 2026, 10, TODAY);
  expect(figures.stillDue).toBe(50);

  const { el, unmount } = render(
    <ListView bills={BILLS} year={2026} month={10} todayStr={TODAY} isCurrentMonth={false}
      onBillClick={() => {}} request={{ state: 'unpaid', key: 1 }} />
  );
  expect(el.textContent).toContain('Still unpaid from November');
  const rows = el.querySelectorAll('.ledger-row');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('Netstream');
  expect(rows[0].textContent).toContain('Rolled over');
  expect(rows[0].querySelector('.ledger-row-amount').textContent.replace(/\s/g, '')).toContain('50');
  unmount();
});

test('in the unpaid view, amount sorting follows the amounts shown', () => {
  const bills = [
    ...BILLS,
    // $100 own charges, unpaid; it shows $100.
    { id: 4, vendor: 'Power', amount: 100, due_date: '2026-11-20', status: 'pending' },
    // $80 own + $50 carried in: only the $80 counts for November, so it shows $80.
    { id: 5, vendor: 'Phone', amount: 130, past_due_amount: 50, amount_paid: 0, due_date: '2026-11-05', status: 'pending' },
  ];
  const { el, unmount } = render(
    <ListView bills={bills} year={2026} month={10} todayStr={TODAY} isCurrentMonth={false}
      onBillClick={() => {}} request={{ state: 'unpaid', key: 1 }} />
  );
  const sort = el.querySelector('select[aria-label="Sort"]');
  act(() => {
    sort.value = 'amount:desc';
    sort.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const names = [...el.querySelectorAll('.ledger-row-name')].map((n) => n.firstChild.textContent);
  expect(names).toEqual(['Power', 'Phone', 'Netstream']);
  unmount();
});
