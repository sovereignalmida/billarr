import { dueState, stateLabel, monthFigures, summaryParts, countWord } from './billState';
import { visitSince, commitVisit } from './lastVisit';

const TODAY = '2026-12-24';
const bill = (o) => ({ id: Math.random(), vendor: 'X', amount: 10, due_date: TODAY, status: 'pending', ...o });

test('bill states: overdue, due soon (7 days), upcoming, paid', () => {
  expect(dueState(bill({ due_date: '2026-12-15' }), TODAY)).toBe('overdue');
  expect(dueState(bill({ due_date: '2026-12-15', status: 'partial' }), TODAY)).toBe('overdue');
  expect(dueState(bill({ due_date: '2026-12-31' }), TODAY)).toBe('due-soon');
  expect(dueState(bill({ due_date: '2027-01-01' }), TODAY)).toBe('upcoming');
  expect(dueState(bill({ due_date: '2026-12-15', status: 'paid' }), TODAY)).toBe('paid');
  expect(dueState(bill({ status: 'rolled_over' }), TODAY)).toBe('rolled_over');
});

test('state labels are words, not colors', () => {
  expect(stateLabel(bill({ due_date: '2026-12-19' }), TODAY)).toBe('Overdue 5 days');
  expect(stateLabel(bill({ due_date: '2026-12-23' }), TODAY)).toBe('Overdue 1 day');
  expect(stateLabel(bill({ due_date: TODAY }), TODAY)).toBe('Due today');
  expect(stateLabel(bill({ due_date: '2026-12-25' }), TODAY)).toBe('Tomorrow');
  expect(stateLabel(bill({ due_date: '2026-12-28', status: 'partial' }), TODAY)).toBe('Partly paid · in 4 days');
});

test('month figures count each cycle once and overdue across months', () => {
  const bills = [
    bill({ id: 1, amount: 100, due_date: '2026-12-01', status: 'paid', balance: 0 }),
    bill({ id: 2, amount: 40, due_date: '2026-12-15', balance: 40 }),          // overdue
    bill({ id: 3, amount: 60, due_date: '2026-12-28', balance: 60 }),          // due soon
    bill({ id: 4, amount: 25, due_date: '2026-11-20', balance: 25 }),          // overdue, last month
    bill({ id: 5, amount: 99, due_date: '2027-01-10', balance: 99 }),          // next month
  ];
  const f = monthFigures(bills, 2026, 11, TODAY);
  expect(f.total).toBe(200);
  expect(f.stillDue).toBe(100);
  expect(f.paid).toBe(100);
  expect(f.overdueCount).toBe(2);
  expect(f.overdueAmount).toBe(65);
  expect(f.dueSoonCount).toBe(1);
});

test('summary sentence: current, past, future and all-paid months', () => {
  const base = { billCount: 3, stillDue: 100, overdueCount: 1, dueSoonCount: 3 };
  const now = summaryParts(base, { year: 2026, month: 11, todayStr: TODAY,
    priceChange: { vendor: 'Vodafone ', old_amount: 80.06, new_amount: 88.06 } });
  expect(now.lead).toEqual({ amount: 100, text: ' still due in December.' });
  expect(now.clauses.map((c) => c.text)).toEqual(['One overdue', 'three due this week', 'Vodafone went up $8.00']);

  const past = summaryParts({ ...base, overdueCount: 0 }, { year: 2026, month: 10, todayStr: TODAY });
  expect(past.lead.text).toBe(' still unpaid from November.');
  expect(past.clauses).toEqual([]); // "this week" only applies to the current month

  expect(summaryParts({ ...base, stillDue: 0, overdueCount: 0 }, { year: 2026, month: 11, todayStr: TODAY }).lead.text)
    .toBe('Everything for December is paid.');
  expect(summaryParts({ billCount: 0, stillDue: 0, overdueCount: 0, dueSoonCount: 0 }, { year: 2027, month: 0, todayStr: TODAY }).lead.text)
    .toBe('No bills in January.');
  expect(countWord(12)).toBe('12');
});

test('last visit: one `since` per user and session, stored only once committed', () => {
  localStorage.clear(); sessionStorage.clear();
  const first = visitSince('user-1', new Date('2026-12-24T10:00:00Z'));
  expect(first).toEqual({ since: '2026-12-17T10:00:00.000Z', firstVisit: true, sessionStart: '2026-12-24T10:00:00.000Z' });
  // Not committed (the changes never loaded): the next session still starts from a week ago.
  sessionStorage.clear();
  expect(visitSince('user-1', new Date('2026-12-24T10:30:00Z')).firstVisit).toBe(true);
  const visit = visitSince('user-1', new Date('2026-12-24T10:30:00Z'));
  commitVisit('user-1', visit);
  // Same session: unchanged even though the stored visit moved.
  expect(visitSince('user-1', new Date('2026-12-24T11:00:00Z'))).toEqual(visit);
  // Another user on this browser has their own last visit.
  expect(visitSince('user-2', new Date('2026-12-24T11:00:00Z')).firstVisit).toBe(true);
  // Next session: since = the committed visit.
  sessionStorage.clear();
  expect(visitSince('user-1', new Date('2026-12-26T09:00:00Z')))
    .toEqual({ since: '2026-12-24T10:30:00.000Z', firstVisit: false, sessionStart: '2026-12-26T09:00:00.000Z' });
});
