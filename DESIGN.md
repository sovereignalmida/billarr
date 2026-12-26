# Design System — Billkeep

Read this before making any visual or UI change. Values here are the source of truth;
`frontend/src` should use them through CSS custom properties, never hard-coded hex.

## Product Context
- **What this is:** a self-hosted bill and subscription tracker: a month calendar and list of
  bills, a dashboard, expenses, an inbox of forwarded bill emails, accounts and settings.
- **Who it's for:** self-hosters running one household's bills, alone or with a few people.
  They visit often, for a few minutes at a time.
- **Space / peers:** personal finance (Actual Budget, Monarch, Copilot Money), plus self-hosted
  subscription trackers (Wallos).
- **Project type:** web app (React, CRA), light and dark themes.
- **The one thing to remember:** *fast, at a glance.* Within five seconds you know what is due,
  what is paid and what changed. Every rule below serves that.

## Aesthetic Direction
- **Direction:** *Quiet ledger.* Utilitarian but refined: a well-kept household ledger on warm
  paper, in ink. Function first, nothing decorative.
- **Decoration level:** minimal. Hairline rules separate content. No card grids, no gradients,
  no illustrations, no emoji as icons.
- **Mood:** calm and trustworthy. Opening the app should lower your heart rate: what needs you
  is obvious and everything else stays quiet.
- **Core rule: the amount of color on screen equals what needs your attention.** Paid bills are
  muted ink. Only due-soon and overdue bills carry saturated color. The accent is never used for
  a status.
- **Reference sites:** https://actualbudget.org (dense, tabular, restrained),
  https://linear.app (quiet chrome, sidebar), https://www.copilot.money (polish, the consumer end).

## Typography
- **UI and body:** **Geist** (400, 500, 600). Clean and slightly warm, with true tabular figures.
- **Summary sentence:** **Instrument Serif** (400). One line per screen at most, for the
  plain-language summary ("$837 still due in March. Three due this week."). Never for UI labels.
- **Money and tables:** Geist with `font-variant-numeric: tabular-nums lining-nums`. Amounts are
  right-aligned. The currency symbol and cents are set in `--muted`, with the cents at 0.82em.
  Estimated amounts are prefixed with `~`. Use a true minus sign (−) for credits.
- **Code, IDs, env vars:** **Geist Mono** (400, 500).
- **Loading:** bundled with the app via `@fontsource-variable/geist`,
  `@fontsource-variable/geist-mono` and `@fontsource/instrument-serif`. **No Google Fonts or
  other external requests:** this is a self-hosted, privacy-first app.
- **Scale (px, line-height):**

  | Token | Size / LH | Use |
  |---|---|---|
  | `--text-hero` | 27–34 / 1.15, Instrument Serif | summary sentence |
  | `--text-money-lg` | 30 / 1.1, Geist 500 | single headline amount |
  | `--text-title` | 20 / 1.3, Geist 600, −0.01em | page title |
  | `--text-figure` | 17 / 1.3, Geist 500 | summary figures |
  | `--text-strong` | 14 / 1.45, Geist 600 | month name, section heads |
  | `--text-body` | 13–14 / 1.45, Geist 400 | body, rows, controls |
  | `--text-small` | 12 / 1.4 | secondary row text, figure labels |
  | `--text-micro` | 11–11.5 / 1.3 | chips, legends, group labels |

- **Case:** sentence case everywhere. No ALL-CAPS labels.

## Color
- **Approach:** restrained. Warm neutrals plus one accent; status colors are semantic and rare.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#F6F5F1` | `#151614` | page (paper / charcoal) |
| `--surface` | `#FFFFFF` | `#1C1D1B` | lists, inputs, panels |
| `--raised` | `#FBFAF7` | `#242522` | past days, secondary panels |
| `--text` | `#1D1F1C` | `#ECEBE6` | ink |
| `--muted` | `#67695F` | `#9C9B93` | secondary text, paid bills, cents |
| `--faint` | `#9A9B92` | `#6A6B64` | paid chips in the calendar |
| `--rule` | `#E3E1DA` | `#2E2F2B` | hairlines and borders |
| `--accent` | `#3B4BA8` | `#8E9BF0` | primary action, links, focus, today |
| `--accent-hover` | `#2F3D8C` | `#A9B3F4` | |
| `--on-accent` | `#FFFFFF` | `#151614` | text on accent |
| `--due` / `--due-bg` | `#9A5B0A` / `#FBEFD9` | `#E3AE55` / `#2C2416` | due within 7 days |
| `--over` / `--over-bg` | `#B3362E` / `#F8E3DF` | `#F07E72` / `#2E1A18` | overdue, destructive |
| `--paid` | `#2F7A55` | `#6CC495` | the paid tick and logo dot only |
| `--proj` | `#6B6F7A` | `#8A8D96` | estimated / projected (dashed) |

- **Bill states:**
  - **Overdue:** filled `--over-bg` chip with `--over` text, plus the words ("Overdue 5 days").
  - **Due soon (≤ 7 days):** `--due` dot and text ("Tomorrow", "In 3 days"); a `--due-bg` chip in the calendar.
  - **Upcoming:** neutral ink, no color.
  - **Paid:** `--muted` text, the amount struck through in `--rule`, and a `--paid` ✓.
  - **Estimated:** `--proj` text, a 1px dashed outline, no fill, and `~` before the amount.
- Every status is carried by **words plus a mark**, never by color alone.
- **Dark mode:** the surfaces are redesigned, not inverted. Status hues are lifted for contrast
  on charcoal and the warm undertone is kept. Shadows are not used in dark mode; rules do the work.
- **Contrast:** body text and `--muted` meet WCAG AA on `--bg` and `--surface` in both themes.

## Spacing
- **Base unit:** 4px.
- **Density:** compact but comfortable. List rows are 40–44px, and touch targets are at least 44px on mobile.
- **Scale:** 2xs(2) xs(4) sm(8) md(12) lg(16) xl(24) 2xl(32) 3xl(48).
- Gaps between major regions are 16–24px. Panel padding is 12–14px horizontally.

## Layout
- **Approach:** grid-disciplined app layout.
- **Shell:** a left sidebar (136–208px) with the wordmark, then Bills, Dashboard, Expenses, Inbox
  (count only when there is something to review) and Accounts. Settings and the user sit at the
  bottom. The old top row of buttons goes away.
- **Bills (landing screen):** a top bar (month and arrows on the left; the Calendar/List switch
  and **+ Add bill** on the right), then:
  1. **The summary sentence** (Instrument Serif). Each figure in it is a link that filters the view.
  2. **The figures row:** still due, paid, month total, overdue. Plain numbers above one hairline, no cards.
  3. **Stretch:** "I have $___" and a partial-payments toggle. Typing an amount opens four plans
     side by side (oldest first, clear the most bills, avoid cutoffs, fewest late fees) as columns
     split by hairlines inside one panel, not cards. Each plan's "Pay these" is a secondary button;
     the toast's Undo takes the whole plan back. Hidden when nothing is overdue or due this month.
  4. **The calendar or list.** The list is grouped as Needs attention, then Later, then Paid.
  5. **"Changed since your last visit":** price changes as before → after, new inbox items, and
     bills marked paid by others. The last visit is stored per browser.
- **Dashboard** keeps the charts: 6-month spend and spend by category. Label charts directly; legends are a fallback.
- **One primary action per view.** Headings are left-aligned. Nothing is centered except empty states.
- **Mobile (< 640px):** the sidebar becomes a bottom or menu nav. The summary and figures are
  followed by an agenda list, with the month grid one tap away.
- **Max content width:** 1200px for the main column.
- **Border radius:** `--r-chip` 5px, `--r-ctl` 6px (buttons, inputs, segmented controls),
  `--r-panel` 10px (lists, panels, dialogs), `--r-full` 9999px (status pills, the today marker).
  Nothing larger.

## Components
- **Buttons:** primary (an accent fill, used once per view), secondary (surface fill with a rule
  border) and ghost (muted text). Height 30px, weight 500.
- **Inputs:** 30px tall with a `--rule` border. Focus is an `--accent` border plus a 3px ring of
  the accent at 18% opacity.
- **Segmented control:** for view switches such as Calendar / List.
- **Status:** see the bill states above. Pills are reserved for overdue.
- **Shadows:** only on floating layers (menus, popovers, dialogs). Never on cards or lists.
- **Icons:** a single outline icon set at a 1.5px stroke (e.g. Lucide). Never emoji.

## Motion
- **Approach:** minimal-functional, only motion that helps you follow a change.
- **Easing:** enter `ease-out`, exit `ease-in`, move `ease-in-out`.
- **Duration:** micro 80ms, short 120–160ms, medium 200–250ms (dialogs). Nothing longer.
- **Never** animate a total through intermediate values. No bounces and no confetti. Marking a
  bill paid gets a short, quiet confirmation (a toast with Undo).
- Respect `prefers-reduced-motion`.

## Logo
- **Wordmark:** lowercase **billkeep** in Geist Semibold with −0.035em tracking, in `--text`.
  - The **"ll" are two vertical ledger rules**: the first full ascender height, the second 86% of it (at 74% it sat on the x-height and read as a dotless "ı"). They read as letters, as ledger columns and as a tiny bar chart.
  - The **dot of the "i" is `--paid` green**, meaning settled. It is the brand's only color.
  - Ship it as an outlined SVG (no font dependency). It must work in one color, with no badge.
- **Mark / favicon:** the two rules plus the green dot on an ink rounded square (7/32 radius).
  It must stay legible at 16px. Sizes: 16, 32, 180 (apple-touch), 192 and 512 (manifest).
- **Retired:** the anchor, the pirate theme and the cyan `#0891b2` / `#26d4e8`.

## Decisions Log
| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-24 | Initial design system: *Quiet ledger* | Created by /design-consultation with research on Actual Budget, Copilot, Monarch and Linear, plus independent proposals from Codex and a Claude subagent. Serves "fast, at a glance". |
| 2026-12-24 | Ink-indigo accent, not evergreen | A green accent would read as "paid". Keeping the accent out of the status colors keeps every color meaningful. |
| 2026-12-24 | Paid bills go quiet | All three proposals reached this on their own. The amount of color equals what needs attention. |
| 2026-12-24 | A summary sentence replaces the KPI card grid on Bills | A five-second read; the figures row keeps the exact numbers. The dashboard keeps its charts. |
| 2026-12-24 | Fonts are bundled, not loaded from Google | Self-hosted and privacy-first: no third-party requests. |
| 2026-12-26 | Stretch sits on Bills, under the figures | A pay-what-you-can calculator belongs where you see what's due. One panel with hairline columns keeps "no card grids"; its four "Pay these" buttons are secondary, so Add bill stays the one primary action. |
