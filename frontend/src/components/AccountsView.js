import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../utils/apiFetch';
import { fmt, formatDueDate, getDaysUntilDue } from '../utils/dates';
import { AccountSettingsForm } from './AccountForms';
import './AccountsView.css';

const shortDate = (d) => formatDueDate(d, { weekday: undefined, year: undefined, month: 'short' });

function dueText(account) {
  if (!account.next_due_date) return account.balance < 0 ? 'Credit on file' : 'Nothing due';
  const days = getDaysUntilDue(account.next_due_date);
  if (days < 0) return `${Math.abs(days)} day${days !== -1 ? 's' : ''} overdue`;
  if (days === 0) return 'Due today';
  return `Due ${shortDate(account.next_due_date)}`;
}

const AccountsView = ({ onOpenAccount, onAuthError, refreshKey, onChanged }) => {
  const [accounts, setAccounts] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      setAccounts(await apiFetch(`/api/accounts${showArchived ? '?archived=1' : ''}`));
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    }
  }, [showArchived, onAuthError]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const create = async (data) => {
    setError(null);
    try {
      const account = await apiFetch('/api/accounts', { method: 'POST', body: JSON.stringify(data) });
      if (data.first_due_date && data.expected_amount > 0) {
        await apiFetch('/api/bills', {
          method: 'POST',
          body: JSON.stringify({
            account_id: account.id, vendor: account.vendor, amount: data.expected_amount, due_date: data.first_due_date,
            recurring: account.recurring, category: account.category, payment_method: account.payment_method,
            account_info: account.account_info, reminder_days: account.reminder_days,
          }),
        });
      }
      setCreating(false);
      await load();
      onChanged?.();
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    }
  };

  if (!accounts) return <div className="accounts-loading">{error || 'Loading accounts…'}</div>;

  const totalBalance = accounts.reduce((s, a) => s + Math.max(0, a.balance), 0);
  const totalPastDue = accounts.reduce((s, a) => s + a.past_due, 0);
  const sorted = [...accounts].sort((a, b) => {
    // Accounts that are behind first, then by next due date.
    if ((b.past_due > 0) !== (a.past_due > 0)) return b.past_due > 0 ? 1 : -1;
    return (a.next_due_date || '9999').localeCompare(b.next_due_date || '9999');
  });

  return (
    <div className="accounts-view">
      <div className="accounts-header">
        <div>
          <h2>Accounts</h2>
          <p className="accounts-totals">
            {fmt(totalBalance)} owed across {accounts.filter((a) => a.balance > 0).length} account(s)
            {totalPastDue > 0 && <span className="accounts-pastdue"> · {fmt(totalPastDue)} past due</span>}
          </p>
        </div>
        <div className="accounts-header-actions">
          <label className="checkbox-label">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            Show archived
          </label>
          <button className="btn-primary" onClick={() => setCreating(true)}>+ New account</button>
        </div>
      </div>

      {error && <div className="ledger-error">{error}</div>}

      {creating && (
        <div className="accounts-create">
          <AccountSettingsForm isNew onSubmit={create} onCancel={() => setCreating(false)} />
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="empty-state"><p>No accounts yet. Adding a bill creates one automatically.</p></div>
      ) : (
        <div className="accounts-grid">
          {sorted.map((a) => {
            const overdue = a.next_due_date && getDaysUntilDue(a.next_due_date) < 0;
            return (
              <button
                key={a.id}
                className={`account-card ${a.past_due > 0 || overdue ? 'behind' : ''} ${a.archived ? 'archived' : ''}`}
                onClick={() => onOpenAccount(a.id)}
              >
                <div className="account-card-top">
                  <span className="account-card-name">{a.name}</span>
                  {a.account_ref && <span className="acct-ref">••{a.account_ref}</span>}
                </div>
                <div className={`account-card-balance ${a.balance < 0 ? 'credit' : ''}`}>
                  {a.balance < 0 ? `${fmt(-a.balance)} credit` : fmt(a.balance)}
                </div>
                <div className={`account-card-due ${overdue ? 'danger' : ''}`}>{dueText(a)}</div>
                <div className="account-card-tags">
                  {a.past_due > 0 && <span className="tag-pastdue">{fmt(a.past_due)} past due</span>}
                  {a.at_risk ? <span className="tag-pastdue" title="A past-due or disconnection notice arrived by email">At risk</span> : null}
                  {a.open_bills.some((b) => b.status === 'partial') && <span className="tag-mode">partly paid</span>}
                  <span className="tag-mode">{a.billing_mode === 'statement' ? 'statements' : a.recurring === 'none' ? 'one-off' : a.recurring}</span>
                  {a.archived ? <span className="tag-mode">archived</span> : null}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AccountsView;
