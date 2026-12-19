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

/**
 * Charges that belong to this cycle alone (excludes balance carried in).
 * A cycle a statement replaced before it came due counts 0: the statement's
 * new charges stand in for it.
 */
export function cycleCharges(bill) {
  if (bill.replaced_by_statement) return 0;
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

/**
 * How much of each bill's own charges is still unpaid, by bill id.
 *
 * Open bills: payments clear carried debt first, so the cycle's own charges
 * are what's left after the past-due part. Rolled-over bills: their balance
 * lives on the bill that absorbed them (followed to the end of the chain);
 * the unpaid past due there is spread over the chain newest first, because
 * the oldest debt is paid off first.
 */
export function outstandingCharges(bills) {
  const byId = new Map(bills.map((b) => [b.id, b]));
  const out = new Map();
  const chains = new Map(); // head id -> rolled bills that ended up in it
  for (const b of bills) {
    const charges = cycleCharges(b);
    if (b.status === 'rolled_over') {
      let head = b;
      for (let i = 0; i < 1000 && head && head.status === 'rolled_over'; i++) head = byId.get(head.superseded_by);
      if (head) {
        if (!chains.has(head.id)) chains.set(head.id, []);
        chains.get(head.id).push(b);
      } else {
        out.set(b.id, 0);
      }
    } else if (isOpen(b)) {
      out.set(b.id, Math.min(charges, Math.max(0, balanceOf(b) - pastDueLeft(b))));
    } else {
      out.set(b.id, 0);
    }
  }
  for (const [headId, rolled] of chains) {
    let unpaid = pastDueLeft(byId.get(headId));
    rolled.sort((a, b) => (a.due_date < b.due_date ? 1 : a.due_date > b.due_date ? -1 : b.id - a.id));
    for (const b of rolled) {
      const part = Math.min(cycleCharges(b), unpaid);
      out.set(b.id, part);
      unpaid -= part;
    }
  }
  return out;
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
