/**
 * Shared date utilities used across Calendar, ExpensesView, and BillDetails.
 * Keep in sync with backend/utils/dates.js for any logic changes.
 */

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Advance a Date object by one recurring interval.
 * Returns the next Date, or null for 'none'.
 *
 * Month-based intervals land on `anchorDay` (default: the date's own day),
 * clamped to the month's length: Jan 31 → Feb 28 → Mar 31 when the anchor is
 * 31. Passing the series' anchor keeps a clamped date from drifting the
 * whole series to the 28th.
 */
export function advanceDate(date, recurring, anchorDay = date.getDate()) {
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
 * due date as a YYYY-MM-DD string, or null for 'none'.
 */
export function nextDueDateStr(dueDateStr, recurring, anchorDay) {
  const d = new Date(dueDateStr + 'T12:00:00');
  const next = advanceDate(d, recurring, anchorDay || d.getDate());
  if (!next) return null;
  return next.toISOString().split('T')[0];
}

/**
 * Days until a due date (negative = overdue). Compares calendar days,
 * not clock time, so midnight-normalised.
 */
export function getDaysUntilDue(dueDateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(dueDateStr + 'T00:00:00');
  due.setHours(0, 0, 0, 0);
  return Math.ceil((due - today) / (1000 * 60 * 60 * 24));
}

/**
 * Format a YYYY-MM-DD string as a human-readable date without timezone drift.
 */
export function formatDueDate(dueDateStr, options = {}) {
  return new Date(dueDateStr + 'T00:00:00').toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    ...options,
  });
}

/** Format a number as a dollar amount string, e.g. "$12.50" */
export function fmt(amount) {
  return '$' + parseFloat(amount || 0).toFixed(2);
}

/** Zero-pad a number to 2 digits */
export function pad2(n) {
  return String(n).padStart(2, '0');
}
