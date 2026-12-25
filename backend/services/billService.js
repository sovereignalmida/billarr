/**
 * BillService — all bill business logic.
 *
 * Intentionally decoupled from Express so it can be called directly
 * by AI agents, webhooks, CLI tools, or tests without going through HTTP.
 */

const { dbAll, dbRun } = require('../db');
const { VALID_RECURRING } = require('../constants');

// Statuses a person (or an import) may set. 'partial' and 'rolled_over' are
// derived by the ledger from payments and rollovers.
const INPUT_STATUSES = ['pending', 'paid', 'overdue'];
const { backfillAccounts } = require('../db/accountBackfill');

/** Record a price change in bill_amount_history when amount differs. */
async function recordAmountChange(db, billId, oldAmount, newAmount) {
  const old = parseFloat(oldAmount);
  const next = parseFloat(newAmount);
  if (isNaN(old) || isNaN(next) || old === next) return;
  await dbRun(
    db,
    'INSERT INTO bill_amount_history (bill_id, old_amount, new_amount) VALUES (?, ?, ?)',
    [billId, old, next]
  ).catch(err => console.error('Failed to record amount change:', err));
}

class BillService {
  /**
   * @param {AccountService} accountService  owns cycles, payments and rollover;
   *        bill mutations are delegated to it so the R1–R6 rules hold.
   */
  constructor(db, accountService) {
    this.db = db;
    this.accounts = accountService;
  }

  // ─── Validation ────────────────────────────────────────────────────────────

  /**
   * @param {object} [existing] the bill being edited: its current derived
   *        status may be sent back unchanged (the form echoes it).
   */
  validate({ vendor, amount, due_date, reminder_days, status, recurring, cycle_mode }, existing = null) {
    const errors = [];
    if (!vendor || !String(vendor).trim()) {
      errors.push('vendor is required');
    }
    if (amount === undefined || amount === null || isNaN(Number(amount)) || Number(amount) <= 0) {
      errors.push('amount must be a positive number');
    }
    if (!due_date || isNaN(Date.parse(due_date))) {
      errors.push('due_date must be a valid date');
    }
    if (reminder_days !== undefined && reminder_days !== null) {
      const rd = Number(reminder_days);
      if (isNaN(rd) || rd < 0 || rd > 30) errors.push('reminder_days must be between 0 and 30');
    }
    if (status && !INPUT_STATUSES.includes(status) && !(existing && existing.status === status)) {
      errors.push(`status must be one of: ${INPUT_STATUSES.join(', ')}`);
    }
    if (recurring && !VALID_RECURRING.includes(recurring)) {
      errors.push(`recurring must be one of: ${VALID_RECURRING.join(', ')}`);
    }
    if (cycle_mode && !['replace', 'new'].includes(cycle_mode)) {
      errors.push('cycle_mode must be replace or new');
    }
    return errors;
  }

  // ─── Queries ───────────────────────────────────────────────────────────────

  /** All bills, with amount_paid and balance. */
  getAll() {
    return this.accounts.getAllBills();
  }

  getById(id) {
    return this.accounts.getBill(id);
  }

  /** Bill plus the payments applied to it and the cycles it absorbed. */
  async getDetail(id) {
    const bill = await this.accounts.getBill(id);
    if (!bill) return null;
    const [payments, absorbed] = await Promise.all([
      dbAll(this.db, 'SELECT * FROM payments WHERE bill_id = ? ORDER BY paid_on, id', [id]),
      dbAll(this.db, 'SELECT id, due_date, amount FROM bills WHERE superseded_by = ? ORDER BY due_date', [id]),
    ]);
    return { ...bill, payments, absorbed };
  }

  // ─── Mutations ─────────────────────────────────────────────────────────────

  create(data) {
    return this.accounts.createBillFromForm(data);
  }

  async update(id, data, existingBill) {
    await recordAmountChange(this.db, id, existingBill.amount, data.amount);
    return this.accounts.updateBillFromForm(id, data, existingBill);
  }

  delete(id) {
    return this.accounts.deleteBill(id);
  }

  markPaid(id, opts) {
    return this.accounts.markPaid(id, opts);
  }

  undoMarkPaid(id, paymentId, nextBillId, nextBillVersion) {
    return this.accounts.undoMarkPaid(id, paymentId, nextBillId, nextBillVersion);
  }

  // ─── CSV import ────────────────────────────────────────────────────────────

  async importRows(rows) {
    let imported = 0;
    let skipped = 0;

    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO bills (vendor, amount, due_date, account_info, payment_method, category, notes, recurring, reminder_days, status, created_at, past_due_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    await new Promise((resolve) => {
      rows.forEach(r => {
        // A Billkeep export carries derived statuses. The CSV has no payment
        // amounts, so a partly paid bill comes back as unpaid; a rolled-over
        // bill stays rolled over (its balance is already in its successor).
        if (r.status === 'partial') r = { ...r, status: 'pending' };
        const errors = this.validate(r, r.status === 'rolled_over' ? { status: 'rolled_over' } : null);
        if (errors.length > 0) { skipped++; return; }
        stmt.run(
          r.vendor, Number(r.amount), r.due_date, r.account_info || null,
          r.payment_method || null, r.category || null, r.notes || null,
          r.recurring || 'none', Number(r.reminder_days) || 3,
          r.status || 'pending', r.created_at || null,
          Math.min(Number(r.amount), Math.max(0, Number(r.past_due_amount) || 0)),
          (err) => { if (err) skipped++; else imported++; }
        );
      });
      stmt.finalize(resolve);
    });

    // Imported rows arrive without accounts; link them like the upgrade migration
    // does, then reconcile accounts that already had cycles (one open cycle,
    // credit applied).
    const linked = await this.accounts.locked(async () => {
      const result = await backfillAccounts(this.db);
      await this.accounts._reconcileAccounts(result.existingAccountIds);
      return result;
    });
    return { imported, skipped, collapsed: linked.collapses.length };
  }
}

module.exports = BillService;
