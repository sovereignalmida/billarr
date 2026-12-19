import React, { useState, useEffect, useCallback } from 'react';
import { getDaysUntilDue, formatDueDate, fmt } from '../utils/dates';
import { apiFetch } from '../utils/apiFetch';
import { isOpen, statusLabel, balanceOf, pastDueLeft } from '../utils/ledger';
import { PaymentForm } from './AccountForms';
import './BillDetails.css';
import './AccountsView.css';

const BillDetails = ({ bill: initialBill, onClose, onEdit, onDelete, onChanged, onOpenAccount, onAuthError }) => {
  const [bill, setBill] = useState(initialBill);
  const [paying, setPaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      setBill(await apiFetch(`/api/bills/${initialBill.id}`));
    } catch (err) {
      if (err.status === 401) onAuthError?.();
    }
  }, [initialBill.id, onAuthError]);

  useEffect(() => { load(); }, [load]);

  const act = async (fn) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setPaying(false);
      await load();
      onChanged?.();
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const markPaid = () => act(() => apiFetch(`/api/bills/${bill.id}/pay`, { method: 'POST', body: '{}' }));
  const recordPayment = (data) => act(() => apiFetch(`/api/accounts/${bill.account_id}/payments`, {
    method: 'POST', body: JSON.stringify(data),
  }));

  const daysUntil = getDaysUntilDue(bill.due_date);
  const open = isOpen(bill);
  const balance = balanceOf(bill);
  const pastDue = Number(bill.past_due_amount || 0);
  const shownStatus = open && daysUntil < 0 && bill.status !== 'partial' ? 'overdue' : bill.status;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content bill-details" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Bill Details</h2>
          <button className="close-btn" onClick={onClose}>×</button>
        </div>

        <div className="details-content">
          <div className="detail-header">
            <h3 className="vendor-name">{bill.vendor}</h3>
            <div className="amount-display">{fmt(open ? balance : bill.amount)}</div>
            {open && (pastDue > 0 || bill.amount_paid > 0) && (
              <div className="amount-breakdown">
                {pastDue > 0 && <span>{fmt(bill.amount - pastDue)} this bill + {fmt(pastDue)} carried in</span>}
                {pastDueLeft(bill) > 0.005 && <span><strong>{fmt(pastDueLeft(bill))} still past due</strong></span>}
                {bill.amount_paid > 0 && <span>{fmt(bill.amount_paid)} of {fmt(bill.amount)} paid</span>}
              </div>
            )}
          </div>

          {bill.status === 'rolled_over' && (
            <div className="ledger-hint rolled-note">
              This bill wasn't paid by its due date, so its balance was carried into the next bill for this account.
            </div>
          )}

          {error && <div className="ledger-error">{error}</div>}

          <div className={`status-banner ${shownStatus}`}>
            <span className="status-text">{statusLabel(shownStatus).toUpperCase()}</span>
            {daysUntil >= 0 && open && (
              <span className="days-until">
                {daysUntil === 0 ? 'Due today' : `Due in ${daysUntil} day${daysUntil !== 1 ? 's' : ''}`}
              </span>
            )}
            {daysUntil < 0 && open && (
              <span className="days-until overdue-text">
                {Math.abs(daysUntil)} day{Math.abs(daysUntil) !== 1 ? 's' : ''} overdue
              </span>
            )}
          </div>

          <div className="detail-grid">
            <div className="detail-item">
              <label>Due Date</label>
              <p>{formatDueDate(bill.due_date)}</p>
            </div>

            {bill.category && (
              <div className="detail-item">
                <label>Category</label>
                <p className="category-badge">{bill.category}</p>
              </div>
            )}

            {bill.payment_method && (
              <div className="detail-item">
                <label>Payment Method</label>
                <p>{bill.payment_method}</p>
              </div>
            )}

            {bill.recurring && bill.recurring !== 'none' && (
              <div className="detail-item">
                <label>Recurring</label>
                <p>{bill.recurring}</p>
              </div>
            )}

            {bill.account_info && (
              <div className="detail-item full-width">
                <label>Account Info</label>
                <p>{bill.account_info}</p>
              </div>
            )}

            {bill.notes && (
              <div className="detail-item full-width">
                <label>Notes</label>
                <p className="notes-text">{bill.notes}</p>
              </div>
            )}

            <div className="detail-item">
              <label>Reminder</label>
              <p>{bill.reminder_days} day{bill.reminder_days !== 1 ? 's' : ''} before due date</p>
            </div>

            {bill.absorbed?.length > 0 && (
              <div className="detail-item full-width">
                <label>Carried in from</label>
                <p>{bill.absorbed.map((a) => `${formatDueDate(a.due_date, { weekday: undefined, month: 'short' })} (${fmt(a.amount)})`).join(', ')}</p>
              </div>
            )}

            {bill.payments?.length > 0 && (
              <div className="detail-item full-width">
                <label>Payments</label>
                {bill.payments.map((p) => (
                  <p key={p.id}>
                    {fmt(p.amount)} on {formatDueDate(p.paid_on, { weekday: undefined, month: 'short' })}
                    {p.payment_method ? ` · ${p.payment_method}` : ''}
                  </p>
                ))}
              </div>
            )}
          </div>

          {paying && (
            <div className="bill-pay-form">
              <PaymentForm
                account={{ payment_method: bill.payment_method }}
                defaultAmount={balance}
                billId={bill.id}
                busy={busy}
                onCancel={() => setPaying(false)}
                onSubmit={recordPayment}
              />
            </div>
          )}
        </div>

        <div className="details-actions">
          <button className="btn-danger" onClick={() => onDelete(bill.id)}>
            Delete
          </button>
          {bill.account_id && onOpenAccount && (
            <button className="btn-secondary" onClick={() => onOpenAccount(bill.account_id)}>
              Account
            </button>
          )}
          <button className="btn-secondary" onClick={() => onEdit(bill)}>
            Edit
          </button>
          {open && !paying && (
            <>
              <button className="btn-secondary" onClick={() => setPaying(true)} disabled={busy}>
                Partial payment
              </button>
              <button className="btn-primary" onClick={markPaid} disabled={busy}>
                Mark paid {fmt(balance)}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default BillDetails;
