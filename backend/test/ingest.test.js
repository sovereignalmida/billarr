// Email ingest (Phase 2): parsing, matching, the inbox and the IMAP poller.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeDb, makeServices } = require('./helpers');
const { dbAll, dbGet, dbRun } = require('../db');
const parse = require('../services/ingest/parse');
const InboxService = require('../services/inboxService');
const ImapIngest = require('../services/ingest/imapIngest');
const { encryptSecret, decryptSecret } = require('../utils/secrets');
const F = require('./fixtures/emails');

async function setup(today = '2026-12-15') {
  const db = await makeDb();
  const svc = makeServices(db, today);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billkeep-inbox-'));
  const inbox = new InboxService(db, svc.accounts, svc.statements, { dataDir });
  return { db, svc, inbox, dataDir };
}

// ─── Parsing ──────────────────────────────────────────────────────────────

test('parser: classifies and suggests numbers in English and Portuguese', async () => {
  const cases = [
    [F.statementEn, 'statement', 142.37, '2027-01-12'],
    [F.faturaPt, 'statement', 1234.56, '2027-01-05'],
    [F.paymentEn, 'payment', 142.37, null],
    [F.pastDueEn, 'past_due', 284.74, '2027-01-05'],
    [F.loginToView, 'statement', null, null],
    [F.htmlOnly, 'statement', 12.99, '2027-01-03'],
  ];
  for (const [raw, kind, amount, due] of cases) {
    const m = await parse.parseRaw(raw);
    assert.equal(parse.classify(m), kind, m.subject);
    const s = parse.suggest(m);
    assert.equal(s.amount, amount, m.subject);
    assert.equal(s.due_date, due, m.subject);
  }
});

test('parser: number formats', () => {
  assert.equal(parse.parseNumber('1.234,56'), 1234.56);
  assert.equal(parse.parseNumber('1,234.56'), 1234.56);
  assert.equal(parse.parseNumber('1 234,56'), 1234.56);
  assert.equal(parse.parseNumber('66,69'), 66.69);
  assert.equal(parse.parseNumber('1.234'), 1234);
  assert.equal(parse.parseNumber('12.5'), 12.5);
});

test('parser: a hand-forwarded email gives the original sender', async () => {
  const m = await parse.parseRaw(F.forwardedPt);
  assert.equal(m.fromAddress, 'owner@personal.example');
  const orig = parse.unwrapForward(m);
  assert.equal(orig.address, 'faturacao@luzeletrica.example');
  assert.equal(orig.domain, 'luzeletrica.example');
  assert.equal(parse.unwrapForward(await parse.parseRaw(F.statementEn)), null);
});

test('parser: a message without a Message-ID still gets a stable key', async () => {
  const raw = F.loginToView.replace(/Message-ID:[^\r\n]*\r\n/, '');
  const a = await parse.parseRaw(raw);
  const b = await parse.parseRaw(raw);
  assert.match(a.messageId, /^<sha256-/);
  assert.equal(a.messageId, b.messageId);
});

// ─── Inbox ────────────────────────────────────────────────────────────────

test('inbox: stores the raw mail owner-only and skips a message seen before', async () => {
  const { db, inbox, dataDir } = await setup();
  const first = await inbox.ingestRaw(F.statementEn);
  const again = await inbox.ingestRaw(F.statementEn);
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  const row = await dbGet(db, 'SELECT * FROM inbound_messages WHERE id = ?', [first.id]);
  assert.equal(row.state, 'needs_review');
  assert.equal(row.kind, 'statement');
  assert.equal(row.account_id, null);
  const file = path.join(dataDir, 'inbox', row.raw_path);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await inbox.counts()).unmatched, 1);
});

test('inbox: matching by sender address, then domain, then last-4 and vendor name', async () => {
  const { db, svc, inbox } = await setup();
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', account_info: 'acct 4821' });
  const water = await svc.accounts.createAccount({ name: 'Águas do Oeste', vendor: 'Águas do Oeste' });
  const fiber = await svc.accounts.createAccount({ name: 'Fiber Net', vendor: 'Fiber Net' });
  await dbRun(db, 'INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)', [water.id, 'faturas@aguasoeste.example']);
  await dbRun(db, 'INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)', [fiber.id, '@fibernet.example']);

  const byAddress = await inbox.ingestRaw(F.faturaPt);
  const byDomain = await inbox.ingestRaw(F.loginToView);
  const byRef = await inbox.ingestRaw(F.statementEn); // "ending 4821" + "Bright Power"
  const get = async (id) => dbGet(db, 'SELECT account_id FROM inbound_messages WHERE id = ?', [id]);
  assert.equal((await get(byAddress.id)).account_id, water.id);
  assert.equal((await get(byDomain.id)).account_id, fiber.id);
  assert.equal((await get(byRef.id)).account_id, power.id);
});

test('inbox: one sender for several accounts is narrowed by last-4, else left for the user', async () => {
  const { db, svc, inbox } = await setup();
  const a = await svc.accounts.createAccount({ name: 'Power house A', vendor: 'Bright Power', account_info: 'acct 4821' });
  const b = await svc.accounts.createAccount({ name: 'Power house B', vendor: 'Bright Power', account_info: 'acct 9999' });
  for (const acct of [a, b]) {
    await dbRun(db, 'INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)', [acct.id, '@brightpower.example']);
  }
  const hit = await inbox.ingestRaw(F.statementEn); // mentions 4821
  const unsure = await inbox.ingestRaw(F.pastDueEn); // no account number
  assert.equal((await dbGet(db, 'SELECT account_id FROM inbound_messages WHERE id = ?', [hit.id])).account_id, a.id);
  const [row] = (await inbox.list({ state: 'unmatched' })).filter((m) => m.id === unsure.id);
  assert.deepEqual(row.suggestion.candidates.sort(), [a.id, b.id].sort());
});

test('inbox: a forwarded email matches on the original sender', async () => {
  const { db, svc, inbox } = await setup();
  const luz = await svc.accounts.createAccount({ name: 'Luz', vendor: 'Luz Elétrica' });
  await dbRun(db, 'INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)', [luz.id, '@luzeletrica.example']);
  const r = await inbox.ingestRaw(F.forwardedPt);
  const row = await dbGet(db, 'SELECT account_id, original_from FROM inbound_messages WHERE id = ?', [r.id]);
  assert.equal(row.original_from, 'faturacao@luzeletrica.example');
  assert.equal(row.account_id, luz.id);
});

test('inbox: linking remembers the sender and links waiting mail from it', async () => {
  const { db, svc, inbox } = await setup();
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power' });
  const one = await inbox.ingestRaw(F.pastDueEn);
  const two = await inbox.ingestRaw(F.paymentEn); // noreply@ same domain
  const r = await inbox.link(one.id, { account_id: power.id, rule: 'domain' });
  assert.equal(r.pattern, '@brightpower.example');
  assert.equal(r.linked, 1);
  assert.equal((await dbGet(db, 'SELECT account_id FROM inbound_messages WHERE id = ?', [two.id])).account_id, power.id);
  // ...and future mail from the domain.
  const three = await inbox.ingestRaw(F.statementEn);
  assert.equal((await dbGet(db, 'SELECT account_id FROM inbound_messages WHERE id = ?', [three.id])).account_id, power.id);
  assert.equal((await inbox.senders(power.id)).length, 1);
});

test('inbox: applying a statement and a payment goes through the ledger', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const stmt = await inbox.ingestRaw(F.statementEn);
  await assert.rejects(inbox.apply(stmt.id, { type: 'statement', data: { statement_date: '2026-12-10', due_date: '2027-01-12', total_due: 142.37 } }), /Link this message/);

  const r = await inbox.apply(stmt.id, {
    type: 'statement', account_id: power.id,
    data: { statement_date: '2026-12-15', due_date: '2027-01-12', total_due: 142.37 },
  });
  const st = await dbGet(db, 'SELECT * FROM statements WHERE id = ?', [r.statement_id]);
  assert.equal(st.source, 'email');
  assert.equal(st.inbound_message_id, stmt.id);
  assert.equal((await svc.accounts.detail(power.id)).balance, 142.37);
  await assert.rejects(inbox.apply(stmt.id, { type: 'statement', data: {} }), /already applied/);

  svc.setToday('2026-12-20');
  const pay = await inbox.ingestRaw(F.paymentEn); // same domain, rule saved by the link above? address rule only
  await inbox.apply(pay.id, { type: 'payment', account_id: power.id, data: { amount: 142.37, paid_on: '2026-12-20' } });
  const p = await dbGet(db, 'SELECT * FROM payments WHERE inbound_message_id = ?', [pay.id]);
  assert.equal(p.source, 'email');
  assert.equal((await svc.accounts.detail(power.id)).balance, 0);
  assert.equal((await inbox.counts()).needs_review, 0);
});

test('inbox: a past-due notice flags the account until it is caught up', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const notice = await inbox.ingestRaw(F.pastDueEn);
  await inbox.apply(notice.id, { type: 'past_due', account_id: power.id });
  assert.equal((await svc.accounts.getAccount(power.id)).at_risk, 1);

  const pay = await inbox.ingestRaw(F.paymentEn);
  await inbox.apply(pay.id, { type: 'payment', account_id: power.id, data: { amount: 10, paid_on: '2026-12-15' } });
  assert.equal((await svc.accounts.getAccount(power.id)).at_risk, 0);
});

test('inbox: ignore and reopen; the detail view strips scripts and remote images', async () => {
  const { inbox } = await setup();
  const r = await inbox.ingestRaw(F.htmlOnly);
  await inbox.ignore(r.id);
  assert.equal((await inbox.list({ state: 'ignored' })).length, 1);
  await inbox.reopen(r.id);
  const d = await inbox.detail(r.id);
  assert.equal(d.state, 'needs_review');
  assert.ok(d.html.includes('Total due'));
  assert.ok(!/script|onclick|track\.streambox|<img/i.test(d.html), d.html);
  assert.ok(d.html.includes('rel="noopener noreferrer nofollow"'));
  assert.equal(d.raw_path, undefined);
});

// ─── Secrets and the IMAP poller ─────────────────────────────────────────

test('secrets: round trip, and nothing works without the key', () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  const prevLegacy = process.env.BILLARR_SECRET_KEY;
  delete process.env.BILLARR_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const enc = encryptSecret('hunter2');
  assert.notEqual(enc, 'hunter2');
  assert.equal(decryptSecret(enc), 'hunter2');
  process.env.BILLKEEP_SECRET_KEY = 'another-key-0123456789';
  assert.throws(() => decryptSecret(enc), /could not be decrypted/);
  delete process.env.BILLKEEP_SECRET_KEY;
  assert.throws(() => encryptSecret('x'), /BILLKEEP_SECRET_KEY/);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev;
  if (prevLegacy) process.env.BILLARR_SECRET_KEY = prevLegacy;
});

test('secrets: the legacy BILLARR_SECRET_KEY still works, and BILLKEEP_ wins when both are set', () => {
  const prev = { k: process.env.BILLKEEP_SECRET_KEY, l: process.env.BILLARR_SECRET_KEY };
  delete process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLARR_SECRET_KEY = 'legacy-key-0123456789';
  const enc = encryptSecret('hunter2');
  assert.equal(decryptSecret(enc), 'hunter2');

  // Renaming the variable without changing its value keeps old secrets readable.
  delete process.env.BILLARR_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'legacy-key-0123456789';
  assert.equal(decryptSecret(enc), 'hunter2');

  process.env.BILLARR_SECRET_KEY = 'some-other-key-0123456789';
  assert.equal(decryptSecret(enc), 'hunter2');

  process.env.BILLKEEP_SECRET_KEY = '';
  assert.throws(() => decryptSecret(enc), /could not be decrypted/);

  // A too-short BILLKEEP_ value (a placeholder) does not hide a working legacy key.
  process.env.BILLARR_SECRET_KEY = 'legacy-key-0123456789';
  process.env.BILLKEEP_SECRET_KEY = 'changeme';
  assert.equal(decryptSecret(enc), 'hunter2');
  const { invalidEnv } = require('../utils/env');
  const { validSecretKey } = require('../utils/secrets');
  assert.deepEqual(invalidEnv({ SECRET_KEY: validSecretKey }), ['SECRET_KEY']);

  for (const [name, v] of [['BILLKEEP_SECRET_KEY', prev.k], ['BILLARR_SECRET_KEY', prev.l]]) {
    if (v) process.env[name] = v; else delete process.env[name];
  }
});

test('env: brandEnv prefers BILLKEEP_, falls back to BILLARR_, and reports legacy-only names', () => {
  const { brandEnv, legacyOnlyEnv } = require('../utils/env');
  const saved = ['BILLKEEP_PASSWORD', 'BILLARR_PASSWORD'].map((n) => [n, process.env[n]]);
  delete process.env.BILLKEEP_PASSWORD; delete process.env.BILLARR_PASSWORD;
  assert.equal(brandEnv('PASSWORD'), undefined);
  process.env.BILLARR_PASSWORD = 'old';
  assert.equal(brandEnv('PASSWORD'), 'old');
  assert.deepEqual(legacyOnlyEnv(['PASSWORD']), ['PASSWORD']);
  process.env.BILLKEEP_PASSWORD = 'new';
  assert.equal(brandEnv('PASSWORD'), 'new');
  assert.deepEqual(legacyOnlyEnv(['PASSWORD']), []);
  for (const [n, v] of saved) { if (v) process.env[n] = v; else delete process.env[n]; }
});

function fakeMailbox(messages) {
  const state = { flagged: [], moved: [], loggedOut: 0, connected: 0 };
  const factory = (config) => ({
    config,
    connect: async () => { state.connected++; state.config = config; },
    status: async () => ({ messages: messages.length, unseen: messages.length }),
    getMailboxLock: async () => ({ release: () => {} }),
    search: async () => messages.map((_, i) => i + 1),
    fetchOne: async (uid) => ({ source: Buffer.from(messages[Number(uid) - 1]), internalDate: new Date('2026-12-15T09:00:00Z') }),
    messageFlagsAdd: async (uid, flags) => state.flagged.push([uid, flags]),
    messageMove: async (uid, folder) => state.moved.push([uid, folder]),
    logout: async () => { state.loggedOut++; },
  });
  return { factory, state };
}

test('imap: settings never expose the password; enabling needs the key and credentials', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  const { db, inbox } = await setup();
  const ingest = new ImapIngest(db, inbox, { clientFactory: fakeMailbox([]).factory });
  delete process.env.BILLKEEP_SECRET_KEY;
  await assert.rejects(ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'p' }), /BILLKEEP_SECRET_KEY/);

  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  await assert.rejects(ingest.saveSettings({ enabled: true }), /host, user and password/);
  const saved = await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'p', enabled: true, poll_minutes: 5 });
  assert.equal(saved.password_set, true);
  assert.equal(saved.enabled, true);
  assert.equal(JSON.stringify(saved).includes('"p"'), false);
  assert.ok(!('imap_password_enc' in saved));
  const row = await dbGet(db, 'SELECT imap_password_enc FROM ingest_settings WHERE id = 1');
  assert.match(row.imap_password_enc, /^v1:/);
  await assert.rejects(ingest.saveSettings({ poll_minutes: 0 }), /poll_minutes/);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('imap: a poll stores new mail, marks it seen, and notifies once', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const { db, inbox } = await setup();
  const box = fakeMailbox([F.statementEn, F.faturaPt, F.statementEn]);
  const notified = [];
  const ingest = new ImapIngest(db, inbox, { clientFactory: box.factory, notify: async (n) => notified.push(n) });
  await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 's3cret', enabled: true });

  const r = await ingest.pollOnce();
  assert.deepEqual({ fetched: r.fetched, added: r.added, duplicates: r.duplicates }, { fetched: 3, added: 2, duplicates: 1 });
  assert.equal(box.state.config.password, 's3cret');
  assert.equal(box.state.flagged.length, 3);
  assert.deepEqual(notified, [2]);
  assert.equal(box.state.loggedOut, 1);
  assert.equal((await dbAll(db, 'SELECT id FROM inbound_messages')).length, 2);
  const settings = await ingest.getSettings();
  assert.ok(settings.last_poll_at);
  assert.equal(settings.last_error, null);

  // With a processed folder, mail is moved instead.
  await ingest.saveSettings({ imap_processed_folder: 'Billkeep/Done' });
  await ingest.pollOnce();
  assert.equal(box.state.moved.length, 3);
  assert.equal(box.state.moved[0][1], 'Billkeep/Done');
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('imap: a failed connection is recorded for the settings page', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const { db, inbox } = await setup();
  const factory = () => ({
    connect: async () => { const e = new Error('auth failed'); e.responseText = 'Invalid credentials'; throw e; },
    logout: async () => {},
  });
  const ingest = new ImapIngest(db, inbox, { clientFactory: factory });
  await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'p' });
  await assert.rejects(ingest.pollOnce(), /Invalid credentials/);
  assert.equal((await ingest.getSettings()).last_error, 'Invalid credentials');
  await assert.rejects(ingest.testConnection(), /Could not connect: Invalid credentials/);
  // A later poll is not blocked by the failed one.
  assert.equal(ingest.running, false);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('reminders: an at-risk account is flagged in the Telegram message', () => {
  const NotificationService = require('../notificationService');
  const n = new NotificationService(null, null);
  const bill = { vendor: 'Power Co', amount: 80, balance: 80, due_date: '2027-01-10' };
  assert.doesNotMatch(n.formatMessage(bill, 5), /At risk/);
  assert.match(n.formatMessage({ ...bill, at_risk: 1 }, 5), /At risk/);
});

test('parser: month names are read in any case', () => {
  assert.equal(parse.suggest({ text: 'Due date: 5 January 2027' }).due_date, '2027-01-05');
  assert.equal(parse.suggest({ text: 'Please pay by January 5, 2027' }).due_date, '2027-01-05');
  assert.equal(parse.suggest({ text: 'Data limite: 5 de Janeiro de 2027' }).due_date, '2027-01-05');
});

test('inbox: applying the same email twice at once records it once', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const m = await inbox.ingestRaw(F.paymentEn);
  const body = { type: 'payment', account_id: power.id, rule: 'none', data: { amount: 142.37, paid_on: '2026-12-14' } };
  const results = await Promise.allSettled([inbox.apply(m.id, body), inbox.apply(m.id, body)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /already applied/);
  assert.equal((await dbAll(db, 'SELECT id FROM payments WHERE inbound_message_id = ?', [m.id])).length, 1);
});

test('inbox: a failed apply puts the email back for review', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const m = await inbox.ingestRaw(F.paymentEn);
  await assert.rejects(inbox.apply(m.id, { type: 'payment', account_id: power.id, data: { amount: -1 } }));
  assert.equal((await dbGet(db, 'SELECT state FROM inbound_messages WHERE id = ?', [m.id])).state, 'needs_review');
});

test('inbox: when the raw mail cannot be written nothing is recorded, so a retry works', async () => {
  const { db, inbox, dataDir } = await setup();
  fs.writeFileSync(path.join(dataDir, 'inbox'), 'not a directory');
  await assert.rejects(inbox.ingestRaw(F.statementEn));
  assert.equal((await dbAll(db, 'SELECT id FROM inbound_messages')).length, 0);
  fs.unlinkSync(path.join(dataDir, 'inbox'));
  const r = await inbox.ingestRaw(F.statementEn);
  assert.equal(r.duplicate, false);
});

test('inbox: unreadable mail is kept as an error instead of blocking the mailbox', async () => {
  const { db, svc, dataDir } = await setup();
  // Load a copy of InboxService whose parser always fails.
  const parseMod = require('../services/ingest/parse');
  const orig = parseMod.parseRaw;
  const key = require.resolve('../services/inboxService');
  const cached = require.cache[key];
  delete require.cache[key];
  parseMod.parseRaw = async () => { throw new Error('bad MIME'); };
  let Broken;
  try { Broken = require('../services/inboxService'); } finally { parseMod.parseRaw = orig; require.cache[key] = cached; }
  const inbox = new Broken(db, svc.accounts, svc.statements, { dataDir });
  const r = await inbox.ingestRaw('garbage');
  const row = await dbGet(db, 'SELECT state, error FROM inbound_messages WHERE id = ?', [r.id]);
  assert.equal(row.state, 'error');
  assert.match(row.error, /bad MIME/);
  assert.equal((await inbox.ingestRaw('garbage')).duplicate, true);
});

test('inbox: a message cut off before processing is finished on restart or re-poll', async () => {
  const { db, inbox } = await setup();
  const r = await inbox.ingestRaw(F.statementEn);
  await dbRun(db, `UPDATE inbound_messages SET state = 'new', kind = NULL WHERE id = ?`, [r.id]);
  const again = await inbox.ingestRaw(F.statementEn);
  assert.equal(again.duplicate, false);
  assert.equal((await dbGet(db, 'SELECT state FROM inbound_messages WHERE id = ?', [r.id])).state, 'needs_review');

  await dbRun(db, `UPDATE inbound_messages SET state = 'new' WHERE id = ?`, [r.id]);
  const other = await inbox.ingestRaw(F.paymentEn);
  await dbRun(db, `UPDATE inbound_messages SET state = 'applying' WHERE id = ?`, [other.id]);
  assert.equal((await inbox.recover()).reprocessed, 1);
  const states = (await dbAll(db, 'SELECT state FROM inbound_messages ORDER BY id')).map((x) => x.state);
  assert.deepEqual(states, ['needs_review', 'needs_review']);
});

test('imap: the saved password is never sent to an unsaved server', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const { db, inbox } = await setup();
  const seen = [];
  const factory = (config) => { seen.push(config); return { connect: async () => {}, status: async () => ({ messages: 1, unseen: 0 }), logout: async () => {} }; };
  const ingest = new ImapIngest(db, inbox, { clientFactory: factory });
  await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'secret-pass' });
  await assert.rejects(ingest.testConnection({ imap_host: 'evil.example' }), /Enter the password/);
  await assert.rejects(ingest.testConnection({ imap_tls: false }), /Enter the password/);
  await assert.rejects(ingest.testConnection({ imap_user: 'other' }), /Enter the password/);
  assert.equal(seen.length, 0);
  await ingest.testConnection({ imap_host: 'imap.example', imap_folder: 'Bills' });
  await ingest.testConnection({ imap_host: 'evil.example', imap_password: 'typed' });
  assert.deepEqual(seen.map((c) => [c.host, c.password]), [['imap.example', 'secret-pass'], ['evil.example', 'typed']]);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('inbox: an apply cut off after the ledger write is finished on restart, not offered again', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const m = await inbox.ingestRaw(F.paymentEn);
  await inbox.apply(m.id, { type: 'payment', account_id: power.id, rule: 'none', data: { amount: 20, paid_on: '2026-12-14' } });
  await dbRun(db, `UPDATE inbound_messages SET state = 'applying', applied_ref = NULL WHERE id = ?`, [m.id]);
  await inbox.recover();
  const row = await dbGet(db, 'SELECT state, applied_ref FROM inbound_messages WHERE id = ?', [m.id]);
  assert.equal(row.state, 'applied');
  assert.ok(JSON.parse(row.applied_ref).payment_id);
});

test('inbox: ignore and apply at once leave exactly one outcome', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const m = await inbox.ingestRaw(F.paymentEn);
  await inbox.link(m.id, { account_id: power.id, rule: 'none' });
  await inbox.apply(m.id, { type: 'payment', data: { amount: 20, paid_on: '2026-12-14' } });
  await assert.rejects(inbox.ignore(m.id), /cannot be ignored/);
  await assert.rejects(inbox.reopen(m.id), /cannot be reopened/);
  const n = await inbox.ingestRaw(F.statementEn);
  await inbox.ignore(n.id);
  await assert.rejects(inbox.apply(n.id, { type: 'statement', account_id: power.id, data: {} }), /back to review/);
  assert.equal((await dbGet(db, 'SELECT state FROM inbound_messages WHERE id = ?', [n.id])).state, 'ignored');
});

test('inbox: linking one email from a shared sender leaves the others for the user', async () => {
  const { db, svc, inbox } = await setup();
  const a = await svc.accounts.createAccount({ name: 'Power house A', vendor: 'Bright Power', account_info: 'acct 4821' });
  const b = await svc.accounts.createAccount({ name: 'Power house B', vendor: 'Bright Power', account_info: 'acct 9999' });
  await dbRun(db, 'INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)', [a.id, '@brightpower.example']);
  const unsure = await inbox.ingestRaw(F.pastDueEn); // matched to A by the only rule
  await dbRun(db, 'UPDATE inbound_messages SET account_id = NULL WHERE id = ?', [unsure.id]);
  const other = await inbox.ingestRaw(F.paymentEn);
  await dbRun(db, 'UPDATE inbound_messages SET account_id = NULL WHERE id = ?', [other.id]);
  // Now B shares the domain: the waiting payment email has no account number, so it stays unmatched.
  const r = await inbox.link(unsure.id, { account_id: b.id, rule: 'domain' });
  assert.equal(r.linked, 0);
  assert.equal((await dbGet(db, 'SELECT account_id FROM inbound_messages WHERE id = ?', [other.id])).account_id, null);
});

test('inbox: if an apply fails after the payment was stored, the email counts as applied', async () => {
  const { db, svc, inbox } = await setup('2026-12-15');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', recurring: 'monthly' });
  const m = await inbox.ingestRaw(F.paymentEn);
  const real = inbox.accounts;
  inbox.accounts = new Proxy(real, {
    get(target, prop) {
      if (prop !== 'recordPayment') return target[prop];
      return async (...args) => { await target.recordPayment(...args); throw new Error('cycle job failed'); };
    },
  });
  await assert.rejects(
    inbox.apply(m.id, { type: 'payment', account_id: power.id, rule: 'none', data: { amount: 20, paid_on: '2026-12-14' } }),
    /not completely/
  );
  inbox.accounts = real;
  assert.equal((await dbGet(db, 'SELECT state FROM inbound_messages WHERE id = ?', [m.id])).state, 'applied');
  await assert.rejects(inbox.apply(m.id, { type: 'payment', data: { amount: 20 } }), /already applied/);
  assert.equal((await dbAll(db, 'SELECT id FROM payments WHERE inbound_message_id = ?', [m.id])).length, 1);
});

test('inbox: an applied email cannot be moved to another account; the list pages', async () => {
  const { svc, inbox } = await setup('2026-12-15');
  const a = await svc.accounts.createAccount({ name: 'A', vendor: 'A', recurring: 'monthly' });
  const b = await svc.accounts.createAccount({ name: 'B', vendor: 'B' });
  const m = await inbox.ingestRaw(F.paymentEn);
  await inbox.apply(m.id, { type: 'payment', account_id: a.id, rule: 'none', data: { amount: 20, paid_on: '2026-12-14' } });
  await assert.rejects(inbox.link(m.id, { account_id: b.id, rule: 'none' }), /cannot be moved/);
  await inbox.ingestRaw(F.statementEn);
  await inbox.ingestRaw(F.faturaPt);
  const first = await inbox.list({ state: 'all', limit: 2 });
  const rest = await inbox.list({ state: 'all', limit: 2, offset: 2 });
  assert.equal(first.length, 2);
  assert.equal(rest.length, 1);
  assert.ok(!first.some((x) => x.id === rest[0].id));
});

test('inbox: a partial payment on an overdue bill keeps the account at risk', async () => {
  const { db, svc, inbox } = await setup('2026-12-20');
  const power = await svc.accounts.createAccount({ name: 'Bright Power', vendor: 'Bright Power', billing_mode: 'statement' });
  await svc.statements.record(power.id, { statement_date: '2026-11-25', due_date: '2026-12-10', total_due: 100 });
  await dbRun(db, 'UPDATE accounts SET at_risk = 1 WHERE id = ?', [power.id]);
  const m = await inbox.ingestRaw(F.paymentEn);
  await inbox.apply(m.id, { type: 'payment', account_id: power.id, rule: 'none', data: { amount: 10, paid_on: '2026-12-20' } });
  const summary = (await svc.accounts.list({ includeArchived: true })).find((a) => a.id === power.id);
  assert.equal(summary.past_due, 0); // nothing carried forward...
  const open = await dbGet(db, `SELECT COUNT(*) AS n FROM bills WHERE account_id = ? AND due_date = '2026-12-10' AND status != 'paid'`, [power.id]);
  assert.equal(open.n, 1); // ...but the bill is overdue
  assert.equal((await svc.accounts.getAccount(power.id)).at_risk, 1);
});

test('imap: mail stored before a mid-poll failure is still announced', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const { db, inbox } = await setup();
  const box = fakeMailbox([F.statementEn, F.paymentEn]);
  const factory = (config) => {
    const c = box.factory(config);
    c.messageFlagsAdd = async (uid) => { if (uid === '2') throw new Error('connection reset'); };
    return c;
  };
  const notified = [];
  const ingest = new ImapIngest(db, inbox, { clientFactory: factory, notify: async (n) => notified.push(n) });
  await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'p' });
  await assert.rejects(ingest.pollOnce(), /connection reset/);
  assert.deepEqual(notified, [2]);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('apply: a rejected form leaves no account link or sender rule behind', async () => {
  const { db, svc, inbox } = await setup();
  const acct = await svc.accounts.createAccount({ name: 'Power', vendor: 'Power' });
  const m = await inbox.ingestRaw(F.paymentEn);
  await assert.rejects(inbox.apply(m.id, { type: 'payment', account_id: acct.id, rule: 'domain', data: { amount: -1 } }), /positive/);
  assert.deepEqual(await dbAll(db, 'SELECT * FROM account_senders'), []);
  const after = await dbGet(db, 'SELECT state, account_id, applied_ref FROM inbound_messages WHERE id = ?', [m.id]);
  assert.equal(after.state, 'needs_review');
  assert.equal(after.account_id, null);
  assert.equal(after.applied_ref, null);
});

test('recover: a past-due apply cut off after its statement still flags the account', async () => {
  const { db, svc, inbox } = await setup();
  const acct = await svc.accounts.createAccount({ name: 'Power', vendor: 'Power' });
  const m = await inbox.ingestRaw(F.pastDueEn);
  await inbox.link(m.id, { account_id: acct.id, rule: 'none' });
  // Simulate a crash between the statement write and the flag.
  await dbRun(db, `UPDATE inbound_messages SET state = 'applying', applied_ref = ? WHERE id = ?`, [JSON.stringify({ type: 'past_due', pending: true }), m.id]);
  await svc.statements.record(acct.id, { statement_date: '2026-12-15', due_date: '2027-01-05', total_due: 100, source: 'email', inbound_message_id: m.id });
  await inbox.recover();
  const row = await dbGet(db, 'SELECT state, applied_ref FROM inbound_messages WHERE id = ?', [m.id]);
  assert.equal(row.state, 'applied');
  assert.equal(JSON.parse(row.applied_ref).type, 'past_due');
  assert.equal((await svc.accounts.getAccount(acct.id)).at_risk, 1);
});

test('imap: an email over 25 MB is marked read without downloading it', async () => {
  const prev = process.env.BILLKEEP_SECRET_KEY;
  process.env.BILLKEEP_SECRET_KEY = 'test-key-0123456789';
  const { db, inbox } = await setup();
  const box = fakeMailbox([F.statementEn, F.paymentEn]);
  let sourceFetches = 0;
  const factory = (config) => {
    const c = box.factory(config);
    const inner = c.fetchOne;
    c.fetchOne = async (uid, query) => {
      if (query.size) return { size: uid === '1' ? 30 * 1024 * 1024 : 2000 };
      sourceFetches++;
      return inner(uid, query);
    };
    return c;
  };
  const ingest = new ImapIngest(db, inbox, { clientFactory: factory });
  await ingest.saveSettings({ imap_host: 'imap.example', imap_user: 'u', imap_password: 'p', enabled: true });
  const r = await ingest.pollOnce();
  assert.equal(r.oversized, 1);
  assert.equal(r.added, 1);
  assert.equal(sourceFetches, 1);
  assert.deepEqual(box.state.flagged.map(([uid, flags]) => [uid, flags]).sort(), [['1', ['\\Seen']], ['2', ['\\Seen']]]);
  assert.equal(box.state.flagged[0][1][0], '\\' + 'Seen'); // one backslash: the real IMAP flag
  assert.match((await ingest.getSettings()).last_error, /over 25 MB/);
  if (prev) process.env.BILLKEEP_SECRET_KEY = prev; else delete process.env.BILLKEEP_SECRET_KEY;
});

test('parser: a forward of a forward gives the innermost sender, not the person who passed it on', async () => {
  const m = await parse.parseRaw(F.forwardedTwice);
  const orig = parse.unwrapForward(m);
  assert.equal(orig.address, 'apoio@telco.example');
  assert.equal(orig.domain, 'telco.example');
  // A reply that quotes "On ... wrote:" isn't a forward.
  const reply = await parse.parseRaw(F.statementEn.replace('Subject: ', 'Subject: Re: ').replace(/\r\n\r\n/, '\r\n\r\nThanks.\r\n\r\nOn Mon, 14 Dec 2026 at 10:00 owner@personal.example wrote:\r\n> hi\r\n'));
  assert.equal(parse.unwrapForward(reply), null);
});

test('inbox: a double-forwarded bill matches the vendor through its sender rule', async () => {
  const { db, svc, inbox } = await setup();
  const telco = await svc.accounts.createAccount({ name: 'Telco', vendor: 'Telco' });
  const other = await svc.accounts.createAccount({ name: 'Water', vendor: 'Water' });
  await dbRun(db, `INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)`, [telco.id, 'apoio@telco.example']);
  await dbRun(db, `INSERT INTO account_senders (account_id, pattern) VALUES (?, ?)`, [other.id, 'partner@personal.example']);
  const r = await inbox.ingestRaw(F.forwardedTwice);
  const row = await dbGet(db, 'SELECT original_from, account_id FROM inbound_messages WHERE id = ?', [r.id]);
  assert.equal(row.original_from, 'apoio@telco.example');
  assert.equal(row.account_id, telco.id);
});

test('parser: a quoted conversation inside a forwarded bill keeps the vendor as sender', async () => {
  const fwd = (body) => parse.parseRaw(F.forwardedPt.replace(/Ver em baixo\.[\s\S]*$/, body.replace(/\n/g, '\r\n') + '\r\n'));
  // The vendor answered the owner; the forward carries that thread.
  const m1 = await fwd(`---------- Forwarded message ---------
From: Billing <billing@vendor.example>
Subject: Re: my invoice

Your invoice is attached. Amount due: 42,00 EUR.

On Mon, 14 Dec 2026 at 10:00 owner@personal.example wrote:
> Can you resend my invoice?`);
  assert.equal(parse.unwrapForward(m1).address, 'billing@vendor.example');
  // Outlook-style quoting of the owner's own message.
  const m2 = await fwd(`---------- Forwarded message ---------
From: Billing <billing@vendor.example>
Subject: RE: my invoice

Amount due: 42,00 EUR.

-----Original Message-----
From: Casa Owner <owner@personal.example>
Subject: my invoice`);
  assert.equal(parse.unwrapForward(m2).address, 'billing@vendor.example');
  // The vendor's reply quotes a third person: still the vendor.
  const m3 = await fwd(`---------- Forwarded message ---------
From: Billing <billing@vendor.example>
Subject: RE: invoice copy

Amount due: 42,00 EUR.

-----Original Message-----
From: Accounts <accounts@personal.example>
Subject: invoice copy`);
  assert.equal(parse.unwrapForward(m3).address, 'billing@vendor.example');
});

