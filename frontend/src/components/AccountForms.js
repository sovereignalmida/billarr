import React, { useState } from 'react';
import { todayISO } from '../utils/ledger';

const RECURRING = ['none', 'weekly', 'monthly', 'quarterly', 'annually'];

const toNumberOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

/** Record money sent to an account. Defaults to paying the full balance today. */
export function PaymentForm({ account, defaultAmount, billId, onSubmit, onCancel, busy }) {
  const [form, setForm] = useState({
    amount: defaultAmount > 0 ? defaultAmount.toFixed(2) : '',
    paid_on: todayISO(),
    payment_method: account?.payment_method || '',
    confirmation: '',
  });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = (e) => {
    e.preventDefault();
    onSubmit({
      amount: Number(form.amount),
      paid_on: form.paid_on,
      payment_method: form.payment_method || null,
      confirmation: form.confirmation || null,
      ...(billId ? { bill_id: billId } : {}),
    });
  };

  return (
    <form className="ledger-form" onSubmit={submit}>
      <h4>Record a payment</h4>
      <div className="form-row">
        <div className="form-group">
          <label>Amount *</label>
          <input type="number" step="0.01" min="0.01" required value={form.amount} onChange={set('amount')} autoFocus />
        </div>
        <div className="form-group">
          <label>Paid on *</label>
          <input type="date" required value={form.paid_on} onChange={set('paid_on')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Payment method</label>
          <input type="text" value={form.payment_method} onChange={set('payment_method')} placeholder="e.g. debit-card" />
        </div>
        <div className="form-group">
          <label>Confirmation #</label>
          <input type="text" value={form.confirmation} onChange={set('confirmation')} />
        </div>
      </div>
      <p className="ledger-hint">
        Less than the balance is recorded as a partial payment. More than the balance is kept as credit for the next bill.
      </p>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>Save payment</button>
      </div>
    </form>
  );
}

/** Copy the numbers from a vendor statement. Only dates and total due are required. */
export function StatementForm({ onSubmit, onCancel, busy }) {
  const [more, setMore] = useState(false);
  const [form, setForm] = useState({
    statement_date: todayISO(), due_date: '', total_due: '',
    past_due_amount: '', new_charges: '', fees: '', minimum_due: '', previous_balance: '', payments_received: '',
  });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = (e) => {
    e.preventDefault();
    const out = { statement_date: form.statement_date, due_date: form.due_date, total_due: Number(form.total_due) };
    for (const k of ['past_due_amount', 'new_charges', 'fees', 'minimum_due', 'previous_balance', 'payments_received']) {
      out[k] = toNumberOrNull(form[k]);
    }
    onSubmit(out);
  };

  const moneyField = (key, label) => (
    <div className="form-group">
      <label>{label}</label>
      <input type="number" step="0.01" value={form[key]} onChange={set(key)} />
    </div>
  );

  return (
    <form className="ledger-form" onSubmit={submit}>
      <h4>New statement</h4>
      <div className="form-row">
        <div className="form-group">
          <label>Statement date *</label>
          <input type="date" required value={form.statement_date} onChange={set('statement_date')} />
        </div>
        <div className="form-group">
          <label>Due date *</label>
          <input type="date" required value={form.due_date} onChange={set('due_date')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Total amount due *</label>
          <input type="number" step="0.01" required value={form.total_due} onChange={set('total_due')} />
          <small>The full amount on the statement, including anything past due.</small>
        </div>
        {moneyField('past_due_amount', 'Past due')}
      </div>
      {more ? (
        <>
          <div className="form-row">
            {moneyField('new_charges', 'New charges')}
            {moneyField('fees', 'Fees / late fees')}
          </div>
          <div className="form-row">
            {moneyField('previous_balance', 'Previous balance')}
            {moneyField('payments_received', 'Payments received')}
          </div>
          <div className="form-row">
            {moneyField('minimum_due', 'Minimum due')}
            <div className="form-group" />
          </div>
        </>
      ) : (
        <button type="button" className="link-btn" onClick={() => setMore(true)}>+ More statement fields</button>
      )}
      <p className="ledger-hint">
        This replaces the account's open bill with the statement total, so any unpaid balance isn't counted twice.
        After this, the account follows statements instead of a fixed amount.
      </p>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>Save statement</button>
      </div>
    </form>
  );
}

/** Account defaults: name, cadence, how amounts are set. */
export function AccountSettingsForm({ account, onSubmit, onCancel, busy, isNew = false }) {
  const [form, setForm] = useState({
    name: account?.name || '',
    vendor: account?.vendor || '',
    account_info: account?.account_info || '',
    category: account?.category || '',
    payment_method: account?.payment_method || '',
    recurring: account?.recurring || 'monthly',
    billing_mode: account?.billing_mode || 'fixed',
    expected_amount: account?.expected_amount ?? '',
    reminder_days: account?.reminder_days ?? 3,
    notes: account?.notes || '',
    first_due_date: '',
  });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = (e) => {
    e.preventDefault();
    onSubmit({
      ...form,
      vendor: form.vendor || form.name,
      expected_amount: toNumberOrNull(form.expected_amount),
      reminder_days: Number(form.reminder_days),
    });
  };

  return (
    <form className="ledger-form" onSubmit={submit}>
      <h4>{isNew ? 'New account' : 'Account settings'}</h4>
      <div className="form-row">
        <div className="form-group">
          <label>Name *</label>
          <input type="text" required value={form.name} onChange={set('name')} autoFocus={isNew} />
        </div>
        <div className="form-group">
          <label>Account info</label>
          <input type="text" value={form.account_info} onChange={set('account_info')} placeholder="e.g. ending 4821" />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Category</label>
          <input type="text" value={form.category} onChange={set('category')} />
        </div>
        <div className="form-group">
          <label>Payment method</label>
          <input type="text" value={form.payment_method} onChange={set('payment_method')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Repeats</label>
          <select value={form.recurring} onChange={set('recurring')}>
            {RECURRING.map((r) => <option key={r} value={r}>{r === 'none' ? 'One-off' : r}</option>)}
          </select>
        </div>
        <div className="form-group">
          <label>Amount comes from</label>
          <select value={form.billing_mode} onChange={set('billing_mode')}>
            <option value="fixed">A fixed amount (subscriptions, rent)</option>
            <option value="statement">Each statement (utilities, cards)</option>
          </select>
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>{form.billing_mode === 'fixed' ? 'Amount each cycle' : 'Typical amount'}</label>
          <input type="number" step="0.01" min="0" value={form.expected_amount} onChange={set('expected_amount')} />
          {form.billing_mode === 'fixed' && <small>New bills open automatically at this amount.</small>}
        </div>
        <div className="form-group">
          <label>Reminder (days before)</label>
          <input type="number" min="0" max="30" value={form.reminder_days} onChange={set('reminder_days')} />
        </div>
      </div>
      {isNew && form.billing_mode === 'fixed' && (
        <div className="form-row">
          <div className="form-group">
            <label>First due date</label>
            <input type="date" value={form.first_due_date} onChange={set('first_due_date')} />
            <small>Opens the first bill. Leave empty to add one later.</small>
          </div>
          <div className="form-group" />
        </div>
      )}
      <div className="form-group">
        <label>Notes</label>
        <textarea rows="2" value={form.notes} onChange={set('notes')} />
      </div>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>{isNew ? 'Create account' : 'Save'}</button>
      </div>
    </form>
  );
}
