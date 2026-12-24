/**
 * Polls the IMAP mailbox bills are forwarded to (spec §6.1–6.2, 6.6).
 *
 * Unseen messages in the folder are stored in the inbox, then marked \Seen
 * (or moved to the processed folder when one is set). A dedicated mailbox is
 * assumed: mail read there by hand before a poll is skipped.
 */
const { dbGet, dbRun } = require('../../db');
const { encryptSecret, decryptSecret, secretKeyConfigured } = require('../../utils/secrets');
const { HttpError } = require('../accountService');

const MAX_PER_POLL = 50;
// Same cap as the upload endpoint: bigger mail is left in the mailbox.
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const TICK_MS = 60 * 1000;

function defaultClientFactory(config) {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: !!config.tls,
    auth: { user: config.user, pass: config.password },
    logger: false,
    socketTimeout: 60 * 1000,
  });
  // A dropped connection or timeout is emitted as 'error' and also rejects
  // the pending command. Without a listener the emit would crash the process.
  client.on('error', (err) => console.error('❌ IMAP:', err.message));
  return client;
}

class ImapIngest {
  constructor(db, inboxService, { notify = null, clientFactory = defaultClientFactory } = {}) {
    this.db = db;
    this.inbox = inboxService;
    this.notify = notify;
    this.clientFactory = clientFactory;
    this.timer = null;
    this.running = false;
  }

  // ─── Settings ────────────────────────────────────────────────────────────

  async _row() {
    return (await dbGet(this.db, 'SELECT * FROM ingest_settings WHERE id = 1')) || {};
  }

  /** Settings for the UI: never the password, only whether one is set. */
  async getSettings() {
    const r = await this._row();
    return {
      enabled: !!r.enabled,
      imap_host: r.imap_host || '',
      imap_port: r.imap_port || 993,
      imap_tls: r.imap_tls == null ? true : !!r.imap_tls,
      imap_user: r.imap_user || '',
      password_set: !!r.imap_password_enc,
      imap_folder: r.imap_folder || 'INBOX',
      imap_processed_folder: r.imap_processed_folder || '',
      poll_minutes: r.poll_minutes || 10,
      last_poll_at: r.last_poll_at || null,
      last_error: r.last_error || null,
      secret_key_configured: secretKeyConfigured(),
    };
  }

  validate(data) {
    const errors = [];
    if (data.imap_port !== undefined) {
      const p = Number(data.imap_port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) errors.push('imap_port must be 1-65535');
    }
    if (data.poll_minutes !== undefined) {
      const m = Number(data.poll_minutes);
      if (!Number.isInteger(m) || m < 1 || m > 1440) errors.push('poll_minutes must be 1-1440');
    }
    if (data.imap_folder !== undefined && !String(data.imap_folder).trim()) errors.push('imap_folder is required');
    return errors;
  }

  /**
   * Save settings. A non-empty `imap_password` replaces the stored one;
   * `clear_password: true` removes it. Enabling needs a host, user, password
   * and BILLKEEP_SECRET_KEY.
   */
  async saveSettings(data) {
    const errors = this.validate(data);
    if (errors.length) throw new HttpError(400, errors.join('; '));
    const r = await this._row();
    const next = {
      imap_host: data.imap_host !== undefined ? String(data.imap_host).trim() || null : r.imap_host,
      imap_port: data.imap_port !== undefined ? Number(data.imap_port) : r.imap_port,
      imap_tls: data.imap_tls !== undefined ? (data.imap_tls ? 1 : 0) : r.imap_tls,
      imap_user: data.imap_user !== undefined ? String(data.imap_user).trim() || null : r.imap_user,
      imap_folder: data.imap_folder !== undefined ? String(data.imap_folder).trim() : r.imap_folder,
      imap_processed_folder: data.imap_processed_folder !== undefined
        ? String(data.imap_processed_folder).trim() || null : r.imap_processed_folder,
      poll_minutes: data.poll_minutes !== undefined ? Number(data.poll_minutes) : r.poll_minutes,
      imap_password_enc: r.imap_password_enc,
      enabled: data.enabled !== undefined ? (data.enabled ? 1 : 0) : r.enabled,
    };
    if (data.clear_password) next.imap_password_enc = null;
    if (data.imap_password) {
      if (!secretKeyConfigured()) throw new HttpError(400, 'Set BILLKEEP_SECRET_KEY (16+ characters) before saving a mailbox password');
      next.imap_password_enc = encryptSecret(data.imap_password);
    }
    if (next.enabled) {
      if (!secretKeyConfigured()) throw new HttpError(400, 'Email ingest needs BILLKEEP_SECRET_KEY (16+ characters) in the backend environment');
      if (!next.imap_host || !next.imap_user || !next.imap_password_enc) {
        throw new HttpError(400, 'Enter the mailbox host, user and password before enabling ingest');
      }
    }
    await dbRun(
      this.db,
      `UPDATE ingest_settings SET imap_host = ?, imap_port = ?, imap_tls = ?, imap_user = ?, imap_folder = ?,
              imap_processed_folder = ?, poll_minutes = ?, imap_password_enc = ?, enabled = ? WHERE id = 1`,
      [next.imap_host, next.imap_port, next.imap_tls, next.imap_user, next.imap_folder, next.imap_processed_folder,
       next.poll_minutes, next.imap_password_enc, next.enabled]
    );
    return this.getSettings();
  }

  /** Connection settings with the password decrypted; `override` is unsaved form input. */
  async _config(override = {}) {
    const r = await this._row();
    // The saved password is only ever sent to the saved server. Testing a
    // different one needs its password typed in.
    const savedTls = r.imap_tls == null ? true : !!r.imap_tls;
    const elsewhere = (override.imap_host && override.imap_host !== r.imap_host)
      || (override.imap_port && Number(override.imap_port) !== Number(r.imap_port || 993))
      || (override.imap_tls !== undefined && !!override.imap_tls !== savedTls)
      || (override.imap_user && override.imap_user !== r.imap_user);
    if (elsewhere && !override.imap_password) {
      throw new HttpError(400, 'Enter the password to test a server or login that isn\'t saved yet');
    }
    const config = {
      host: override.imap_host || r.imap_host,
      port: Number(override.imap_port || r.imap_port || 993),
      tls: override.imap_tls !== undefined ? !!override.imap_tls : r.imap_tls == null ? true : !!r.imap_tls,
      user: override.imap_user || r.imap_user,
      password: override.imap_password || (r.imap_password_enc ? decryptSecret(r.imap_password_enc) : null),
      folder: override.imap_folder || r.imap_folder || 'INBOX',
      processedFolder: override.imap_processed_folder !== undefined
        ? override.imap_processed_folder || null : r.imap_processed_folder,
    };
    if (!config.host || !config.user || !config.password) {
      throw new HttpError(400, 'Mailbox host, user and password are required');
    }
    return config;
  }

  // ─── Mailbox ─────────────────────────────────────────────────────────────

  /** Connect and report the folder's message counts. */
  async testConnection(override = {}) {
    const config = await this._config(override);
    const client = this.clientFactory(config);
    try {
      await client.connect();
      const status = await client.status(config.folder, { messages: true, unseen: true });
      return { ok: true, folder: config.folder, messages: status.messages, unseen: status.unseen };
    } catch (err) {
      throw new HttpError(400, `Could not connect: ${err.responseText || err.message}`);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /** Fetch unseen mail into the inbox. Returns { fetched, added, duplicates }. */
  async pollOnce() {
    if (this.running) return { skipped: true };
    this.running = true;
    const result = { fetched: 0, added: 0, duplicates: 0, errors: 0, oversized: 0 };
    let client = null;
    try {
      const config = await this._config();
      client = this.clientFactory(config);
      await client.connect();
      const lock = await client.getMailboxLock(config.folder);
      try {
        const uids = ((await client.search({ seen: false }, { uid: true })) || []).slice(0, MAX_PER_POLL);
        for (const uid of uids) {
          // Size first, so one huge email can't exhaust memory.
          const head = await client.fetchOne(String(uid), { size: true }, { uid: true });
          if (head && head.size > MAX_MESSAGE_BYTES) {
            result.oversized++;
            console.warn(`⚠️ Email ingest: skipped UID ${uid}, ${Math.round(head.size / 1048576)} MB is over the 25 MB limit`);
            // Marked read and left where it is, so it isn't fetched again.
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
            continue;
          }
          const msg = await client.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
          if (!msg || !msg.source) continue;
          result.fetched++;
          try {
            const r = await this.inbox.ingestRaw(msg.source, { receivedAt: msg.internalDate });
            if (r.duplicate) result.duplicates++; else result.added++;
          } catch (err) {
            // Leave it unseen so the next poll tries again.
            result.errors++;
            console.error(`❌ Ingest failed for UID ${uid}:`, err.message);
            continue;
          }
          if (config.processedFolder) await client.messageMove(String(uid), config.processedFolder, { uid: true });
          else await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        }
      } finally {
        lock.release();
      }
      const note = result.oversized
        ? `Skipped ${result.oversized} email(s) over 25 MB: marked read and left in the mailbox. Save them as .eml and upload, or forward a smaller copy.`
        : null;
      await dbRun(this.db, 'UPDATE ingest_settings SET last_poll_at = ?, last_error = ? WHERE id = 1', [new Date().toISOString(), note]);
    } catch (err) {
      const message = err.responseText || err.message;
      await dbRun(this.db, 'UPDATE ingest_settings SET last_poll_at = ?, last_error = ? WHERE id = 1', [new Date().toISOString(), message]);
      this.running = false;
      if (client) await client.logout().catch(() => {});
      // Mail stored before the failure is in the inbox now and won't be
      // "new" next time: tell the user about it anyway.
      await this._announce(result.added);
      throw err instanceof HttpError ? err : new HttpError(502, `Mailbox poll failed: ${message}`);
    }
    if (client) await client.logout().catch(() => {});
    this.running = false;
    await this._announce(result.added);
    return result;
  }

  async _announce(added) {
    if (!added) return;
    console.log(`📬 Email ingest: ${added} new message(s)`);
    if (this.notify) await this.notify(added).catch((err) => console.error('❌ Inbox notification failed:', err.message));
  }

  // ─── Schedule ────────────────────────────────────────────────────────────

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick().catch(() => {}), TICK_MS);
    this._tick().catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async _tick() {
    const r = await this._row();
    if (!r.enabled || !secretKeyConfigured()) return;
    const last = r.last_poll_at ? Date.parse(r.last_poll_at) : 0;
    if (Date.now() - last < (r.poll_minutes || 10) * 60 * 1000) return;
    await this.pollOnce().catch((err) => console.error('❌', err.message));
  }
}

module.exports = ImapIngest;
