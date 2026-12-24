import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../utils/apiFetch';
import { ExternalLink } from 'lucide-react';
import { fmt } from '../utils/dates';
import Money from './Money';
import './Dashboard.css';

const MONTH_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTH_LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];

// The last six months ending this month, with empty months kept so the
// chart's spacing means time.
function lastSixMonths(monthlyTotals, now = new Date()) {
  const byKey = Object.fromEntries(monthlyTotals.map((m) => [m.month, m]));
  const out = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    out.push({ month: key, label: MONTH_SHORT[d.getMonth()], total: 0, paid: 0, ...byKey[key] });
  }
  return out;
}

function SpendChart({ months }) {
  const max = Math.max(...months.map((m) => Math.max(m.total, m.paid)), 1);
  return (
    <div className="spend-chart" role="img"
      aria-label={months.map((m) => `${m.label}: billed ${fmt(m.total)}, paid ${fmt(m.paid)}`).join('; ')}>
      {months.map((m, i) => {
        const last = i === months.length - 1;
        return (
          <div key={m.month} className={`spend-col ${last ? 'current' : ''}`}>
            <div className="spend-amount">{m.total > 0 ? <Money value={m.total} /> : <span className="spend-none">—</span>}</div>
            <div className="spend-track">
              <div className="spend-billed" style={{ height: `${(m.total / max) * 100}%` }} />
              <div className="spend-paid" style={{ height: `${(m.paid / max) * 100}%` }} />
            </div>
            <div className="spend-label">{m.label}</div>
          </div>
        );
      })}
    </div>
  );
}

function cadenceLabel(r) {
  switch (r) {
    case 'weekly':    return 'Weekly';
    case 'monthly':   return 'Monthly';
    case 'quarterly': return 'Quarterly';
    case 'annually':  return 'Yearly';
    default:          return r || '—';
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const Dashboard = ({ onAuthError, refreshKey }) => {
  const [summary, setSummary] = useState(null);
  const [trends, setTrends] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, t] = await Promise.all([
        apiFetch('/api/reports/summary'),
        apiFetch('/api/reports/trends'),
      ]);
      setSummary(s);
      setTrends(t);
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError('Failed to load dashboard data.');
    } finally {
      setLoading(false);
    }
  }, [onAuthError]);

  useEffect(() => { load(); }, [load, refreshKey]);

  if (loading) return <div className="loading-state">Loading the dashboard…</div>;
  if (error)   return <div className="error-state">{error}</div>;
  if (!summary || !trends) return null;

  const { thisMonth, upcoming7, upcoming30, categoryBreakdown, overdueCount, pastDue } = summary;
  const { monthlyTotals, priceChanges, subscriptions } = trends;

  const months = lastSixMonths(monthlyTotals);
  const catMax = Math.max(...categoryBreakdown.map((c) => c.total), 1);
  const subs = [...subscriptions].sort((a, b) => (b.monthly_equivalent || 0) - (a.monthly_equivalent || 0));
  const totalMoEquiv = subs.reduce((s, r) => s + (r.monthly_equivalent || 0), 0);
  const paidPct = thisMonth.total > 0 ? Math.min(100, Math.round((thisMonth.paid / thisMonth.total) * 100)) : null;
  const now = new Date();

  return (
    <div className="dashboard">
      <header className="page-head">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="page-sub">{MONTH_LONG[now.getMonth()]} {now.getFullYear()} and the months before it</p>
        </div>
      </header>

      <dl className="figures">
        <div><dt>Billed this month</dt><dd><Money value={thisMonth.total} /><small>{plural(thisMonth.bill_count, 'bill')}</small></dd></div>
        <div><dt>Paid</dt><dd><Money value={thisMonth.paid} />{paidPct !== null && <small>{paidPct}%</small>}</dd></div>
        <div><dt>Still due</dt><dd><Money value={thisMonth.pending} /></dd></div>
        <div><dt>Overdue</dt><dd className={overdueCount > 0 ? 'overdue' : ''}>{overdueCount}<small>{overdueCount === 1 ? 'bill' : 'bills'}</small></dd></div>
        {pastDue && pastDue.total > 0 && (
          <div><dt>Carried past due</dt><dd className="overdue"><Money value={pastDue.total} /><small>{plural(pastDue.account_count, 'account')}</small></dd></div>
        )}
        <div><dt>Next 7 days</dt><dd><Money value={upcoming7.total} /><small>{plural(upcoming7.bill_count, 'bill')}</small></dd></div>
        <div><dt>Next 30 days</dt><dd><Money value={upcoming30.total} /><small>{plural(upcoming30.bill_count, 'bill')}</small></dd></div>
      </dl>

      <div className="dash-charts">
        <section className="dash-section">
          <div className="dash-section-head">
            <h2 className="section-title">Spend, last 6 months</h2>
            <span className="spend-key"><i className="key-billed" />Billed <i className="key-paid" />Paid that month</span>
          </div>
          <div className="panel dash-panel"><SpendChart months={months} /></div>
        </section>

        <section className="dash-section">
          <div className="dash-section-head">
            <h2 className="section-title">This month by category</h2>
          </div>
          <div className="panel dash-panel">
            {categoryBreakdown.length === 0 ? (
              <p className="empty-state">No bills this month yet.</p>
            ) : (
              <ul className="cat-bars">
                {categoryBreakdown.map((c) => (
                  <li key={c.category}>
                    <span className="cat-name">{c.category}</span>
                    <span className="cat-track"><span className="cat-fill" style={{ width: `${(c.total / catMax) * 100}%` }} /></span>
                    <Money value={c.total} className="cat-amount" />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>

      <section className="dash-section">
        <div className="dash-section-head">
          <h2 className="section-title">Recurring bills</h2>
          {totalMoEquiv > 0 && <span className="dash-aside"><Money value={totalMoEquiv} /> a month in all</span>}
        </div>
        {subs.length === 0 ? (
          <div className="panel"><p className="empty-state">No recurring bills set up yet.</p></div>
        ) : (
          <div className="panel table-scroll">
            <table className="ledger">
              <thead>
                <tr><th>Vendor</th><th className="hide-sm">Category</th><th>Repeats</th><th className="num">Amount</th><th className="num hide-sm">Per month</th></tr>
              </thead>
              <tbody>
                {subs.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <span className="subs-vendor">{s.vendor}</span>
                      {s.auto_renew ? <span className="subs-note">Auto-renews</span> : null}
                      {s.on_hold ? <span className="subs-note">On hold</span> : null}
                      {s.cancellation_url && (
                        <a className="subs-cancel" href={s.cancellation_url} target="_blank" rel="noreferrer"
                          title="Open the cancellation page" aria-label={`Cancellation page for ${s.vendor}`}>
                          <ExternalLink size={13} strokeWidth={1.5} />
                        </a>
                      )}
                    </td>
                    <td className="muted hide-sm">{s.category || '—'}</td>
                    <td className="muted">{cadenceLabel(s.recurring)}</td>
                    <td className="num"><Money value={s.amount} /></td>
                    <td className="num hide-sm">{s.monthly_equivalent != null ? <Money value={s.monthly_equivalent} /> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {priceChanges.length > 0 && (
        <section className="dash-section">
          <div className="dash-section-head">
            <h2 className="section-title">Recent price changes</h2>
          </div>
          <div className="panel table-scroll">
            <table className="ledger">
              <tbody>
                {priceChanges.map((pc) => {
                  const diff = pc.new_amount - (pc.old_amount || 0);
                  const pct = pc.old_amount ? Math.abs((diff / pc.old_amount) * 100).toFixed(1) : null;
                  return (
                    <tr key={pc.id}>
                      <td>{pc.vendor}</td>
                      <td className="num">
                        {pc.old_amount != null && <s className="pc-old"><Money value={pc.old_amount} /></s>}{' '}
                        <Money value={pc.new_amount} />
                      </td>
                      <td className={`num pc-diff ${diff > 0 ? 'up' : 'down'}`}>
                        {diff > 0 ? 'Up ' : 'Down '}<Money value={Math.abs(diff)} />{pct && ` (${pct}%)`}
                      </td>
                      <td className="num muted hide-sm">
                        {new Date(pc.changed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};

export default Dashboard;
