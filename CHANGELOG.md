# Changelog

All notable changes to Billkeep (formerly Billarr) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.6.0] - 2026-12-26

### Added
- **Stretch**: type what you can pay today ("I have $___") on the Bills screen and see four plans side by side for the bills overdue or due this month: oldest first, clear the most bills, avoid cutoffs, and fewest late fees. Each plan shows what it pays, how many bills it clears, what's left over and the late fees it avoids. "Allow partial payments" lets the first bill that doesn't fit take the rest. On-hold bills are left out; past-due debt carried into a later bill counts
- **Pay a plan in one step**: "Pay these" records every payment in the plan (`POST /api/stretch/pay`) and the toast's Undo reverses the whole plan (`POST /api/stretch/undo`). If the bills changed since the plan was shown, nothing is paid
- **Late fee per account**: a flat fee charged once when a bill goes past due, set in account settings. Stretch uses it to rank bills

### Database
- Migration `017_accounts_late_fee` adds `accounts.late_fee`. Plan payments are stored with source `plan`

## [2.5.0] - 2026-12-25

### Added
- **New look ("Quiet ledger")**: a calmer design across every screen, defined in `DESIGN.md`. New wordmark and icons, bundled fonts (Geist, Instrument Serif, Geist Mono), a sidebar layout, and light and dark themes where native controls follow the theme
- **Bills screen**: a plain-language summary ("$159.73 still due in December. One overdue; two due this week"), whose links open the list showing exactly those bills; a figures row; calendar or list; and "Changed since your last visit". Phones open on the list
- **Undo for Mark paid**: the confirmation toast has an Undo that removes the payment and the next cycle it opened (`POST /api/bills/:id/undo-pay`). Undo refuses once that cycle has a payment, a statement or an edit, so it never deletes someone's changes
- **Unpaid** list filter: the bills behind a month's "still unpaid" figure, including cycles that rolled into a later bill, each showing its share

### Changed
- Dashboard, Expenses, Accounts, account pages, Inbox, Settings and the bill form use the new design. Sentence case throughout, 44px tap targets on phones, dashboard tables fit a phone screen
- `GET /api/changes` takes an optional `until`, so a session's own activity can't crowd out older changes

### Changed (rename)
- Renamed from Billarr to **Billkeep**. Existing installs keep working: see
  "Upgrading from Billarr" in the README.
  - `BILLKEEP_PASSWORD` and `BILLKEEP_SECRET_KEY` replace the `BILLARR_` names, which are
    still read as fallbacks. The backend logs a reminder while only an old name is set.
  - Docker images are published as `billkeep-backend` / `billkeep-frontend` and, for a
    transition period, under the old `billarr-*` names as well.
  - The browser's saved login and theme move to `billkeep-*` storage keys on first load and
    are mirrored to the old keys for now, so nobody is signed out (open tabs and rollbacks
    included). Logging out clears both.
  - Export and backup files are now named `billkeep-*`.
  - Dropped the pirate theme from docs and copy.

## [2.4.1] - 2026-12-23

### Fixed
- **Email ingest**: a bill forwarded more than once (vendor → partner → you → Billarr) now matches the vendor instead of the person who passed it on. Billarr follows nested forwards, reads "On ... <address> wrote:" lines (Proton Mail, Gmail), and doesn't mistake a quoted conversation inside a forwarded bill for another forward

## [2.4.0] - 2026-12-21

### Added
- **Email ingest (Phase 2 of accounts & email ingest)**: Billarr checks an IMAP mailbox you forward bill emails to and puts them in a new **Inbox** for review. Nothing changes a balance until you apply it. See `EMAIL_INGEST.md`
- **Inbox view**: emails grouped as To review, Unmatched, Applied, Ignored and Errors, with a count badge in the nav. Each email shows the matched account, what kind of email it looks like (bill/statement, payment, past-due notice) and the amount and due date it found, pre-filled in the statement or payment form
- **Sender rules**: link an email to an account once and later mail from that address (or domain) matches on its own. Hand-forwarded emails match on the original sender. Rules are listed and removable on the account page
- **English and Portuguese** bill emails: amounts like €1.234,56 and dates like 05/01/2027 or "5 de janeiro de 2027"
- **Upload .eml**: drop saved emails into the Inbox without setting up a mailbox
- **At-risk accounts**: applying a past-due or disconnection notice marks the account "At risk" on the Accounts list, the account page and in Telegram reminders, until a statement or payment applied from the Inbox leaves nothing past due, or you clear it
- **Telegram**: one batched "N bill emails to review" message per mailbox check
- Admin **Settings → Email** tab: server, login, folder, where to move handled mail, how often to check, Test connection and Check now

### Changed
- **Backend image now runs Node 22** (`node:22-alpine`, was Node 18). The email libraries need Node 20 or newer
- The IMAP password is stored encrypted and needs a new env var, `BILLARR_SECRET_KEY` (16+ characters). It's only needed if you turn on email ingest
- Mailbox emails over 25 MB are left in the mailbox, marked read, and reported on the Settings → Email tab
- `/api/backup` is now `version: 3` and includes inbox messages and sender rules (not the raw `.eml` files, which stay in `data/inbox/`)

## [2.3.0] - 2026-12-20

### Added
- **Accounts ledger (Phase 1 of accounts & email ingest)** — bills now belong to accounts; an account that falls behind has one open bill carrying the past-due balance instead of a pile of overdue bills and reminders. See `docs/specs/accounts-and-email-ingest.md`
- **Accounts view** — balance, past due and next due per account; history timeline of bills, statements and payments; record payments and statements; archive accounts
- **Payments** — partial payments, overpayments kept as credit for the next bill, "Mark paid" and "Partial payment" in bill details
- **Statements** — enter a vendor statement's total due; it replaces the open bill so past-due balances are never counted twice, and payments made after the statement date carry over
- **Past due on the dashboard, list, calendar and reminders** — Telegram reminders say "includes $X past due" and escalate as the due date nears
- **Upgrade dry run** — `npm run migrate:dry-run -- /path/to/bills.db` previews which unpaid bills will be merged, without modifying the database
- **Backend tests** — `npm test` in `backend/` (node:test, no new dependencies)

### Changed
- **Upgrade migration**: existing bills are grouped into accounts by vendor + account info, paid bills become payment records, and several unpaid bills for one recurring account are merged into the newest one
- Fixed-amount recurring accounts open their next bill when the current one is paid, or 14 days before the next due date if it's still unpaid (previously only when marked paid)
- Bill statuses gain `partial` and `rolled_over`; rolled-over bills are hidden from the calendar and list by default
- Reports: "billed" counts each bill's own charges (not carried balances), "paid" counts payments by the date they were made
- `/api/backup` now returns `{ version: 2, bills, accounts, statements, payments }` instead of a bare bills array
- Monthly recurrence clamps to month end and keeps the series' day (Jan 31 → Feb 28 → Mar 31, not Mar 3 or Mar 28)
- Overpayments stay as credit until used, however many cycles they cover; credit from before a statement date isn't taken off that statement's total again
- Deleting a payment or a bill that already rolled into a later one adjusts the balance that was carried forward; a deleted upcoming cycle isn't recreated by the cycle job
- One-off bills for a vendor with a recurring account (an equipment fee, say) stay separate and don't change the series
- The bill form accepts only `pending`, `paid` and `overdue`; `partial` and `rolled_over` are set by the ledger. CSV import of a Billarr export keeps rolled-over bills and brings partly paid ones back as unpaid (the CSV has no payment amounts); exports now include `past_due_amount`
- Pause (`on_hold`) and snooze work per bill as before; a paused account opens no new cycles, and the Telegram bot treats rolled-over bills as settled and shows what is left to pay
- Migrations are `012_accounts_statements_payments` and `013_backfill_accounts`, after `009`-`011` from 2.2.x; `014_accounts_due_day` and `015_statements_absorbed_balance` add columns to databases from pre-release builds

---

## [2.2.3] - 2026-07-15

### Fixed
- **A transient DB error during the 2.2.2 role check logged users out.** `requireAuth`'s new
  role re-check returned 401 for *any* lookup failure — including a momentary `SQLITE_BUSY` or a
  timed-out (wedged) callback — and the frontend treats any 401 as "your session is invalid,"
  clearing the stored token. A transient failure is not proof the token is bad, so lookup errors
  now return 503 (frontend just shows an error, no forced logout); 401 is reserved for a
  confirmed-missing user or a genuinely invalid token.
- **Admin routes did the DB role check twice per request.** The global `/api` middleware
  (`server.js`) already runs `requireAuth` on every request, populating `req.user` with a
  freshly-checked role; `requireAdmin` was calling `requireAuth` again on top of that, doubling the
  DB round trip (and doubling the failure surface) for every admin action. It now reuses
  `req.user` when the global guard has already set it, and only falls back to running `requireAuth`
  itself if that's ever not the case.
- **The 5s role-lookup timeout left its timer running on the normal (fast) path.** `Promise.race`
  doesn't cancel the loser, so every successful, fast role check still left a 5-second timer
  scheduled and its closure retained — unnecessary timer/memory pressure at request volume, given
  this now runs on every authenticated request. The timeout is now cleared as soon as the lookup
  settles either way.

All three caught by an independent Codex review of the 2.2.2 commit — see `CLAUDE.md`, which now
makes that review a standing step for security-relevant work on this repo, not a one-off ask.

---

## [2.2.2] - 2026-07-15

### Security
- **Deleted or demoted users no longer keep access via their old token.** The DB-verified role
  check added in 2.2.1 only covered `requireAdmin`. `requireAuth` — which gates nearly every other
  `/api` route — still trusted the JWT's embedded claims with no DB lookup, so a deleted or demoted
  user's token (30-day expiry) kept granting full non-admin access. `requireAuth` now re-checks the
  user's current role on every request; a missing user row (deleted account) now 401s immediately
  instead of staying valid for up to a month. `requireAdmin` reuses this freshly-checked role
  instead of doing its own separate DB lookup.

### Fixed
- **Role-lookup failures no longer look identical to "not an admin."** A transient DB error (e.g.
  `SQLITE_BUSY`) during the role check used to be silently swallowed and reported as a bare 403,
  indistinguishable from a real permission denial. It's now logged, and a role lookup that never
  resolves (a wedged DB callback) times out after 5s instead of hanging the request forever.
- **Frontend admin badge/controls no longer go stale after a demotion.** The role check only
  happened once, at login — a demoted admin kept seeing (and clicking on) admin-only controls that
  silently 403'd. The frontend now re-fetches `/api/auth/me` every 60s while logged in via JWT to
  keep the displayed role in sync with the backend's live check.

---

## [2.2.1] - 2026-07-15

### Security
- **Admin authorization no longer trusts a JWT's embedded role claim.** `requireAdmin` previously
  decided admin access purely from the `role` field baked into the token at sign-time, with no
  database check. A token issued while a user was admin kept granting admin forever, even after
  that user was demoted or deleted, and would have granted admin to anyone holding a token forged
  with a leaked signing secret. It now re-checks the user's current role in the database
  (`authService.getUserRole()`) on every admin-gated request.
- **Backend port no longer published to the LAN by default.** `docker-compose.example.yml`'s
  backend service now binds `127.0.0.1:3001:3001` instead of `3001:3001` — the frontend already
  reaches the backend over Docker's internal network (`frontend/nginx.conf`), so nothing legitimate
  needs the host-level port exposed beyond localhost. Reduces exposure for the unauthenticated
  first-run `/api/auth/setup` endpoint in particular.

---

## [2.2.0] - 2026-07-14

### Added
- **Snooze a bill from Telegram** — `😴 1d`/`3d`/`5d` buttons on reminder messages, plus `/snooze <vendor> [days]` (default 1 day). Silences reminders for that one bill for the given number of days without touching its status, due date, or (for recurring bills) the series — it just expires on its own, nothing to remember to undo.

### Fixed
- **`Hold` didn't actually stop reminders for the bill you held** — `on_hold` only affected future recurring projections; the reminder scheduler (`getBillsNeedingReminders`) never checked it, so a held bill kept nagging you. Now held (and snoozed) bills are excluded from the reminder check entirely.

---

## [2.1.1] - 2026-07-14

### Fixed
- **Telegram webhook 405** — `billarr.casaalmida.com`-style deployments serve the public domain through the frontend's nginx container, which only proxied `/api` and `/health` to the backend. `/telegram/webhook` fell through to the SPA catch-all, which rejects any non-GET method with 405, so bot commands and button taps never reached the backend. Added the missing `location /telegram/webhook` proxy rule to `frontend/nginx.conf`.

---

## [2.1.0] - 2026-07-14

### Added
- **Two-way Telegram bot** — new `TelegramBotService` owns all Telegram I/O (previously push-only via `notificationService.js`)
- **Inline buttons on reminder messages** — "✅ Mark Paid" / "⏸ Hold", wired to the same `BillService.update()` the web UI uses
- **Slash commands** — `/start`, `/help`, `/due`, `/overdue`, `/summary`, `/paid <vendor>`, `/hold <vendor>`, `/resume <vendor>`
- **Auto chat-ID capture** — sending `/start` saves your chat ID automatically; no more manually looking it up via @userinfobot
- **Webhook-based delivery** — `POST /telegram/webhook` (outside the `/api` JWT gate, like `/health`), gated by a per-install secret token Telegram echoes back on every call. Auto-registered against Telegram whenever a bot token is saved in Settings, if `PUBLIC_URL` is set.
- New `PUBLIC_URL` environment variable — the externally-reachable URL Billarr registers with Telegram for the webhook

### Changed
- Outbound Telegram messages switched from Markdown to HTML `parse_mode`, fixing a real bug where vendor names containing `_`, `*`, `(`, etc. could fail to send (Markdown v1 requires escaping those characters; HTML only needs `&`/`<`/`>`)

---

## [2.0.2] - 2026-07-14

### Added
- **`on_hold` flag for recurring bills** — pause a recurring series (e.g. a subscription you've paused) without deleting it or losing its history. While held, the calendar and expenses-rollup projections stop generating future occurrences, and paying the bill no longer auto-creates its successor. Toggle from the bill edit form.

### Fixed
- **Dashboard "Recurring Bills" table listed every historical instance of a vendor**, not just the current one — same root cause as the [2.0.1] expenses-rollup bug (`reportService.js`'s subscriptions query wasn't narrowed to the latest row per vendor+recurring series).

---

## [2.0.1] - 2026-07-14

### Fixed
- **Duplicate projected recurring bills in the expenses rollup and calendar view** — every historical instance of a recurring bill (each paid month leaves behind a new row) was independently seeding its own forward projection, so a vendor paid monthly for 6 months would show up to 6 duplicate projected entries in a future month. Now only the most recent row per vendor+recurring series seeds projections.

---

## [2.0.0] - 2026-07-13

### Added
- **Dashboard view** — summary cards, 6-month spend trend bars, category breakdown chart, subscription table, price change history
- **Subscription management** — `auto_renew` flag and `cancellation_url` per recurring bill; shown in BillForm when recurring is set
- **Monthly-equivalent normalisation** — weekly/quarterly/annual bills converted to $/month equivalent in the dashboard
- **Price change history** — `bill_amount_history` table records every amount change; surfaced in Dashboard as a "Recent Price Changes" list
- **Reports API** — `GET /api/reports/summary` and `GET /api/reports/trends` endpoints backed by a dedicated `ReportService`
- **JWT user accounts** — full multi-user support with admin/member roles via `JWT_SECRET` env var
- **First-run setup wizard** — no-user state shows an account creation screen instead of a login prompt
- **User management** (admin) — create, edit role, and delete users from Settings
- **Custom categories and payment methods** — create new entries inline from the bill form
- **Annual Expenses view** — 12-month grid with recurring bill projections, paid/pending bars, drill-down, and CSV export
- **Semver-tagged GHCR releases** — tagging `v*.*.*` now also publishes `{major}`, `{major}.{minor}`, and the full version as image tags, alongside the existing `latest`/`sha-` tags, so deployments can pin a stable version
- **`docker-compose.dev.yml`** — isolated local dev/build loop (separate containers, ports, and data directory) that runs safely alongside a production instance

### Changed
- Migrations extracted from `server.js` into `backend/db/migrations.js`
- CSV helpers extracted into `backend/utils/csv.js`
- Category and payment method routes now delegate to `CategoryService` / `PaymentMethodService`
- `BillService.update()` now persists `auto_renew` and `cancellation_url`; records amount changes automatically
- README rewritten: tagline updated, authentication section added with first-run walkthrough, roadmap updated

---

## [1.0.0] - 2026-02-16

### Added
- Calendar view for bill visualisation with colour-coded status
- Complete bill management (create, edit, delete)
- Vendor, amount, due date, payment method, account info, notes tracking
- Recurring bills (weekly, monthly, quarterly, annually) with auto-creation on paid
- Telegram push notifications
- Google Calendar sync
- Background scheduler (every 30 minutes) for reminder checks
- Light/dark theme toggle
- Fully responsive mobile design
- Docker Compose deployment with pre-built GHCR images
- SQLite database with bind-mount data persistence
- Auto backup before schema migrations
- Manual JSON backup and CSV export from Settings
- CSV import (admin only)
- List view with status/category/payment-method filters
- Settings panel for notifications and Google Calendar
- Per-bill reminder day configuration (0–30 days)
- Rate limiting on all API routes
- Legacy single-password auth via `BILLARR_PASSWORD`

---

[Unreleased]: https://github.com/sovereignalmida/billkeep/compare/v2.6.0...HEAD
[2.6.0]: https://github.com/sovereignalmida/billkeep/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/sovereignalmida/billkeep/compare/v2.4.1...v2.5.0
[2.3.0]: https://github.com/sovereignalmida/billarr/compare/v2.2.3...v2.3.0
[2.2.3]: https://github.com/sovereignalmida/billarr/compare/v2.2.2...v2.2.3
[2.2.2]: https://github.com/sovereignalmida/billarr/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/sovereignalmida/billarr/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/sovereignalmida/billarr/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/sovereignalmida/billarr/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/sovereignalmida/billarr/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/sovereignalmida/billarr/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/sovereignalmida/billarr/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/sovereignalmida/billarr/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/sovereignalmida/billarr/releases/tag/v1.0.0
