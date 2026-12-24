# Spec: Accounts, Statements & Email Ingest

**Status:** Phase 1 released in v2.3.0, Phase 2 in v2.4.0; Phases 3–4 draft · **Date:** 2026-12-19 · **Owner:** calm108

> **As built (Phase 1).** Where the implementation differs from the text below, this list wins:
> - Migrations are `012_accounts_statements_payments` (schema) and `013_backfill_accounts` (data), after main's `009_add_on_hold`, `010_telegram_webhook_secret` and `011_add_snoozed_until`. `014_accounts_due_day` and `015_statements_absorbed_balance` add columns for pre-release databases. Phase 2's `inbound_messages` becomes `016`.
> - Accounts also store `due_day` (the series' day of month, so month-end series don't drift) and `skip_through` (cycles the user deleted, which the cycle job must not recreate). Unapplied credit is settled after every change: it pays open bills oldest first and never more than a bill owes.
> - Extra columns: `accounts.account_info` (free text, as on bills), `bills.cycle_charges` (the cycle's own charges, used by reports), `payments.split_of` (one payment applied across several bills is stored as split rows).
> - Payment logic lives in `AccountService` (no separate `paymentService.js`). Payment `source` adds `quick` for one-click "mark paid".
> - **R1 applies to recurring accounts only.** One-off accounts (e.g. separate medical invoices from one provider) may have several open bills.
> - **R3 timing:** an unpaid fixed cycle rolls into the next one 14 days before the next due date (`ROLLOVER_LEAD_DAYS`), not on the day it goes overdue, so a bill stays visibly overdue until the next one is near. An account several cycles behind jumps straight to the current cycle and carries the old balance once, rather than inventing a charge for every missed month.
> - **Bill form:** creating a bill for an account with an open bill asks whether it is the *same* cycle (replace: update the open bill) or the *next* cycle (roll over), and whether the typed amount already includes the past due. Defaults to "same" when due dates are within 10 days.
> - **Statements:** recording one switches the account to statement mode; deleting its last statement switches it back. A statement dated before the latest one is stored as history only. Cycles paid *after* the statement date are absorbed too, since the vendor's total still counted them.
> - Not built in Phase 1: daily digest notifications (§5.5) and the account merge action (open question 4).

## 1. Problem

Billkeep models every bill as an independent row (`bills`) with its own amount, due date and status. The next recurring row is only created when the current one is marked paid (`backend/services/billService.js:122`).

When a household falls behind, this breaks down:

- An unpaid bill stays `overdue` forever and keeps notifying.
- The next cycle's bill is never created, because the previous one was never marked paid. If the user adds it by hand, there are now two rows nagging for the same account.
- Billkeep never knows the number that actually matters: **what the vendor says I owe right now** (past due + current charges).
- Price/amount history is a side table (`bill_amount_history`) fed only by manual edits, so history drifts from reality.

Meanwhile, nearly every vendor already emails the authoritative numbers: statements, payment confirmations and past-due notices.

## 2. Goals

1. **One open obligation per account.** Falling behind grows one balance instead of piling up rows and alerts.
2. **The vendor is the source of truth.** A statement sets the balance; Billkeep doesn't guess.
3. **Payments are first-class.** Partial payments, overpayments and payments with no matching bill all work.
4. **Email-driven updates.** A dedicated mailbox gets bills/receipts forwarded to it and Billkeep keeps itself current.
5. **Reconciled history.** Every statement is checked against the payments Billkeep knows about; gaps are flagged.
6. **Privacy stays the default.** No email content leaves the server unless the admin opts in.

## 3. Non-goals

- Paying bills, or connecting to banks (Plaid etc.).
- Budgeting / income tracking (a possible future feature; this spec makes it easier, not part of it).
- Running an inbound SMTP server.
- Per-user data isolation (Billkeep's data is still household-wide; roles unchanged).

## 4. Phases

| Phase | Scope | Shippable value on its own |
|---|---|---|
| **1** | Accounts, statements, payments, rollover, migration, UI | Fixes the pile-up with manual entry |
| **2** | IMAP ingest, inbox/review queue, sender matching, payment-confirmation detection | Emails show up and link to accounts; payments are one click |
| **3** | LLM extraction (Ollama default, cloud opt-in), auto-apply for trusted senders | Statements fill themselves in |
| **4** | PDF attachment parsing, reconciliation report | Accurate history even from "log in to view" vendors that attach PDFs |

Each phase is a separate PR and a separate release.

---

## 5. Phase 1: Data model

### 5.1 Concepts

| Concept | Meaning |
|---|---|
| **Account** | A relationship with a vendor (e.g. "Duke Energy ••4821"). Holds the defaults that used to be copied onto every bill row. |
| **Statement** | A vendor-issued snapshot: what they say you owe and when. Manual or extracted from email. |
| **Payment** | Money sent to an account. |
| **Bill** (existing table, redefined) | One *cycle* of an account: the thing with a due date that shows on the calendar and triggers reminders. At most **one open bill per account**. |

Keeping `bills` as the cycle table means the calendar, list, expenses view, Google Calendar sync and notifications keep working with small changes, instead of being rewritten.

### 5.2 Schema (migration `009_accounts_statements_payments`)

```sql
CREATE TABLE accounts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,            -- display name, e.g. "Duke Energy"
  vendor           TEXT NOT NULL,            -- matches bills.vendor for autocomplete/reports
  account_ref      TEXT,                     -- last 4 / masked account number (never full)
  category         TEXT,
  payment_method   TEXT,
  recurring        TEXT NOT NULL DEFAULT 'monthly',  -- VALID_RECURRING
  expected_amount  REAL,                     -- typical cycle amount, for projections
  billing_mode     TEXT NOT NULL DEFAULT 'fixed',    -- 'fixed' | 'statement'
  reminder_days    INTEGER NOT NULL DEFAULT 3,
  auto_renew       INTEGER DEFAULT 0,
  cancellation_url TEXT,
  notes            TEXT,
  archived         INTEGER NOT NULL DEFAULT 0,
  created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE statements (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id         INTEGER NOT NULL REFERENCES accounts(id),
  statement_date     TEXT NOT NULL,          -- YYYY-MM-DD
  due_date           TEXT NOT NULL,
  previous_balance   REAL,
  payments_received  REAL,                   -- as reported by the vendor
  past_due_amount    REAL,
  new_charges        REAL,
  fees               REAL,                   -- late fees, reconnection, etc.
  total_due          REAL NOT NULL,
  minimum_due        REAL,
  source             TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'email' | 'pdf'
  inbound_message_id INTEGER REFERENCES inbound_messages(id),  -- Phase 2+
  created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (account_id, statement_date)
);

CREATE TABLE payments (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id         INTEGER NOT NULL REFERENCES accounts(id),
  bill_id            INTEGER REFERENCES bills(id),   -- cycle it was applied to, if any
  amount             REAL NOT NULL CHECK (amount > 0),
  paid_on            TEXT NOT NULL,                  -- YYYY-MM-DD
  payment_method     TEXT,
  confirmation       TEXT,                           -- vendor confirmation number
  source             TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'email' | 'migrated'
  inbound_message_id INTEGER REFERENCES inbound_messages(id),
  created_at         DATETIME DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE bills ADD COLUMN account_id      INTEGER REFERENCES accounts(id);
ALTER TABLE bills ADD COLUMN statement_id    INTEGER REFERENCES statements(id);
ALTER TABLE bills ADD COLUMN past_due_amount REAL DEFAULT 0;  -- portion of amount carried in
ALTER TABLE bills ADD COLUMN superseded_by   INTEGER REFERENCES bills(id);

CREATE INDEX idx_bills_account   ON bills(account_id, status);
CREATE INDEX idx_payments_acct   ON payments(account_id, paid_on);
CREATE INDEX idx_statements_acct ON statements(account_id, statement_date);
```

`inbound_messages` is created in Phase 2. In Phase 1 the FK columns exist but stay null. (SQLite doesn't enforce FKs unless `PRAGMA foreign_keys=ON`; we create the referenced table first in Phase 2's migration, so order doesn't matter at runtime.)

### 5.3 Bill statuses

`constants.js` `VALID_STATUSES` becomes:

| Status | Meaning |
|---|---|
| `pending` | Open, not yet due |
| `overdue` | Open, past due date (computed; stored for compatibility) |
| `partial` | Open, some payment applied, balance remains |
| `paid` | Balance ≤ 0 |
| `rolled_over` | Closed because a newer cycle absorbed its unpaid balance. **Never notifies, never counted in totals.** |

A bill's **balance** = `amount − SUM(payments.amount WHERE bill_id = bill.id)`. It is derived, not stored.

### 5.4 Core rules

**R1: One open bill per account.** A new cycle for an account closes the previous open bill as `rolled_over` (`superseded_by` = new bill) and carries its balance forward.

**R2: Statement-driven cycle (`billing_mode = 'statement'`).** When a statement is recorded:
- Create a new bill: `amount = total_due`, `due_date = statement.due_date`, `past_due_amount = statement.past_due_amount ?? carried balance`, `statement_id` set.
- The previous open bill, if any, becomes `rolled_over`. Its unpaid balance is **not** added again; the statement's `total_due` already includes it. This is the key difference from fixed mode.
- If the statement's `total_due ≤ 0` (credit balance), the new bill is created as `paid` with amount 0 so history stays continuous, and no reminder fires.

**R3: Fixed-amount cycle (`billing_mode = 'fixed'`).** For subscriptions and flat bills with no statements (Netflix, rent):
- A daily job (in the existing 30-min scheduler) creates the next cycle bill once the current cycle's due date has passed **or** it is paid, whichever comes first. This replaces "create next on paid" (`billService.js:122`).
- If the previous bill is unpaid at rollover: new bill `amount = expected_amount + carried balance`, `past_due_amount = carried balance`; previous becomes `rolled_over`.
- Fixed-mode carried amounts are an estimate (they don't include late fees). The UI labels them "estimated" until a statement arrives.

**R4: Recording a payment.**
- Applied to the account's open bill by default (`bill_id` set). Status becomes `paid` if balance ≤ 0, else `partial`.
- Overpayment: excess stays as account credit (negative account balance) and is subtracted from the next fixed-mode cycle. In statement mode the vendor's next statement reflects it.
- A payment with no open bill (e.g. prepaying) is stored with `bill_id = null` and counts toward account balance.

**R5: Account balance** = latest open bill balance, or, if none, `−SUM(unapplied payments)`. This is shown on account cards and the dashboard.

**R6: "Mark paid" stays one click.** The existing toggle on a bill records a payment for the full remaining balance with today's date and the account's payment method. Un-marking deletes that payment. Existing UI flows don't change.

### 5.5 Notifications (`notificationService.js`)

- Query open bills only (`status IN ('pending','overdue','partial')`). `rolled_over` bills are excluded, so **one reminder per account** follows automatically from R1.
- Message format includes past due when present:
  `⚠️ Duke Energy: $212.40 due Jan 5 (includes $98.10 past due)`
- Escalation: if `past_due_amount > 0`, use the "due in 1–2 days" cadence (twice daily) from 3 days before due, instead of once daily.
- Overdue reminders stop after one per day; they are **not** repeated for a rolled-over bill (fixes the pile-up directly).
- Optional daily digest mode (setting `notification_digest`): one message listing all open accounts, sorted by due date, with a total. Meant for users with many overdue accounts.

### 5.6 Google Calendar sync

- On rollover, the superseded bill's event is deleted and the new bill gets an event. Event title includes the total and past-due note.
- No change to the existing `syncBill` API; rollover calls `syncBill(old,'delete')` then `syncBill(new,'create')`.

### 5.7 Reports (`reportService.js`)

Current queries `SUM(amount) FROM bills`, which would double-count once balances carry forward. New definitions:

| Metric | Source |
|---|---|
| **Billed** (month) | `SUM(statements.new_charges + fees)` for statement-mode, `SUM(bills.amount − past_due_amount)` for fixed-mode, bucketed by due month, excluding nothing (rolled-over bills still had real charges) |
| **Paid** (month) | `SUM(payments.amount)` by `paid_on` month (cash basis) |
| **Outstanding now** | `SUM(balance)` over open bills |
| **Overdue count** | Open bills with `due_date < today` |
| **Past due total** | `SUM(past_due_amount)` over open bills (new dashboard card) |
| **Price history** | Derived from successive statements' `new_charges` / fixed `expected_amount` changes. `bill_amount_history` is kept read-only for legacy data. |

The 6-month spend bars switch to billed vs paid per month.

### 5.8 API

New routes (all require auth; mutations follow existing role rules):

```
GET    /api/accounts                       list with current balance, open bill, past due
POST   /api/accounts
GET    /api/accounts/:id                   account + statements + payments + bills (history)
PUT    /api/accounts/:id
DELETE /api/accounts/:id                   archive (soft), never hard-delete history

POST   /api/accounts/:id/statements        record a statement (runs R2)
PUT    /api/statements/:id                 correct a statement (re-derives its bill amount)
DELETE /api/statements/:id                 admin only; reopens the previous bill if this one superseded it

POST   /api/accounts/:id/payments          record a payment (runs R4)
DELETE /api/payments/:id
```

Existing `/api/bills` routes stay. `POST /api/bills` without `account_id` creates a fixed-mode account automatically (so the current bill form works unchanged). `PUT /api/bills/:id` with `status: 'paid'` goes through R6.

Business logic lives in new `services/accountService.js`, `services/statementService.js` and `services/paymentService.js`, decoupled from Express like `BillService`. Rollover logic lives in one place: `accountService.rollover(accountId, { statement? })`.

### 5.9 Migration of existing data

Runs once inside migration `009`, after the existing automatic JSON backup (`migrations.js` `backupBills`).

1. Group existing bills by `(lower(trim(vendor)), account_info)`. Each group becomes an account. Defaults (category, payment method, recurring, reminder days, auto-renew, cancellation URL) come from the **most recent** bill in the group; `expected_amount` = most recent amount; `billing_mode = 'fixed'`.
2. Set `bills.account_id` on every bill.
3. For each bill with `status = 'paid'`, insert a payment: `amount = bill.amount`, `paid_on = due_date` (we don't know the real date), `source = 'migrated'`.
4. **Collapse pile-ups:** for each account with more than one unpaid bill, keep the latest-due one open. Mark the earlier ones `rolled_over` with `superseded_by` set; add their amounts to the open bill's `amount` and `past_due_amount`. Each change is logged to the console with vendor and amounts.
5. Bills with `recurring = 'none'` become one-off accounts (`recurring = 'none'`); R3 never creates another cycle for them.

The migration is idempotent in the sense the migrations table already guarantees (runs once). A dry-run script `backend/scripts/migrate-accounts-dryrun.js` prints what step 4 would collapse, run against a copy of `bills.db`, so users can preview it before upgrading.

### 5.10 UI (Phase 1)

- **Accounts view** (new nav item): cards with name, balance, due date, past-due badge, "Record statement" and "Record payment" buttons.
- **Account detail:** timeline of statements, payments and cycles, newest first. Fixed-mode estimates are marked "estimated".
- **Bill details** (`BillDetails.js`): shows "includes $X past due", payments applied, remaining balance. "Mark paid" records a full payment (R6), and a "Partial payment" button opens an amount field.
- **Bill form** (`BillForm.js`): unchanged for creating; adds an optional "Account" picker (defaults to creating one).
- **Calendar / List / Expenses:** hide `rolled_over` bills by default. Past-due amount shown on the bill chip as a small badge.
- **Dashboard:** new "Past due" card; "Overdue count" now counts accounts, not rows.

---

## 6. Phase 2: Email ingest

### 6.1 Approach

Billkeep **polls an IMAP mailbox** that the user forwards bill emails to (a dedicated address, a Gmail alias with filters, or a self-hosted mailbox). There's no inbound SMTP server, so no MX records or open port 25 are needed on a homelab.

Libraries: `imapflow` (IMAP, IDLE support) and `mailparser` (MIME → text/html/attachments).

### 6.2 Settings (admin, Settings → "Email ingest" tab)

| Setting | Notes |
|---|---|
| `imap_host`, `imap_port`, `imap_tls` | |
| `imap_user`, `imap_password` | Password stored encrypted at rest with a key from env `BILLKEEP_SECRET_KEY` (new required env when ingest is enabled). Never returned by `GET /api/settings`; the UI shows "••••• set". |
| `imap_folder` | Default `INBOX` |
| `imap_processed_folder` | Optional: move handled mail here. Otherwise mark as `\Seen` |
| `ingest_poll_minutes` | Default 10; IDLE used when the server supports it |
| `ingest_enabled` | Off by default |

A "Test connection" button lists the folder's message count.

### 6.3 Schema (migration `010_inbound_messages`)

```sql
CREATE TABLE inbound_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id      TEXT UNIQUE NOT NULL,     -- RFC 5322 Message-ID; dedup key
  from_address    TEXT NOT NULL,
  from_domain     TEXT NOT NULL,
  original_from   TEXT,                     -- unwrapped sender if the email was forwarded
  subject         TEXT,
  received_at     DATETIME NOT NULL,
  raw_path        TEXT NOT NULL,            -- data/inbox/<yyyy>/<mm>/<id>.eml
  text_excerpt    TEXT,                     -- first ~4 KB of text body, for UI/search
  has_attachments INTEGER DEFAULT 0,
  account_id      INTEGER REFERENCES accounts(id),
  kind            TEXT,                     -- 'statement'|'payment'|'past_due'|'noise'|'unknown'
  state           TEXT NOT NULL DEFAULT 'new',
                  -- 'new'|'needs_review'|'applied'|'ignored'|'error'
  extraction_json TEXT,                     -- Phase 3: model output
  confidence      REAL,                     -- Phase 3
  error           TEXT,
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE account_senders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  pattern     TEXT NOT NULL,     -- exact address or '@domain'
  trusted     INTEGER NOT NULL DEFAULT 0,  -- Phase 3 auto-apply
  UNIQUE (pattern, account_id)
);
```

Raw `.eml` files live under `data/inbox/` (already a mounted volume). They're included in `/api/backup` only when the user asks (`?include_inbox=1`), because they can be large.

### 6.4 Pipeline

```
poll IMAP ─► fetch new ─► dedup by Message-ID ─► store .eml + row (state=new)
          ─► unwrap forwards ─► match account ─► classify ─► state=needs_review
```

**Unwrapping forwards.** When the user forwards mail by hand, the sender is the user. Detect `Fwd:` / `---------- Forwarded message ---------` / `X-Forwarded-For` / Gmail's auto-forward headers, then parse the original `From:` into `original_from`. Matching uses `original_from ?? from_address`.

**Matching an account,** in priority order:
1. Exact address in `account_senders`.
2. Domain in `account_senders`.
3. Account `account_ref` (last 4) found in subject/body **and** vendor name found in sender display name or domain.
4. No match → `account_id = null`, shown in the inbox as "Unmatched". The user picks an account (or creates one), and a sender rule is saved for next time.

Only matched mail can ever change balances. Unmatched mail never auto-creates accounts. This is the main defense against phishing that looks like a bill.

**Classification (Phase 2, rules only):**
- `payment`: subject/body matches a payment-receipt phrase list ("payment received", "thank you for your payment", "payment confirmation", "we received your payment", "autopay ... processed") **and** a currency amount is present.
- `past_due`: "past due", "overdue", "disconnect", "shut-off", "final notice", "late fee".
- `statement`: "statement is ready", "your bill is ready", "new bill", "amount due", "e-bill".
- otherwise `unknown`.

Phase 2 also uses rules for a best-effort amount/date pull: the first currency amount next to a keyword ("amount due", "total due", "payment of"), and the first date next to "due". This is shown as a **suggestion** only.

### 6.5 Inbox UI

New "Inbox" nav item with an unread count badge.

- List: sender, subject, received, matched account, detected kind, suggested amount/due date.
- Detail: rendered email (sanitized HTML in a sandboxed iframe, no remote images) on the left, and on the right a pre-filled **statement** or **payment** form, depending on kind.
- Actions: **Apply** (records statement/payment with `source='email'`, links `inbound_message_id`, sets `state='applied'`), **Ignore**, **Link to account**.
- `past_due` emails: Apply sets an "at risk" flag on the account (red badge, included in the next notification) and suggests recording a statement if amounts are present.

### 6.6 Notifications

New event: when new items land in `needs_review`, send one batched message ("3 bill emails to review"), at most once per poll window.

### 6.7 As built

Where the build differs from the plan above:

- **Migration** is `016_inbound_messages` (009–015 were taken by Phase 1). `inbound_messages` also stores `from_name`, `suggestion_json` (amount, due date, statement date, currency, candidate accounts, how it matched) and `applied_ref` (the statement or payment it created). `account_senders` has `created_at`. `accounts` gains `at_risk`.
- **Mail settings live in their own table, `ingest_settings`**, not in `settings`: `GET /api/settings` returns the whole settings row to any signed-in user, so the IMAP login stays out of it. Admin-only endpoints: `GET/PUT /api/ingest/settings`, `POST /api/ingest/test`, `POST /api/ingest/poll`. The password is AES-256-GCM encrypted with a key derived from `BILLKEEP_SECRET_KEY` and is never returned; the API reports only `password_set`.
- **Polling only, no IDLE.** Every `poll_minutes` Billkeep fetches up to 50 unseen messages, then marks each as `\Seen` or moves it to `imap_processed_folder`. A message that fails to store stays unseen and is retried next time.
- **States:** a message goes straight to `needs_review` (matched or not) or `error`; "Unmatched" is `needs_review` with no account. `reopen` re-runs an `error` message through the pipeline.
- **Kinds:** `statement`, `payment`, `past_due`, `unknown`. There is no `noise` kind yet; the user ignores those.
- **English and Portuguese** phrase lists, money formats (`€1.234,56`, `1,234.56 EUR`, `R$`, `$`, `£`) and dates (`dd/mm/yyyy` when the email is in euros, ISO, "5 January 2027", "5 de janeiro de 2027").
- **Manual upload:** `POST /api/inbox/upload` takes a raw `.eml` (Inbox → Upload .eml), so the pipeline can be used without a mailbox.
- **Apply** takes `type` (`statement`, `payment`, `past_due`), the form data and, optionally, `account_id` and a sender `rule` (`address`, `domain`, `none`) to link and apply in one step. Linking a sender also links other waiting mail from that sender.
- **At risk:** applying `past_due` sets `accounts.at_risk`; it's cleared when a statement or payment applied from the inbox leaves the account with no past due, or by hand on the account page. Telegram reminders show it.
- **Rendering:** HTML is cleaned with `sanitize-html` (no scripts, no remote images; inline `data:` images only; links open in a new tab with `noopener noreferrer`), then shown in an iframe with `sandbox` (no scripts) and a CSP of `default-src 'none'`.
- **Backup:** `/api/backup` (version 3) includes `inbound_messages` and `account_senders` rows. Raw `.eml` files are not in the JSON backup; they stay in `data/inbox/` with the database (directories `0700`, files `0600`).

---

## 7. Phase 3: Extraction with a model

### 7.1 Providers

| Provider | Default | Data leaves server? |
|---|---|---|
| **Ollama** (local) | Yes, when configured | No |
| **Anthropic API** | Opt-in, explicit warning in settings | **Yes**: email text is sent to the API |
| **None** | Fallback | No; Phase 2 rules only |

Settings: `extract_provider`, `ollama_url`, `ollama_model`, `anthropic_api_key` (encrypted like the IMAP password), `anthropic_model`.

### 7.2 Input

- The text body (HTML converted to text), truncated to ~12 KB.
- Account context when matched: name, account_ref, last statement's total and due date. This helps the model tell "previous balance" from "new charges".
- **Redaction before sending** (always, and required for cloud): replace runs of 8+ digits with `[NUM]` except the last 4, remove anything that looks like an SSN, and strip email addresses other than the sender's.

### 7.3 Output schema

The model returns JSON (Ollama `format` / Anthropic structured output) that is validated with a strict schema. Anything invalid becomes `state='needs_review'`, `error` set.

```json
{
  "kind": "statement | payment | past_due | noise",
  "vendor": "string",
  "account_last4": "string | null",
  "statement_date": "YYYY-MM-DD | null",
  "due_date": "YYYY-MM-DD | null",
  "previous_balance": "number | null",
  "payments_received": "number | null",
  "past_due_amount": "number | null",
  "new_charges": "number | null",
  "fees": "number | null",
  "total_due": "number | null",
  "minimum_due": "number | null",
  "payment_amount": "number | null",
  "payment_date": "YYYY-MM-DD | null",
  "confirmation": "string | null",
  "amount_in_email": "boolean",
  "confidence": "0..1",
  "evidence": { "<field>": "verbatim snippet the value came from" }
}
```

**Validation beyond the schema:**
- Every non-null money field must appear verbatim (allowing for formatting) in the source text. If one doesn't, drop that field and lower confidence. This catches made-up numbers.
- `previous_balance − payments_received + new_charges + fees ≈ total_due` (±$0.02) when all are present. A mismatch lowers confidence.
- `due_date` must be within 0–60 days of `received_at`.
- `account_last4` must match the matched account's `account_ref` when both exist.

### 7.4 Auto-apply

An extraction is auto-applied (no review) only when **all** of these hold:
- The sender rule is `trusted = 1`. The user turns this on per sender. Billkeep suggests it after 3 consecutive extractions from that sender were applied without edits.
- `confidence ≥ 0.9` and all validations passed.
- Kind is `statement` or `payment`.
- For statements: no statement already exists for that account with the same `statement_date`.
- For payments: no payment exists on that account with the same amount within ±3 days (prevents double-counting a manual "mark paid" plus the receipt email). If one exists, the email is linked to it as its receipt instead.

Auto-applied items still show in the Inbox under "Applied" with an **Undo** that reverts the statement or payment (re-running rollover in reverse via `DELETE /api/statements/:id`).

### 7.5 "Statement is ready, log in to view"

When `amount_in_email = false`, Billkeep still knows a cycle started. If a due date was found, it creates the cycle bill with `amount = expected_amount`, marked **estimated**, and sends a notification: "Duke Energy statement is ready; amount unknown, tap to enter." If an attachment exists, Phase 4 tries it first.

---

## 8. Phase 4: PDFs & reconciliation

### 8.1 PDF statements

- `pdf-parse` extracts text from PDF attachments up to 5 MB. If text was found, it is used as extraction input (it's usually far more complete than the email body), and `statements.source = 'pdf'`.
- Image-only (scanned) PDFs: out of scope for now; the user is told "PDF has no text layer".
- Password-protected PDFs (common for some utilities and banks): a per-account `pdf_password` (encrypted) is tried; if that fails, the item goes to review.

### 8.2 Reconciliation

Run whenever a statement is recorded, for the account:

| Check | Flag when |
|---|---|
| **Balance chain** | `statement.previous_balance ≠ prior statement.total_due` (±$0.02) |
| **Payments seen** | `statement.payments_received ≠ SUM(payments.paid_on in (prior.statement_date, this.statement_date])` (±$0.02, with a 5-day grace window for processing lag) |
| **Missing statement** | Gap between statements > 1.5× the recurrence interval |
| **Unexpected fee** | `fees > 0` |

Flags are stored in `reconciliation_flags (id, account_id, statement_id, kind, expected, actual, resolved_at, note)` and show as a yellow badge on the account. Each flag can be resolved with a note, or by adding the missing payment in one click ("The vendor says $98 was received; add it?").

A **Reconciliation** report page lists open flags across accounts.

---

## 9. Security & privacy

- Secrets (IMAP password, API key, PDF passwords) are encrypted with AES-256-GCM using `BILLKEEP_SECRET_KEY`. Ingest refuses to start without it and shows a clear error in Settings.
- Full account numbers are never stored in structured fields; `account_ref` holds the last 4 only. Raw `.eml` files do contain them, so they live under `data/` with mode `0600`.
- Email HTML is sanitized (`sanitize-html`), rendered in a sandboxed iframe with remote content blocked, so tracking pixels don't fire.
- Cloud extraction is off by default, needs admin opt-in with an explicit warning, and always applies redaction (§7.2).
- Only admins can configure ingest. Members can review and apply inbox items (they can already create and edit bills).
- Retention setting: delete raw `.eml` files after N days (default: keep). Structured statements and payments are kept.

## 10. Testing

There's no test suite yet. This work adds `node:test` (no new dependency) under `backend/test/`:

- **Rollover rules (R1–R6):** statement mode, fixed mode, partial payment, overpayment/credit, credit-balance statement, deleting a statement reopens the previous bill.
- **Migration:** fixture DB with paid history, a 3-deep pile-up, one-offs, and vendor-name variants. Assert accounts, payments and collapsed balances.
- **Reports:** billed/paid don't double count across rollovers.
- **Ingest:** fixture `.eml` files (with personal data removed) for direct and forwarded mail from at least 5 vendor styles: plain amount-in-body, "log in to view", payment receipt, past-due notice, PDF attachment. Covers dedup, forward unwrapping and matching.
- **Extraction validation:** made-up numbers are dropped, the arithmetic check works, and the auto-apply gate refuses each failing condition.

## 11. Open questions

1. **Minimum due vs total due.** For credit cards, should reminders and "paid" status target the minimum or the full statement balance? *Proposal:* add a per-account setting `pay_target = 'total' | 'minimum'`, default `total`. With `minimum`, the bill counts as satisfied once the minimum is met, and the remaining balance is shown but not nagged about.
2. **Shared vs per-user inbox.** One household mailbox is assumed. Multiple IMAP accounts could come later.
3. **Calendar projection.** Calendar and Expenses project future recurring bills in the frontend. Should projections use `expected_amount` (fixed) or an average of the last 3 statements (statement mode)? *Proposal:* use the 3-statement average for statement mode.
4. **Migration grouping.** Is `(vendor, account_info)` good enough, or should the UI offer a post-upgrade "merge accounts" tool for near-duplicates ("Duke Energy" vs "Duke Energy Progress")? *Proposal:* ship a merge action on the account detail page in Phase 1.
