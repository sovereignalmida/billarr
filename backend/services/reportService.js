/**
 * ReportService — aggregated spend summaries, trend data, and subscription views.
 *
 * Queries read bills (cycles), payments, accounts and bill_amount_history.
 * Returns plain objects/arrays safe to JSON-serialise directly.
 */

const { dbAll, dbGet } = require('../db');
const { REPLACED_BY_STATEMENT } = require('./accountService');

/** Monthly-equivalent normalisation for recurring amounts */
function monthlyEquivalent(amount, recurring) {
  switch (recurring) {
    case 'weekly':    return (amount * 52) / 12;
    case 'monthly':   return amount;
    case 'quarterly': return amount / 3;
    case 'annually':  return amount / 12;
    default:          return null;
  }
}

// Charges that belong to a cycle itself (excludes balances carried in from
// earlier cycles), so rolled-over amounts are never counted twice. A cycle a
// statement replaced before it came due counts 0: the statement's new charges
// stand in for it.
const CHARGES = `(CASE WHEN ${REPLACED_BY_STATEMENT} = 1 THEN 0
                       ELSE COALESCE(b.cycle_charges, b.amount - COALESCE(b.past_due_amount, 0)) END)`;
const BALANCE = `(b.amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0))`;
const OPEN = `b.status IN ('pending', 'overdue', 'partial')`;
// Past-due portion still unpaid: payments clear the oldest debt first.
const PAST_DUE_LEFT = `MAX(0, COALESCE(b.past_due_amount, 0) - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0))`;

/** Round money fields to cents so float noise never reaches the UI. */
function cents(row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of ['total', 'paid', 'pending', 'amount', 'monthly_equivalent']) {
    if (typeof out[k] === 'number') out[k] = Math.round(out[k] * 100) / 100;
  }
  return out;
}

class ReportService {
  constructor(db) {
    this.db = db;
  }

  // ─── Summary ───────────────────────────────────────────────────────────────
  // Snapshot of the current state: this month, this year, upcoming.
  // total   = charges billed for cycles due in the period
  // paid    = payments made in the period (cash basis)
  // pending = what is still owed on open cycles due in the period

  async getSummary() {
    const [thisMonth, thisYear, upcoming7, upcoming30, categoryBreakdown, overdueCount, pastDue] =
      await Promise.all([
        this._periodTotals('%Y-%m', "strftime('%Y-%m', 'now', 'localtime')"),
        this._periodTotals('%Y', "strftime('%Y', 'now', 'localtime')"),
        this._upcomingTotals(7),
        this._upcomingTotals(30),
        this._categoryBreakdown(),
        this._overdueCount(),
        this._pastDue(),
      ]);

    return {
      thisMonth: cents(thisMonth), thisYear: cents(thisYear), upcoming7: cents(upcoming7), upcoming30: cents(upcoming30),
      categoryBreakdown: categoryBreakdown.map(cents), overdueCount, pastDue: cents(pastDue),
    };
  }

  async _periodTotals(fmt, periodExpr) {
    const billed = await dbGet(
      this.db,
      `SELECT
        COALESCE(SUM(${CHARGES}), 0)                                         AS total,
        COALESCE(SUM(CASE WHEN ${OPEN} THEN ${BALANCE} ELSE 0 END), 0)       AS pending,
        COALESCE(SUM(CASE WHEN b.status != 'rolled_over' THEN 1 ELSE 0 END), 0) AS bill_count
       FROM bills b
       WHERE strftime('${fmt}', b.due_date) = ${periodExpr}`
    );
    const paid = await dbGet(
      this.db,
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM payments WHERE strftime('${fmt}', paid_on) = ${periodExpr}`
    );
    return { ...billed, paid: paid.paid };
  }

  async _upcomingTotals(days) {
    return dbGet(
      this.db,
      `SELECT
        COALESCE(SUM(${BALANCE}), 0) AS total,
        COUNT(*)                     AS bill_count
       FROM bills b
       WHERE b.due_date BETWEEN date('now', 'localtime') AND date('now', 'localtime', '+${days} days')
         AND ${OPEN}`
    );
  }

  async _overdueCount() {
    const row = await dbGet(
      this.db,
      `SELECT COUNT(*) AS count FROM bills b
       WHERE ${OPEN} AND (b.due_date < date('now', 'localtime') OR b.status = 'overdue')`
    );
    return row ? row.count : 0;
  }

  /** Balances carried forward from missed cycles, across all open bills. */
  async _pastDue() {
    return cents(await dbGet(
      this.db,
      `SELECT COALESCE(SUM(${PAST_DUE_LEFT}), 0)                          AS total,
              COUNT(DISTINCT CASE WHEN ${PAST_DUE_LEFT} > 0.005 THEN b.account_id END) AS account_count
       FROM bills b WHERE ${OPEN}`
    ));
  }

  async _categoryBreakdown() {
    return dbAll(
      this.db,
      `SELECT
        COALESCE(b.category, 'uncategorized') AS category,
        COALESCE(SUM(${CHARGES}), 0)          AS total,
        COUNT(*)                              AS bill_count
       FROM bills b
       WHERE strftime('%Y-%m', b.due_date) = strftime('%Y-%m', 'now', 'localtime')
       GROUP BY COALESCE(b.category, 'uncategorized')
       HAVING total > 0
       ORDER BY total DESC`
    );
  }

  // ─── Trends ────────────────────────────────────────────────────────────────
  // Historical spend and price-change data.

  async getTrends() {
    const [monthlyTotals, priceChanges, subscriptions] = await Promise.all([
      this._monthlyTotals12(),
      this._recentPriceChanges(),
      this._subscriptions(),
    ]);

    return { monthlyTotals: monthlyTotals.map(cents), priceChanges, subscriptions: subscriptions.map(cents) };
  }

  /** Billed (by due month) vs paid (by payment month) for the last 12 months. */
  async _monthlyTotals12() {
    const [billed, paid] = await Promise.all([
      dbAll(
        this.db,
        `SELECT
          substr(b.due_date, 1, 7)                                       AS month,
          COALESCE(SUM(${CHARGES}), 0)                                   AS total,
          COALESCE(SUM(CASE WHEN ${OPEN} THEN ${BALANCE} ELSE 0 END), 0) AS pending,
          SUM(CASE WHEN b.status != 'rolled_over' THEN 1 ELSE 0 END)     AS bill_count
         FROM bills b
         WHERE b.due_date >= date('now', 'localtime', '-11 months', 'start of month')
           AND b.due_date <  date('now', 'localtime', '+1 month', 'start of month')
         GROUP BY substr(b.due_date, 1, 7)`
      ),
      dbAll(
        this.db,
        `SELECT substr(paid_on, 1, 7) AS month, COALESCE(SUM(amount), 0) AS paid
         FROM payments
         WHERE paid_on >= date('now', 'localtime', '-11 months', 'start of month')
         GROUP BY substr(paid_on, 1, 7)`
      ),
    ]);

    const months = new Map();
    for (const r of billed) months.set(r.month, { month: r.month, total: r.total, pending: r.pending, bill_count: r.bill_count, paid: 0 });
    for (const r of paid) {
      const m = months.get(r.month) || { month: r.month, total: 0, pending: 0, bill_count: 0, paid: 0 };
      m.paid = r.paid;
      months.set(r.month, m);
    }
    return [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  }

  async _recentPriceChanges() {
    return dbAll(
      this.db,
      `SELECT
        h.id,
        h.bill_id,
        b.vendor,
        h.old_amount,
        h.new_amount,
        h.changed_at
       FROM bill_amount_history h
       JOIN bills b ON h.bill_id = b.id
       ORDER BY h.changed_at DESC
       LIMIT 20`
    );
  }

  /** One row per recurring account (not per bill row). */
  async _subscriptions() {
    const rows = await dbAll(
      this.db,
      `SELECT a.id, a.name AS vendor, a.category, a.payment_method, a.recurring, a.auto_renew,
              a.cancellation_url, a.notes, a.account_ref, a.billing_mode,
              COALESCE(a.expected_amount, (
                SELECT ${CHARGES} FROM bills b
                WHERE b.account_id = a.id AND b.status != 'rolled_over'
                ORDER BY b.due_date DESC LIMIT 1)) AS amount,
              (SELECT MIN(b.due_date) FROM bills b WHERE b.account_id = a.id AND ${OPEN}) AS due_date,
              COALESCE((SELECT b.on_hold FROM bills b WHERE b.account_id = a.id
                        ORDER BY b.due_date DESC, b.id DESC LIMIT 1), 0) AS on_hold
       FROM accounts a
       WHERE a.archived = 0 AND a.recurring != 'none'
       ORDER BY a.name COLLATE NOCASE ASC`
    );

    return rows.map(r => ({
      ...r,
      monthly_equivalent: r.amount == null ? null : monthlyEquivalent(r.amount, r.recurring),
    }));
  }

  // ─── Changes since a moment ──────────────────────────────────────────────
  // Feeds "Changed since your last visit" on the Bills screen: price changes,
  // new statements and recorded payments after `since` (an ISO timestamp).
  // Read-only, same data every signed-in user already sees.

  /**
   * What changed in (since, until): `until` (optional) is the start of the
   * caller's session, so this session's own activity can't push older,
   * previous-visit changes past the row limits.
   */
  async getChanges(since, until) {
    const ts = toSqliteUtc(since);
    if (!ts) throw Object.assign(new Error('since must be an ISO date-time'), { status: 400 });
    const end = until == null || until === '' ? '9999-12-31 23:59:59' : toSqliteUtc(until);
    if (!end) throw Object.assign(new Error('until must be an ISO date-time'), { status: 400 });
    const [prices, statements, payments] = await Promise.all([
      dbAll(
        this.db,
        `SELECT h.id, h.bill_id, b.vendor, h.old_amount, h.new_amount, h.changed_at AS at
         FROM bill_amount_history h JOIN bills b ON b.id = h.bill_id
         WHERE h.changed_at > ? AND h.changed_at < ? ORDER BY h.changed_at DESC LIMIT 21`,
        [ts, end]
      ),
      dbAll(
        this.db,
        `SELECT s.id, s.account_id, a.name AS vendor, s.total_due, s.due_date, s.source,
                s.inbound_message_id IS NOT NULL AS from_email, s.created_at AS at
         FROM statements s JOIN accounts a ON a.id = s.account_id
         WHERE s.created_at > ? AND s.created_at < ? ORDER BY s.created_at DESC LIMIT 21`,
        [ts, end]
      ),
      // A split payment is one payment: group its rows under the root.
      dbAll(
        this.db,
        `SELECT COALESCE(p.split_of, p.id) AS id, p.account_id, a.name AS vendor, SUM(p.amount) AS amount,
                MIN(p.paid_on) AS paid_on, MAX(p.inbound_message_id IS NOT NULL) AS from_email,
                MIN(p.created_at) AS at
         FROM payments p JOIN accounts a ON a.id = p.account_id
         WHERE COALESCE(p.split_of, p.id) IN (SELECT id FROM payments WHERE split_of IS NULL AND created_at > ? AND created_at < ?)
         GROUP BY COALESCE(p.split_of, p.id)
         ORDER BY at DESC LIMIT 21`,
        [ts, end]
      ),
    ]);
    // Each part asks for one row more than it keeps, to know whether it was cut short.
    const truncated = [prices, statements, payments].some((rows) => rows.length > 20);
    [prices, statements, payments].forEach((rows) => rows.splice(20));
    const iso = (at) => `${String(at).replace(' ', 'T')}Z`;
    const items = [
      ...prices.map((r) => ({ type: 'price', id: `price-${r.id}`, bill_id: r.bill_id, vendor: r.vendor,
        old_amount: r.old_amount, new_amount: r.new_amount, at: iso(r.at) })),
      ...statements.map((r) => ({ type: 'statement', id: `statement-${r.id}`, account_id: r.account_id, vendor: r.vendor,
        amount: r.total_due, due_date: r.due_date, from_email: !!r.from_email, at: iso(r.at) })),
      ...payments.map((r) => ({ type: 'payment', id: `payment-${r.id}`, account_id: r.account_id, vendor: r.vendor,
        amount: Math.round(r.amount * 100) / 100, paid_on: r.paid_on, from_email: !!r.from_email, at: iso(r.at) })),
    ];
    items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return { since: iso(ts), items: items.slice(0, 30), truncated: truncated || items.length > 30 };
  }
}

/** ISO date-time → SQLite CURRENT_TIMESTAMP format (UTC, "YYYY-MM-DD HH:MM:SS"), or null. */
function toSqliteUtc(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

module.exports = ReportService;
