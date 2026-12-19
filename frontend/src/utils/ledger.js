/**
 * Helpers for the accounts ledger (accounts, cycles, payments, statements).
 * Keep accountKey in sync with backend/db/accountBackfill.js.
 */

export const OPEN_STATUSES = ['pending', 'overdue', 'partial'];

export const isOpen = (bill) => OPEN_STATUSES.includes(bill.status);

/** Same grouping the backend uses to match a bill to an account. */
export function accountKey(vendor, accountInfo) {
  return `${String(vendor || '').trim().toLowerCase()}|${String(accountInfo || '').trim().toLowerCase()}`;
}

/**
 * The account a bill form entry belongs to. Mirrors AccountService.findMatching:
 * exact vendor + account info first, and a blank account info falls back to
 * the vendor's only account.
 */
export function findAccountFor(accounts, vendor, accountInfo) {
  const key = accountKey(vendor, accountInfo);
  const live = accounts.filter((a) => !a.archived);
  const exact = live.find((a) => accountKey(a.vendor, a.account_info) === key);
  if (exact) return exact;
  if (String(accountInfo || '').trim()) return null;
  const sameVendor = live.filter((a) => accountKey(a.vendor, '') === accountKey(vendor, ''));
  return sameVendor.length === 1 ? sameVendor[0] : null;
}

/** Charges that belong to this cycle alone (excludes balance carried in). */
export function cycleCharges(bill) {
  if (bill.cycle_charges != null) return Number(bill.cycle_charges);
  return Number(bill.amount) - Number(bill.past_due_amount || 0);
}

/** What is still owed on a bill. */
export function balanceOf(bill) {
  if (bill.balance != null) return Number(bill.balance);
  return bill.status === 'paid' || bill.status === 'rolled_over' ? 0 : Number(bill.amount);
}

/** Past-due portion still unpaid (payments clear the oldest debt first). */
export function pastDueLeft(bill) {
  if (bill.past_due_remaining != null) return Number(bill.past_due_remaining);
  return isOpen(bill) ? Math.max(0, Number(bill.past_due_amount || 0) - Number(bill.amount_paid || 0)) : 0;
}

export function statusLabel(status) {
  return status === 'rolled_over' ? 'rolled over' : status;
}

/** Overdue is shown when an open bill's due date has passed, whatever its stored status. */
export function displayStatus(bill, todayStr) {
  if (isOpen(bill) && todayStr && bill.due_date < todayStr && bill.status !== 'partial') return 'overdue';
  return bill.status;
}

export function todayISO() {
  const t = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}
