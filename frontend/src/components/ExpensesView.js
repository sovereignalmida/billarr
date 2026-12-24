import React, { useState, useMemo } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { MONTH_NAMES, advanceDate } from '../utils/dates';
import { cycleCharges, outstandingCharges, todayISO } from '../utils/ledger';
import Money from './Money';
import { BillRow } from './ListView';

// Totals use each cycle's own charges, so a balance carried into a later bill
// isn't counted again in that later month.
import './ExpensesView.css';

function getYearOccurrences(dueDateStr, recurring, targetYear, anchorDay) {
  const results = [];
  // Use noon to avoid DST edge cases shifting dates
  let d = new Date(dueDateStr + 'T12:00:00');
  if (isNaN(d.getTime()) || d.getFullYear() > targetYear) return results;
  // Month-based series keep their day (Jan 31 → Feb 28 → Mar 31)
  const day = anchorDay || d.getDate();
  // Advance to target year
  while (d.getFullYear() < targetYear) d = advanceDate(d, recurring, day);
  // Collect all occurrences in target year
  while (d.getFullYear() === targetYear) {
    results.push(new Date(d));
    d = advanceDate(d, recurring, day);
  }
  return results;
}

function buildMonthData(bills, targetYear) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const months = Array.from({ length: 12 }, () => ({ actual: [], projected: [] }));

  // Place actual bills in their due_date month
  bills.forEach(bill => {
    const d = new Date(bill.due_date + 'T12:00:00');
    if (!isNaN(d.getTime()) && d.getFullYear() === targetYear) {
      months[d.getMonth()].actual.push(bill);
    }
  });

  // Project recurring bills into future months (from each account's newest cycle only)
  const newestByAccount = new Map();
  bills.filter(b => b.status !== 'rolled_over').forEach(b => {
    const key = b.account_id || `v:${b.vendor}`;
    const cur = newestByAccount.get(key);
    if (!cur || b.due_date > cur.due_date) newestByAccount.set(key, b);
  });
  [...newestByAccount.values()]
    // Paused series: no future projections until resumed.
    .filter(b => b.recurring && b.recurring !== 'none' && !b.on_hold)
    .forEach(bill => {
      getYearOccurrences(bill.due_date, bill.recurring, targetYear, bill.due_day).forEach(date => {
        if (date <= today) return; // only project future dates
        const m = date.getMonth();
        // Dedup: skip if same vendor already has an actual bill in this month
        if (months[m].actual.some(a => a.vendor === bill.vendor)) return;
        months[m].projected.push({
          ...bill,
          amount: cycleCharges(bill),
          cycle_charges: cycleCharges(bill),
          // Local date parts: toISOString() would shift it a day east of UTC+12.
          due_date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
          status: 'projected',
          _projected: true,
          id: `proj-${bill.id}-${date.getTime()}`,
        });
      });
    });

  // Paid = each cycle's own charges minus what is still owed on them, so a
  // partial payment counts and a rolled-over cycle counts once its debt clears.
  const outstanding = outstandingCharges(bills);
  return months.map(m => {
    const all = [...m.actual, ...m.projected];
    const total   = all.reduce((s, b) => s + cycleCharges(b), 0);
    const paid    = m.actual.reduce((s, b) => s + cycleCharges(b) - (outstanding.get(b.id) || 0), 0);
    const pending = total - paid;
    return { actual: m.actual, projected: m.projected, total, paid, pending };
  });
}

const ExpensesView = ({ bills, onBillClick, selectedBill }) => {
  const now = new Date();
  const todayStr = todayISO();
  const [selectedYear, setSelectedYear] = useState(now.getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(now.getMonth());

  const monthData = useMemo(
    () => buildMonthData(bills, selectedYear),
    [bills, selectedYear]
  );

  const year = monthData.reduce((t, m) => ({
    total: t.total + m.total,
    paid: t.paid + m.paid,
    projected: t.projected + m.projected.reduce((s, b) => s + cycleCharges(b), 0),
  }), { total: 0, paid: 0, projected: 0 });
  const maxMonth = Math.max(...monthData.map((m) => m.total), 1);

  const currentMonthIdx = now.getFullYear() === selectedYear ? now.getMonth() : -1;
  const changeYear = (delta) => {
    const next = selectedYear + delta;
    setSelectedYear(next);
    setSelectedMonth(next === now.getFullYear() ? now.getMonth() : 0);
  };

  const exportCSV = () => {
    const rows = monthData.flatMap((m, idx) => [
      ...m.actual.map(b => ({ ...b, month: MONTH_NAMES[idx], type: 'actual' })),
      ...m.projected.map(b => ({ ...b, month: MONTH_NAMES[idx], type: 'projected' })),
    ]);
    const cols = ['month', 'type', 'vendor', 'amount', 'due_date', 'category', 'payment_method', 'status', 'recurring'];
    const escape = v => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(','), ...rows.map(r => cols.map(c => escape(r[c])).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `billkeep-expenses-${selectedYear}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const sel = monthData[selectedMonth];
  const selRows = [...sel.actual, ...sel.projected].sort((a, b) => a.due_date.localeCompare(b.due_date));

  return (
    <div className="expenses">
      <header className="page-head">
        <div className="expenses-title">
          <h1 className="page-title">Expenses</h1>
          <div className="expenses-year">
            <button className="icon-btn" onClick={() => changeYear(-1)} aria-label="Previous year"><ChevronLeft size={16} strokeWidth={1.5} /></button>
            <span>{selectedYear}</span>
            <button className="icon-btn" onClick={() => changeYear(1)} aria-label="Next year"><ChevronRight size={16} strokeWidth={1.5} /></button>
          </div>
        </div>
        <div className="page-actions">
          <button className="btn-secondary" onClick={exportCSV}>
            <Download size={14} strokeWidth={1.5} /> Export CSV
          </button>
        </div>
      </header>

      <dl className="figures">
        <div><dt>{selectedYear} total</dt><dd><Money value={year.total} /></dd></div>
        <div><dt>Paid</dt><dd><Money value={year.paid} /></dd></div>
        <div><dt>Still due</dt><dd><Money value={year.total - year.paid - year.projected} /></dd></div>
        {year.projected > 0 && <div><dt>Estimated, not yet billed</dt><dd><Money value={year.projected} estimate /></dd></div>}
      </dl>

      <div className="expenses-layout">
        <div className="panel months" role="listbox" aria-label={`Months of ${selectedYear}`}>
          {monthData.map((m, idx) => {
            const count = m.actual.length + m.projected.length;
            const onlyEstimate = m.actual.length === 0 && m.projected.length > 0;
            return (
              <button
                key={idx}
                type="button"
                role="option"
                aria-selected={idx === selectedMonth}
                className={['month-row', idx === selectedMonth && 'selected', idx === currentMonthIdx && 'current', count === 0 && 'empty']
                  .filter(Boolean).join(' ')}
                onClick={() => setSelectedMonth(idx)}
              >
                <span className="month-row-name">{MONTH_NAMES[idx].slice(0, 3)}</span>
                <span className="month-row-bar" aria-hidden="true">
                  <span className="bar-total" style={{ width: `${(m.total / maxMonth) * 100}%` }} />
                  <span className="bar-paid" style={{ width: `${(m.paid / maxMonth) * 100}%` }} />
                </span>
                <span className="month-row-total">
                  {count === 0 ? '—' : <Money value={m.total} estimate={onlyEstimate} />}
                </span>
              </button>
            );
          })}
        </div>

        <section className="expenses-month" aria-labelledby="exp-month-title">
          <div className="expenses-month-head">
            <h2 id="exp-month-title" className="section-title">{MONTH_NAMES[selectedMonth]} {selectedYear}</h2>
            {selRows.length > 0 && (
              <span className="expenses-month-sum">
                <Money value={sel.paid} /> paid of <Money value={sel.total} estimate={sel.projected.length > 0} />
              </span>
            )}
          </div>
          {selRows.length === 0 ? (
            <div className="panel"><p className="empty-state">No bills in {MONTH_NAMES[selectedMonth]}.</p></div>
          ) : (
            <div className="ledger-rows">
              {selRows.map((bill) => (
                <BillRow
                  key={bill.id}
                  bill={bill}
                  todayStr={todayStr}
                  amount={cycleCharges(bill)}
                  selected={selectedBill?.id === bill.id}
                  onClick={!bill._projected && onBillClick ? () => onBillClick(bill) : undefined}
                />
              ))}
            </div>
          )}
          {sel.projected.length > 0 && (
            <p className="expenses-note">Estimates (~) are repeating bills that haven't arrived yet.</p>
          )}
        </section>
      </div>
    </div>
  );
};

export default ExpensesView;
