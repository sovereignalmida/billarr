import { X } from 'lucide-react';
import React, { useState, useEffect, useCallback } from 'react';
import { formatDueDate, fmt } from '../utils/dates';
import { apiFetch } from '../utils/apiFetch';
import { isOpen, balanceOf, pastDueLeft, todayISO } from '../utils/ledger';
import { dueState, stateLabel } from '../utils/billState';
import Money from './Money';
import { PaymentForm } from './AccountForms';
import './BillDetails.css';
import './AccountsView.css';

const BillDetails = ({ bill: initialBill, onClose, onEdit, onDelete, onChanged, onPaid, onOpenAccount, onAuthError }) => {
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

  // Mark paid closes the dialog; App confirms it with a toast that can undo it.
  const markPaid = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await apiFetch(`/api/bills/${bill.id}/pay`, { method: 'POST', body: '{}' });
      onChanged?.();
      onPaid?.(bill, balanceOf(bill), result);
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
      setBusy(false);
    }
  };
  const recordPayment = (data) => act(() => apiFetch(`/api/accounts/${bill.account_id}/payments`, {
    method: 'POST', body: JSON.stringify(data),
  }));

  const todayStr = todayISO();
  const open = isOpen(bill);
  const balance = balanceOf(bill);
  const pastDue = Number(bill.past_due_amount || 0);
  const state = dueState(bill, todayStr);
  const short = (d) => formatDueDate(d, { weekday: undefined, month: 'short' });
  const cadence = { weekly: 'Weekly', monthly: 'Monthly', quarterly: 'Quarterly', annually: 'Yearly' }[bill.recurring];

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content bill-details" role="dialog" aria-modal="true" aria-labelledby="bill-details-title" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 id="bill-details-title">{bill.vendor}</h2>
          <button className="close-btn" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.5} /></button>
        </div>

        <div className="details-content">
          <div className="detail-head">
            <div className={`detail-amount ${state}`}><Money value={open ? balance : bill.amount} /></div>
            <span className={`ledger-state ${state}`}>
              {state === 'paid' ? <><span className="tick" aria-hidden="true">✓</span> Paid</> : <><i aria-hidden="true" />{stateLabel(bill, todayStr)}</>}
            </span>
          </div>
          {open && (pastDue > 0 || bill.amount_paid > 0) && (
            <p className="amount-breakdown">
              {pastDue > 0 && <span>{fmt(bill.amount - pastDue)} this bill + {fmt(pastDue)} carried in.</span>}
              {pastDueLeft(bill) > 0.005 && <span className="still-past-due">{fmt(pastDueLeft(bill))} still past due.</span>}
              {bill.amount_paid > 0 && <span>{fmt(bill.amount_paid)} of {fmt(bill.amount)} paid.</span>}
            </p>
          )}

          {bill.status === 'rolled_over' && (
            <p className="notice">
              This bill wasn't paid by its due date, so its balance was carried into the next bill for this account.
            </p>
          )}

          {error && <div className="notice error">{error}</div>}

          <dl className="detail-list">
            <div><dt>Due</dt><dd>{formatDueDate(bill.due_date)}</dd></div>
            {bill.category && <div><dt>Category</dt><dd>{bill.category}</dd></div>}
            {bill.payment_method && <div><dt>Payment method</dt><dd>{bill.payment_method}</dd></div>}
            {cadence && <div><dt>Repeats</dt><dd>{cadence}{bill.on_hold ? ' (on hold)' : ''}</dd></div>}
            <div><dt>Reminder</dt><dd>{bill.reminder_days} day{bill.reminder_days !== 1 ? 's' : ''} before</dd></div>
            {bill.account_info && <div><dt>Account info</dt><dd className="mono">{bill.account_info}</dd></div>}
            {bill.absorbed?.length > 0 && (
              <div><dt>Carried in from</dt><dd>{bill.absorbed.map((a) => `${short(a.due_date)} (${fmt(a.amount)})`).join(', ')}</dd></div>
            )}
            {bill.payments?.length > 0 && (
              <div>
                <dt>Payments</dt>
                <dd>
                  {bill.payments.map((p) => (
                    <span key={p.id} className="detail-payment">
                      <Money value={p.amount} /> on {short(p.paid_on)}{p.payment_method ? ` · ${p.payment_method}` : ''}
                    </span>
                  ))}
                </dd>
              </div>
            )}
            {bill.notes && <div className="wide"><dt>Notes</dt><dd className="notes-text">{bill.notes}</dd></div>}
          </dl>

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
          <button className="btn-ghost danger" onClick={() => onDelete(bill.id)}>Delete</button>
          <span className="spacer" />
          {bill.account_id && onOpenAccount && (
            <button className="btn-secondary" onClick={() => onOpenAccount(bill.account_id)}>Account</button>
          )}
          <button className="btn-secondary" onClick={() => onEdit(bill)}>Edit</button>
          {open && !paying && (
            <>
              <button className="btn-secondary" onClick={() => setPaying(true)} disabled={busy}>Part payment</button>
              <button className="btn-primary" onClick={markPaid} disabled={busy}>Mark paid</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default BillDetails;
