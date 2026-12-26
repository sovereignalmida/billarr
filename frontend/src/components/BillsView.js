import React, { useState, useEffect, useMemo } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import Calendar from './Calendar';
import ListView from './ListView';
import Stretch from './Stretch';
import Money from './Money';
import { MONTH_NAMES } from '../utils/dates';
import { todayISO } from '../utils/ledger';
import { monthFigures, summaryParts } from '../utils/billState';
import { visitSince, commitVisit } from '../utils/lastVisit';
import { apiFetch } from '../utils/apiFetch';
import './BillsView.css';

const MODE_KEY = 'billkeep-bills-mode';
const ICON = { size: 16, strokeWidth: 1.5, 'aria-hidden': true };
const MAX_CHANGES = 6;

const shortDate = (iso) => new Date(iso.length === 10 ? `${iso}T12:00:00` : iso)
  .toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function sinceLabel({ since, firstVisit }) {
  if (firstVisit) return 'In the last 7 days';
  const d = new Date(since);
  const days = (Date.now() - d.getTime()) / 86400000;
  if (days < 1 && d.getDate() === new Date().getDate()) return 'Earlier today';
  if (days < 6) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// The Bills screen (DESIGN.md: Layout): a top bar, the summary sentence, the
// figures row, Stretch, the calendar or list, and what changed since the last visit.
export default function BillsView({ bills, selectedBill, onBillClick, onNewBill, onOpenInbox, inboxCount, apiUrl, onAuthError, refreshKey, visitUser, onPlanPaid }) {
  const todayStr = todayISO();
  const [cursor, setCursor] = useState(() => ({ year: +todayStr.slice(0, 4), month: +todayStr.slice(5, 7) - 1 }));
  // A choice the user made wins. Otherwise phones open on the list (an agenda:
  // the month grid is too small to read there) and wider screens on the grid.
  const [mode, setModeState] = useState(() => {
    let saved = null;
    try { saved = localStorage.getItem(MODE_KEY); } catch { /* storage blocked */ }
    if (saved === 'list' || saved === 'calendar') return saved;
    return window.matchMedia?.('(max-width: 640px)').matches ? 'list' : 'calendar';
  });
  // visitUser is null until the signed-in user is known; then one `since` per user and session.
  const visit = useMemo(() => (visitUser ? visitSince(visitUser) : null), [visitUser]);
  const [changes, setChanges] = useState([]);
  const [truncated, setTruncated] = useState(false);
  const [listRequest, setListRequest] = useState(null);

  const setMode = (m) => {
    setModeState(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* storage blocked */ }
  };

  useEffect(() => {
    if (!visit) return undefined;
    let cancelled = false;
    // The server cuts off at the session start before it limits the rows, so
    // this session's activity can't crowd out what happened while you were away.
    apiFetch(`${apiUrl}/api/changes?since=${encodeURIComponent(visit.since)}&until=${encodeURIComponent(visit.sessionStart)}`)
      .then((r) => {
        if (cancelled) return;
        // What happened during this session isn't "since your last visit".
        setChanges((r.items || []).filter((c) => c.at < visit.sessionStart));
        setTruncated(!!r.truncated);
        commitVisit(visitUser, visit);
      })
      .catch((err) => { if (err.status === 401) onAuthError(); });
    return () => { cancelled = true; };
  }, [apiUrl, visit, visitUser, refreshKey, onAuthError]);

  const { year, month } = cursor;
  const isCurrentMonth = year === +todayStr.slice(0, 4) && month === +todayStr.slice(5, 7) - 1;
  const shift = (n) => setCursor(({ year: y, month: m }) => {
    const d = new Date(y, m + n, 1);
    return { year: d.getFullYear(), month: d.getMonth() };
  });

  // Summary links open the list showing exactly the bills they name.
  const goToday = () => setCursor({ year: +todayStr.slice(0, 4), month: +todayStr.slice(5, 7) - 1 });
  const showList = (state, { toToday = false } = {}) => {
    if (toToday) goToday();
    setMode('list');
    setListRequest({ state, key: Date.now() });
  };

  const figures = useMemo(() => monthFigures(bills, year, month, todayStr), [bills, year, month, todayStr]);
  const priceChange = changes.find((c) => c.type === 'price' && c.new_amount > c.old_amount) || null;
  const summary = summaryParts(figures, { year, month, todayStr, priceChange });

  return (
    <div className="bills-view">
      <div className="bills-bar">
        <h1 className="bills-month">{MONTH_NAMES[month]} {year}</h1>
        <div className="bills-arrows">
          <button className="icon-btn" onClick={() => shift(-1)} aria-label="Previous month"><ChevronLeft {...ICON} /></button>
          <button className="icon-btn" onClick={() => shift(1)} aria-label="Next month"><ChevronRight {...ICON} /></button>
        </div>
        {!isCurrentMonth && (
          <button className="btn-secondary" onClick={goToday}>
            Today
          </button>
        )}
        <span className="bills-bar-grow" />
        <div className="segmented" role="group" aria-label="View">
          <button className={mode === 'calendar' ? 'on' : ''} aria-pressed={mode === 'calendar'} onClick={() => setMode('calendar')}>Calendar</button>
          <button className={mode === 'list' ? 'on' : ''} aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
        </div>
        <button className="btn-primary" onClick={onNewBill}><Plus {...ICON} /> Add bill</button>
      </div>

      <p className="bills-summary">
        {summary.lead.amount != null && (
          <button className="summary-link" onClick={() => showList('unpaid')}><Money value={summary.lead.amount} /></button>
        )}
        {summary.lead.text}
        {summary.clauses.length > 0 && ' '}
        {summary.clauses.map((c, i) => (
          <React.Fragment key={c.kind}>
            {c.kind === 'overdue' || c.kind === 'due-soon'
              ? <button className={`summary-link ${c.kind}`} onClick={() => showList(c.kind, { toToday: true })}>{c.text}</button>
              : <span className={c.kind}>{c.text}</span>}
            {i < summary.clauses.length - 1 ? '; ' : '.'}
          </React.Fragment>
        ))}
      </p>

      <dl className="bills-figures">
        <div><dt>Still due</dt><dd><Money value={figures.stillDue} /></dd></div>
        <div><dt>Paid</dt><dd><Money value={figures.paid} /></dd></div>
        <div><dt>Month total</dt><dd><Money value={figures.total} /></dd></div>
        <div>
          <dt>Overdue</dt>
          <dd className={figures.overdueCount ? 'overdue' : ''}>
            {figures.overdueCount
              ? <>{figures.overdueCount} · <Money value={figures.overdueAmount} /></>
              : 'None'}
          </dd>
        </div>
      </dl>

      <Stretch bills={bills} todayStr={todayStr} apiUrl={apiUrl} onAuthError={onAuthError} onPaid={onPlanPaid} />

      {mode === 'calendar' ? (
        <Calendar
          bills={bills.filter((b) => b.status !== 'rolled_over')}
          year={year}
          month={month}
          todayStr={todayStr}
          onBillClick={onBillClick}
          selectedBill={selectedBill}
        />
      ) : (
        <ListView
          bills={bills}
          year={year}
          month={month}
          todayStr={todayStr}
          isCurrentMonth={isCurrentMonth}
          selectedBill={selectedBill}
          onBillClick={onBillClick}
          request={listRequest}
        />
      )}

      {(changes.length > 0 || inboxCount > 0) && (
        <section className="changes" aria-labelledby="changes-title">
          <h2 id="changes-title">Changed since your last visit {visit && <span>{sinceLabel(visit)}</span>}</h2>
          <ul>
            {inboxCount > 0 && (
              <li>
                <button className="summary-link" onClick={onOpenInbox}>
                  {inboxCount} bill email{inboxCount === 1 ? '' : 's'} to review in the Inbox
                </button>
                <span />
              </li>
            )}
            {changes.slice(0, MAX_CHANGES).map((c) => <ChangeRow key={c.id} change={c} />)}
          </ul>
          {(changes.length > MAX_CHANGES || truncated) && (
            <p className="changes-more">{truncated ? 'and more' : `and ${changes.length - MAX_CHANGES} more`}</p>
          )}
        </section>
      )}
    </div>
  );
}

function ChangeRow({ change: c }) {
  if (c.type === 'price') {
    const diff = c.new_amount - c.old_amount;
    return (
      <li>
        <span>{c.vendor.trim()} price</span>
        <span>
          <s className="was"><Money value={c.old_amount} /></s>{' '}
          <span className={diff > 0 ? 'up' : 'down'}>
            <Money value={c.new_amount} /> ({diff > 0 ? '+' : '−'}<Money value={Math.abs(diff)} />)
          </span>
        </span>
      </li>
    );
  }
  if (c.type === 'statement') {
    return (
      <li>
        <span>New statement: {c.vendor.trim()}{c.from_email && <span className="muted"> · from email</span>}</span>
        <span><Money value={c.amount} /> <span className="muted">due {shortDate(c.due_date)}</span></span>
      </li>
    );
  }
  return (
    <li>
      <span>Paid: {c.vendor.trim()}{c.from_email && <span className="muted"> · from email</span>}</span>
      <span><Money value={c.amount} /> <span className="muted">on {shortDate(c.paid_on)}</span></span>
    </li>
  );
}
