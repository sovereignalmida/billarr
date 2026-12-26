const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const rateLimit = require('express-rate-limit');
const NotificationService = require('./notificationService');
const GoogleCalendarService = require('./googleCalendarService');
const BillService = require('./services/billService');
const AccountService = require('./services/accountService');
const StatementService = require('./services/statementService');
const AuthService = require('./services/authService');
const CategoryService = require('./services/categoryService');
const PaymentMethodService = require('./services/paymentMethodService');
const ReportService = require('./services/reportService');
const TelegramBotService = require('./services/telegramBotService');
const InboxService = require('./services/inboxService');
const ImapIngest = require('./services/ingest/imapIngest');
const createAuthMiddleware = require('./middleware/auth');
const { dbGet, dbAll, dbRun } = require('./db');
const { runMigrations } = require('./db/migrations');
const { parseCSVLine, escapeCSV } = require('./utils/csv');
const { brandEnv, legacyOnlyEnv, invalidEnv } = require('./utils/env');
const { validSecretKey } = require('./utils/secrets');

const app = express();
const PORT = process.env.PORT || 3001;

// Trust reverse proxy (Traefik/nginx) so X-Forwarded-For is handled correctly
// by express-rate-limit and req.ip
app.set('trust proxy', 1);

// Middleware
app.use(cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:8080',
  credentials: true,
}));
app.use(express.json());

// Rate limiting
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Too many auth attempts, please try again later' },
});
const triggerLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { error: 'Too many trigger requests' },
});
const telegramWebhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Too many requests' },
});
app.use('/api', apiLimiter);

// ─── Legacy Basic Auth (backward compat when JWT_SECRET is not set) ───────────
// When JWT_SECRET IS set, this block is skipped entirely — JWT auth handles everything.
app.use('/api', (req, res, next) => {
  if (process.env.JWT_SECRET) return next(); // JWT mode — skip legacy auth
  const password = brandEnv('PASSWORD');
  if (!password) return next(); // no auth configured at all

  // Skip legacy auth for /api/auth/* so the frontend can check auth status
  if (req.path.startsWith('/auth/')) return next();

  const auth = req.headers['authorization'] || '';
  const b64 = auth.replace(/^Basic /, '');
  const decoded = Buffer.from(b64, 'base64').toString();
  const colonIndex = decoded.indexOf(':');
  const pass = colonIndex >= 0 ? decoded.slice(colonIndex + 1) : '';
  const passBuffer = Buffer.from(pass);
  const expectedBuffer = Buffer.from(password);
  const match =
    passBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(passBuffer, expectedBuffer);
  if (match) return next();
  res.set('WWW-Authenticate', 'Basic realm="Billkeep"');
  return res.status(401).json({ error: 'Unauthorized' });
});

// Database setup
const dbPath = process.env.DB_PATH || '/app/data/bills.db';
const db = new sqlite3.Database(dbPath);

// ─── JWT auth guard for all /api routes (when JWT_SECRET is set) ──────────────
// Applied after the legacy Basic Auth block, so only one mode runs at a time.
// /api/auth/* routes are excluded so login/setup/status are always accessible.
app.use('/api', (req, res, next) => {
  if (!process.env.JWT_SECRET) return next(); // not in JWT mode
  if (req.path.startsWith('/auth/')) return next(); // login/setup/status are public
  requireAuth(req, res, next); // requireAuth is wired up in main() below
});

// ─── Services (initialised in main(), used by routes) ─────────────────────────

let billService;
let accountService;
let statementService;
let authService;
let categoryService;
let paymentMethodService;
let reportService;
let notificationService;
let cycleInterval;
let telegramBotService;
let inboxService;
let imapIngest;
let requireAuth = (req, res, next) => next(); // overwritten in main()
let requireAdmin = (req, res, next) => next(); // overwritten in main()

/** Ledger services throw errors carrying an HTTP status; anything else is a 500. */
function sendError(res, err) {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message });
}

// ─── API Routes ───────────────────────────────────────────────────────────────

// Auth ────────────────────────────────────────────────────────────────────────

// Status — always public, tells the frontend what auth mode is active
app.get('/api/auth/status', async (req, res) => {
  if (process.env.JWT_SECRET) {
    const userCount = await authService.getUserCount().catch(() => 0);
    return res.json({ mode: 'jwt', hasUsers: userCount > 0 });
  }
  if (brandEnv('PASSWORD')) {
    return res.json({ mode: 'legacy' });
  }
  res.json({ mode: 'none' });
});

// First-run setup — creates the first admin; only works when no users exist
app.post('/api/auth/setup', authLimiter, async (req, res) => {
  if (!process.env.JWT_SECRET) return res.status(400).json({ error: 'JWT auth not enabled (JWT_SECRET not set)' });
  try {
    const count = await authService.getUserCount();
    if (count > 0) return res.status(409).json({ error: 'Setup already complete' });
    const { email, name, password } = req.body;
    if (!email || !name || !password) return res.status(400).json({ error: 'email, name, and password are required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const user = await authService.createUser(email, name, password, 'admin');
    const { token } = await authService.login(email, password);
    res.json({ token, user });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Login
app.post('/api/auth/login', authLimiter, async (req, res) => {
  if (!process.env.JWT_SECRET) return res.status(400).json({ error: 'JWT auth not enabled' });
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
    const result = await authService.login(email, password);
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

// Current user
app.get('/api/auth/me', (req, res, next) => requireAuth(req, res, next), (req, res) => {
  res.json(req.user || null);
});

// Change own password
app.put('/api/auth/password', (req, res, next) => requireAuth(req, res, next), async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
    await authService.updatePassword(req.user.id, currentPassword, newPassword);
    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Users (admin only) ───────────────────────────────────────────────────────────

app.get('/api/users', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    res.json(await authService.getAllUsers());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    const { email, name, password, role } = req.body;
    if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const user = await authService.createUser(email, name, password, role || 'member');
    res.json(user);
  } catch (err) {
    res.status(err.message.includes('already in use') ? 409 : 400).json({ error: err.message });
  }
});

app.put('/api/users/:id', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    const result = await authService.updateUser(req.params.id, req.body);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/users/:id', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    // Admins cannot delete themselves
    if (req.user && String(req.user.id) === String(req.params.id)) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }
    await authService.deleteUser(req.params.id);
    res.json({ message: 'User deleted' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Bills ───────────────────────────────────────────────────────────────────────

app.get('/api/bills', async (req, res) => {
  try {
    res.json(await billService.getAll());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bills/export', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    const rows = await billService.getAll();
    const cols = ['id','vendor','amount','due_date','account_info','payment_method','category','notes','recurring','reminder_days','status','created_at','past_due_amount'];
    const csv = [cols.join(','), ...rows.map(r => cols.map(c => escapeCSV(r[c])).join(','))].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="billkeep-export.csv"');
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/bills/:id', async (req, res) => {
  try {
    const bill = await billService.getDetail(req.params.id);
    if (!bill) return res.status(404).json({ error: 'Bill not found' });
    res.json(bill);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Record a payment for the bill's remaining balance ("mark paid").
app.post('/api/bills/:id/pay', async (req, res) => {
  try {
    const { paid_on, payment_method } = req.body || {};
    const result = await billService.markPaid(req.params.id, { paid_on, payment_method });
    res.json({ message: 'Bill paid', ...result });
  } catch (err) {
    sendError(res, err);
  }
});

// The toast's Undo after "Mark paid".
app.post('/api/bills/:id/undo-pay', async (req, res) => {
  try {
    const { payment_id: rawPayment, next_bill_id: rawNext, next_bill_version: rawVersion } = req.body || {};
    const paymentId = Number(rawPayment);
    const nextBillId = rawNext == null ? null : Number(rawNext);
    if (!Number.isInteger(paymentId) || paymentId <= 0) return res.status(400).json({ error: 'payment_id is required' });
    if (nextBillId !== null && (!Number.isInteger(nextBillId) || nextBillId <= 0)) {
      return res.status(400).json({ error: 'next_bill_id must be a bill id' });
    }
    const nextBillVersion = typeof rawVersion === 'string' && /^[0-9a-f]{32}$/.test(rawVersion) ? rawVersion : null;
    res.json({ message: 'Payment undone', ...(await billService.undoMarkPaid(Number(req.params.id), paymentId, nextBillId, nextBillVersion)) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/bills', async (req, res) => {
  const errors = billService.validate(req.body);
  if (errors.length > 0) return res.status(400).json({ errors });
  try {
    const result = await billService.create(req.body);
    res.json({ ...result, message: 'Bill created successfully' });
  } catch (err) {
    sendError(res, err);
  }
});

app.put('/api/bills/:id', async (req, res) => {
  try {
    const existing = await billService.getById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Bill not found' });
    const errors = billService.validate(req.body, existing);
    if (errors.length > 0) return res.status(400).json({ errors });
    const result = await billService.update(req.params.id, req.body, existing);
    res.json({ message: 'Bill updated successfully', ...result });
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/bills/:id', async (req, res) => {
  try {
    const result = await billService.delete(req.params.id);
    res.json({ message: 'Bill deleted successfully', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bills/import', (req, res, next) => requireAdmin(req, res, next), express.text({ type: ['text/csv', 'text/plain'], limit: '10mb' }), async (req, res) => {
  const text = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Empty CSV body' });

  const lines = text.trim().split('\n').map(l => l.trimEnd());
  const header = parseCSVLine(lines[0]).map(h => h.trim());
  const expected = ['id','vendor','amount','due_date','account_info','payment_method','category','notes','recurring','reminder_days','status','created_at'];
  if (!expected.every(col => header.includes(col))) {
    return res.status(400).json({ error: 'CSV header does not match expected format. Export a CSV from Billkeep to get the correct format.' });
  }

  const rows = lines.slice(1).filter(l => l.trim()).map(l => {
    const vals = parseCSVLine(l);
    return Object.fromEntries(header.map((h, i) => [h, vals[i] ?? '']));
  });

  try {
    const result = await billService.importRows(rows);
    res.json({ message: 'Import complete', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Accounts ────────────────────────────────────────────────────────────────────

app.get('/api/accounts', async (req, res) => {
  try {
    res.json(await accountService.list({ includeArchived: req.query.archived === '1' }));
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/accounts', async (req, res) => {
  const errors = accountService.validateAccount(req.body || {});
  if (errors.length > 0) return res.status(400).json({ errors });
  try {
    res.json(await accountService.createAccount(req.body));
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/accounts/:id', async (req, res) => {
  try {
    const account = await accountService.detail(req.params.id);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    res.json(account);
  } catch (err) {
    sendError(res, err);
  }
});

app.put('/api/accounts/:id', async (req, res) => {
  const errors = accountService.validateAccount(req.body || {}, { partial: true });
  if (errors.length > 0) return res.status(400).json({ errors });
  try {
    res.json(await accountService.updateAccount(req.params.id, req.body));
  } catch (err) {
    sendError(res, err);
  }
});

// Archive (soft delete) — history is kept.
app.delete('/api/accounts/:id', async (req, res) => {
  try {
    res.json({ message: 'Account archived', ...(await accountService.archiveAccount(req.params.id, true)) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/accounts/:id/unarchive', async (req, res) => {
  try {
    res.json({ message: 'Account restored', ...(await accountService.archiveAccount(req.params.id, false)) });
  } catch (err) {
    sendError(res, err);
  }
});

// Statements ──────────────────────────────────────────────────────────────────

app.post('/api/accounts/:id/statements', async (req, res) => {
  const errors = statementService.validate(req.body || {});
  if (errors.length > 0) return res.status(400).json({ errors });
  try {
    res.json({ message: 'Statement recorded', ...(await statementService.record(req.params.id, req.body)) });
  } catch (err) {
    sendError(res, err);
  }
});

app.put('/api/statements/:id', async (req, res) => {
  try {
    res.json({ message: 'Statement updated', ...(await statementService.update(req.params.id, req.body || {})) });
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/statements/:id', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    res.json({ message: 'Statement deleted', ...(await statementService.delete(req.params.id)) });
  } catch (err) {
    sendError(res, err);
  }
});

// Payments ────────────────────────────────────────────────────────────────────

app.post('/api/accounts/:id/payments', async (req, res) => {
  const errors = accountService.validatePayment(req.body || {});
  if (errors.length > 0) return res.status(400).json({ errors });
  try {
    const { amount, paid_on, payment_method, confirmation, bill_id } = req.body;
    const result = await accountService.recordPayment(req.params.id, {
      amount: Number(amount), paid_on, payment_method, confirmation, bill_id, source: 'manual',
    });
    res.json({ message: 'Payment recorded', ...result });
  } catch (err) {
    sendError(res, err);
  }
});

// Stretch: pay the bills of one plan at once, and the toast's Undo for it.
app.post('/api/stretch/pay', async (req, res) => {
  try {
    const { payments, paid_on } = req.body || {};
    res.json({ message: 'Plan paid', ...(await accountService.payPlan(payments, { paid_on })) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/stretch/undo', async (req, res) => {
  try {
    res.json({ message: 'Plan undone', ...(await accountService.undoPlan((req.body || {}).payments)) });
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/payments/:id', async (req, res) => {
  try {
    res.json({ message: 'Payment deleted', ...(await accountService.deletePayment(req.params.id)) });
  } catch (err) {
    sendError(res, err);
  }
});

// Run the billing-cycle job now instead of waiting for the hourly tick.
app.post('/api/cycles/run', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    res.json(await accountService.runCycleJob());
  } catch (err) {
    sendError(res, err);
  }
});

// Email ingest: inbox ─────────────────────────────────────────────────────────
// Members review and apply inbox items (they can already record payments and
// statements); only admins configure the mailbox.

app.get('/api/inbox', async (req, res) => {
  try {
    res.json(await inboxService.list({ state: req.query.state || 'needs_review', limit: req.query.limit, offset: req.query.offset }));
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/inbox/count', async (req, res) => {
  try {
    res.json(await inboxService.counts());
  } catch (err) {
    sendError(res, err);
  }
});

// Add a saved email (.eml) by hand: works without a mailbox configured.
app.post('/api/inbox/upload', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Send the .eml file as the request body' });
    res.json(await inboxService.ingestRaw(req.body));
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/inbox/:id', async (req, res) => {
  try {
    const msg = await inboxService.detail(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    res.json(msg);
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/inbox/:id/apply', async (req, res) => {
  try {
    res.json({ message: 'Applied', ...(await inboxService.apply(req.params.id, req.body || {})) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/inbox/:id/link', async (req, res) => {
  try {
    res.json({ message: 'Linked', ...(await inboxService.link(req.params.id, req.body || {})) });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/inbox/:id/ignore', async (req, res) => {
  try {
    res.json(await inboxService.ignore(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/inbox/:id/reopen', async (req, res) => {
  try {
    res.json(await inboxService.reopen(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/accounts/:id/senders', async (req, res) => {
  try {
    res.json(await inboxService.senders(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

app.delete('/api/senders/:id', async (req, res) => {
  try {
    res.json(await inboxService.deleteSender(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

// Email ingest: mailbox settings (admin) ──────────────────────────────────────

app.get('/api/ingest/settings', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    res.json(await imapIngest.getSettings());
  } catch (err) {
    sendError(res, err);
  }
});

app.put('/api/ingest/settings', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    res.json(await imapIngest.saveSettings(req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/ingest/test', (req, res, next) => requireAdmin(req, res, next), triggerLimiter, async (req, res) => {
  try {
    res.json(await imapIngest.testConnection(req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/ingest/poll', (req, res, next) => requireAdmin(req, res, next), triggerLimiter, async (req, res) => {
  try {
    res.json(await imapIngest.pollOnce());
  } catch (err) {
    sendError(res, err);
  }
});

// Backup / misc ───────────────────────────────────────────────────────────────

app.get('/api/backup', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  try {
    // Inbox rows are included; the raw .eml files stay in data/inbox/.
    const [bills, accounts, statements, payments, inbound_messages, account_senders] = await Promise.all([
      dbAll(db, 'SELECT * FROM bills'),
      dbAll(db, 'SELECT * FROM accounts'),
      dbAll(db, 'SELECT * FROM statements'),
      dbAll(db, 'SELECT * FROM payments'),
      dbAll(db, 'SELECT * FROM inbound_messages'),
      dbAll(db, 'SELECT * FROM account_senders'),
    ]);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="billkeep-backup-${ts}.json"`);
    res.send(JSON.stringify({ version: 3, exported_at: new Date().toISOString(), bills, accounts, statements, payments, inbound_messages, account_senders }, null, 2));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/vendors', async (req, res) => {
  try {
    const rows = await dbAll(
      db,
      `SELECT vendor FROM bills UNION SELECT vendor FROM accounts WHERE archived = 0 ORDER BY vendor ASC`
    );
    res.json(rows.map(r => r.vendor));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Payment methods ─────────────────────────────────────────────────────────────

app.get('/api/payment-methods', async (req, res) => {
  try {
    res.json(await paymentMethodService.getAll());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/payment-methods', async (req, res) => {
  try {
    res.json(await paymentMethodService.create(req.body.name));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Categories ──────────────────────────────────────────────────────────────────

app.get('/api/categories', async (req, res) => {
  try {
    res.json(await categoryService.getAll());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/categories', async (req, res) => {
  try {
    res.json(await categoryService.create(req.body.name));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Reports ─────────────────────────────────────────────────────────────────────

app.get('/api/reports/summary', async (req, res) => {
  try {
    res.json(await reportService.getSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reports/trends', async (req, res) => {
  try {
    res.json(await reportService.getTrends());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// What changed since the client's last visit (Bills screen). ?since=<ISO date-time>
app.get('/api/changes', async (req, res) => {
  try {
    res.json(await reportService.getChanges(req.query.since, req.query.until));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Settings ────────────────────────────────────────────────────────────────────

app.get('/api/settings', async (req, res) => {
  try {
    res.json(await dbGet(db, 'SELECT * FROM settings WHERE id = 1') || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/settings', (req, res, next) => requireAdmin(req, res, next), async (req, res) => {
  const { notification_method, telegram_chat_id, telegram_bot_token, google_calendar_sync } = req.body;
  try {
    const existing = await dbGet(db, 'SELECT telegram_webhook_secret FROM settings WHERE id = 1');
    const webhookSecret = existing?.telegram_webhook_secret || crypto.randomBytes(24).toString('hex');

    await dbRun(
      db,
      `UPDATE settings SET notification_method = ?, telegram_chat_id = ?,
       telegram_bot_token = ?, google_calendar_sync = ?, telegram_webhook_secret = ? WHERE id = 1`,
      [notification_method, telegram_chat_id, telegram_bot_token, google_calendar_sync, webhookSecret]
    );

    if (telegram_bot_token && process.env.PUBLIC_URL) {
      telegramBotService
        .registerWebhook(process.env.PUBLIC_URL, webhookSecret, telegram_bot_token)
        .catch(err => console.error('❌ Telegram webhook registration failed:', err.message));
    }

    res.json({ message: 'Settings updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health / notifications ──────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.post('/api/notifications/trigger', triggerLimiter, async (req, res) => {
  try {
    await notificationService.checkAndNotify();
    res.json({ message: 'Notification check triggered' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Telegram webhook ───────────────────────────────────────────────────────
// Deliberately outside /api — Telegram's own calls carry no JWT/Basic-Auth
// credential, so this route sits alongside /health, gated instead by the
// secret-token header Telegram sends back verbatim (set via setWebhook).
app.post('/telegram/webhook', telegramWebhookLimiter, async (req, res) => {
  let settings;
  try {
    settings = await dbGet(db, 'SELECT * FROM settings WHERE id = 1');
  } catch (err) {
    console.error('❌ Telegram webhook settings lookup error:', err.message);
    return res.sendStatus(500);
  }
  const secret = req.headers['x-telegram-bot-api-secret-token'];
  if (!settings?.telegram_webhook_secret || secret !== settings.telegram_webhook_secret) {
    return res.sendStatus(401);
  }
  res.sendStatus(200); // ack immediately; Telegram retries on non-200/slow response
  telegramBotService.handleUpdate(req.body)
    .catch(err => console.error('❌ Telegram webhook update error:', err.message));
});

// ─── Startup ──────────────────────────────────────────────────────────────────

async function main() {
  await runMigrations(db, dbPath);

  // Auth
  authService = new AuthService(db);
  const middleware = createAuthMiddleware(authService);
  requireAuth  = middleware.requireAuth;
  requireAdmin = middleware.requireAdmin;

  // Services
  const googleCalendarService = new GoogleCalendarService(db);
  await googleCalendarService.initialize().catch(() => {
    console.log('ℹ️  Google Calendar will remain disabled');
  });
  accountService      = new AccountService(db, googleCalendarService);
  statementService    = new StatementService(db, accountService);
  billService         = new BillService(db, accountService);
  categoryService     = new CategoryService(db);
  paymentMethodService = new PaymentMethodService(db);
  reportService       = new ReportService(db);
  telegramBotService  = new TelegramBotService(db, billService, reportService);
  notificationService = new NotificationService(db, telegramBotService);
  notificationService.start();
  inboxService = new InboxService(db, accountService, statementService, { dataDir: path.dirname(dbPath) });
  imapIngest = new ImapIngest(db, inboxService, { notify: (n) => notificationService.notifyInbox(n) });
  await inboxService.recover().catch((err) => console.error('❌ Inbox recovery failed:', err.message));
  imapIngest.start();

  // Open new billing cycles for fixed-amount recurring accounts (spec R3).
  const runCycles = () => accountService.runCycleJob().catch((err) => console.error('❌ Cycle job failed:', err));
  await runCycles();
  cycleInterval = setInterval(runCycles, 60 * 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Billkeep API running on port ${PORT}`);
    if (process.env.JWT_SECRET) {
      console.log('🔐 JWT authentication enabled');
    } else if (brandEnv('PASSWORD')) {
      console.log('🔒 Legacy password protection enabled (set JWT_SECRET to upgrade to user accounts)');
    } else {
      console.log('⚠️  No authentication configured');
    }
    // The legacy password is ignored under JWT, so don't suggest it is in use.
    const branded = process.env.JWT_SECRET ? ['SECRET_KEY'] : ['PASSWORD', 'SECRET_KEY'];
    for (const name of legacyOnlyEnv(branded)) {
      console.log(`ℹ️  BILLARR_${name} still works; rename it to BILLKEEP_${name} when convenient`);
    }
    for (const name of invalidEnv({ SECRET_KEY: validSecretKey })) {
      console.log(`⚠️  BILLKEEP_${name} is set but invalid (16+ characters needed); it is being ignored`);
    }
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  if (notificationService) notificationService.stop();
  if (imapIngest) imapIngest.stop();
  if (cycleInterval) clearInterval(cycleInterval);
  db.close(() => {
    console.log('Database connection closed');
    process.exit(0);
  });
});
