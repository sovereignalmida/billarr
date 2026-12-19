/**
 * Groups bill rows that have no account into accounts, turns paid bills into
 * payment records, and collapses stacks of unpaid recurring bills into one
 * open bill that carries the older balances as "past due".
 *
 * Used by migration 010 (all existing bills), by CSV import (newly imported
 * rows) and by scripts/migrate-accounts-dryrun.js (plan only, no writes).
 */

const { dbAll, dbGet, dbRun } = require('../db');
const { todayStr, dayOfMonth, isMonthEnd } = require('../utils/dates');

const UNPAID = new Set(['pending', 'overdue']);

function accountKey(vendor, accountInfo) {
  const v = String(vendor || '').trim().toLowerCase();
  const a = String(accountInfo || '').trim().toLowerCase();
  return `${v}|${a}`;
}

/** Last 4 digits of free-text account info, or null. Never store full numbers. */
function accountRefFrom(accountInfo) {
  const digits = String(accountInfo || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/**
 * The account a vendor + account info belongs to, from a list of accounts.
 * Exact match first; a blank account info falls back to the vendor's only
 * account, so a bill typed without the account number joins the existing
 * ledger instead of starting a duplicate. Likewise a numbered bill joins the
 * vendor's only account when that account has no number yet, so the result
 * doesn't depend on which of the two arrived first.
 */
function matchAccount(accounts, vendor, accountInfo) {
  const key = accountKey(vendor, accountInfo);
  const exact = accounts.find((a) => accountKey(a.vendor, a.account_info) === key);
  if (exact) return exact;
  const vendorKey = accountKey(vendor, '');
  const sameVendor = accounts.filter((a) => accountKey(a.vendor, '') === vendorKey);
  if (sameVendor.length !== 1) return null;
  const only = sameVendor[0];
  if (!String(accountInfo || '').trim()) return only;
  return String(only.account_info || '').trim() ? null : only;
}

const byDue = (a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.id - b.id);
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Pure planning step. `bills` are rows from the bills table with account_id null.
 * Returns what would be written; nothing touches the database.
 */
function planBackfill(bills, { today = todayStr() } = {}) {
  const groups = new Map();
  for (const bill of bills) {
    const key = accountKey(bill.vendor, bill.account_info);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bill);
  }

  const plan = [];
  for (const [key, rows] of groups) {
    rows.sort(byDue);
    const latest = rows[rows.length - 1];

    const account = {
      name: String(latest.vendor).trim(),
      vendor: String(latest.vendor).trim(),
      account_info: latest.account_info || null,
      account_ref: accountRefFrom(latest.account_info),
      category: latest.category || null,
      payment_method: latest.payment_method || null,
      recurring: latest.recurring || 'none',
      expected_amount: Number(latest.amount) || null,
      billing_mode: 'fixed',
      reminder_days: latest.reminder_days ?? 3,
      auto_renew: latest.auto_renew ? 1 : 0,
      cancellation_url: latest.cancellation_url || null,
      // A month-end date may be clamped (Feb 28 in a series due the 31st): the
      // anchor is then the latest day of month the series has used.
      due_day: isMonthEnd(latest.due_date)
        ? Math.max(...rows.map((b) => dayOfMonth(b.due_date) || 0)) || null
        : dayOfMonth(latest.due_date) || null,
    };

    const payments = rows
      .filter((b) => b.status === 'paid')
      .map((b) => ({
        bill_id: b.id,
        amount: Number(b.amount),
        paid_on: b.due_date < today ? b.due_date : today,
        payment_method: b.payment_method || null,
      }))
      .filter((p) => p.amount > 0);

    // Only recurring bills collapse. Several unpaid one-offs from the same
    // vendor (e.g. separate medical invoices) are genuinely separate debts.
    const unpaidRecurring = rows.filter(
      (b) => UNPAID.has(b.status) && b.recurring && b.recurring !== 'none'
    );

    const billUpdates = new Map(
      // An imported export row's amount includes the balance it carried.
      rows.map((b) => [b.id, { id: b.id, cycle_charges: Math.max(0, round2(Number(b.amount) - (Number(b.past_due_amount) || 0))) }])
    );

    let collapse = null;
    if (unpaidRecurring.length > 1) {
      const keep = unpaidRecurring[unpaidRecurring.length - 1];
      const rolled = unpaidRecurring.slice(0, -1);
      const carried = round2(rolled.reduce((s, b) => s + Number(b.amount), 0));
      for (const b of rolled) {
        Object.assign(billUpdates.get(b.id), { status: 'rolled_over', superseded_by: keep.id });
      }
      Object.assign(billUpdates.get(keep.id), {
        amount: round2(Number(keep.amount) + carried),
        past_due_amount: carried,
      });
      collapse = {
        vendor: account.vendor,
        kept: { id: keep.id, due_date: keep.due_date, amount: Number(keep.amount) },
        rolled: rolled.map((b) => ({ id: b.id, due_date: b.due_date, amount: Number(b.amount) })),
        carried,
        new_amount: round2(Number(keep.amount) + carried),
      };
    }

    plan.push({ key, account, billIds: rows.map((b) => b.id), payments, billUpdates: [...billUpdates.values()], collapse });
  }
  return plan;
}


/**
 * Apply the plan for every bill without an account. Reuses an existing active
 * account with the same vendor + account info when there is one.
 * Returns a summary of what changed.
 */
async function backfillAccounts(db, { log = () => {} } = {}) {
  const bills = await dbAll(db, 'SELECT * FROM bills WHERE account_id IS NULL ORDER BY due_date, id');
  if (bills.length === 0) return { accounts: 0, payments: 0, collapses: [], existingAccountIds: [] };
  const existing = await dbAll(db, 'SELECT id, vendor, account_info FROM accounts WHERE archived = 0 ORDER BY id');
  const existingAccountIds = new Set();

  const plan = planBackfill(bills);
  let accountsCreated = 0;
  let paymentsCreated = 0;

  for (const group of plan) {
    const first = bills.find((b) => b.id === group.billIds[0]);
    let account = matchAccount(existing, first.vendor, first.account_info);
    if (account) existingAccountIds.add(account.id);
    if (account && !String(account.account_info || '').trim() && String(first.account_info || '').trim()) {
      // The account gains the number the new bills carry.
      await dbRun(db, 'UPDATE accounts SET account_info = ?, account_ref = ? WHERE id = ?',
        [first.account_info, accountRefFrom(first.account_info), account.id]);
      account.account_info = first.account_info;
    }
    if (!account) {
      const a = group.account;
      const { lastID } = await dbRun(
        db,
        `INSERT INTO accounts (name, vendor, account_info, account_ref, category, payment_method, recurring,
                               expected_amount, billing_mode, reminder_days, auto_renew, cancellation_url, due_day)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [a.name, a.vendor, a.account_info, a.account_ref, a.category, a.payment_method, a.recurring,
         a.expected_amount, a.billing_mode, a.reminder_days, a.auto_renew, a.cancellation_url, a.due_day]
      );
      account = { id: lastID, vendor: a.vendor, account_info: a.account_info };
      existing.push(account);
      accountsCreated++;
    }

    for (const id of group.billIds) {
      await dbRun(db, 'UPDATE bills SET account_id = ? WHERE id = ?', [account.id, id]);
    }
    for (const u of group.billUpdates) {
      const sets = ['cycle_charges = COALESCE(cycle_charges, ?)'];
      const params = [u.cycle_charges];
      for (const col of ['status', 'superseded_by', 'amount', 'past_due_amount']) {
        if (u[col] !== undefined) { sets.push(`${col} = ?`); params.push(u[col]); }
      }
      params.push(u.id);
      await dbRun(db, `UPDATE bills SET ${sets.join(', ')} WHERE id = ?`, params);
    }
    for (const p of group.payments) {
      const exists = await dbGet(db, 'SELECT id FROM payments WHERE bill_id = ?', [p.bill_id]);
      if (exists) continue;
      await dbRun(
        db,
        `INSERT INTO payments (account_id, bill_id, amount, paid_on, payment_method, source)
         VALUES (?, ?, ?, ?, ?, 'migrated')`,
        [account.id, p.bill_id, p.amount, p.paid_on, p.payment_method]
      );
      paymentsCreated++;
    }

    if (group.collapse) {
      const c = group.collapse;
      log(`  🔁 ${c.vendor}: rolled ${c.rolled.length} unpaid bill(s) ($${c.carried.toFixed(2)}) into bill #${c.kept.id} due ${c.kept.due_date} → $${c.new_amount.toFixed(2)}`);
    }
  }

  const collapses = plan.filter((g) => g.collapse).map((g) => g.collapse);
  log(`  📒 Linked ${bills.length} bill(s): ${accountsCreated} new account(s), ${paymentsCreated} payment record(s), ${collapses.length} pile-up(s) collapsed`);
  // Accounts that already had cycles before this run: callers reconcile them
  // (one open cycle, credit applied) since the plan only saw the new rows.
  return { accounts: accountsCreated, payments: paymentsCreated, collapses, existingAccountIds: [...existingAccountIds] };
}

module.exports = { planBackfill, backfillAccounts, accountKey, accountRefFrom, matchAccount };
