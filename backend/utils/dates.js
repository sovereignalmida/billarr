/**
 * Shared date utilities for the backend.
 * Keep in sync with frontend/src/utils/dates.js for any logic changes.
 */

const VALID_RECURRING = ['none', 'weekly', 'monthly', 'quarterly', 'annually'];

/**
 * Advance a Date by one recurring interval. Returns a new Date, or null for 'none'.
 */
function advanceDate(date, recurring) {
  const next = new Date(date);
  switch (recurring) {
    case 'weekly':    next.setDate(next.getDate() + 7);         break;
    case 'monthly':   next.setMonth(next.getMonth() + 1);       break;
    case 'quarterly': next.setMonth(next.getMonth() + 3);       break;
    case 'annually':  next.setFullYear(next.getFullYear() + 1); break;
    default: return null;
  }
  // Clamp month-end overflow: Jan 31 + 1 month is Feb 28/29, not Mar 3.
  if (recurring !== 'weekly' && next.getDate() !== date.getDate()) next.setDate(0);
  return next;
}

/**
 * Given a YYYY-MM-DD string and a recurring interval, return the next
 * due date as a YYYY-MM-DD string, or null for 'none'.
 */
function nextDueDateStr(dueDateStr, recurring) {
  const d = new Date(dueDateStr + 'T12:00:00');
  const next = advanceDate(d, recurring);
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

function isValidDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

module.exports = { advanceDate, nextDueDateStr, getDaysUntilDue, todayStr, addDaysStr, isValidDateStr, VALID_RECURRING };
