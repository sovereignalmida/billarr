import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../utils/apiFetch';
import { Plus } from 'lucide-react';
import { fmt, formatDueDate, getDaysUntilDue } from '../utils/dates';
import { AccountSettingsForm } from './AccountForms';
import Money from './Money';
import './AccountsView.css';

const shortDate = (d) => formatDueDate(d, { weekday: undefined, year: undefined, month: 'short' });

// Words plus a state for the account's next due date (same states as bills).
function dueInfo(account) {
  if (!account.next_due_date) return { state: 'quiet', text: account.balance < 0 ? 'Credit on file' : 'Nothing due' };
  const days = getDaysUntilDue(account.next_due_date);
  if (days < 0) return { state: 'overdue', text: `Overdue ${-days} day${days !== -1 ? 's' : ''}` };
  if (days === 0) return { state: 'due-soon', text: 'Due today' };
  if (days === 1) return { state: 'due-soon', text: 'Tomorrow' };
  if (days <= 7) return { state: 'due-soon', text: `In ${days} days` };
  return { state: 'upcoming', text: `Due ${shortDate(account.next_due_date)}` };
}

const cadence = (a) => (a.billing_mode === 'statement' ? 'Statements'
  : a.recurring === 'none' ? 'One-off'
  : { weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly', annually: 'Yearly' }[a.recurring] || a.recurring);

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

  if (!accounts) return <div className={error ? 'error-state' : 'loading-state'}>{error || 'Loading accounts…'}</div>;

  const owing = accounts.filter((a) => a.balance > 0);
  const totalBalance = owing.reduce((s, a) => s + a.balance, 0);
  const totalPastDue = accounts.reduce((s, a) => s + a.past_due, 0);
  const totalCredit = accounts.reduce((s, a) => s + Math.max(0, -a.balance), 0);
  const sorted = [...accounts].sort((a, b) => {
    // Accounts that are behind first, then by next due date.
    if ((b.past_due > 0) !== (a.past_due > 0)) return b.past_due > 0 ? 1 : -1;
    return (a.next_due_date || '9999').localeCompare(b.next_due_date || '9999');
  });

  return (
    <div className="accounts-view">
      <header className="page-head">
        <div>
          <h1 className="page-title">Accounts</h1>
          <p className="page-sub">Everyone you pay, and where each one stands.</p>
        </div>
        <div className="page-actions">
          <label className="checkbox-label">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            Show archived
          </label>
          <button className="btn-primary" onClick={() => setCreating(true)}><Plus size={15} strokeWidth={1.5} /> New account</button>
        </div>
      </header>

      <dl className="figures">
        <div><dt>Owed</dt><dd><Money value={totalBalance} /><small>{owing.length} account{owing.length === 1 ? '' : 's'}</small></dd></div>
        <div><dt>Past due</dt><dd className={totalPastDue > 0 ? 'overdue' : ''}><Money value={totalPastDue} /></dd></div>
        {totalCredit > 0 && <div><dt>Credit</dt><dd><Money value={totalCredit} /></dd></div>}
      </dl>

      {error && <div className="notice error accounts-error">{error}</div>}

      {creating && (
        <div className="accounts-create">
          <AccountSettingsForm isNew onSubmit={create} onCancel={() => setCreating(false)} />
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="panel"><p className="empty-state">No accounts yet. Adding a bill creates one automatically.</p></div>
      ) : (
        <div className="ledger-rows">
          {sorted.map((a) => {
            const due = dueInfo(a);
            const details = [
              cadence(a),
              a.category,
              a.open_bills.some((b) => b.status === 'partial') ? 'partly paid' : null,
              a.archived ? 'archived' : null,
            ].filter(Boolean);
            return (
              <button key={a.id} type="button" className={`account-row ${a.archived ? 'archived' : ''}`} onClick={() => onOpenAccount(a.id)}>
                <span className="account-row-name">
                  {a.name}
                  {a.account_ref && <span className="acct-ref">••{a.account_ref}</span>}
                  <small>{details.join(' · ')}</small>
                </span>
                <span className="account-row-flags">
                  {a.past_due > 0 && <span className="status-badge overdue">{fmt(a.past_due)} past due</span>}
                  {a.at_risk ? <span className="status-badge overdue" title="A past-due or disconnection notice arrived by email">At risk</span> : null}
                </span>
                <span className={`ledger-state ${due.state}`}>
                  {due.state !== 'quiet' && <i aria-hidden="true" />}{due.text}
                </span>
                <span className={`account-row-balance ${a.balance <= 0 ? 'settled' : ''}`}>
                  {a.balance < 0 ? <><Money value={-a.balance} /> credit</> : <Money value={a.balance} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AccountsView;
