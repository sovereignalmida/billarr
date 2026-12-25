import React, { useMemo } from 'react';
import { DAY_NAMES, advanceDate, fmt, pad2 } from '../utils/dates';
import { cycleCharges, isOpen, pastDueLeft } from '../utils/ledger';
import { dueState, stateLabel, shownAmount } from '../utils/billState';
import Money from './Money';
import './Calendar.css';

// Returns projected (virtual) bill entries for the given year/month.
// Only projects open recurring bills forward from their due_date, at the
// cycle's own charges (past-due balances don't repeat every month).
// The 600-iteration cap prevents runaway loops for very old start dates.
function buildProjectedBills(bills, year, month) {
  const realDates = new Set(bills.map(b => b.due_date));
  const projected = [];

  bills
    .filter(b => b.recurring && b.recurring !== 'none' && isOpen(b) && !b.on_hold)
    .forEach(bill => {
      let cur = new Date(bill.due_date + 'T12:00:00');
      // Month-based series keep their day (Jan 31 → Feb 28 → Mar 31)
      const anchorDay = bill.due_day || cur.getDate();
      for (let i = 0; i < 600; i++) {
        const next = advanceDate(cur, bill.recurring, anchorDay);
        if (!next) break;
        cur = next;
        const cy = cur.getFullYear();
        const cm = cur.getMonth();
        if (cy > year || (cy === year && cm > month)) break;
        if (cy === year && cm === month) {
          const dateStr = `${cy}-${pad2(cm + 1)}-${pad2(cur.getDate())}`;
          if (!realDates.has(dateStr)) {
            projected.push({
              ...bill, amount: cycleCharges(bill), past_due_amount: 0,
              due_date: dateStr, _projected: true, id: `proj-${bill.id}-${dateStr}`,
            });
          }
        }
      }
    });

  return projected;
}

const LEGEND = [
  ['overdue', 'Overdue'],
  ['due-soon', 'Due soon'],
  ['upcoming', 'Upcoming'],
  ['paid', 'Paid'],
  ['projected', 'Projected'],
];

// Month grid. The month is chosen by the Bills view (year/month props).
// Chips follow DESIGN.md bill states: color only where a bill needs you.
const Calendar = ({ bills, year, month, todayStr, onBillClick, selectedBill }) => {
  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const projectedBills = useMemo(
    () => buildProjectedBills(bills, year, month),
    [bills, year, month]
  );

  const getBillsForDay = (dateStr) => [
    ...bills.filter(b => b.due_date === dateStr),
    ...projectedBills.filter(b => b.due_date === dateStr),
  ];

  const calendarDays = [];
  for (let i = 0; i < firstDayOfWeek; i++) {
    calendarDays.push(<div key={`empty-${i}`} className="calendar-day empty" aria-hidden="true" />);
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${pad2(month + 1)}-${pad2(day)}`;
    const dayBills = getBillsForDay(dateStr);
    const isToday = dateStr === todayStr;
    const isPast = dateStr < todayStr;

    calendarDays.push(
      <div key={day} className={`calendar-day ${isToday ? 'today' : ''} ${isPast ? 'past' : ''}`}>
        <div className="day-number" aria-label={isToday ? `${day}, today` : undefined}>{day}</div>
        <div className="day-bills">
          {dayBills.map(bill => {
            const projected = !!bill._projected;
            const state = projected ? 'projected' : dueState(bill, todayStr);
            const shown = projected ? bill.amount : shownAmount(bill);
            const pastDue = !projected && pastDueLeft(bill) > 0.005;
            const label = projected ? 'Projected' : stateLabel(bill, todayStr);
            return (
              <button
                key={bill.id}
                type="button"
                className={`bill-chip ${state} ${bill.status === 'partial' ? 'partial' : ''} ${selectedBill?.id === bill.id ? 'selected' : ''}`}
                onClick={(e) => { e.stopPropagation(); if (!projected) onBillClick(bill); }}
                disabled={projected}
                title={`${bill.vendor} · ${fmt(shown)} · ${label}${pastDue ? ` (includes ${fmt(pastDueLeft(bill))} past due)` : ''}`}
              >
                <span className="bill-vendor">
                  {state === 'paid' && <span className="chip-tick" aria-hidden="true">✓ </span>}
                  {bill.vendor}
                </span>
                <span className="bill-amount">
                  <Money value={shown} estimate={projected} />
                  {pastDue && <span className="pastdue-chip" aria-label="includes past due">!</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Fill out the last week so the grid closes cleanly.
  for (let i = 0; calendarDays.length % 7 !== 0; i++) {
    calendarDays.push(<div key={`trail-${i}`} className="calendar-day empty" aria-hidden="true" />);
  }

  return (
    <div className="calendar-container">
      <div className="calendar-legend" aria-hidden="true">
        {LEGEND.map(([k, label]) => (
          <span key={k} className="legend-item"><span className={`legend-mark ${k}`} />{label}</span>
        ))}
      </div>
      <div className="calendar-grid">
        {DAY_NAMES.map(d => <div key={d} className="calendar-day-name">{d}</div>)}
        {calendarDays}
      </div>
    </div>
  );
};

export default Calendar;
