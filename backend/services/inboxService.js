/**
 * The email inbox (spec §6.4–6.5): stores incoming bill emails, matches them
 * to accounts, classifies them and suggests numbers. A person then applies
 * each one as a statement or payment, ignores it, or links it to an account.
 *
 * Only an applied message changes balances, and applying always goes
 * through the same ledger code as the forms.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sanitizeHtml = require('sanitize-html');
const { dbAll, dbGet, dbRun } = require('../db');
const { parseRaw, unwrapForward, classify, suggest, excerpt, domainOf } = require('./ingest/parse');
const { matchAccount, domainMatches } = require('./ingest/match');
const { HttpError } = require('./accountService');

const STATES = ['new', 'needs_review', 'applying', 'applied', 'ignored', 'error'];

class InboxService {
  constructor(db, accountService, statementService, { dataDir }) {
    this.db = db;
    this.accounts = accountService;
    this.statements = statementService;
    this.inboxDir = path.join(dataDir, 'inbox');
  }

  // ─── Intake ──────────────────────────────────────────────────────────────

  /**
   * Store one raw message. Returns { id, duplicate }. A message already seen
   * (same Message-ID) is skipped, so re-polling or re-uploading is harmless.
   *
   * Throws only when the message could not be kept (disk or database
   * failure): the IMAP poller then leaves it unseen to retry. A message that
   * is stored but can't be parsed or processed is kept in state 'error', so
   * it can't block the mailbox and can be retried from the Errors tab.
   */
  async ingestRaw(raw, { receivedAt = null } = {}) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
    let parsed;
    let parseError = null;
    try {
      parsed = await parseRaw(buf);
    } catch (err) {
      parseError = err;
      parsed = {
        // Stays @billarr.local after the rename: it is the stored dedupe key for mail without a Message-ID.
        messageId: `<sha256-${crypto.createHash('sha256').update(buf).digest('hex')}@billarr.local>`,
        fromAddress: null, fromDomain: null, fromName: null, subject: null, text: '', date: null, hasAttachments: false,
      };
    }

    // A row left in 'new' was cut off before processing (a restart mid-poll):
    // finish it rather than calling it a duplicate.
    const existing = await dbGet(this.db, 'SELECT id, state, raw_path FROM inbound_messages WHERE message_id = ?', [parsed.messageId]);
    if (existing && existing.state !== 'new') return { id: existing.id, duplicate: true };

    const received = (receivedAt instanceof Date && !isNaN(receivedAt) ? receivedAt : parsed.date || new Date());
    // The file first: if it can't be written, nothing is recorded and the caller can retry.
    const rel = this._writeRaw(parsed.messageId, received, buf);

    let id = existing ? existing.id : null;
    if (id) {
      await dbRun(this.db, 'UPDATE inbound_messages SET raw_path = ? WHERE id = ?', [rel, id]);
    } else {
      try {
        ({ lastID: id } = await dbRun(
          this.db,
          `INSERT INTO inbound_messages (message_id, from_address, from_domain, from_name, subject, received_at, raw_path,
                                         text_excerpt, has_attachments, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`,
          [parsed.messageId, parsed.fromAddress || 'unknown', parsed.fromDomain || '', parsed.fromName || null,
           parsed.subject || null, received.toISOString(), rel, excerpt(parsed.text), parsed.hasAttachments ? 1 : 0]
        ));
      } catch (err) {
        // Stored by a concurrent poll or upload a moment ago.
        const again = /UNIQUE/.test(err.message)
          && await dbGet(this.db, 'SELECT id FROM inbound_messages WHERE message_id = ?', [parsed.messageId]);
        if (again) return { id: again.id, duplicate: true };
        throw err;
      }
    }

    await this._processOrFail(id, parseError ? null : parsed, parseError);
    return { id, duplicate: false };
  }

  async _processOrFail(id, parsed, parseError = null) {
    try {
      if (parseError) throw new Error(`Could not read this email: ${parseError.message}`);
      await this._process(id, parsed);
    } catch (err) {
      await dbRun(this.db, `UPDATE inbound_messages SET state = 'error', error = ? WHERE id = ? AND state = 'new'`, [err.message, id]);
    }
  }

  /**
   * After a restart: finish messages cut off before processing, and put back
   * any whose apply was interrupted.
   */
  async recover() {
    // An apply cut off after the ledger write is finished, not offered again.
    for (const row of await dbAll(this.db, `SELECT id FROM inbound_messages WHERE state = 'applying'`)) {
      await this._settleApplying(row.id);
    }
    const stuck = await dbAll(this.db, `SELECT * FROM inbound_messages WHERE state = 'new'`);
    for (const row of stuck) {
      let parsed = null;
      let parseError = null;
      try { parsed = await parseRaw(fs.readFileSync(this._rawFile(row))); } catch (err) { parseError = err; }
      await this._processOrFail(row.id, parsed, parseError);
    }
    return { reprocessed: stuck.length };
  }

  /**
   * A message left 'applying' by a failed or interrupted apply: if anything
   * reached the ledger it counts as applied (so it can't be recorded twice),
   * otherwise it goes back to review. Returns true when applied.
   */
  async _settleApplying(id) {
    const payment = await dbGet(this.db, 'SELECT MIN(COALESCE(split_of, id)) AS id FROM payments WHERE inbound_message_id = ?', [id]);
    const statement = await dbGet(this.db, 'SELECT id FROM statements WHERE inbound_message_id = ? ORDER BY id LIMIT 1', [id]);
    const row = await dbGet(this.db, 'SELECT account_id, applied_ref FROM inbound_messages WHERE id = ?', [id]);
    let intent = null;
    try { intent = row && row.applied_ref ? JSON.parse(row.applied_ref) : null; } catch (_) { intent = null; }
    if ((payment && payment.id) || statement) {
      const type = intent && intent.type ? intent.type : (payment && payment.id ? 'payment' : 'statement');
      const ref = { type, partial: true };
      if (payment && payment.id) ref.payment_id = payment.id;
      if (statement) ref.statement_id = statement.id;
      // A past-due notice whose statement got recorded still flags the account.
      if (type === 'past_due' && row.account_id) await dbRun(this.db, 'UPDATE accounts SET at_risk = 1 WHERE id = ?', [row.account_id]);
      await dbRun(this.db, `UPDATE inbound_messages SET state = 'applied', applied_ref = ? WHERE id = ? AND state = 'applying'`, [JSON.stringify(ref), id]);
      return true;
    }
    await dbRun(this.db, `UPDATE inbound_messages SET state = 'needs_review', applied_ref = NULL WHERE id = ? AND state = 'applying'`, [id]);
    return false;
  }

  _writeRaw(messageId, received, buf) {
    const dir = path.join(this.inboxDir, String(received.getUTCFullYear()), String(received.getUTCMonth() + 1).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Named by the Message-ID so a retry rewrites the same file.
    const name = crypto.createHash('sha256').update(messageId).digest('hex').slice(0, 32);
    const file = path.join(dir, `${name}.eml`);
    // Raw mail can hold full account numbers: owner-only.
    fs.writeFileSync(file, buf, { mode: 0o600 });
    return path.relative(this.inboxDir, file);
  }

  /** Forward unwrapping, account matching, classification, suggestions. */
  async _process(id, parsed) {
    const original = unwrapForward(parsed);
    const sender = original || { address: parsed.fromAddress, domain: parsed.fromDomain, name: parsed.fromName };
    const match = await matchAccount(this.db, { ...sender, subject: parsed.subject, text: parsed.text });
    const kind = classify(parsed);
    const s = suggest(parsed);
    const suggestion = {
      ...s,
      statement_date: (parsed.date || new Date()).toISOString().slice(0, 10),
      candidates: match.candidates,
      match_method: match.method,
    };
    await dbRun(
      this.db,
      `UPDATE inbound_messages SET original_from = ?, account_id = ?, kind = ?, suggestion_json = ?, state = 'needs_review'
       WHERE id = ? AND state = 'new'`,
      [original ? original.address : null, match.account_id, kind, JSON.stringify(suggestion), id]
    );
  }

  // ─── Reads ───────────────────────────────────────────────────────────────

  async list({ state = 'needs_review', limit = 200, offset = 0 } = {}) {
    const where = state === 'unmatched'
      ? `m.state = 'needs_review' AND m.account_id IS NULL`
      : state === 'all' ? '1 = 1' : 'm.state = ?';
    const params = state === 'unmatched' || state === 'all' ? [] : [STATES.includes(state) ? state : 'needs_review'];
    const rows = await dbAll(
      this.db,
      `SELECT m.id, m.from_address, m.from_name, m.original_from, m.subject, m.received_at, m.has_attachments,
              m.account_id, a.name AS account_name, m.kind, m.state, m.suggestion_json, m.error, m.applied_ref
       FROM inbound_messages m LEFT JOIN accounts a ON a.id = m.account_id
       WHERE ${where} ORDER BY m.received_at DESC, m.id DESC LIMIT ? OFFSET ?`,
      [...params, Math.min(Number(limit) || 200, 500), Math.max(Number(offset) || 0, 0)]
    );
    return rows.map(decorate);
  }

  async counts() {
    const row = await dbGet(
      this.db,
      `SELECT SUM(state = 'needs_review') AS needs_review,
              SUM(state = 'needs_review' AND account_id IS NULL) AS unmatched,
              SUM(state = 'error') AS errors
       FROM inbound_messages`
    );
    return { needs_review: row.needs_review || 0, unmatched: row.unmatched || 0, errors: row.errors || 0 };
  }

  /** One message with its body: sanitized HTML (no remote content) and text. */
  async detail(id) {
    const row = await dbGet(
      this.db,
      `SELECT m.*, a.name AS account_name FROM inbound_messages m LEFT JOIN accounts a ON a.id = m.account_id WHERE m.id = ?`,
      [id]
    );
    if (!row) return null;
    let html = null;
    let text = row.text_excerpt;
    try {
      const parsed = await parseRaw(fs.readFileSync(this._rawFile(row)));
      html = parsed.html ? sanitizeEmailHtml(parsed.html) : null;
      text = parsed.text;
    } catch (err) {
      row.error = row.error || `Could not read the stored message: ${err.message}`;
    }
    const { raw_path, text_excerpt, ...rest } = row;
    return { ...decorate(rest), html, text };
  }

  _rawFile(row) {
    const file = path.resolve(this.inboxDir, row.raw_path || '');
    if (!file.startsWith(path.resolve(this.inboxDir) + path.sep)) throw new Error('Bad message path');
    return file;
  }

  async _get(id) {
    const row = await dbGet(this.db, 'SELECT * FROM inbound_messages WHERE id = ?', [id]);
    if (!row) throw new HttpError(404, 'Message not found');
    return row;
  }

  // ─── Actions ─────────────────────────────────────────────────────────────

  /**
   * Link a message to an account. With rule 'address' or 'domain', later mail
   * from that sender is matched automatically, and waiting unmatched mail
   * from it is linked now. Returns { linked } (other messages linked).
   */
  async link(id, { account_id, rule = 'address' }, { applying = false } = {}) {
    const msg = await this._get(id);
    const allowed = applying ? ['applying'] : ['needs_review', 'ignored', 'error'];
    if (!allowed.includes(msg.state)) throw new HttpError(409, 'An applied message cannot be moved to another account');
    const account = await this.accounts.getAccount(account_id);
    if (!account) throw new HttpError(400, 'Account not found');
    const { changes } = await dbRun(
      this.db, `UPDATE inbound_messages SET account_id = ? WHERE id = ? AND state IN (${allowed.map(() => '?').join(', ')})`,
      [account.id, msg.id, ...allowed]
    );
    if (!changes) throw new HttpError(409, 'This email changed meanwhile; reload it');

    const address = msg.original_from || msg.from_address;
    let pattern = null;
    if (rule === 'address') pattern = address.toLowerCase();
    else if (rule === 'domain') pattern = `@${domainOf(address)}`;
    if (!pattern || pattern === '@') return { linked: 0, pattern: null };

    await dbRun(this.db, 'INSERT OR IGNORE INTO account_senders (account_id, pattern) VALUES (?, ?)', [account.id, pattern]);
    const waiting = await dbAll(
      this.db,
      `SELECT id, from_address, original_from, from_name, subject, text_excerpt
       FROM inbound_messages WHERE state = 'needs_review' AND account_id IS NULL AND id != ?`,
      [msg.id]
    );
    let linked = 0;
    for (const w of waiting) {
      const a = (w.original_from || w.from_address).toLowerCase();
      if (!(pattern === a || (pattern.startsWith('@') && domainMatches(domainOf(a), pattern)))) continue;
      // Same matcher as new mail, so a sender shared by several accounts
      // still needs the account number to pick one.
      const match = await matchAccount(this.db, {
        address: a, domain: domainOf(a), name: w.from_name, subject: w.subject, text: w.text_excerpt,
      });
      if (!match.account_id) continue;
      const { changes } = await dbRun(
        this.db, 'UPDATE inbound_messages SET account_id = ? WHERE id = ? AND account_id IS NULL', [match.account_id, w.id]
      );
      linked += changes;
    }
    return { linked, pattern };
  }

  /**
   * Apply a message:
   *   type 'statement' → records a statement (data: statement fields)
   *   type 'payment'   → records a payment (data: amount, paid_on, ...)
   *   type 'past_due'  → flags the account at risk (and records a statement
   *                      too when data carries one)
   * account_id may be given for an unmatched message: it is linked (and its
   * sender remembered) first.
   */
  async apply(id, { type, data = {}, account_id = null, rule = 'address' }) {
    if (!['statement', 'payment', 'past_due'].includes(type)) throw new HttpError(400, 'type must be statement, payment or past_due');
    let msg = await this._get(id);
    // Claim the message first, so two people applying it at once (or one
    // applying while another ignores it) can't record the same payment twice.
    const { changes } = await dbRun(
      this.db,
      `UPDATE inbound_messages SET state = 'applying' WHERE id = ? AND state = 'needs_review'`,
      [msg.id]
    );
    if (changes) {
      // Re-read: another request may have re-linked it before the claim.
      msg = await this._get(id);
    } else {
      const now = await this._get(id);
      throw new HttpError(409, ['applied', 'applying'].includes(now.state)
        ? 'This message was already applied'
        : 'Move this email back to review before applying it');
    }

    const ref = { type };
    try {
      // Check the form before linking, so a rejected apply leaves no
      // account link or sender rule behind.
      const withStatement = type === 'statement' || (type === 'past_due' && data && data.total_due != null && data.total_due !== '');
      if (withStatement) {
        const errors = await this.statements.validate(data);
        if (errors.length) throw new HttpError(400, errors.join('; '));
      }
      if (type === 'payment') {
        const errors = await this.accounts.validatePayment(data);
        if (errors.length) throw new HttpError(400, errors.join('; '));
      }

      if (account_id && Number(account_id) !== msg.account_id) {
        await this.link(id, { account_id, rule }, { applying: true });
        msg = await this._get(id);
      }
      if (!msg.account_id) throw new HttpError(400, 'Link this message to an account first');

      // Remember what is being applied, so recovery after a crash can finish
      // it (a past-due notice still sets its flag).
      await dbRun(this.db, `UPDATE inbound_messages SET applied_ref = ? WHERE id = ? AND state = 'applying'`, [JSON.stringify({ type, pending: true }), msg.id]);

      if (withStatement) {
        const r = await this.statements.record(msg.account_id, { ...data, source: 'email', inbound_message_id: msg.id });
        ref.statement_id = r.id;
      }
      if (type === 'payment') {
        const r = await this.accounts.recordPayment(msg.account_id, {
          amount: Number(data.amount), paid_on: data.paid_on, payment_method: data.payment_method,
          confirmation: data.confirmation, source: 'email', inbound_message_id: msg.id,
        });
        ref.payment_id = r.id || r.payment_id || null;
      }
      // Before the message is final, so a crash can't leave an applied
      // past-due notice without its flag.
      if (type === 'past_due') await dbRun(this.db, 'UPDATE accounts SET at_risk = 1 WHERE id = ?', [msg.account_id]);
    } catch (err) {
      // Back to review only if nothing reached the ledger.
      if (await this._settleApplying(msg.id)) {
        throw new HttpError(500, `Recorded, but not completely: ${err.message}. Check the account's history before doing anything else.`);
      }
      throw err;
    }
    await dbRun(this.db, `UPDATE inbound_messages SET state = 'applied', applied_ref = ? WHERE id = ?`, [JSON.stringify(ref), msg.id]);

    if (type !== 'past_due') {
      // Nothing past due any more: the warning has done its job.
      const account = (await this.accounts.list({ includeArchived: true })).find((a) => a.id === msg.account_id);
      // Still behind if a bill past its due date isn't fully paid, even with
      // nothing carried forward.
      const today = await this.accounts.today();
      const overdue = await dbGet(
        this.db,
        `SELECT COUNT(*) AS n FROM bills b
         WHERE b.account_id = ? AND b.status IN ('pending', 'overdue', 'partial') AND b.due_date < ?
           AND b.amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.bill_id = b.id), 0) > 0.005`,
        [msg.account_id, today]
      );
      if (account && account.past_due <= 0 && !overdue.n) {
        await dbRun(this.db, 'UPDATE accounts SET at_risk = 0 WHERE id = ?', [msg.account_id]);
      }
    }
    return { ...ref, account_id: msg.account_id };
  }

  async ignore(id) {
    const msg = await this._get(id);
    const { changes } = await dbRun(
      this.db,
      `UPDATE inbound_messages SET state = 'ignored' WHERE id = ? AND state IN ('needs_review', 'error', 'ignored')`,
      [msg.id]
    );
    if (!changes) throw new HttpError(409, 'An applied message cannot be ignored');
    return { state: 'ignored' };
  }

  /** Back to the review queue (an ignored message, or one that failed). */
  async reopen(id) {
    const msg = await this._get(id);
    if (msg.state === 'error') {
      const { changes } = await dbRun(
        this.db, `UPDATE inbound_messages SET state = 'new', error = NULL WHERE id = ? AND state = 'error'`, [msg.id]
      );
      if (!changes) throw new HttpError(409, 'This email changed meanwhile; reload it');
      let parsed = null;
      let parseError = null;
      try { parsed = await parseRaw(fs.readFileSync(this._rawFile(msg))); } catch (err) { parseError = err; }
      await this._processOrFail(msg.id, parsed, parseError);
      const after = await this._get(msg.id);
      if (after.state === 'error') throw new HttpError(422, after.error || 'This email still could not be processed');
    } else {
      const { changes } = await dbRun(
        this.db, `UPDATE inbound_messages SET state = 'needs_review' WHERE id = ? AND state IN ('ignored', 'needs_review')`, [msg.id]
      );
      if (!changes) throw new HttpError(409, 'An applied message cannot be reopened');
    }
    return { state: 'needs_review' };
  }

  // ─── Sender rules ────────────────────────────────────────────────────────

  senders(accountId) {
    return dbAll(this.db, 'SELECT id, pattern, created_at FROM account_senders WHERE account_id = ? ORDER BY pattern', [accountId]);
  }

  async deleteSender(id) {
    const { changes } = await dbRun(this.db, 'DELETE FROM account_senders WHERE id = ?', [id]);
    if (!changes) throw new HttpError(404, 'Sender rule not found');
    return { changes };
  }
}

function decorate(row) {
  const { suggestion_json, applied_ref, ...rest } = row;
  return {
    ...rest,
    suggestion: suggestion_json ? JSON.parse(suggestion_json) : null,
    applied: applied_ref ? JSON.parse(applied_ref) : null,
  };
}

/** Email HTML for a sandboxed iframe: no scripts, no remote images or styles. */
function sanitizeEmailHtml(html) {
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'center', 'font', 'span']),
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
      td: ['colspan', 'rowspan', 'align', 'valign', 'width'],
      th: ['colspan', 'rowspan', 'align', 'valign', 'width'],
      table: ['width', 'align', 'cellpadding', 'cellspacing', 'border'],
      font: ['color', 'size'],
      '*': ['align'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    // Only inline (data:) images: a remote image is a tracking pixel.
    allowedSchemesByTag: { img: ['data'] },
    transformTags: {
      a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' } }),
    },
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
  });
}

module.exports = InboxService;
module.exports.sanitizeEmailHtml = sanitizeEmailHtml;
