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

const { dbGet, dbAll, dbRun } = require('../db');
const { OPEN_STATUSES, VALID_RECURRING, BILLING_MODES, EPSILON, ROLLOVER_LEAD_DAYS } = require('../constants');
const { nextDueDateStr, todayStr, addDaysStr, isValidDateStr } = require('../utils/dates');
const { accountKey, accountRefFrom } = require('../db/accountBackfill');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const OPEN_SQL = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

// Payments Billarr created itself on "mark paid" or during migration. Undoing
// "mark paid" removes these; payments the user entered explicitly are kept.
const AUTO_PAYMENT_SOURCES = ['quick', 'migrated'];

const BILL_SELECT = `
  SELECT b.*,
         COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0) AS amount_paid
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
    const rows = await dbAll(this.db, `${BILL_SELECT} ORDER BY b.due_date ASC, b.id ASC`);
    return rows.map(decorateBill);
  }

  async _openBills(accountId) {
    const rows = await dbAll(
      this.db,
      `${BILL_SELECT} WHERE b.account_id = ? AND b.status IN (${OPEN_SQL}) ORDER BY b.due_date ASC, b.id ASC`,
      [accountId]
    );
    return rows.map(decorateBill);
  }

  async _latestCycle(accountId) {
    return decorateBill(await dbGet(
      this.db,
      `${BILL_SELECT} WHERE b.account_id = ? AND b.status != 'rolled_over'
       ORDER BY b.due_date DESC, b.id DESC LIMIT 1`,
      [accountId]
    ));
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
    const key = accountKey(vendor, accountInfo);
    const rows = await dbAll(this.db, 'SELECT * FROM accounts WHERE archived = 0 ORDER BY id');
    const exact = rows.find((a) => accountKey(a.vendor, a.account_info) === key);
    if (exact) return exact;
    if (String(accountInfo || '').trim()) return null;
    const vendorKey = accountKey(vendor, '');
    const sameVendor = rows.filter((a) => accountKey(a.vendor, '') === vendorKey);
    return sameVendor.length === 1 ? sameVendor[0] : null;
  }

  // ─── Account CRUD ──────────────────────────────────────────────────────────

  async _insertAccount(data) {
    const name = String(data.name || data.vendor).trim();
    const { lastID } = await dbRun(
      this.db,
      `INSERT INTO accounts (name, vendor, account_info, account_ref, category, payment_method, recurring,
                             expected_amount, billing_mode, reminder_days, auto_renew, cancellation_url, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name, String(data.vendor || name).trim(), data.account_info || null,
        data.account_ref || accountRefFrom(data.account_info), data.category || null,
        data.payment_method || null, data.recurring || 'monthly',
        data.expected_amount === '' || data.expected_amount == null ? null : Number(data.expected_amount),
        data.billing_mode || 'fixed', data.reminder_days ?? 3, data.auto_renew ? 1 : 0,
        data.cancellation_url || null, data.notes || null,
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
        'expected_amount', 'billing_mode', 'reminder_days', 'auto_renew', 'cancellation_url', 'notes'];
      const merged = { ...existing };
      for (const f of fields) if (data[f] !== undefined) merged[f] = data[f];
      if (data.account_info !== undefined && data.account_ref === undefined) {
        merged.account_ref = accountRefFrom(merged.account_info);
      }
      merged.expected_amount = merged.expected_amount === '' || merged.expected_amount == null
        ? null : Number(merged.expected_amount);
      merged.auto_renew = merged.auto_renew ? 1 : 0;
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
    const open = await this._openBills(account.id);

    // A statement covers everything the vendor billed up to its date. A cycle
    // that was settled only *after* that date was still unpaid in the
    // vendor's total, so it is absorbed too and its late payments move over.
    if (statementDate) {
      const settledLate = await dbAll(
        this.db,
        `${BILL_SELECT} WHERE b.account_id = ? AND b.status = 'paid' AND EXISTS (
           SELECT 1 FROM payments p WHERE p.bill_id = b.id AND p.paid_on > ?)`,
        [account.id, statementDate]
      );
      open.push(...settledLate.map(decorateBill));
    }

    let carried = 0;
    let overdueAtStatement = 0;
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
        // as past due; one Billarr opened ahead of time (not yet due) does not.
        if (b.due_date < statementDate) overdueAtStatement += Math.max(0, b.amount - paid);
      }
      carried += b.amount - paid;
    }
    carried = round2(carried);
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
      : (carry === 'add' ? base : Math.max(0, round2(base - pastDue)));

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

    // Unapplied payments (credit) always land on the newest cycle.
    await dbRun(
      this.db,
      'UPDATE payments SET bill_id = ? WHERE account_id = ? AND bill_id IS NULL',
      [bill.id, account.id]
    );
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
        `UPDATE payments SET bill_id = ? WHERE bill_id IN (${[...ids].map(() => '?').join(',')}) AND paid_on > ?`,
        [bill.id, ...ids, statementDate]
      );
    }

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
   * into the newest open one.
   */
  async _enforceSingleOpen(accountId) {
    const account = await this.getAccount(accountId);
    if (!account || account.recurring === 'none') return;
    const open = await this._openBills(accountId);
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

    const isOpen = OPEN_STATUSES.includes(latest.status);
    let nextDue = nextDueDateStr(latest.due_date, account.recurring);
    if (!nextDue) return null;
    if (isOpen && addDaysStr(nextDue, -ROLLOVER_LEAD_DAYS) > today) return null;

    for (let i = 0; i < 520; i++) {
      const following = nextDueDateStr(nextDue, account.recurring);
      if (addDaysStr(following, -ROLLOVER_LEAD_DAYS) > today) break;
      nextDue = following;
    }

    const base = account.expected_amount != null
      ? account.expected_amount
      : (latest.cycle_charges != null ? latest.cycle_charges : latest.amount - (latest.past_due_amount || 0));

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
  async _applyPayment(accountId, data) {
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
    const next = await this._ensureNextCycle(account.id);
    return { id: rootId, nextBillCreated: !!next };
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
    for (const billId of new Set(rows.map((r) => r.bill_id).filter(Boolean))) {
      await this._refreshBillStatus(billId);
    }
    await this._enforceSingleOpen(row.account_id);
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
      });
    }

    const fields = {
      vendor: data.vendor, amount: Number(data.amount), due_date: data.due_date,
      account_info: data.account_info || null, payment_method: data.payment_method || null,
      category: data.category || null, notes: data.notes || null, recurring,
      reminder_days: data.reminder_days ?? 3, auto_renew: data.auto_renew,
      cancellation_url: data.cancellation_url || null, on_hold: !!data.on_hold,
    };

    const open = recurring !== 'none' && account.recurring !== 'none' ? await this._openBills(account.id) : [];
    let bill;
    const latestOpen = open[open.length - 1];
    // 'replace': the typed bill is the same cycle as the open one (e.g. Billarr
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
      bill = await this._refreshBillStatus(latestOpen.id);
      await this._gcalUpdate(bill);
      await this._enforceSingleOpen(account.id);
    } else if (open.length) {
      bill = await this._startCycle(account, fields, { carry: data.includes_past_due ? 'included' : 'add' });
    } else {
      bill = await this._insertBill(account, fields);
      await dbRun(this.db, 'UPDATE payments SET bill_id = ? WHERE account_id = ? AND bill_id IS NULL', [bill.id, account.id]);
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

  /** Undo "mark paid": remove the payments Billarr created for this bill. */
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

    // Cycle charges follow the amount minus whatever was carried in.
    if (Number(data.amount) !== Number(existing.amount)) {
      await dbRun(
        this.db,
        'UPDATE bills SET cycle_charges = MAX(0, amount - COALESCE(past_due_amount, 0)) WHERE id = ?',
        [id]
      );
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

    if (existing.account_id) {
      await this._syncAccountFromLatest(existing.account_id);
      await this._enforceSingleOpen(existing.account_id);
    }
    const updated = await this.getBill(id);
    if (updated && updated.status !== 'rolled_over') await this._gcalUpdate(updated);
    return { changes, nextBillCreated };
  }

  updateBillFromForm(id, data, existing) {
    return this.locked(() => this._updateBillFromForm(id, data, existing));
  }

  /** Keep account defaults in step with the newest cycle the user edited. */
  async _syncAccountFromLatest(accountId) {
    const account = await this.getAccount(accountId);
    const latest = await this._latestCycle(accountId);
    if (!account || !latest) return;
    const expected = account.billing_mode === 'fixed'
      ? round2(latest.cycle_charges != null ? latest.cycle_charges : latest.amount - (latest.past_due_amount || 0))
      : account.expected_amount;
    await dbRun(
      this.db,
      `UPDATE accounts SET vendor = ?, category = ?, payment_method = ?, recurring = ?, reminder_days = ?,
              auto_renew = ?, cancellation_url = ?, expected_amount = ?,
              name = CASE WHEN name = vendor THEN ? ELSE name END
       WHERE id = ?`,
      [latest.vendor, latest.category, latest.payment_method, latest.recurring, latest.reminder_days,
       latest.auto_renew ? 1 : 0, latest.cancellation_url, expected, latest.vendor, accountId]
    );
  }

  /**
   * Delete a cycle. Cycles it had absorbed are reopened; payments Billarr
   * created for it are removed, while real payments move to the newest
   * reopened cycle (or become unapplied credit).
   */
  async _deleteBill(id) {
    const bill = await this.getBill(id);
    if (!bill) return { changes: 0 };
    const absorbed = await dbAll(this.db, 'SELECT * FROM bills WHERE superseded_by = ? ORDER BY due_date, id', [id]);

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
    if (bill.account_id) await this._enforceSingleOpen(bill.account_id);
    return { changes };
  }

  deleteBill(id) {
    return this.locked(() => this._deleteBill(id));
  }
}

AccountService.HttpError = HttpError;
AccountService.decorateBill = decorateBill;
AccountService.round2 = round2;
module.exports = AccountService;
