/**
 * How a bill reads at a glance (DESIGN.md: Color, "Bill states").
 * The amount of color on screen should equal what needs attention:
 * overdue and due-soon carry color; upcoming is plain ink; paid goes quiet.
 */
import { MONTH_NAMES } from './dates';
import { isOpen, balanceOf, cycleCharges, outstandingCharges, displayStatus } from './ledger';

export const DUE_SOON_DAYS = 7;

/** 'overdue' | 'due-soon' | 'upcoming' | 'paid' | 'rolled_over' */
export function dueState(bill, todayStr) {
  if (bill.status === 'rolled_over') return 'rolled_over';
  if (!isOpen(bill)) return 'paid';
  if (displayStatus(bill, todayStr) === 'overdue' || bill.due_date < todayStr) return 'overdue';
  const days = daysBetween(todayStr, bill.due_date);
  return days <= DUE_SOON_DAYS ? 'due-soon' : 'upcoming';
}

/** Whole days from a to b (YYYY-MM-DD strings). */
export function daysBetween(a, b) {
  const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const db = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((db - da) / 86400000);
}

/** Words for a bill's state: "Overdue 5 days", "Tomorrow", "In 3 days", "Paid". */
export function stateLabel(bill, todayStr) {
  const state = dueState(bill, todayStr);
  const partial = bill.status === 'partial';
  if (state === 'paid') return 'Paid';
  if (state === 'rolled_over') return 'Rolled over';
  const days = daysBetween(todayStr, bill.due_date);
  let when;
  if (state === 'overdue') when = `Overdue ${-days} day${days === -1 ? '' : 's'}`;
  else if (days === 0) when = 'Due today';
  else if (days === 1) when = 'Tomorrow';
  else if (days <= DUE_SOON_DAYS) when = `In ${days} days`;
  else when = 'Upcoming';
  return partial ? `Partly paid · ${when.toLowerCase()}` : when;
}

/** What to show as a bill's amount: the balance while open, the bill amount once settled. */
export const shownAmount = (bill) => (isOpen(bill) ? balanceOf(bill) : Number(bill.amount));

const inMonth = (bill, year, month) => {
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  return bill.due_date.startsWith(prefix);
};

/**
 * Figures for one month plus what needs attention today.
 * Month total counts each cycle's own charges once (carried balances are not
 * double counted), like the dashboard's "Billed".
 */
export function monthFigures(bills, year, month, todayStr) {
  const outstanding = outstandingCharges(bills);
  const live = bills.filter((b) => b.status !== 'rolled_over');
  const monthBills = bills.filter((b) => inMonth(b, year, month));
  let total = 0;
  let stillDue = 0;
  for (const b of monthBills) {
    total += cycleCharges(b);
    stillDue += outstanding.get(b.id) || 0;
  }
  const overdue = live.filter((b) => dueState(b, todayStr) === 'overdue');
  const dueSoon = live.filter((b) => dueState(b, todayStr) === 'due-soon');
  const round = (n) => Math.round(n * 100) / 100;
  return {
    total: round(total),
    stillDue: round(stillDue),
    paid: round(total - stillDue),
    // Every cycle due this month, rolled-over ones included: they still count in the totals.
    billCount: monthBills.length,
    overdueCount: overdue.length,
    overdueAmount: round(overdue.reduce((s, b) => s + balanceOf(b), 0)),
    dueSoonCount: dueSoon.length,
    dueSoonAmount: round(dueSoon.reduce((s, b) => s + balanceOf(b), 0)),
  };
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
export const countWord = (n, { lower = false } = {}) => {
  const w = n < WORDS.length ? WORDS[n] : String(n);
  return lower ? w.toLowerCase() : w;
};

/**
 * The plain-language summary for the Bills screen, as parts so the view can
 * style and link them: { lead: {amount?, text}, clauses: [{kind, text}] }.
 * kind: 'overdue' | 'due-soon' | 'price-up' | 'price-down'.
 */
export function summaryParts(figures, { year, month, todayStr, priceChange = null }) {
  const name = MONTH_NAMES[month];
  const ty = +todayStr.slice(0, 4);
  const tm = +todayStr.slice(5, 7) - 1;
  const rel = year * 12 + month - (ty * 12 + tm); // <0 past, 0 current, >0 future

  let lead;
  if (figures.billCount === 0) lead = { text: `No bills in ${name}.` };
  else if (figures.stillDue <= 0.005) lead = { text: rel < 0 ? `${name} is all paid.` : `Everything for ${name} is paid.` };
  else if (rel < 0) lead = { amount: figures.stillDue, text: ` still unpaid from ${name}.` };
  else if (rel > 0) lead = { amount: figures.stillDue, text: ` due in ${name}.` };
  else lead = { amount: figures.stillDue, text: ` still due in ${name}.` };

  const clauses = [];
  if (figures.overdueCount > 0) clauses.push({ kind: 'overdue', text: `${countWord(figures.overdueCount)} overdue` });
  if (rel === 0 && figures.dueSoonCount > 0) {
    clauses.push({ kind: 'due-soon', text: `${countWord(figures.dueSoonCount, { lower: clauses.length > 0 })} due this week` });
  }
  if (priceChange && rel === 0) {
    const diff = Math.round((priceChange.new_amount - priceChange.old_amount) * 100) / 100;
    if (Math.abs(diff) >= 0.01) {
      clauses.push({
        kind: diff > 0 ? 'price-up' : 'price-down',
        text: `${priceChange.vendor.trim()} went ${diff > 0 ? 'up' : 'down'} $${Math.abs(diff).toFixed(2)}`,
      });
    }
  }
  return { lead, clauses };
}
