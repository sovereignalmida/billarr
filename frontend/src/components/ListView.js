import React, { useState, useEffect } from 'react';
import { MONTH_NAMES, fmt } from '../utils/dates';
import { pastDueLeft, outstandingCharges } from '../utils/ledger';
import { dueState, stateLabel, shownAmount } from '../utils/billState';
import Money from './Money';
import './ListView.css';

const INITIAL_FILTER = { state: '', category: '', paymentMethod: '', sortBy: 'due_date', sortDir: 'asc' };

const shortDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const monthPrefix = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;

/**
 * The month's bills as rows, grouped by what needs you (DESIGN.md: Layout).
 * In the current month: Needs attention (overdue from any month, plus
 * anything due within 7 days), Later in the month, Paid. Other months:
 * Open and Paid.
 */
const ListView = ({ bills, year, month, todayStr, isCurrentMonth, selectedBill, onBillClick, request }) => {
  const [filter, setFilter] = useState(() => (request ? { ...INITIAL_FILTER, state: request.state } : INITIAL_FILTER));

  // A summary link asked for a status: show it, and drop filters that could hide it.
  useEffect(() => {
    if (request) setFilter((f) => ({ ...INITIAL_FILTER, sortBy: f.sortBy, sortDir: f.sortDir, state: request.state }));
  }, [request]);
  const setField = (field, value) => setFilter((f) => ({ ...f, [field]: value }));
  const hasActiveFilter = filter.state || filter.category || filter.paymentMethod;

  const prefix = monthPrefix(year, month);
  // 'unpaid' is what the summary's "still due" figure counts: each bill's own
  // unpaid charges, including a cycle that rolled into a later bill.
  const unpaidMode = filter.state === 'unpaid';
  const outstanding = unpaidMode ? outstandingCharges(bills) : null;
  const unpaidShare = (b) => (outstanding ? outstanding.get(b.id) || 0 : 0);
  const showRolled = filter.state === 'rolled_over' || unpaidMode;
  const matches = (b) => (!filter.state || (unpaidMode ? unpaidShare(b) > 0.005 : dueState(b, todayStr) === filter.state))
    && (!filter.category || b.category === filter.category)
    && (!filter.paymentMethod || b.payment_method === filter.paymentMethod)
    && (showRolled || b.status !== 'rolled_over');

  const sorter = (a, b) => {
    let av = a[filter.sortBy];
    let bv = b[filter.sortBy];
    if (filter.sortBy === 'amount') { const amt = unpaidMode ? unpaidShare : shownAmount; av = amt(a); bv = amt(b); }
    if (filter.sortBy === 'vendor') { av = String(av).toLowerCase(); bv = String(bv).toLowerCase(); }
    if (av < bv) return filter.sortDir === 'asc' ? -1 : 1;
    if (av > bv) return filter.sortDir === 'asc' ? 1 : -1;
    return 0;
  };

  const inMonth = bills.filter((b) => b.due_date.startsWith(prefix) && matches(b));
  const groups = [];
  if (unpaidMode) {
    groups.push([`Still unpaid from ${MONTH_NAMES[month]}`, inMonth]);
  } else if (isCurrentMonth) {
    // Overdue and due-soon bills from any month belong here: they need you now.
    const attention = bills.filter((b) => matches(b) && ['overdue', 'due-soon'].includes(dueState(b, todayStr)));
    const ids = new Set(attention.map((b) => b.id));
    groups.push(['Needs attention', attention]);
    groups.push([`Later in ${MONTH_NAMES[month]}`, inMonth.filter((b) => !ids.has(b.id) && dueState(b, todayStr) === 'upcoming')]);
    groups.push(['Paid', inMonth.filter((b) => !ids.has(b.id) && ['paid', 'rolled_over'].includes(dueState(b, todayStr)))]);
  } else {
    groups.push(['Open', inMonth.filter((b) => !['paid', 'rolled_over'].includes(dueState(b, todayStr)))]);
    groups.push(['Paid', inMonth.filter((b) => ['paid', 'rolled_over'].includes(dueState(b, todayStr)))]);
  }
  const shownGroups = groups.map(([title, rows]) => [title, [...rows].sort(sorter)]).filter(([, rows]) => rows.length > 0);

  const uniqueSorted = (arr) => [...new Set(arr.filter(Boolean))].sort();

  return (
    <div className="list-view">
      <div className="list-filters">
        <select value={filter.state} onChange={(e) => setField('state', e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          <option value="unpaid">Unpaid</option>
          <option value="overdue">Overdue</option>
          <option value="due-soon">Due soon</option>
          <option value="upcoming">Upcoming</option>
          <option value="paid">Paid</option>
          <option value="rolled_over">Rolled over</option>
        </select>
        <select value={filter.category} onChange={(e) => setField('category', e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {uniqueSorted(bills.map((b) => b.category)).map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={filter.paymentMethod} onChange={(e) => setField('paymentMethod', e.target.value)} aria-label="Payment method">
          <option value="">All payment methods</option>
          {uniqueSorted(bills.map((b) => b.payment_method)).map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <select
          value={`${filter.sortBy}:${filter.sortDir}`}
          onChange={(e) => { const [sortBy, sortDir] = e.target.value.split(':'); setFilter((f) => ({ ...f, sortBy, sortDir })); }}
          aria-label="Sort"
        >
          <option value="due_date:asc">Due date, soonest first</option>
          <option value="due_date:desc">Due date, latest first</option>
          <option value="amount:desc">Amount, largest first</option>
          <option value="amount:asc">Amount, smallest first</option>
          <option value="vendor:asc">Vendor A–Z</option>
          <option value="vendor:desc">Vendor Z–A</option>
        </select>
        {hasActiveFilter && (
          <button className="btn-ghost" onClick={() => setFilter((f) => ({ ...f, state: '', category: '', paymentMethod: '' }))}>
            Clear filters
          </button>
        )}
      </div>

      {shownGroups.length === 0 ? (
        <div className="empty-state">
          <p>
            {bills.length === 0
              ? 'No bills yet. Add your first one, or forward a bill email to your Billkeep mailbox.'
              : hasActiveFilter ? 'No bills match these filters.' : `No bills in ${MONTH_NAMES[month]}.`}
          </p>
        </div>
      ) : (
        <div className="ledger-rows">
          {shownGroups.map(([title, rows]) => (
            <section key={title} className="ledger-group" aria-label={title}>
              <h2 className="ledger-group-title">{title}</h2>
              {rows.map((bill) => (
                <BillRow
                  key={bill.id} bill={bill} todayStr={todayStr} selected={selectedBill?.id === bill.id} onClick={() => onBillClick(bill)}
                  amount={unpaidMode ? unpaidShare(bill) : undefined}
                />
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  );
};

/** One bill as a ledger row. Also used by Expenses, where projected cycles are estimates. */
export function BillRow({ bill, todayStr, selected, onClick, amount }) {
  const state = bill._projected ? 'projected' : dueState(bill, todayStr);
  // Estimates are only the cycle's own charges: no carried debt, no snooze.
  const real = !bill._projected;
  const pastDue = real ? pastDueLeft(bill) : 0;
  const details = [
    bill.category,
    bill.payment_method,
    pastDue > 0.005 ? `includes ${fmt(pastDue)} past due` : null,
    real && bill.on_hold ? 'on hold' : null,
    real && bill.snoozed_until && bill.snoozed_until >= todayStr ? `snoozed until ${shortDate(bill.snoozed_until)}` : null,
  ].filter(Boolean);

  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag type={onClick ? 'button' : undefined} className={`ledger-row ${state} ${selected ? 'selected' : ''} ${onClick ? '' : 'static'}`} onClick={onClick}>
      <span className="ledger-row-date">{shortDate(bill.due_date)}</span>
      <span className="ledger-row-name">
        {bill.vendor}
        {details.length > 0 && <small>{details.join(' · ')}</small>}
      </span>
      <span className={`ledger-state ${state}`}>
        {state === 'paid' && <><span className="tick" aria-hidden="true">✓</span> Paid</>}
        {state === 'projected' && <><i aria-hidden="true" />Estimate</>}
        {state !== 'paid' && state !== 'projected' && <><i aria-hidden="true" />{stateLabel(bill, todayStr)}</>}
      </span>
      <span className="ledger-row-amount"><Money value={amount ?? shownAmount(bill)} estimate={state === 'projected'} /></span>
    </Tag>
  );
}

export default ListView;
