/**
 * AccountService — the bill ledger.
 *
 * An account is one relationship with a vendor. Its bills are billing cycles;
 * a recurring account has at most one open cycle at a time. When a new cycle
 * starts while the previous one is unpaid, the old cycle is closed as
 * `rolled_over` and its balance is carried into the new one as past due.
 *
 * Rules R1–R6 refer to docs/specs/accounts-and-email-ingest.md §5.4.
 *
 * Every mutation runs through `locked()` so concurrent requests can't
 * interleave ledger writes on the single sqlite connection. Methods prefixed
 * with `_` assume the lock is already held and must not take it again.
 */

const crypto = require('crypto');
const { dbGet, dbAll, dbRun } = require('../db');
const { OPEN_STATUSES, VALID_RECURRING, BILLING_MODES, EPSILON, ROLLOVER_LEAD_DAYS } = require('../constants');
const { nextDueDateStr, todayStr, addDaysStr, isValidDateStr, dayOfMonth, isMonthEnd } = require('../utils/dates');
const { accountRefFrom, matchAccount } = require('../db/accountBackfill');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const OPEN_SQL = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

// Payments Billkeep created itself on "mark paid" or during migration. Undoing
// "mark paid" removes these; payments the user entered explicitly are kept.
const AUTO_PAYMENT_SOURCES = ['quick', 'migrated'];
// Payments the toast's Undo may remove: "Mark paid" and Stretch's "Pay these".
// 'plan' is not in AUTO_PAYMENT_SOURCES: a plan can pay part of a bill, so
// deleting or un-paying a bill must move it like any payment you made.
const UNDOABLE_SOURCES = ['quick', 'plan'];
const MAX_PLAN_ITEMS = 100;

// A cycle that a statement replaced before it came due (e.g. one Billkeep
// opened from the expected amount): the statement's new charges stand in for
// it, so reports must not count its charges as well.
// A statement bill is the vendor's own number, so it is never "replaced"
// even when the next statement arrives inside its payment terms.
// A bill already paid in full by the statement date was real spending (the
// statement may absorb it only to hold leftover credit).
const REPLACED_BY_STATEMENT = `(CASE WHEN b.status = 'rolled_over' AND b.statement_id IS NULL AND EXISTS (
    SELECT 1 FROM bills s JOIN statements st ON st.id = s.statement_id
    WHERE s.id = b.superseded_by AND b.due_date >= st.statement_date
      AND COALESCE((SELECT SUM(p.amount) FROM payments p
                    WHERE p.bill_id = b.id AND p.paid_on <= st.statement_date), 0) < b.amount - 0.005
  ) THEN 1 ELSE 0 END)`;

// In a recurring account, one-off bills (an equipment fee, say) aren't cycles.
const IS_CYCLE = `COALESCE(b.recurring, 'none') != 'none'`;

const BILL_FIELDS = `
  b.*,
  COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0) AS amount_paid,
  (SELECT a.due_day FROM accounts a WHERE a.id = b.account_id) AS due_day,
  ${REPLACED_BY_STATEMENT} AS replaced_by_statement`;
const BILL_SELECT = `SELECT ${BILL_FIELDS} FROM bills b`;
// What the app lists: also the account's at_risk flag and late fee, which
// Stretch ranks by. Kept out of BILL_SELECT because the 013 migration runs
// that query before those columns exist.
const BILL_LIST_SELECT = `
  SELECT ${BILL_FIELDS},
         COALESCE((SELECT a.at_risk FROM accounts a WHERE a.id = b.account_id), 0) AS at_risk,
         (SELECT a.late_fee FROM accounts a WHERE a.id = b.account_id) AS late_fee
  FROM bills b`;

function decorateBill(b) {
  if (!b) return b;
  const amount_paid = round2(b.amount_paid);
  const closed = b.status === 'rolled_over' || b.status === 'paid';
  const balance = b.status === 'rolled_over' ? 0 : round2(b.amount - amount_paid);
  // Payments clear the oldest debt first, so they shrink the past-due part before this cycle's charges.
  const past_due_remaining = closed ? 0 : Math.max(0, round2((b.past_due_amount || 0) - amount_paid));
  return { ...b, amount_paid, balance, past_due_remaining };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Fingerprint of a bill row, for "has this changed since?" checks. Leaves out
 * columns the app writes on its own (calendar sync, reminders) so a calendar
 * event or a sent reminder doesn't count as a user's edit.
 */
const VERSION_IGNORED = new Set(['calendar_event_id', 'last_notified_at']);
function billVersion(row) {
  if (!row) return null;
  const fields = Object.keys(row).filter((k) => !VERSION_IGNORED.has(k)).sort().map((k) => [k, row[k]]);
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32);
}

class AccountService {
  /**
   * @param {object} [options]
   * @param {() => string} [options.today] clock override (YYYY-MM-DD), for tests
   */
  constructor(db, googleCalendarService = null, options = {}) {
    this.db = db;
    this.gcal = googleCalendarService;
    this.today = options.today || (() => todayStr());
    this._queue = Promise.resolve();
  }

  /** Serialise ledger mutations. Do not call from inside another locked() callback. */
  locked(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.catch(() => {});
    return run;
  }

  // ─── Validation ────────────────────────────────────────────────────────────

  validateAccount(data, { partial = false } = {}) {
    const errors = [];
    if (!partial || data.name !== undefined) {
      if (!data.name || !String(data.name).trim()) errors.push('name is required');
    }
    if (data.recurring !== undefined && !VALID_RECURRING.includes(data.recurring)) {
      errors.push(`recurring must be one of: ${VALID_RECURRING.join(', ')}`);
    }
    if (data.billing_mode !== undefined && !BILLING_MODES.includes(data.billing_mode)) {
      errors.push(`billing_mode must be one of: ${BILLING_MODES.join(', ')}`);
    }
    if (data.expected_amount !== undefined && data.expected_amount !== null && data.expected_amount !== '') {
      const n = Number(data.expected_amount);
      if (isNaN(n) || n < 0) errors.push('expected_amount must be a non-negative number');
    }
    if (data.due_day !== undefined && data.due_day !== null && data.due_day !== '') {
      const dd = Number(data.due_day);
      if (!Number.isInteger(dd) || dd < 1 || dd > 31) errors.push('due_day must be a whole number from 1 to 31');
    }
    if (data.late_fee !== undefined && data.late_fee !== null && data.late_fee !== '') {
      const lf = Number(data.late_fee);
      if (isNaN(lf) || lf < 0) errors.push('late_fee must be a non-negative number');
    }
    if (data.reminder_days !== undefined && data.reminder_days !== null) {
      const rd = Number(data.reminder_days);
      if (isNaN(rd) || rd < 0 || rd > 30) errors.push('reminder_days must be between 0 and 30');
    }
    return errors;
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  async getAccount(id) {
    return dbGet(this.db, 'SELECT * FROM accounts WHERE id = ?', [id]);
  }

  async getBill(id) {
    return decorateBill(await dbGet(this.db, `${BILL_SELECT} WHERE b.id = ?`, [id]));
  }

  async getAllBills() {
    const rows = await dbAll(this.db, `${BILL_LIST_SELECT} ORDER BY b.due_date ASC, b.id ASC`);
    return rows.map(decorateBill);
  }

  /** Open bills, oldest first. `cyclesOnly` leaves out one-off bills. */
  async _openBills(accountId, { cyclesOnly = false } = {}) {
    const rows = await dbAll(
      this.db,
      `${BILL_SELECT} WHERE b.account_id = ? AND b.status IN (${OPEN_SQL}) ${cyclesOnly ? `AND ${IS_CYCLE}` : ''}
       ORDER BY b.due_date ASC, b.id ASC`,
      [accountId]
    );
    return rows.map(decorateBill);
  }

  /**
   * The newest cycle. For a recurring account that is the newest recurring
   * bill, so a one-off fee doesn't become the anchor for the next cycle or
   * the source of the account's defaults.
   */
  async _latestCycle(accountId) {
    const account = await this.getAccount(accountId);
    const query = (cyclesOnly) => dbGet(
      this.db,
      `${BILL_SELECT} WHERE b.account_id = ? AND b.status != 'rolled_over' ${cyclesOnly ? `AND ${IS_CYCLE}` : ''}
       ORDER BY b.due_date DESC, b.id DESC LIMIT 1`,
      [accountId]
    );
    let row = null;
    if (account && account.recurring !== 'none') row = await query(true);
    if (!row) row = await query(false);
    return decorateBill(row);
  }

  async _unappliedCredit(accountId) {
    const row = await dbGet(
      this.db,
      'SELECT COALESCE(SUM(amount), 0) AS credit FROM payments WHERE account_id = ? AND bill_id IS NULL',
      [accountId]
    );
    return round2(row.credit);
  }

  /** Accounts with their current open cycle and balance (R5). */
  async list({ includeArchived = false } = {}) {
    const accounts = await dbAll(
      this.db,
      `SELECT * FROM accounts ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY name COLLATE NOCASE ASC`
    );
    const open = (await dbAll(this.db, `${BILL_SELECT} WHERE b.status IN (${OPEN_SQL}) ORDER BY b.due_date ASC`))
      .map(decorateBill);
    const credits = await dbAll(
      this.db,
      'SELECT account_id, SUM(amount) AS credit FROM payments WHERE bill_id IS NULL GROUP BY account_id'
    );
    const creditBy = new Map(credits.map((c) => [c.account_id, round2(c.credit)]));

    return accounts.map((a) => {
      const bills = open.filter((b) => b.account_id === a.id);
      const credit = creditBy.get(a.id) || 0;
      return {
        ...a,
        open_bills: bills,
        balance: round2(bills.reduce((s, b) => s + b.balance, 0) - credit),
        past_due: round2(bills.reduce((s, b) => s + b.past_due_remaining, 0)),
        credit,
        next_due_date: bills.length ? bills[0].due_date : null,
      };
    });
  }

  /** Full history for one account: cycles, statements and payments, newest first. */
  async detail(id) {
    const account = (await this.list({ includeArchived: true })).find((a) => a.id === Number(id));
    if (!account) return null;
    const [bills, statements, payments] = await Promise.all([
      dbAll(this.db, `${BILL_SELECT} WHERE b.account_id = ? ORDER BY b.due_date DESC, b.id DESC`, [id]),
      dbAll(this.db, 'SELECT * FROM statements WHERE account_id = ? ORDER BY statement_date DESC', [id]),
      dbAll(this.db, 'SELECT * FROM payments WHERE account_id = ? ORDER BY paid_on DESC, id DESC', [id]),
    ]);
    return { ...account, bills: bills.map(decorateBill), statements, payments };
  }

  /**
   * Match vendor + account info to an account. A blank account info falls back
   * to the vendor's only account, so a bill typed without the account number
   * still lands on the existing ledger instead of starting a duplicate.
   */
  async findMatching(vendor, accountInfo) {
    const rows = await dbAll(this.db, 'SELECT * FROM accounts WHERE archived = 0 ORDER BY id');
    return matchAccount(rows, vendor, accountInfo);
  }

  // ─── Account CRUD ──────────────────────────────────────────────────────────

  async _insertAccount(data) {
    const name = String(data.name || data.vendor).trim();
    const { lastID } = await dbRun(
      this.db,
      `INSERT INTO accounts (name, vendor, account_info, account_ref, category, payment_method, recurring,
                             expected_amount, billing_mode, reminder_days, auto_renew, cancellation_url, notes, due_day,
                             late_fee)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name, String(data.vendor || name).trim(), data.account_info || null,
        data.account_ref || accountRefFrom(data.account_info), data.category || null,
        data.payment_method || null, data.recurring || 'monthly',
        data.expected_amount === '' || data.expected_amount == null ? null : Number(data.expected_amount),
        data.billing_mode || 'fixed', data.reminder_days ?? 3, data.auto_renew ? 1 : 0,
        data.cancellation_url || null, data.notes || null,
        data.due_day != null && data.due_day !== '' ? Number(data.due_day)
          : (isValidDateStr(data.due_date) ? dayOfMonth(data.due_date) : null),
        data.late_fee === '' || data.late_fee == null ? null : round2(data.late_fee),
      ]
    );
    return this.getAccount(lastID);
  }

  createAccount(data) {
    return this.locked(() => this._insertAccount(data));
  }

  updateAccount(id, data) {
    return this.locked(async () => {
      const existing = await this.getAccount(id);
      if (!existing) throw new HttpError(404, 'Account not found');
      const fields = ['name', 'vendor', 'account_info', 'account_ref', 'category', 'payment_method', 'recurring',
        'expected_amount', 'billing_mode', 'reminder_days', 'auto_renew', 'cancellation_url', 'notes', 'due_day', 'at_risk', 'late_fee'];
      const merged = { ...existing };
      for (const f of fields) if (data[f] !== undefined) merged[f] = data[f];
      if (data.account_info !== undefined && data.account_ref === undefined) {
        merged.account_ref = accountRefFrom(merged.account_info);
      }
      merged.expected_amount = merged.expected_amount === '' || merged.expected_amount == null
        ? null : Number(merged.expected_amount);
      merged.auto_renew = merged.auto_renew ? 1 : 0;
      merged.at_risk = merged.at_risk ? 1 : 0;
      merged.due_day = merged.due_day === '' || merged.due_day == null ? null : Number(merged.due_day);
      merged.late_fee = merged.late_fee === '' || merged.late_fee == null ? null : round2(merged.late_fee);
      await dbRun(
        this.db,
        `UPDATE accounts SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
        [...fields.map((f) => merged[f]), id]
      );
      return this.getAccount(id);
    });
  }

  /** Soft delete: history is never removed. */
  archiveAccount(id, archived = true) {
    return this.locked(async () => {
      const { changes } = await dbRun(this.db, 'UPDATE accounts SET archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
      if (!changes) throw new HttpError(404, 'Account not found');
      return { changes };
    });
  }

  // ─── Cycle internals ───────────────────────────────────────────────────────

  async _gcalCreate(bill) {
    if (!this.gcal) return;
    const eventId = await this.gcal.syncBill(bill, 'create').catch(() => null);
    if (eventId) await dbRun(this.db, 'UPDATE bills SET calendar_event_id = ? WHERE id = ?', [eventId, bill.id]);
  }

  async _gcalUpdate(bill) {
    if (!this.gcal) return;
    const eventId = await this.gcal.syncBill(bill, bill.calendar_event_id ? 'update' : 'create').catch(() => null);
    if (eventId && !bill.calendar_event_id) {
      await dbRun(this.db, 'UPDATE bills SET calendar_event_id = ? WHERE id = ?', [eventId, bill.id]);
    }
  }

  async _gcalDelete(bill) {
    if (!this.gcal || !bill.calendar_event_id) return;
    await this.gcal.syncBill(bill, 'delete').catch(() => null);
    await dbRun(this.db, 'UPDATE bills SET calendar_event_id = NULL WHERE id = ?', [bill.id]);
  }

  /** Recompute a bill's status from its payments. Leaves rolled_over alone. */
  async _refreshBillStatus(id) {
    const b = await this.getBill(id);
    if (!b || b.status === 'rolled_over') return b;
    let status;
    if (b.amount - b.amount_paid <= EPSILON) status = 'paid';
    else if (b.amount_paid > EPSILON) status = 'partial';
    else status = b.status === 'overdue' ? 'overdue' : 'pending';
    if (status !== b.status) {
      await dbRun(this.db, 'UPDATE bills SET status = ? WHERE id = ?', [status, id]);
      if (b.calendar_event_id) await this._gcalUpdate({ ...b, status });
    }
    return { ...b, status };
  }

  async _insertBill(account, f) {
    const { lastID } = await dbRun(
      this.db,
      `INSERT INTO bills (vendor, amount, due_date, account_info, payment_method, category, notes, recurring,
                          reminder_days, auto_renew, cancellation_url, status, account_id, statement_id,
                          past_due_amount, cycle_charges, on_hold)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      [
        f.vendor ?? account.vendor, round2(f.amount), f.due_date,
        f.account_info !== undefined ? f.account_info : account.account_info,
        f.payment_method !== undefined ? f.payment_method : account.payment_method,
        f.category !== undefined ? f.category : account.category,
        f.notes ?? null, f.recurring ?? account.recurring, f.reminder_days ?? account.reminder_days ?? 3,
        (f.auto_renew ?? account.auto_renew) ? 1 : 0,
        f.cancellation_url !== undefined ? f.cancellation_url : account.cancellation_url,
        account.id, f.statement_id ?? null, round2(f.past_due_amount || 0),
        f.cycle_charges == null ? round2(f.amount) : round2(f.cycle_charges),
        f.on_hold ? 1 : 0,
      ]
    );
    return this.getBill(lastID);
  }

  // ─── Credit ────────────────────────────────────────────────────────────────

  /**
   * Move up to `amount` of payments from one bill to another (null means
   * unapplied credit). Taking from a bill starts with its newest payments;
   * applying credit starts with the oldest. A payment that only partly fits
   * is split; the rows share `split_of`, so they still read and delete as one
   * payment. Returns the amount moved.
   */
  async _movePaymentAmount(fromBillId, toBillId, amount, accountId) {
    const rows = fromBillId == null
      ? await dbAll(this.db, 'SELECT * FROM payments WHERE account_id = ? AND bill_id IS NULL ORDER BY paid_on ASC, id ASC', [accountId])
      : await dbAll(this.db, 'SELECT * FROM payments WHERE bill_id = ? ORDER BY paid_on DESC, id DESC', [fromBillId]);
    let left = round2(amount);
    for (const p of rows) {
      if (left <= EPSILON) break;
      if (p.amount <= left + EPSILON) {
        await dbRun(this.db, 'UPDATE payments SET bill_id = ? WHERE id = ?', [toBillId, p.id]);
        left = round2(left - p.amount);
      } else {
        await dbRun(this.db, 'UPDATE payments SET amount = ? WHERE id = ?', [round2(p.amount - left), p.id]);
        await dbRun(
          this.db,
          `INSERT INTO payments (account_id, bill_id, split_of, amount, paid_on, payment_method, confirmation, source, inbound_message_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [p.account_id, toBillId, p.split_of || p.id, left, p.paid_on, p.payment_method, p.confirmation,
           p.source, p.inbound_message_id]
        );
        left = 0;
      }
    }
    return round2(amount - left);
  }

  /**
   * Keep credit consistent after anything changes amounts or payments: an
   * overpaid bill gives the excess back as unapplied credit, and unapplied
   * credit pays open bills oldest first, never more than each one owes.
   * Rolled-over bills are left alone; their balance lives on their successor.
   */
  async _settleCredit(accountId) {
    const touched = new Set();
    const settled = await dbAll(
      this.db,
      `${BILL_SELECT} WHERE b.account_id = ? AND b.status IN (${OPEN_SQL}, 'paid') ORDER BY b.due_date, b.id`,
      [accountId]
    );
    for (const b of settled.map(decorateBill)) {
      const excess = round2(b.amount_paid - b.amount);
      if (excess > EPSILON) {
        await this._movePaymentAmount(b.id, null, excess, accountId);
        touched.add(b.id);
      }
    }
    for (const bill of await this._openBills(accountId)) {
      const need = round2(bill.amount - bill.amount_paid);
      if (need <= EPSILON) continue;
      const moved = await this._movePaymentAmount(null, bill.id, need, accountId);
      if (moved > EPSILON) touched.add(bill.id);
      if (moved < need - EPSILON) break; // no credit left
    }
    for (const id of touched) await this._refreshBillStatus(id);
  }

  // ─── Rollover chains ───────────────────────────────────────────────────────

  /**
   * A rolled-over bill's balance was carried into its successor as a fixed
   * amount. When that balance changes afterwards (a payment on it is deleted,
   * its amount is corrected, it is deleted), push the difference along the
   * chain to the open bill. A statement's total is the vendor's own number,
   * so the walk stops before a statement cycle.
   *
   * Returns { head, statementBill, lastRolled }: the open (or paid) bill the
   * walk reached, or the statement cycle it stopped at, and the last
   * rolled-over bill before that.
   */
  async _propagateCarry(rolledBill, delta) {
    let cur = rolledBill;
    for (let i = 0; i < 1000 && cur && cur.superseded_by; i++) {
      const next = await this.getBill(cur.superseded_by);
      if (!next) break;
      if (next.statement_id) return { head: null, statementBill: next, lastRolled: cur };
      if (Math.abs(delta) > EPSILON) {
        await dbRun(
          this.db,
          `UPDATE bills SET amount = MAX(0, ROUND(amount + ?, 2)),
                            past_due_amount = MAX(0, ROUND(COALESCE(past_due_amount, 0) + ?, 2)) WHERE id = ?`,
          [delta, delta, next.id]
        );
      }
      if (next.status !== 'rolled_over') {
        await this._refreshBillStatus(next.id);
        return { head: next, statementBill: null, lastRolled: cur };
      }
      cur = next;
    }
    return { head: null, statementBill: null, lastRolled: cur };
  }

  // ─── Cycles ────────────────────────────────────────────────────────────────

  /**
   * The vendor's own earlier charges a statement bill absorbed and still owed
   * on the statement date: past-due cycles, and earlier statements whether
   * due yet or not. The statement's own charges are its total less this.
   */
  async _absorbedBalance(billId, statementDate) {
    const rows = await dbAll(
      this.db,
      `SELECT b.amount, b.due_date, b.statement_id,
              COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id AND p.paid_on <= ?), 0) AS paid
       FROM bills b WHERE b.superseded_by = ?`,
      [statementDate, billId]
    );
    return round2(rows
      .filter((b) => b.due_date < statementDate || b.statement_id)
      .reduce((s, b) => s + Math.max(0, b.amount - b.paid), 0));
  }

  /**
   * Start a new cycle for an account, closing every open cycle into it (R1).
   *
   * carry = 'add'      → the new amount is the cycle's own charges; old balances are added on top (R3).
   * carry = 'included' → the new amount already includes old balances, as a vendor statement does (R2).
   *
   * With `statementDate`, payments dated after the statement weren't counted
   * by the vendor yet, so they move onto the new cycle.
   */
  async _startCycle(account, fields, { carry = 'add', statementDate = null } = {}) {
    // A statement's total covers every open bill. Billkeep's own rollover only
    // moves cycles: an unpaid one-off fee stays a separate debt.
    const open = await this._openBills(account.id, { cyclesOnly: !statementDate });

    if (statementDate) {
      // A statement covers everything the vendor billed up to its date. A cycle
      // that was settled only *after* that date was still unpaid in the
      // vendor's total, so it is absorbed too and its late payments move over.
      // Migrated payments carry estimated dates, so they never count as late.
      const settledLate = await dbAll(
        this.db,
        `${BILL_SELECT} WHERE b.account_id = ? AND b.status = 'paid' AND EXISTS (
           SELECT 1 FROM payments p WHERE p.bill_id = b.id AND p.paid_on > ? AND p.source != 'migrated')`,
        [account.id, statementDate]
      );
      open.push(...settledLate.map(decorateBill));
      open.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : a.id - b.id));

      // Credit from payments made before the statement date is already netted
      // into the vendor's total. Attach it to a bill the statement absorbs so
      // it isn't taken off the new total a second time.
      const reflected = await dbAll(
        this.db,
        'SELECT id FROM payments WHERE account_id = ? AND bill_id IS NULL AND paid_on <= ?',
        [account.id, statementDate]
      );
      if (reflected.length) {
        let anchor = open[open.length - 1];
        if (!anchor) {
          // Nothing open: the statement absorbs the last paid bill, which
          // keeps the credit. Rolled over, its payments stay behind the
          // statement (deleting one never changes the vendor's total).
          anchor = decorateBill(await dbGet(
            this.db,
            `${BILL_SELECT} WHERE b.account_id = ? AND b.status = 'paid' ORDER BY b.due_date DESC, b.id DESC LIMIT 1`,
            [account.id]
          ));
          if (anchor) open.push(anchor);
        }
        if (anchor) {
          await dbRun(
            this.db,
            `UPDATE payments SET bill_id = ? WHERE id IN (${reflected.map(() => '?').join(',')})`,
            [anchor.id, ...reflected.map((r) => r.id)]
          );
        }
      }
    }

    let carried = 0;
    let overdueAtStatement = 0;
    // Earlier statements not yet due when this one arrived: their charges are
    // real (the vendor's), so this statement's own charges exclude them.
    let statementsNotDue = 0;
    for (const b of open) {
      let paid = b.amount_paid;
      if (statementDate) {
        const row = await dbGet(
          this.db,
          'SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE bill_id = ? AND paid_on <= ?',
          [b.id, statementDate]
        );
        paid = row.s;
        // Only cycles already past their due date on the statement date count
        // as past due; one Billkeep opened ahead of time (not yet due) does not.
        if (b.due_date < statementDate) overdueAtStatement += Math.max(0, b.amount - paid);
        else if (b.statement_id) statementsNotDue += Math.max(0, b.amount - paid);
      }
      carried += b.amount - paid;
    }
    carried = round2(carried);
    // The vendor's own earlier charges this statement absorbed; kept on the
    // statement so edits work its charges out the same way.
    const absorbedReal = round2(overdueAtStatement + statementsNotDue);
    if (fields.statement_id) {
      await dbRun(this.db, 'UPDATE statements SET absorbed_balance = ? WHERE id = ?', [absorbedReal, fields.statement_id]);
    }
    const carriedPositive = Math.max(0, carried);

    const base = round2(fields.amount);
    const amount = carry === 'add' ? round2(base + carriedPositive) : base;
    let pastDue = fields.past_due_amount != null
      ? round2(fields.past_due_amount)
      : (statementDate ? round2(overdueAtStatement) : carriedPositive);
    // Past due can never exceed what is owed on the new cycle.
    pastDue = Math.max(0, Math.min(pastDue, Math.max(0, amount)));
    const cycleCharges = fields.cycle_charges != null
      ? fields.cycle_charges
      // The absorbed balance comes off once, whichever figure states it.
      : (carry === 'add' ? base : Math.max(0, round2(base - Math.max(pastDue, absorbedReal))));

    const bill = await this._insertBill(account, {
      ...fields,
      amount: Math.max(0, amount),
      past_due_amount: pastDue,
      cycle_charges: cycleCharges,
    });

    for (const b of open) {
      await dbRun(this.db, `UPDATE bills SET status = 'rolled_over', superseded_by = ? WHERE id = ?`, [bill.id, b.id]);
      await this._gcalDelete(b);
    }

    if (statementDate && open.length) {
      // Include cycles those bills had already absorbed (chains of rollovers).
      const ids = new Set(open.map((b) => b.id));
      for (let grew = true; grew;) {
        grew = false;
        const rows = await dbAll(
          this.db,
          `SELECT id FROM bills WHERE superseded_by IN (${[...ids].map(() => '?').join(',')})`,
          [...ids]
        );
        for (const r of rows) if (r.id !== bill.id && !ids.has(r.id)) { ids.add(r.id); grew = true; }
      }
      await dbRun(
        this.db,
        `UPDATE payments SET bill_id = ?
         WHERE bill_id IN (${[...ids].map(() => '?').join(',')}) AND paid_on > ? AND source != 'migrated'`,
        [bill.id, ...ids, statementDate]
      );
    }

    // Unapplied credit pays the new cycle, up to what it owes.
    await this._settleCredit(account.id);

    const fresh = await this._refreshBillStatus(bill.id);
    await this._gcalCreate(fresh);
    if (open.length) {
      console.log(`🔁 ${account.name}: rolled ${open.length} open bill(s) into #${bill.id} ($${fresh.amount.toFixed(2)}, $${pastDue.toFixed(2)} past due)`);
    }
    return fresh;
  }

  /**
   * Restore the R1 invariant for a recurring account after something reopened
   * an older cycle (e.g. a payment was deleted): older open cycles are rolled
   * into the newest open one. One-off bills are not cycles and stay open.
   */
  async _enforceSingleOpen(accountId) {
    const account = await this.getAccount(accountId);
    if (!account || account.recurring === 'none') return;
    const open = await this._openBills(accountId, { cyclesOnly: true });
    if (open.length < 2) return;
    const keep = open[open.length - 1];
    const older = open.slice(0, -1);
    const carried = round2(older.reduce((s, b) => s + b.balance, 0));
    for (const b of older) {
      await dbRun(this.db, `UPDATE bills SET status = 'rolled_over', superseded_by = ? WHERE id = ?`, [keep.id, b.id]);
      await this._gcalDelete(b);
    }
    await dbRun(
      this.db,
      'UPDATE bills SET amount = ?, past_due_amount = ? WHERE id = ?',
      [round2(keep.amount + carried), round2((keep.past_due_amount || 0) + carried), keep.id]
    );
    await this._refreshBillStatus(keep.id);
  }

  /** Reconcile accounts after a bulk change (import, migration): R1 and credit. */
  async _reconcileAccounts(accountIds) {
    for (const id of new Set(accountIds)) {
      await this._enforceSingleOpen(id);
      await this._settleCredit(id);
    }
  }

  reconcileAccounts(accountIds) {
    return this.locked(() => this._reconcileAccounts(accountIds));
  }

  /**
   * R3: for fixed-mode recurring accounts, open the next cycle when the
   * latest one is paid, or when it's unpaid and the next due date is within
   * ROLLOVER_LEAD_DAYS. If the account is several cycles behind, jump straight
   * to the current cycle and carry the old balance once, rather than
   * inventing a charge for every missed month.
   */
  async _ensureNextCycle(accountId, today = this.today()) {
    const account = await this.getAccount(accountId);
    if (!account || account.archived || account.billing_mode !== 'fixed') return null;
    if (!account.recurring || account.recurring === 'none') return null;

    const latest = await this._latestCycle(accountId);
    if (!latest) return null;
    if (latest.on_hold) return null; // paused: no new cycles until resumed

    // Month-based cycles keep the series' day (Jan 31 → Feb 28 → Mar 31).
    const anchorDay = account.due_day || dayOfMonth(latest.due_date);
    const step = (d) => nextDueDateStr(d, account.recurring, anchorDay);

    const isOpen = OPEN_STATUSES.includes(latest.status);
    let nextDue = step(latest.due_date);
    if (!nextDue) return null;
    // A cycle the user deleted stays deleted; the one after it opens on the
    // normal schedule rather than straight away.
    let skipped = false;
    for (let i = 0; i < 1000 && account.skip_through && nextDue <= account.skip_through; i++) {
      nextDue = step(nextDue);
      skipped = true;
    }
    if ((isOpen || skipped) && addDaysStr(nextDue, -ROLLOVER_LEAD_DAYS) > today) return null;

    for (let i = 0; i < 520; i++) {
      const following = step(nextDue);
      if (addDaysStr(following, -ROLLOVER_LEAD_DAYS) > today) break;
      nextDue = following;
    }

    const base = account.expected_amount != null
      ? account.expected_amount
      : (latest.cycle_charges != null ? latest.cycle_charges : latest.amount - (latest.past_due_amount || 0));
    // A $0 cycle would count as paid at once and open another one every hour.
    if (!isOpen && round2(base) <= EPSILON) return null;

    return this._startCycle(account, {
      due_date: nextDue,
      amount: base,
      notes: latest.notes,
      vendor: latest.vendor,
      reminder_days: latest.reminder_days,
    }, { carry: 'add' });
  }

  /** Scheduler entry point: advance every fixed-mode recurring account. */
  runCycleJob(today = this.today()) {
    return this.locked(async () => {
      const accounts = await dbAll(
        this.db,
        `SELECT id FROM accounts WHERE archived = 0 AND billing_mode = 'fixed' AND recurring != 'none'`
      );
      let created = 0;
      for (const a of accounts) {
        if (await this._ensureNextCycle(a.id, today)) created++;
      }
      if (created) console.log(`🔄 Cycle job opened ${created} new bill cycle(s)`);
      return { created };
    });
  }

  // ─── Payments (R4) ─────────────────────────────────────────────────────────

  validatePayment(data) {
    const errors = [];
    const amount = Number(data.amount);
    if (isNaN(amount) || amount <= 0) errors.push('amount must be a positive number');
    if (data.paid_on !== undefined && !isValidDateStr(data.paid_on)) errors.push('paid_on must be YYYY-MM-DD');
    return errors;
  }

  /**
   * Apply a payment to the account's open cycles, oldest first (or starting at
   * `bill_id`). Anything left over is stored unapplied and becomes credit on
   * the next cycle. One logical payment may be stored as several split rows.
   */
  async _applyPayment(accountId, data, { advance = true } = {}) {
    const account = await this.getAccount(accountId);
    if (!account) throw new HttpError(404, 'Account not found');

    let remaining = round2(data.amount);
    const paidOn = data.paid_on || this.today();
    const method = data.payment_method !== undefined ? data.payment_method : account.payment_method;

    let targets = await this._openBills(accountId);
    if (data.bill_id) {
      // A payment aimed at a rolled-over cycle belongs to whatever absorbed it.
      let bill = await this.getBill(data.bill_id);
      if (!bill || bill.account_id !== account.id) throw new HttpError(400, 'bill_id does not belong to this account');
      for (let i = 0; bill && bill.status === 'rolled_over' && bill.superseded_by && i < 100; i++) {
        bill = await this.getBill(bill.superseded_by);
      }
      targets = [bill, ...targets.filter((b) => b.id !== bill.id)];
    }

    let rootId = null;
    const touched = [];
    const insert = async (billId, amount) => {
      const { lastID } = await dbRun(
        this.db,
        `INSERT INTO payments (account_id, bill_id, split_of, amount, paid_on, payment_method, confirmation, source, inbound_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [account.id, billId, rootId, round2(amount), paidOn, method || null, data.confirmation || null,
         data.source || 'manual', data.inbound_message_id || null]
      );
      rootId = rootId ?? lastID;
    };

    for (const t of targets) {
      if (remaining <= EPSILON) break;
      const balance = round2(t.amount - t.amount_paid);
      if (balance <= EPSILON) continue;
      const part = Math.min(balance, remaining);
      await insert(t.id, part);
      touched.push(t.id);
      remaining = round2(remaining - part);
    }
    if (remaining > EPSILON) await insert(null, remaining);

    for (const id of touched) await this._refreshBillStatus(id);
    if (!advance) return { id: rootId, nextBillCreated: false, nextBillId: null, nextBillVersion: null };
    const next = await this._ensureNextCycle(account.id);
    const nextBillVersion = next ? billVersion(await dbGet(this.db, 'SELECT * FROM bills WHERE id = ?', [next.id])) : null;
    return { id: rootId, nextBillCreated: !!next, nextBillId: next ? next.id : null, nextBillVersion };
  }

  recordPayment(accountId, data) {
    return this.locked(() => this._applyPayment(accountId, data));
  }

  async _deletePayment(id) {
    const row = await dbGet(this.db, 'SELECT * FROM payments WHERE id = ?', [id]);
    if (!row) throw new HttpError(404, 'Payment not found');
    const rootId = row.split_of || row.id;
    const rows = await dbAll(this.db, 'SELECT * FROM payments WHERE id = ? OR split_of = ?', [rootId, rootId]);
    await dbRun(this.db, 'DELETE FROM payments WHERE id = ? OR split_of = ?', [rootId, rootId]);
    const byBill = new Map();
    for (const r of rows) {
      if (r.bill_id) byBill.set(r.bill_id, round2((byBill.get(r.bill_id) || 0) + r.amount));
    }
    for (const [billId, amount] of byBill) {
      const bill = await this.getBill(billId);
      // A payment on a cycle that has since rolled over had lowered the balance
      // carried forward; without it, that debt is back on the bill carrying it.
      if (bill && bill.status === 'rolled_over') await this._propagateCarry(bill, amount);
      else await this._refreshBillStatus(billId);
    }
    await this._enforceSingleOpen(row.account_id);
    await this._settleCredit(row.account_id);
    return { changes: rows.length };
  }

  deletePayment(id) {
    return this.locked(() => this._deletePayment(id));
  }

  // ─── Bills as seen by the bill form (R6) ───────────────────────────────────

  /**
   * Create a bill from the classic bill form. Links it to a matching account
   * (vendor + account info) or creates a fixed-mode account. On a recurring
   * account with an unpaid cycle this starts a new cycle: `includes_past_due`
   * says whether the typed amount already contains the old balance.
   */
  async _createBillFromForm(data) {
    let account = data.account_id ? await this.getAccount(data.account_id) : null;
    if (data.account_id && !account) throw new HttpError(400, 'account_id not found');
    if (!account) account = await this.findMatching(data.vendor, data.account_info);

    const recurring = data.recurring || 'none';
    if (!account) {
      account = await this._insertAccount({
        name: data.vendor, vendor: data.vendor, account_info: data.account_info, category: data.category,
        payment_method: data.payment_method, recurring, expected_amount: Number(data.amount),
        reminder_days: data.reminder_days, auto_renew: data.auto_renew, cancellation_url: data.cancellation_url,
        due_date: data.due_date,
      });
    }

    const fields = {
      vendor: data.vendor, amount: Number(data.amount), due_date: data.due_date,
      account_info: data.account_info || null, payment_method: data.payment_method || null,
      category: data.category || null, notes: data.notes || null, recurring,
      reminder_days: data.reminder_days ?? 3, auto_renew: data.auto_renew,
      cancellation_url: data.cancellation_url || null, on_hold: !!data.on_hold,
    };

    const open = recurring !== 'none' && account.recurring !== 'none'
      ? await this._openBills(account.id, { cyclesOnly: true }) : [];
    let bill;
    const latestOpen = open[open.length - 1];
    // 'replace': the typed bill is the same cycle as the open one (e.g. Billkeep
    // opened it from expected_amount and the real bill just arrived).
    // 'new': it's the next cycle, so the open one rolls into it.
    const cycleMode = data.cycle_mode
      || (latestOpen && Math.abs(daysBetween(latestOpen.due_date, data.due_date)) <= 10 ? 'replace' : 'new');

    if (latestOpen && cycleMode === 'replace') {
      const pastDue = round2(latestOpen.past_due_amount || 0);
      const typed = round2(fields.amount);
      const amount = data.includes_past_due ? typed : round2(typed + pastDue);
      const charges = data.includes_past_due ? Math.max(0, round2(typed - pastDue)) : typed;
      await dbRun(
        this.db,
        `UPDATE bills SET vendor = ?, amount = ?, cycle_charges = ?, due_date = ?, account_info = ?, payment_method = ?,
                category = ?, notes = ?, recurring = ?, reminder_days = ?, auto_renew = ?, cancellation_url = ?,
                on_hold = ?
         WHERE id = ?`,
        [fields.vendor, amount, charges, fields.due_date, fields.account_info, fields.payment_method, fields.category,
         fields.notes, recurring, fields.reminder_days, fields.auto_renew ? 1 : 0, fields.cancellation_url,
         fields.on_hold ? 1 : 0, latestOpen.id]
      );
      await this._enforceSingleOpen(account.id);
      await this._settleCredit(account.id);
      bill = await this._refreshBillStatus(latestOpen.id);
      await this._gcalUpdate(bill);
    } else if (open.length) {
      bill = await this._startCycle(account, fields, { carry: data.includes_past_due ? 'included' : 'add' });
    } else {
      bill = await this._insertBill(account, fields);
      await this._settleCredit(account.id);
      bill = await this._refreshBillStatus(bill.id);
      await this._gcalCreate(bill);
    }

    let nextBillCreated = false;
    if (data.status === 'paid') {
      nextBillCreated = (await this._markPaid(bill.id)).nextBillCreated;
    } else if (data.status === 'overdue') {
      await dbRun(this.db, `UPDATE bills SET status = 'overdue' WHERE id = ? AND status = 'pending'`, [bill.id]);
    }
    await this._syncAccountFromLatest(account.id);
    return { id: bill.id, account_id: account.id, nextBillCreated };
  }

  createBillFromForm(data) {
    return this.locked(() => this._createBillFromForm(data));
  }

  /** "Mark paid": record a payment for the remaining balance (R6). */
  async _markPaid(billId, { paid_on, payment_method } = {}) {
    const bill = await this.getBill(billId);
    if (!bill) throw new HttpError(404, 'Bill not found');
    if (bill.status === 'rolled_over') throw new HttpError(400, 'This bill was rolled into a newer one; pay that bill instead');
    const balance = round2(bill.amount - bill.amount_paid);
    if (balance <= EPSILON) {
      await this._refreshBillStatus(billId);
      return { nextBillCreated: !!(await this._ensureNextCycle(bill.account_id)) };
    }
    return this._applyPayment(bill.account_id, {
      amount: balance, bill_id: billId, paid_on: paid_on || this.today(),
      payment_method: payment_method !== undefined ? payment_method : bill.payment_method, source: 'quick',
    });
  }

  markPaid(billId, opts) {
    return this.locked(() => this._markPaid(billId, opts));
  }

  /**
   * Undo one "Mark paid" (the toast's Undo): delete that payment and, when
   * paying it opened the next cycle (`nextBillId`, from the pay response),
   * that cycle too. Refuses (409) once that cycle has money on it or another
   * cycle followed it, so a late Undo can't leave the ledger in a mixed state.
   * `nextBillVersion` (also from the pay response) is that cycle's fingerprint
   * as it was opened: any edit since (amount, due date, notes...) changes it,
   * and Undo refuses rather than delete someone's edit.
   */
  async _undoMarkPaid(billId, paymentId, nextBillId = null, nextBillVersion = null) {
    const payment = await dbGet(this.db, 'SELECT * FROM payments WHERE id = ?', [paymentId]);
    if (!payment || payment.split_of || !UNDOABLE_SOURCES.includes(payment.source) || Number(payment.bill_id) !== Number(billId)) {
      throw new HttpError(400, 'That payment is not a "mark paid" on this bill');
    }
    if (nextBillId) {
      const opened = await dbGet(this.db, 'SELECT * FROM bills WHERE id = ? AND account_id = ?', [nextBillId, payment.account_id]);
      const latest = await this._latestCycle(payment.account_id);
      const touched = opened && await dbGet(
        this.db,
        `SELECT (SELECT COUNT(*) FROM payments WHERE bill_id = ?) + (SELECT COUNT(*) FROM bills WHERE superseded_by = ?) AS n`,
        [opened.id, opened.id]
      );
      const untouched = opened && latest && latest.id === opened.id && opened.status === 'pending'
        && !opened.statement_id && touched.n === 0 && opened.created_at >= payment.created_at
        && !!nextBillVersion && billVersion(opened) === nextBillVersion;
      if (!untouched) throw new HttpError(409, 'The next bill has changed since, so this payment can no longer be undone here');
      await this._gcalDelete(decorateBill(opened));
      await dbRun(this.db, 'DELETE FROM bills WHERE id = ?', [opened.id]);
    }
    await this._deletePayment(paymentId);
    return { undone: true };
  }

  undoMarkPaid(billId, paymentId, nextBillId, nextBillVersion) {
    return this.locked(() => this._undoMarkPaid(billId, paymentId, nextBillId, nextBillVersion));
  }

  // ─── Stretch: pay a plan, undo a plan ──────────────────────────────────────

  /**
   * Stretch's "Pay these": one payment per bill, each for the amount the plan
   * showed (the whole balance, or part of it for the plan's last bill). Every
   * item is checked before anything is paid, so a plan built on stale figures
   * pays nothing (409) instead of half of it.
   */
  async _payPlan(items, { paid_on } = {}) {
    if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'payments must list at least one bill');
    if (items.length > MAX_PLAN_ITEMS) throw new HttpError(400, `A plan can pay at most ${MAX_PLAN_ITEMS} bills`);
    if (paid_on !== undefined && !isValidDateStr(paid_on)) throw new HttpError(400, 'paid_on must be YYYY-MM-DD');
    const seen = new Set();
    const parsed = items.map((item) => {
      const billId = Number(item && item.bill_id);
      const amount = round2(item && item.amount);
      if (!Number.isInteger(billId) || billId <= 0) throw new HttpError(400, 'Each payment needs a bill_id');
      if (seen.has(billId)) throw new HttpError(400, 'A bill can appear only once in a plan');
      if (!(amount > 0)) throw new HttpError(400, 'Each payment needs a positive amount');
      seen.add(billId);
      return { billId, amount };
    });
    const checked = [];
    for (const { billId, amount } of parsed) {
      const bill = await this.getBill(billId);
      if (!bill) throw new HttpError(404, 'Bill not found');
      if (!OPEN_STATUSES.includes(bill.status) || bill.balance <= EPSILON) {
        throw new HttpError(409, `${bill.vendor} is already settled. Refresh to see new plans.`);
      }
      if (bill.on_hold) throw new HttpError(409, `${bill.vendor} is on hold. Refresh to see new plans.`);
      if (amount > bill.balance + EPSILON) {
        throw new HttpError(409, `${bill.vendor} has less left to pay than this plan shows. Refresh to see new plans.`);
      }
      checked.push({ bill, amount });
    }

    const paidOn = paid_on || this.today();
    // Cycles advance only once every payment is in: paying one bill must not
    // roll another bill of the same plan into a new cycle under it.
    const payments = [];
    let total = 0;
    for (const { bill: planned, amount: want } of checked) {
      const bill = await this.getBill(planned.id);
      if (!bill || !OPEN_STATUSES.includes(bill.status) || bill.balance <= EPSILON) {
        throw new Error(`Plan payment to bill ${planned.id} found it settled mid-plan`); // checked above, in the lock
      }
      const amount = round2(Math.min(want, bill.balance));
      const r = await this._applyPayment(bill.account_id, {
        amount, bill_id: bill.id, paid_on: paidOn, payment_method: bill.payment_method, source: 'plan',
      }, { advance: false });
      payments.push({ bill_id: bill.id, account_id: bill.account_id, payment_id: r.id, amount, nextBillId: null, nextBillVersion: null });
      total = round2(total + amount);
    }

    for (const accountId of [...new Set(payments.map((p) => p.account_id))]) {
      const next = await this._ensureNextCycle(accountId);
      if (!next) continue;
      // A cycle that absorbed an unpaid bill is the rollover the cycle job
      // would make anyway: Undo leaves it and moves the debt back onto it.
      const { n } = await dbGet(this.db, 'SELECT COUNT(*) AS n FROM bills WHERE superseded_by = ?', [next.id]);
      if (n) continue;
      // Otherwise it opened because a cycle got paid: it's that payment's to undo.
      const mine = payments.filter((p) => p.account_id === accountId);
      let owner = mine[mine.length - 1];
      for (const p of [...mine].reverse()) {
        const b = await this.getBill(p.bill_id);
        if (b && b.status === 'paid' && (b.recurring || 'none') !== 'none') { owner = p; break; }
      }
      owner.nextBillId = next.id;
      owner.nextBillVersion = billVersion(await dbGet(this.db, 'SELECT * FROM bills WHERE id = ?', [next.id]));
    }
    return { payments: payments.map(({ account_id, ...p }) => p), total };
  }

  payPlan(items, opts) {
    return this.locked(() => this._payPlan(items, opts));
  }

  /**
   * Undo a whole plan: each payment as the toast's Undo would, newest first,
   * so a cycle one payment opened is gone before the payment before it is
   * checked. One that can't be undone any more (its next bill changed) stays,
   * and is reported in `kept`; the rest are still undone.
   */
  async _undoPlan(items) {
    if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'payments must list at least one payment');
    if (items.length > MAX_PLAN_ITEMS) throw new HttpError(400, `A plan has at most ${MAX_PLAN_ITEMS} payments`);
    const parsed = items.map((item) => {
      const billId = Number(item && item.bill_id);
      const paymentId = Number(item && item.payment_id);
      const rawNext = item && item.next_bill_id;
      const nextBillId = rawNext == null ? null : Number(rawNext);
      if (!Number.isInteger(billId) || billId <= 0 || !Number.isInteger(paymentId) || paymentId <= 0) {
        throw new HttpError(400, 'Each payment needs a bill_id and a payment_id');
      }
      if (nextBillId !== null && (!Number.isInteger(nextBillId) || nextBillId <= 0)) {
        throw new HttpError(400, 'next_bill_id must be a bill id');
      }
      const v = item.next_bill_version;
      const nextBillVersion = typeof v === 'string' && /^[0-9a-f]{32}$/.test(v) ? v : null;
      return { billId, paymentId, nextBillId, nextBillVersion };
    });
    let undone = 0;
    const kept = [];
    for (const p of [...parsed].reverse()) {
      const payment = await dbGet(this.db, 'SELECT source FROM payments WHERE id = ?', [p.paymentId]);
      if (!payment || payment.source !== 'plan') {
        kept.push({ bill_id: p.billId, payment_id: p.paymentId, reason: 'That payment is not part of a plan' });
        continue;
      }
      try {
        await this._undoMarkPaid(p.billId, p.paymentId, p.nextBillId, p.nextBillVersion);
        undone++;
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        kept.push({ bill_id: p.billId, payment_id: p.paymentId, reason: err.message });
      }
    }
    return { undone, kept };
  }

  undoPlan(items) {
    return this.locked(() => this._undoPlan(items));
  }

  /** Undo "mark paid": remove the payments Billkeep created for this bill. */
  async _unmarkPaid(billId) {
    const rows = await dbAll(
      this.db,
      `SELECT id FROM payments WHERE bill_id = ? AND source IN (${AUTO_PAYMENT_SOURCES.map(() => '?').join(',')})`,
      [billId, ...AUTO_PAYMENT_SOURCES]
    );
    for (const r of rows) {
      const still = await dbGet(this.db, 'SELECT id FROM payments WHERE id = ?', [r.id]);
      if (still) await this._deletePayment(r.id);
    }
    return this._refreshBillStatus(billId);
  }

  /**
   * Edit a bill from the bill form. Money state is driven by payments, so the
   * status field is interpreted: 'paid' records a payment, leaving 'paid'
   * removes auto-created payments, 'overdue' is kept as a manual flag.
   */
  async _updateBillFromForm(id, data, existing) {
    const recurring = data.recurring || existing.recurring || 'none';
    const accountId = existing.account_id;
    const latestBefore = accountId ? await this._latestCycle(accountId) : null;
    const { changes } = await dbRun(
      this.db,
      `UPDATE bills SET vendor = ?, amount = ?, due_date = ?, account_info = ?, payment_method = ?, category = ?,
              notes = ?, recurring = ?, reminder_days = ?, auto_renew = ?, cancellation_url = ?,
              on_hold = ?, snoozed_until = ?
       WHERE id = ?`,
      [
        data.vendor, round2(data.amount), data.due_date, data.account_info || null, data.payment_method || null,
        data.category || null, data.notes || null, recurring, data.reminder_days ?? existing.reminder_days ?? 3,
        (data.auto_renew ?? existing.auto_renew) ? 1 : 0,
        data.cancellation_url !== undefined ? data.cancellation_url : existing.cancellation_url,
        (data.on_hold !== undefined ? data.on_hold : existing.on_hold) ? 1 : 0,
        (data.snoozed_until !== undefined ? data.snoozed_until : existing.snoozed_until) || null,
        id,
      ]
    );

    const delta = round2(round2(data.amount) - round2(existing.amount));
    if (Math.abs(delta) > EPSILON) {
      // Cycle charges follow the amount minus whatever was carried in.
      await dbRun(
        this.db,
        'UPDATE bills SET cycle_charges = MAX(0, amount - COALESCE(past_due_amount, 0)) WHERE id = ?',
        [id]
      );
      // A corrected rolled-over cycle changes the balance it carried forward.
      if (existing.status === 'rolled_over') await this._propagateCarry(existing, delta);
    }

    // Editing the account's newest cycle updates its defaults (amount,
    // recurrence, ...) before anything below opens the next cycle from them.
    if (latestBefore && String(latestBefore.id) === String(id)) {
      await this._syncAccountFrom(accountId, await this.getBill(id));
    }

    let nextBillCreated = false;
    if (existing.status !== 'rolled_over') {
      const wantsPaid = data.status === 'paid';
      if (wantsPaid && existing.status !== 'paid') {
        nextBillCreated = (await this._markPaid(id)).nextBillCreated;
      } else if (!wantsPaid && existing.status === 'paid') {
        await this._unmarkPaid(id);
      }
      const current = await this._refreshBillStatus(id);
      // 'overdue' / 'pending' are manual flags on an unpaid cycle that has no payments.
      if (current && ['pending', 'overdue'].includes(current.status)
          && ['pending', 'overdue'].includes(data.status) && current.status !== data.status) {
        await dbRun(this.db, 'UPDATE bills SET status = ? WHERE id = ?', [data.status, id]);
      }
    }

    if (accountId) {
      await this._enforceSingleOpen(accountId);
      await this._settleCredit(accountId);
    }
    const updated = await this.getBill(id);
    if (updated && updated.status !== 'rolled_over') await this._gcalUpdate(updated);
    return { changes, nextBillCreated };
  }

  updateBillFromForm(id, data, existing) {
    return this.locked(() => this._updateBillFromForm(id, data, existing));
  }

  /** Copy a cycle's details onto its account as the defaults for future cycles. */
  async _syncAccountFrom(accountId, bill) {
    const account = await this.getAccount(accountId);
    if (!account || !bill) return;
    const expected = account.billing_mode === 'fixed'
      ? round2(bill.cycle_charges != null ? bill.cycle_charges : bill.amount - (bill.past_due_amount || 0))
      : account.expected_amount;
    // Keep the series' day of month unless this date only moved because the
    // month is shorter (Feb 28 for a series due on the 31st).
    const day = dayOfMonth(bill.due_date);
    const dueDay = isMonthEnd(bill.due_date) && account.due_day > day ? account.due_day : day;
    await dbRun(
      this.db,
      `UPDATE accounts SET vendor = ?, category = ?, payment_method = ?, recurring = ?, reminder_days = ?,
              auto_renew = ?, cancellation_url = ?, expected_amount = ?, due_day = ?,
              name = CASE WHEN name = vendor THEN ? ELSE name END
       WHERE id = ?`,
      [bill.vendor, bill.category, bill.payment_method, bill.recurring, bill.reminder_days,
       bill.auto_renew ? 1 : 0, bill.cancellation_url, expected, dueDay || null, bill.vendor, accountId]
    );
  }

  /** Keep account defaults in step with the account's newest cycle. */
  async _syncAccountFromLatest(accountId) {
    return this._syncAccountFrom(accountId, await this._latestCycle(accountId));
  }

  /**
   * Delete a cycle. Cycles it had absorbed are reopened; payments Billkeep
   * created for it are removed, while real payments move to the newest
   * reopened cycle (or become unapplied credit).
   */
  async _deleteBill(id) {
    const bill = await this.getBill(id);
    if (!bill) return { changes: 0 };
    if (bill.status === 'rolled_over') return this._deleteRolledBill(bill);
    const absorbed = await dbAll(this.db, 'SELECT * FROM bills WHERE superseded_by = ? ORDER BY due_date, id', [id]);

    // Deleting the newest cycle of a fixed-amount series means "no bill this
    // cycle". Remember that, or the cycle job would open it again.
    const account = bill.account_id ? await this.getAccount(bill.account_id) : null;
    if (account && account.billing_mode === 'fixed' && account.recurring !== 'none'
        && bill.recurring !== 'none' && !bill.statement_id) {
      const latest = await this._latestCycle(account.id);
      if (latest && latest.id === bill.id) {
        await dbRun(
          this.db,
          'UPDATE accounts SET skip_through = ? WHERE id = ? AND (skip_through IS NULL OR skip_through < ?)',
          [bill.due_date, account.id, bill.due_date]
        );
      }
    }

    await dbRun(
      this.db,
      `DELETE FROM payments WHERE bill_id = ? AND source IN (${AUTO_PAYMENT_SOURCES.map(() => '?').join(',')})`,
      [id, ...AUTO_PAYMENT_SOURCES]
    );
    await dbRun(this.db, 'UPDATE bills SET superseded_by = NULL WHERE superseded_by = ?', [id]);
    for (const b of absorbed) {
      await dbRun(this.db, `UPDATE bills SET status = 'pending' WHERE id = ?`, [b.id]);
    }
    const reopenTarget = absorbed.length ? absorbed[absorbed.length - 1].id : null;
    await dbRun(this.db, 'UPDATE payments SET bill_id = ? WHERE bill_id = ?', [reopenTarget, id]);

    await this._gcalDelete(bill);
    const { changes } = await dbRun(this.db, 'DELETE FROM bills WHERE id = ?', [id]);

    for (const b of absorbed) {
      const fresh = await this._refreshBillStatus(b.id);
      await this._gcalCreate(fresh);
    }
    if (bill.account_id) {
      await this._enforceSingleOpen(bill.account_id);
      await this._settleCredit(bill.account_id);
    }
    return { changes };
  }

  /**
   * Delete a cycle that already rolled into a later one. Its own charges come
   * off the chain, the cycles it had absorbed now roll into its successor
   * (their balances are already counted there), and real payments on it stay
   * on the account.
   */
  async _deleteRolledBill(bill) {
    const own = round2(bill.cycle_charges != null ? bill.cycle_charges : bill.amount - (bill.past_due_amount || 0));
    // What this cycle added to the balance carried forward, net of its payments.
    const contributed = round2(own - bill.amount_paid);
    const { head, lastRolled } = await this._propagateCarry(bill, -contributed);

    const absorbed = await dbAll(this.db, 'SELECT id FROM bills WHERE superseded_by = ? ORDER BY due_date DESC, id DESC', [bill.id]);
    await dbRun(this.db, 'UPDATE bills SET superseded_by = ? WHERE superseded_by = ?', [bill.superseded_by, bill.id]);

    // Where its real payments go: the open bill when the walk reached one.
    // Behind a statement they were already in the vendor's total, so they stay
    // on a bill the statement absorbed.
    let target = head ? head.id : null;
    if (!head) {
      if (lastRolled && lastRolled.id !== bill.id) target = lastRolled.id;
      else if (absorbed.length) target = absorbed[0].id;
      else {
        const sibling = await dbGet(
          this.db,
          'SELECT id FROM bills WHERE superseded_by = ? AND id != ? ORDER BY due_date DESC, id DESC LIMIT 1',
          [bill.superseded_by, bill.id]
        );
        target = sibling ? sibling.id : null;
      }
    }
    await dbRun(
      this.db,
      `DELETE FROM payments WHERE bill_id = ? AND source IN (${AUTO_PAYMENT_SOURCES.map(() => '?').join(',')})`,
      [bill.id, ...AUTO_PAYMENT_SOURCES]
    );
    await dbRun(this.db, 'UPDATE payments SET bill_id = ? WHERE bill_id = ?', [target, bill.id]);
    const { changes } = await dbRun(this.db, 'DELETE FROM bills WHERE id = ?', [bill.id]);
    if (bill.account_id) await this._settleCredit(bill.account_id);
    // The payments that moved can settle the bill they landed on.
    if (target) await this._refreshBillStatus(target);
    return { changes };
  }

  deleteBill(id) {
    return this.locked(() => this._deleteBill(id));
  }
}

AccountService.HttpError = HttpError;
AccountService.decorateBill = decorateBill;
AccountService.round2 = round2;
AccountService.REPLACED_BY_STATEMENT = REPLACED_BY_STATEMENT;
module.exports = AccountService;
