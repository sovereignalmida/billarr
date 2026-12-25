<div align="center">

# Billkeep

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="logo-dark.svg">
  <img src="logo.svg" alt="Billkeep" width="320">
</picture>

**Self-hosted bill and subscription tracker for the self-hosted community**

*Every bill, on time, on your own server.*

[![Docker](https://img.shields.io/badge/docker-%230db7ed.svg?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com/)
[![React](https://img.shields.io/badge/react-%2320232a.svg?style=for-the-badge&logo=react&logoColor=%2361DAFB)](https://reactjs.org/)
[![Node.js](https://img.shields.io/badge/node.js-6DA55F?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

[Features](#-features) • [Quick Start](#-quick-start) • [Authentication](#-authentication) • [Documentation](#-documentation) • [Contributing](#-contributing)

</div>

---

## 🎯 What is Billkeep?

Billkeep is a self-hosted bill tracking and subscription management application designed for the self-hosted community. Track recurring bills, visualise spending trends, get reminders before payments are due, and keep your financial data on your own server — no subscriptions, no cloud, no tracking.

Billkeep was called **Billarr** until v2.5. Existing installs keep working after the rename: see [Upgrading from Billarr](#upgrading-from-billarr).

### Why Billkeep?

- 🔒 **Privacy First** — your financial data stays on your server, full stop
- 📊 **Actual Insights** — spending dashboard, category breakdowns, price change history
- 🔄 **Subscription Aware** — normalised monthly cost for weekly/quarterly/annual bills
- 🔔 **Smart Reminders** — Telegram push notifications + Google Calendar sync
- 🐳 **Easy Deploy** — one Docker Compose command, pre-built images
- 🌗 **Light & Dark** — clean modern UI with theme toggle
- 👥 **Multi-User** — JWT user accounts with admin/member roles

---

## 📸 Screenshots

<div align="center">

| Login | Calendar |
|---|---|
| [![Login](Screenshots/BillkeepLogin.png)](Screenshots/BillkeepLogin.png) | [![Calendar View](Screenshots/BillkeepCalendarView.png)](Screenshots/BillkeepCalendarView.png) |

| List View | Bill Entry |
|---|---|
| [![List View](Screenshots/BillkeepListView.png)](Screenshots/BillkeepListView.png) | [![Bill Entry](Screenshots/BillkeepBillEntryView.png)](Screenshots/BillkeepBillEntryView.png) |

| Expenses View | Reports / Dashboard |
|---|---|
| [![Expenses View](Screenshots/BillkeepExpensesView.png)](Screenshots/BillkeepExpensesView.png) | [![Reports View](Screenshots/BillkeepReportsView.png)](Screenshots/BillkeepReportsView.png) |

| Reports Expanded | Settings |
|---|---|
| [![Reports Expanded](Screenshots/BillkeepReportsExpanded.png)](Screenshots/BillkeepReportsExpanded.png) | [![Settings](Screenshots/BillkeepSettingsView.png)](Screenshots/BillkeepSettingsView.png) |

</div>

---

## ✨ Features

### 📅 Bill Management

- **Calendar View** — all bills at a glance, colour-coded by status; recurring bills projected into future months
- **List View** — filterable card view by status, category, or payment method
- **Expenses View** — annual 12-month grid with recurring projections, paid/pending status bars, and per-month drill-down with CSV export
- **Detailed Tracking** — vendor, amount, due date, payment method, account info, category, notes
- **Categories & Payment Methods** — fully dynamic; create new ones inline from the bill form
- **Vendor Autocomplete** — picks from your past vendors as you type
- **Recurring Bills** — weekly, monthly, quarterly, or annual; the next bill opens when you pay, or ahead of its due date if you haven't
- **Accounts** — each vendor relationship has one running balance; falling behind rolls the unpaid amount into the next bill as "past due" instead of stacking overdue bills
- **Payments & Statements** — partial payments, credit from overpaying, and statement entry that uses the vendor's own total
- **Status Tracking** — pending, paid, overdue

### 📊 Dashboard & Reporting

- **Summary Cards** — this month's total, paid, still due, overdue count, upcoming in 7 and 30 days
- **6-Month Spend Bars** — visual trend showing paid vs pending split per month, no chart libraries required
- **Category Breakdown** — proportional bar chart for the current month's spend
- **Subscription Table** — all recurring bills with normalised monthly-equivalent cost, auto-renew status, and cancellation URL
- **Price Change History** — automatically records when a bill's amount changes; shows diff and percentage

### 🔄 Subscription Management

- Mark any recurring bill with **auto-renew** on/off
- Store a **cancellation URL** per subscription — linked directly from the dashboard
- **Monthly equivalent** normalisation: a \$120/year bill shows as \$10/month; a \$25/week bill shows as ~\$108/month
- Subscriptions sorted by monthly equivalent so you can see your biggest recurring costs at a glance

### 🔔 Notifications

- **Telegram** — instant push notifications to your phone or group
- **Google Calendar** — bills synced as calendar events with configurable reminders
- **Smart Scheduler** — checks every 30 minutes; notifies within each bill's reminder window
- **Per-bill Reminder Days** — set 0–30 days lead time individually per bill

### 💾 Data Management

- **Auto Backup** — timestamped JSON snapshot written to `./data/` before every database migration
- **Manual Backup** — download a full JSON backup any time from Settings (admin only)
- **CSV Export** — export all bills or an annual expenses view to CSV
- **CSV Import** — bulk-import from a Billkeep-format CSV (admin only)

### 🔧 Technical

- **Self-Hosted** — SQLite database, bind-mounted `./data/` directory, zero cloud dependencies
- **Pre-built Docker Images** — pull from `ghcr.io`, no local build required
- **Automatic Migrations** — schema updates run on startup; a backup is written before each migration run
- **RESTful API** — clean Express backend; all business logic in a service layer, routes are 3–6 lines each
- **Rate Limiting** — 300 req/15 min on all API routes; separate stricter limits on auth and notification trigger endpoints
- **No Tracking** — zero analytics, no third-party beacons, no telemetry

---

## 🚀 Quick Start

### Prerequisites

- Docker and Docker Compose

### Installation (pre-built images — recommended)

Create a `docker-compose.yml`:

```yaml
services:
  backend:
    image: ghcr.io/sovereignalmida/billkeep-backend:latest
    container_name: billkeep-backend
    volumes:
      - ./data:/app/data
    environment:
      - NODE_ENV=production
      - PORT=3001
      - DB_PATH=/app/data/bills.db
      # Auth — choose one mode (see Authentication section below):
      # - JWT_SECRET=change-this-to-a-long-random-string   # recommended
      # - BILLKEEP_PASSWORD=changeme                        # legacy single-password
    restart: unless-stopped

  frontend:
    image: ghcr.io/sovereignalmida/billkeep-frontend:latest
    container_name: billkeep-frontend
    ports:
      - "8080:80"
    depends_on:
      - backend
    restart: unless-stopped
```

```bash
docker compose pull
docker compose up -d
# Open http://localhost:8080
```

No cloning, no building. 🎉

### Updating

```bash
docker compose pull && docker compose up -d
```

Migrations run automatically on startup. Your `./data/` is backed up to a timestamped JSON file before any schema change.

### Build from source

```bash
git clone https://github.com/sovereignalmida/billkeep.git
cd billkeep
cp docker-compose.example.yml docker-compose.yml
# Swap image: lines for build: lines in the compose file
docker compose up -d --build
```

### Local development

`docker-compose.dev.yml` builds both services from source and runs them on separate
container names, ports, and a dedicated `data-dev/` directory — safe to run side-by-side with a
production instance with zero collision:

```bash
docker compose -f docker-compose.dev.yml up -d --build
# Backend:  http://localhost:3002
# Frontend: http://localhost:8086
```

Iterate freely; tear down with `docker compose -f docker-compose.dev.yml down` when you're done.

---

## 🔐 Authentication

Billkeep supports three modes. Pick one and set it in your `docker-compose.yml` environment.

### Mode 1: JWT user accounts (recommended)

Full user management with admin/member roles. Recommended for any instance accessible beyond your local machine.

```yaml
environment:
  - JWT_SECRET=change-this-to-a-long-random-string
```

> Generate a strong secret: `openssl rand -hex 32`

**First-run setup:**

1. Open Billkeep — a first-run setup screen appears automatically when no users exist yet
2. Enter your name, email address, and a password (minimum 8 characters)
3. Your account is created as **admin**
4. Log in and start tracking

**Adding more users** (admin only):

Go to **Settings → User Management → Add User**. Assign `admin` or `member`:

| Role | Permissions |
|---|---|
| **admin** | Full access — bills, settings, users, backup, import/export |
| **member** | View and manage bills only; no settings or user management |

**Changing your password:** Settings → Account → Change Password.

### Mode 2: Single password (legacy)

One shared password for the whole instance. Simpler, but no roles or per-user accounts.

```yaml
environment:
  - BILLKEEP_PASSWORD=changeme
```

The browser stores it in `sessionStorage` and prompts again on 401.

### Mode 3: No auth (default)

Leave both variables unset. Anyone with network access can use the app. Only appropriate on a trusted private network.

---

## ⚙️ Configuration

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `JWT_SECRET` | *(unset)* | Enable JWT user accounts. Set to a long random string. |
| `BILLKEEP_PASSWORD` | *(unset)* | Enable legacy single-password mode. Ignored if `JWT_SECRET` is set. |
| `BILLKEEP_SECRET_KEY` | *(unset)* | Encrypts stored secrets such as the email-ingest mailbox password. 16+ random characters. |
| `PORT` | `3001` | Backend API port |
| `DB_PATH` | `/app/data/bills.db` | SQLite database path inside the container |
| `CORS_ORIGIN` | `http://localhost:8080` | Allowed CORS origin. Set to your frontend's public URL in production. |

### Upgrading from Billarr

Billkeep is the new name for Billarr. Nothing has to change for an existing install to keep working:

- **Environment variables.** `BILLARR_PASSWORD` and `BILLARR_SECRET_KEY` are still read when the `BILLKEEP_` names are unset. Rename them when convenient, and keep the *value* of the secret key the same, or stored mailbox passwords can no longer be decrypted. The backend logs a reminder at startup while an old name is in use.
- **Docker images.** New images are published as `ghcr.io/sovereignalmida/billkeep-backend` and `billkeep-frontend`. The old `billarr-*` image names still receive the same builds for now, so switch your compose file at your own pace.
- **Logins and settings.** Browsers carry the saved login and theme over to the new names on first load, and keep the old names in step for now, so nobody is signed out, even in tabs left open across the upgrade or after a rollback.
- **Data.** The database, its path and the `./data` folder are unchanged.

### Data Persistence

All data lives in `./data/` on the host — a bind mount, not a Docker volume. This means:

- Data survives `docker compose down`, image updates, and `docker system prune`
- Pre-migration backups are written to `./data/bills-backup-{timestamp}.json` automatically
- Manual backup available any time via **Settings → Data Management → Download Backup** (admin only)

### Ports

- Frontend: `http://localhost:8080`
- Backend API: `http://localhost:3001` (internal; not exposed publicly by default)

---

## 🔔 Setting Up Notifications

### Telegram (5 minutes)

1. Message `@BotFather` on Telegram → `/newbot`
2. Copy the bot token
3. Start a chat with your bot, then get your chat ID from `@userinfobot`
4. Enter both in **Settings → Notifications**

Full guide: [TELEGRAM_SETUP.md](TELEGRAM_SETUP.md)

### Google Calendar (10 minutes)

1. Create a Google Cloud project and enable the Calendar API
2. Create a service account and download the JSON key file
3. Share your calendar with the service account email address
4. Place the key file at `./data/google-credentials.json`
5. Enable sync in **Settings → Google Calendar**

Full guide: [GOOGLE_CALENDAR_SETUP.md](GOOGLE_CALENDAR_SETUP.md)

### Bill emails (10 minutes, optional)

1. Add `BILLKEEP_SECRET_KEY` to the backend environment
2. Use a mailbox that only gets bills (a Gmail filter that forwards vendor mail works)
3. Enter its IMAP login in **Settings → Email** and turn on automatic checks
4. Review new bills in the **Inbox** and apply them

Full guide: [EMAIL_INGEST.md](EMAIL_INGEST.md)

---

## 📚 Documentation

- **[DEPLOYMENT.md](DEPLOYMENT.md)** — production deployment, HTTPS, Traefik, Nginx, Caddy
- **[NOTIFICATIONS.md](NOTIFICATIONS.md)** — complete notification setup guide
- **[TELEGRAM_SETUP.md](TELEGRAM_SETUP.md)** — Telegram bot configuration step-by-step
- **[GOOGLE_CALENDAR_SETUP.md](GOOGLE_CALENDAR_SETUP.md)** — Google Calendar integration
- **[EMAIL_INGEST.md](EMAIL_INGEST.md)** — forward bill emails to Billkeep's Inbox
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — how to contribute

---

## 🛠️ Tech Stack

- **Frontend:** React 18, Manrope font, vanilla CSS with CSS variables, fully responsive
- **Backend:** Node.js 18, Express, SQLite3, service-layer architecture
- **Auth:** JWT (jsonwebtoken + bcryptjs) with admin/member roles; legacy Basic Auth for backward compatibility
- **Notifications:** Telegram Bot API, Google Calendar API
- **Deployment:** Docker, Docker Compose, Nginx

---

## 🤝 Contributing

Contributions are welcome.

- Report bugs via [GitHub Issues](https://github.com/sovereignalmida/billkeep/issues)
- Suggest features via [GitHub Discussions](https://github.com/sovereignalmida/billkeep/discussions)
- Open an issue before starting major work

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

---

## 📋 Roadmap

- [x] Calendar and list views
- [x] Recurring bill auto-creation
- [x] Telegram notifications
- [x] Google Calendar sync
- [x] Dark mode
- [x] CSV export / import
- [x] Custom categories and payment methods
- [x] Annual expenses view with projections
- [x] Multi-user accounts with roles (JWT)
- [x] Spending dashboard with trend charts
- [x] Subscription management with monthly-equivalent normalisation
- [x] Price change history tracking
- [ ] Email notifications
- [ ] PWA / add to home screen
- [ ] API webhooks

---

## 🙏 Acknowledgments

- Built for and by the self-hosted community

---

## 📄 License

MIT — see [LICENSE](LICENSE) for details.

---

## 💬 Support

- **Issues:** [GitHub Issues](https://github.com/sovereignalmida/billkeep/issues)
- **Discussions:** [GitHub Discussions](https://github.com/sovereignalmida/billkeep/discussions)

---

<div align="center">

**Made with ❤️ for the self-hosted community**

[⬆ Back to Top](#billkeep)

</div>
