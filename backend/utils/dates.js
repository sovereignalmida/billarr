/**
 * Shared date utilities for the backend.
 * Keep in sync with frontend/src/utils/dates.js for any logic changes.
 */

const VALID_RECURRING = ['none', 'weekly', 'monthly', 'quarterly', 'annually'];

/**
 * Advance a Date by one recurring interval. Returns a new Date, or null for 'none'.
 *
 * Month-based intervals land on `anchorDay` (default: the date's own day),
 * clamped to the month's length: Jan 31 → Feb 28 → Mar 31 when the anchor is
 * 31. Passing the series' anchor keeps a clamped date from drifting the
 * whole series to the 28th.
 */
function advanceDate(date, recurring, anchorDay = date.getDate()) {
  const months = { monthly: 1, quarterly: 3, annually: 12 }[recurring];
  if (recurring === 'weekly') {
    const next = new Date(date);
    next.setDate(next.getDate() + 7);
    return next;
  }
  if (!months) return null;
  const next = new Date(date);
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(anchorDay, lastDay));
  return next;
}

/**
 * Given a YYYY-MM-DD string and a recurring interval, return the next
 * due date as a YYYY-MM-DD string, or null for 'none'. `anchorDay` is the
 * series' day of month (see advanceDate).
 */
function nextDueDateStr(dueDateStr, recurring, anchorDay) {
  const d = new Date(dueDateStr + 'T12:00:00');
  const next = advanceDate(d, recurring, anchorDay || d.getDate());
  if (!next) return null;
  return next.toISOString().split('T')[0];
}

/**
 * Days until a due date (negative = overdue). Midnight-normalised so the
 * result doesn't depend on the time of day the function is called.
 */
function getDaysUntilDue(dueDateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(dueDateStr + 'T00:00:00');
  due.setHours(0, 0, 0, 0);
  return Math.ceil((due - today) / (1000 * 60 * 60 * 24));
}

/** Local calendar date as YYYY-MM-DD (matches getDaysUntilDue's notion of "today"). */
function todayStr(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Add (or subtract) whole days to a YYYY-MM-DD string. */
function addDaysStr(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

/** Day of month of a YYYY-MM-DD string. */
function dayOfMonth(dateStr) {
  return Number(String(dateStr).slice(8, 10));
}

/** True when a YYYY-MM-DD string is the last day of its month (a clamped date). */
function isMonthEnd(dateStr) {
  return addDaysStr(dateStr, 1).slice(8, 10) === '01';
}

function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

module.exports = {
  advanceDate, nextDueDateStr, getDaysUntilDue, todayStr, addDaysStr, isValidDateStr, dayOfMonth, isMonthEnd,
  VALID_RECURRING,
};
