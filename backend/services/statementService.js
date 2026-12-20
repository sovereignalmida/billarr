/**
 * StatementService — vendor statements (R2).
 *
 * Recording a statement starts a new cycle whose amount is the statement's
 * total due. The vendor has already counted the old unpaid balance, so open
 * cycles roll into it without being added again.
 */

const { dbGet, dbAll, dbRun } = require('../db');
const { isValidDateStr } = require('../utils/dates');
const AccountService = require('./accountService');

const { HttpError, round2 } = AccountService;
const MONEY_FIELDS = ['previous_balance', 'payments_received', 'past_due_amount', 'new_charges', 'fees', 'minimum_due'];

function num(v) {
  return v === undefined || v === null || v === '' ? null : Number(v);
}

/** Charges that belong to this cycle alone, used by reports. */
function cycleChargesOf(s) {
  if (s.new_charges != null) return round2(s.new_charges + (s.fees || 0));
  return Math.max(0, round2(s.total_due - (s.past_due_amount || 0)));
}

class StatementService {
  constructor(db, accountService) {
    this.db = db;
    this.accounts = accountService;
  }

  validate(data) {
    const errors = [];
    if (!isValidDateStr(data.statement_date)) errors.push('statement_date must be YYYY-MM-DD');
    if (!isValidDateStr(data.due_date)) errors.push('due_date must be YYYY-MM-DD');
    if (data.statement_date && data.due_date && data.due_date < data.statement_date) {
      errors.push('due_date cannot be before statement_date');
    }
    if (num(data.total_due) === null || isNaN(num(data.total_due))) errors.push('total_due is required');
    for (const f of MONEY_FIELDS) {
      const v = num(data[f]);
      if (v !== null && isNaN(v)) errors.push(`${f} must be a number`);
    }
    return errors;
  }

  _normalise(data) {
    const s = {
      statement_date: data.statement_date,
      due_date: data.due_date,
      total_due: round2(num(data.total_due)),
      source: data.source || 'manual',
      inbound_message_id: data.inbound_message_id || null,
      notes: data.notes || null,
    };
    for (const f of MONEY_FIELDS) {
      const v = num(data[f]);
      s[f] = v === null ? null : round2(v);
    }
    return s;
  }

  record(accountId, data) {
    return this.accounts.locked(async () => {
      const account = await this.accounts.getAccount(accountId);
      if (!account) throw new HttpError(404, 'Account not found');
      const s = this._normalise(data);

      const dup = await dbGet(
        this.db,
        'SELECT id FROM statements WHERE account_id = ? AND statement_date = ?',
        [account.id, s.statement_date]
      );
      if (dup) throw new HttpError(409, `A statement dated ${s.statement_date} already exists for this account`);

      const latest = await dbGet(
        this.db,
        'SELECT statement_date FROM statements WHERE account_id = ? ORDER BY statement_date DESC LIMIT 1',
        [account.id]
      );

      const { lastID } = await dbRun(
        this.db,
        `INSERT INTO statements (account_id, statement_date, due_date, previous_balance, payments_received,
                                 past_due_amount, new_charges, fees, total_due, minimum_due, source,
                                 inbound_message_id, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [account.id, s.statement_date, s.due_date, s.previous_balance, s.payments_received, s.past_due_amount,
         s.new_charges, s.fees, s.total_due, s.minimum_due, s.source, s.inbound_message_id, s.notes]
      );

      // Back-filling an older statement only records history.
      if (latest && latest.statement_date > s.statement_date) {
        return { id: lastID, bill_id: null, historical: true };
      }

      // Statements are authoritative: stop generating fixed-amount cycles.
      if (account.billing_mode !== 'statement') {
        await dbRun(this.db, `UPDATE accounts SET billing_mode = 'statement' WHERE id = ?`, [account.id]);
        account.billing_mode = 'statement';
      }

      // Blank "past due": use the statement's own numbers when it has them.
      let pastDue = s.past_due_amount;
      if (pastDue == null && s.previous_balance != null && s.payments_received != null) {
        pastDue = Math.max(0, round2(s.previous_balance - s.payments_received));
      }

      const bill = await this.accounts._startCycle(account, {
        due_date: s.due_date,
        amount: Math.max(0, s.total_due),
        past_due_amount: pastDue,
        // Without new charges, the ledger works them out from what it absorbs.
        cycle_charges: s.new_charges != null ? cycleChargesOf(s) : null,
        statement_id: lastID,
      }, { carry: 'included', statementDate: s.statement_date });

      return { id: lastID, bill_id: bill.id, historical: false };
    });
  }

  update(id, data) {
    return this.accounts.locked(async () => {
      const existing = await dbGet(this.db, 'SELECT * FROM statements WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Statement not found');
      const merged = { ...existing, ...data };
      const errors = this.validate(merged);
      if (errors.length) throw new HttpError(400, errors.join('; '));
      const s = this._normalise(merged);
      await dbRun(
        this.db,
        `UPDATE statements SET statement_date = ?, due_date = ?, previous_balance = ?, payments_received = ?,
                past_due_amount = ?, new_charges = ?, fees = ?, total_due = ?, minimum_due = ?, notes = ?
         WHERE id = ?`,
        [s.statement_date, s.due_date, s.previous_balance, s.payments_received, s.past_due_amount, s.new_charges,
         s.fees, s.total_due, s.minimum_due, s.notes, id]
      );
      const bill = await dbGet(this.db, 'SELECT * FROM bills WHERE statement_id = ?', [id]);
      if (bill && bill.status !== 'rolled_over') {
        // Same past-due rule as record(), capped at the total.
        const pastDueOf = (st) => {
          let pd = st.past_due_amount;
          if (pd == null && st.previous_balance != null && st.payments_received != null) {
            pd = Math.max(0, round2(st.previous_balance - st.payments_received));
          }
          if (pd == null) pd = bill.past_due_amount;
          return Math.max(0, Math.min(pd || 0, Math.max(0, st.total_due)));
        };
        const pastDue = pastDueOf(s);
        // Statements recorded before the figure was kept: what recording took
        // off the total is still in the bill's own numbers. Keep it from now on.
        let absorbed = existing.absorbed_balance;
        if (absorbed == null) {
          // Recording took max(past due, absorbed) off the total. An offset
          // above the past due is the absorbed balance; one equal to it only
          // bounds it, so the absorbed bills fill in up to that bound.
          const live = await this.accounts._absorbedBalance(bill.id, existing.statement_date);
          const offset = existing.new_charges == null && bill.cycle_charges != null
            ? Math.max(0, round2(bill.amount - bill.cycle_charges)) : null;
          const oldPastDue = round2(bill.past_due_amount || 0);
          if (offset == null) absorbed = live;
          else if (offset > oldPastDue + 0.005) absorbed = offset;
          else absorbed = Math.min(live, offset);
          await dbRun(this.db, 'UPDATE statements SET absorbed_balance = ? WHERE id = ?', [absorbed, id]);
        }
        await dbRun(
          this.db,
          'UPDATE bills SET due_date = ?, amount = ?, past_due_amount = ?, cycle_charges = ? WHERE id = ?',
          [s.due_date, Math.max(0, s.total_due), pastDue,
           s.new_charges != null
             ? cycleChargesOf(s)
             // The rule record() used: the total less what it absorbed.
             : Math.max(0, round2(Math.max(0, s.total_due) - Math.max(pastDue, absorbed))),
           bill.id]
        );
        await this.accounts._settleCredit(bill.account_id);
        const fresh = await this.accounts._refreshBillStatus(bill.id);
        await this.accounts._gcalUpdate(fresh);
      }
      return { changes: 1 };
    });
  }

  /** Removes the statement and its cycle; the cycles it absorbed reopen. */
  delete(id) {
    return this.accounts.locked(async () => {
      const existing = await dbGet(this.db, 'SELECT * FROM statements WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Statement not found');
      const bill = await dbGet(this.db, 'SELECT id FROM bills WHERE statement_id = ?', [id]);
      if (bill) await this.accounts._deleteBill(bill.id);
      await dbRun(this.db, 'DELETE FROM statements WHERE id = ?', [id]);
      // No statements left: the account goes back to fixed-amount cycles.
      const remaining = await dbGet(this.db, 'SELECT COUNT(*) AS n FROM statements WHERE account_id = ?', [existing.account_id]);
      if (remaining.n === 0) {
        await dbRun(this.db, `UPDATE accounts SET billing_mode = 'fixed' WHERE id = ?`, [existing.account_id]);
      }
      return { changes: 1 };
    });
  }

  listForAccount(accountId) {
    return dbAll(this.db, 'SELECT * FROM statements WHERE account_id = ? ORDER BY statement_date DESC', [accountId]);
  }
}

module.exports = StatementService;
