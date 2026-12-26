import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import Stretch from './Stretch';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TODAY = '2026-12-26';
const BILLS = [
  { id: 1, vendor: 'Power', amount: 60, balance: 60, due_date: '2026-12-05', status: 'overdue' },
  { id: 2, vendor: 'Phone', amount: 25, balance: 25, due_date: '2026-12-28', status: 'pending', late_fee: 10 },
];

function render(ui) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(ui));
  return { el, unmount: () => { act(() => root.unmount()); el.remove(); } };
}

function type(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('shows nothing when no bill is due this month', () => {
  const { el, unmount } = render(<Stretch bills={[]} todayStr={TODAY} apiUrl="" onAuthError={() => {}} onPaid={() => {}} />);
  expect(el.textContent).toBe('');
  unmount();
});

test('typing an amount shows four plans; Pay these posts that plan', async () => {
  const calls = [];
  global.fetch = jest.fn((url, opts) => {
    calls.push([url, JSON.parse(opts.body)]);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ payments: [{ bill_id: 2 }], total: 25 }) });
  });
  const onPaid = jest.fn();
  const { el, unmount } = render(<Stretch bills={BILLS} todayStr={TODAY} apiUrl="/x" onAuthError={() => {}} onPaid={onPaid} />);
  expect(el.textContent).toContain('2 bills overdue or due this month');

  type(el.querySelector('input[type="number"]'), '30');
  const plans = el.querySelectorAll('.stretch-plan');
  expect(plans).toHaveLength(4);
  expect([...plans].map((p) => p.querySelector('h3').textContent))
    .toEqual(['Oldest first', 'Clear the most bills', 'Avoid cutoffs', 'Fewest late fees']);
  // $30 can't cover Power ($60), so oldest first pays Phone.
  expect(plans[0].textContent).toContain('Phone');
  expect(plans[0].textContent).not.toContain('Power');

  await act(async () => { plans[0].querySelector('button').click(); });
  expect(calls).toEqual([['/x/api/stretch/pay', { payments: [{ bill_id: 2, amount: 25 }] }]]);
  expect(onPaid).toHaveBeenCalledTimes(1);
  unmount();
});
