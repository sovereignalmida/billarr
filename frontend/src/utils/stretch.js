/**
 * Stretch: given what you can pay right now, four ways to spend it on the
 * bills that are overdue or due by the end of this month.
 *
 * Money is handled in whole cents so a plan never shows $99.99999.
 * Bills on hold are left out: on hold means you chose not to pay it now.
 */
import { isOpen, balanceOf, pastDueLeft, outstandingCharges } from './ledger';
import { dueState } from './billState';

const toCents = (n) => Math.round((Number(n) || 0) * 100);
// Exact search for the late-fee plan up to this many bills (2^16 subsets);
// beyond it a greedy pass is close enough.
const EXACT_LIMIT = 16;
// The most bills one "Pay these" can pay (the API's MAX_PLAN_ITEMS).
export const MAX_PLAN_ITEMS = 100;

export const PLANS = [
  { key: 'oldest', title: 'Oldest first', blurb: 'Pays bills in due-date order.' },
  { key: 'most', title: 'Clear the most bills', blurb: 'Smallest balances first.' },
  { key: 'cutoffs', title: 'Avoid cutoffs', blurb: 'At-risk accounts first, then overdue, then by due date.' },
  { key: 'fees', title: 'Fewest late fees', blurb: 'Pays bills that would add a late fee if they go past due.' },
];

function monthEnd(todayStr) {
  const y = +todayStr.slice(0, 4);
  const m = +todayStr.slice(5, 7);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${todayStr.slice(0, 7)}-${String(last).padStart(2, '0')}`;
}

/**
 * Due date of the oldest cycle that rolled into `bill` and still has money
 * owing (its carried debt's age). Payments clear the oldest debt first, so a
 * cycle they have cleared doesn't count.
 */
function oldestRolledInto(bill, bills, outstanding) {
  const into = new Map();
  for (const b of bills) {
    if (b.status === 'rolled_over' && b.superseded_by != null) {
      if (!into.has(b.superseded_by)) into.set(b.superseded_by, []);
      into.get(b.superseded_by).push(b);
    }
  }
  let oldest = null;
  const stack = [...(into.get(bill.id) || [])];
  for (let i = 0; stack.length && i < 1000; i++) {
    const b = stack.pop();
    if ((outstanding.get(b.id) || 0) > 0.005 && (!oldest || b.due_date < oldest)) oldest = b.due_date;
    stack.push(...(into.get(b.id) || []));
  }
  return oldest;
}

/**
 * What Stretch plans over: open bills, not on hold, that are overdue or due
 * this month. A bill due later still counts for the past-due debt it carried
 * in (an unpaid cycle rolled into it): that part is overdue now.
 */
export function stretchCandidates(bills, todayStr) {
  const end = monthEnd(todayStr);
  const outstanding = outstandingCharges(bills);
  const out = [];
  for (const b of bills) {
    if (!isOpen(b) || b.on_hold) continue;
    // Past its due date, or marked overdue by hand: same rule as the rest of the app.
    const flagged = dueState(b, todayStr) === 'overdue';
    const later = b.due_date > end && !flagged;
    const cents = toCents(later ? pastDueLeft(b) : balanceOf(b));
    if (cents <= 0) continue;
    const overdue = later || flagged;
    // Debt carried in from an unpaid cycle is as old as that cycle, whenever this bill is due.
    const arrears = toCents(pastDueLeft(b)) > 0;
    const date = arrears ? (oldestRolledInto(b, bills, outstanding) || (later ? todayStr : b.due_date)) : b.due_date;
    out.push({
      bill: b,
      cents,
      overdue,
      // For "Avoid cutoffs": anything with past-due money on it, carried debt included.
      late: overdue || (arrears && date < todayStr),
      carried: later,
      date,
      atRisk: !!b.at_risk,
      // A bill already past due has been charged its fee; paying it now saves none.
      avoidableFee: overdue ? 0 : toCents(b.late_fee),
    });
  }
  return out;
}

const byDue = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.bill.id - b.bill.id);

/**
 * Walk the bills in order and pay each one that fits. With `partial` off a
 * bill that doesn't fit is skipped, so a later, smaller one can still be paid.
 * With it on, the first bill that doesn't fit gets what's left, and that's it.
 */
function fill(ordered, budget, partial) {
  let left = budget;
  const items = [];
  for (const c of ordered) {
    if (left <= 0) break;
    if (c.cents <= left) {
      items.push({ ...c, pay: c.cents, full: true });
      left -= c.cents;
    } else if (partial) {
      items.push({ ...c, pay: left, full: false });
      left = 0;
    }
  }
  return items;
}

/** The set of fee bills that saves the most in late fees within budget. */
function bestFeeSet(feeBills, budget) {
  if (feeBills.length > EXACT_LIMIT) {
    const greedy = [...feeBills].sort((a, b) => b.avoidableFee / b.cents - a.avoidableFee / a.cents || byDue(a, b));
    return fill(greedy, budget, false).map((i) => feeBills.find((c) => c.bill.id === i.bill.id));
  }
  let best = { mask: 0, fee: 0, cost: 0 };
  for (let mask = 1; mask < 1 << feeBills.length; mask++) {
    let cost = 0;
    let fee = 0;
    for (let i = 0; i < feeBills.length; i++) {
      if (mask & (1 << i)) {
        cost += feeBills[i].cents;
        fee += feeBills[i].avoidableFee;
      }
    }
    // Most fees saved; then the cheaper set, leaving more for other bills.
    if (cost <= budget && (fee > best.fee || (fee === best.fee && cost < best.cost))) best = { mask, fee, cost };
  }
  return feeBills.filter((_, i) => best.mask & (1 << i));
}

function order(key, candidates) {
  const list = [...candidates];
  if (key === 'oldest') return list.sort(byDue);
  // Carried debt alone never clears a bill, so it comes after every bill that can be cleared.
  if (key === 'most') return list.sort((a, b) => Number(a.carried) - Number(b.carried) || a.cents - b.cents || byDue(a, b));
  if (key === 'cutoffs') {
    return list.sort((a, b) => Number(b.atRisk) - Number(a.atRisk) || Number(b.late) - Number(a.late) || byDue(a, b));
  }
  throw new Error(`unknown plan ${key}`);
}

function planItems(key, candidates, budget, partial) {
  if (key !== 'fees') return fill(order(key, candidates), budget, partial);
  const feeBills = candidates.filter((c) => c.avoidableFee > 0).sort(byDue);
  const chosen = bestFeeSet(feeBills, budget);
  const ids = new Set(chosen.map((c) => c.bill.id));
  const spent = chosen.reduce((s, c) => s + c.cents, 0);
  const rest = fill(candidates.filter((c) => !ids.has(c.bill.id)).sort(byDue), budget - spent, partial);
  return [...chosen.map((c) => ({ ...c, pay: c.cents, full: true })), ...rest];
}

const signature = (items) => items.map((i) => `${i.bill.id}:${i.pay}`).sort().join(',');

/**
 * Four plans for `amount` (in dollars). Each: the bills it pays and how much,
 * the total, what's left over, how many bills it clears, and the late fees it
 * avoids (and those still ahead). A plan that pays exactly the same bills as
 * an earlier one says so in `sameAs`.
 */
export function buildPlans(bills, amount, { partial = false, todayStr }) {
  const budget = Math.max(0, toCents(amount));
  const candidates = stretchCandidates(bills, todayStr);
  const owed = candidates.reduce((s, c) => s + c.cents, 0);
  const seen = new Map();
  const plans = PLANS.map((p) => {
    const items = planItems(p.key, candidates, budget, partial).slice(0, MAX_PLAN_ITEMS);
    const spent = items.reduce((s, i) => s + i.pay, 0);
    // Paying the past-due part a bill carried clears that debt, not the bill.
    const paidIds = new Set(items.filter((i) => i.full && !i.carried).map((i) => i.bill.id));
    const sig = signature(items);
    const sameAs = seen.get(sig) || null;
    if (!sameAs) seen.set(sig, p.key);
    return {
      ...p,
      items: items.map((i) => ({ bill: i.bill, amount: i.pay / 100, full: i.full, overdue: i.overdue, carried: i.carried, date: i.date })),
      total: spent / 100,
      left: (budget - spent) / 100,
      cleared: paidIds.size,
      feesAvoided: candidates.filter((c) => paidIds.has(c.bill.id)).reduce((s, c) => s + c.avoidableFee, 0) / 100,
      feesAhead: candidates.filter((c) => !paidIds.has(c.bill.id)).reduce((s, c) => s + c.avoidableFee, 0) / 100,
      sameAs,
    };
  });
  return {
    plans,
    count: candidates.length,
    owed: owed / 100,
    coversAll: candidates.length > 0 && candidates.length <= MAX_PLAN_ITEMS && budget >= owed,
    anyFees: candidates.some((c) => c.avoidableFee > 0),
  };
}
