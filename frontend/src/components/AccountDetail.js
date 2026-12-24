import { X, AlertTriangle } from 'lucide-react';
import { dueState, stateLabel } from '../utils/billState';
import Money from './Money';
import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../utils/apiFetch';
import { fmt, formatDueDate } from '../utils/dates';
import { todayISO } from '../utils/ledger';
import { PaymentForm, StatementForm, AccountSettingsForm } from './AccountForms';
import './AccountsView.css';

const shortDate = (d) => formatDueDate(d, { weekday: undefined, month: 'short' });

/** Merge cycles, statements and payments into one newest-first history. */
function buildTimeline(account) {
  const items = [
    ...account.bills.map((b) => ({ kind: 'bill', date: b.due_date, item: b })),
    ...account.statements.map((s) => ({ kind: 'statement', date: s.statement_date, item: s })),
    // Split rows of one payment are shown once, with the total.
    ...Object.values(account.payments.reduce((acc, p) => {
      const root = p.split_of || p.id;
      if (!acc[root]) acc[root] = { ...p, id: root, amount: 0 };
      acc[root].amount += p.amount;
      return acc;
    }, {})).map((p) => ({ kind: 'payment', date: p.paid_on, item: p })),
  ];
  const order = { statement: 0, bill: 1, payment: 2 };
  return items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : order[a.kind] - order[b.kind]));
}

const AccountDetail = ({ accountId, onClose, onChanged, onAuthError, isAdmin }) => {
  const [account, setAccount] = useState(null);
  const [mode, setMode] = useState(null); // 'payment' | 'statement' | 'settings'
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [senders, setSenders] = useState([]);

  const load = useCallback(async () => {
    try {
      setAccount(await apiFetch(`/api/accounts/${accountId}`));
      setSenders(await apiFetch(`/api/accounts/${accountId}/senders`).catch(() => []));
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    }
  }, [accountId, onAuthError]);

  useEffect(() => { load(); }, [load]);

  const run = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setMode(null);
      await load();
      onChanged?.();
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const post = (url, body, method = 'POST') => apiFetch(url, { method, body: body ? JSON.stringify(body) : undefined });

  if (!account) {
    return (
      <div className="modal-overlay" onClick={onClose}>
        <div className="modal-content account-detail" onClick={(e) => e.stopPropagation()}>
          <div className="modal-header"><h2>Account</h2><button className="close-btn" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.5} /></button></div>
          <div className="account-detail-body">{error || 'Loading…'}</div>
        </div>
      </div>
    );
  }

  const today = todayISO();
  const timeline = buildTimeline(account);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content account-detail" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            {account.name}
            {account.account_ref && <span className="acct-ref"> ••{account.account_ref}</span>}
          </h2>
          <button className="close-btn" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.5} /></button>
        </div>

        <div className="account-detail-body">
          <dl className="figures acct-figures">
            <div>
              <dt>Balance</dt>
              <dd>{account.balance < 0 ? <><Money value={-account.balance} /><small>credit</small></> : <Money value={account.balance} />}</dd>
            </div>
            <div>
              <dt>Past due</dt>
              <dd className={account.past_due > 0 ? 'overdue' : ''}><Money value={account.past_due} /></dd>
            </div>
            <div>
              <dt>Next due</dt>
              <dd>{account.next_due_date ? shortDate(account.next_due_date) : '—'}</dd>
            </div>
            <div>
              <dt>Amount from</dt>
              <dd className="acct-mode">
                {account.billing_mode === 'statement' ? 'Statements' : <>Fixed {account.expected_amount != null && <Money value={account.expected_amount} />}</>}
                {account.recurring !== 'none' && <small>{{ weekly: 'weekly', monthly: 'monthly', quarterly: 'quarterly', annually: 'yearly' }[account.recurring] || account.recurring}</small>}
              </dd>
            </div>
          </dl>

          {error && <div className="notice error">{error}</div>}

          {account.at_risk ? (
            <div className="notice error acct-risk">
              <AlertTriangle size={15} strokeWidth={1.5} aria-hidden="true" />
              <span>A past-due or disconnection notice arrived for this account.</span>
              <button className="link-btn" onClick={() => run(() => post(`/api/accounts/${account.id}`, { at_risk: 0 }, 'PUT'))}>
                Clear
              </button>
            </div>
          ) : null}

          {mode === 'payment' && (
            <PaymentForm
              account={account}
              defaultAmount={Math.max(0, account.balance)}
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(data) => run(() => post(`/api/accounts/${account.id}/payments`, data))}
            />
          )}
          {mode === 'statement' && (
            <StatementForm
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(data) => run(() => post(`/api/accounts/${account.id}/statements`, data))}
            />
          )}
          {mode === 'settings' && (
            <AccountSettingsForm
              account={account}
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(data) => run(() => post(`/api/accounts/${account.id}`, data, 'PUT'))}
            />
          )}

          {!mode && (
            <div className="acct-actions">
              <button className="btn-primary" onClick={() => setMode('payment')}>Record payment</button>
              <button className="btn-secondary" onClick={() => setMode('statement')}>New statement</button>
              <button className="btn-secondary" onClick={() => setMode('settings')}>Settings</button>
              {account.archived ? (
                <button className="btn-secondary" onClick={() => run(() => post(`/api/accounts/${account.id}/unarchive`))}>Restore</button>
              ) : (
                <button
                  className="btn-secondary"
                  onClick={() => window.confirm(`Archive ${account.name}? Its history is kept, and no new bills will open.`)
                    && run(() => post(`/api/accounts/${account.id}`, null, 'DELETE'))}
                >Archive</button>
              )}
            </div>
          )}

          <h3 className="acct-history-title">History</h3>
          {timeline.length === 0 ? (
            <p className="acct-note">Nothing recorded yet.</p>
          ) : (
            <ul className="acct-timeline">
              {timeline.map(({ kind, item }) => {
                if (kind === 'bill') {
                  const st = dueState(item, today);
                  return (
                    <li key={`b${item.id}`} className={`tl-item tl-bill ${item.status}`}>
                      <span className="tl-date">{shortDate(item.due_date)}</span>
                      <span className="tl-main">
                        Bill · <Money value={item.amount} />
                        {item.past_due_amount > 0 && <span className="tl-sub"> includes {fmt(item.past_due_amount)} past due</span>}
                        {item.status === 'partial' && <span className="tl-sub"> · {fmt(item.balance)} left</span>}
                      </span>
                      <span className={`ledger-state ${st}`}>
                        {st === 'paid' ? <><span className="tick" aria-hidden="true">✓</span> Paid</> : <><i aria-hidden="true" />{stateLabel(item, today)}</>}
                      </span>
                    </li>
                  );
                }
                if (kind === 'statement') {
                  return (
                    <li key={`s${item.id}`} className="tl-item tl-statement">
                      <span className="tl-date">{shortDate(item.statement_date)}</span>
                      <span className="tl-main">
                        Statement · <Money value={item.total_due} /> due {shortDate(item.due_date)}
                        <span className="tl-sub">
                          {item.past_due_amount > 0 && ` · ${fmt(item.past_due_amount)} past due`}
                          {item.new_charges != null && ` · ${fmt(item.new_charges)} new`}
                          {item.fees > 0 && ` · ${fmt(item.fees)} fees`}
                          {item.source === 'email' && ' · from email'}
                        </span>
                      </span>
                      {isAdmin && (
                        <button
                          className="tl-delete"
                          title="Delete statement"
                          aria-label={`Delete statement from ${shortDate(item.statement_date)}`}
                          onClick={() => window.confirm('Delete this statement? The bill it created is removed and the previous bill reopens.')
                            && run(() => post(`/api/statements/${item.id}`, null, 'DELETE'))}
                        ><X size={14} strokeWidth={1.5} /></button>
                      )}
                    </li>
                  );
                }
                return (
                  <li key={`p${item.id}`} className="tl-item tl-payment">
                    <span className="tl-date">{shortDate(item.paid_on)}</span>
                    <span className="tl-main">
                      Payment · <Money value={item.amount} />
                      <span className="tl-sub">
                        {item.payment_method && ` · ${item.payment_method}`}
                        {item.confirmation && ` · #${item.confirmation}`}
                        {item.source === 'migrated' && ' · from old “paid” status'}
                        {item.source === 'email' && ' · from email'}
                      </span>
                    </span>
                    <button
                      className="tl-delete"
                      title="Delete payment"
                      aria-label={`Delete ${fmt(item.amount)} payment from ${shortDate(item.paid_on)}`}
                      onClick={() => window.confirm('Delete this payment?') && run(() => post(`/api/payments/${item.id}`, null, 'DELETE'))}
                    ><X size={14} strokeWidth={1.5} /></button>
                  </li>
                );
              })}
            </ul>
          )}

          {senders.length > 0 && (
            <>
              <h3 className="acct-history-title">Email senders</h3>
              <p className="acct-note">Mail from these addresses goes to this account in the inbox.</p>
              <ul className="acct-senders">
                {senders.map((s) => (
                  <li key={s.id}>
                    <code>{s.pattern}</code>
                    <button
                      className="tl-delete"
                      title="Forget this sender"
                      aria-label={`Forget sender ${s.pattern}`}
                      onClick={() => run(() => post(`/api/senders/${s.id}`, null, 'DELETE'))}
                    ><X size={14} strokeWidth={1.5} /></button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default AccountDetail;
