import React, { useState, useId } from 'react';
import { todayISO } from '../utils/ledger';

const RECURRING = ['none', 'weekly', 'monthly', 'quarterly', 'annually'];

const toNumberOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

/** Record money sent to an account. Defaults to paying the full balance today. */
export function PaymentForm({ account, defaultAmount, billId, onSubmit, onCancel, busy, initial = {}, submitLabel = 'Save payment' }) {
  const uid = useId();
  const [form, setForm] = useState({
    amount: defaultAmount > 0 ? defaultAmount.toFixed(2) : '',
    paid_on: todayISO(),
    payment_method: account?.payment_method || '',
    confirmation: '',
    ...Object.fromEntries(Object.entries(initial).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])),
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
          <label htmlFor={`${uid}-f1`}>Amount</label>
          <input id={`${uid}-f1`} type="number" step="0.01" min="0.01" required value={form.amount} onChange={set('amount')} autoFocus />
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f2`}>Paid on</label>
          <input id={`${uid}-f2`} type="date" required value={form.paid_on} onChange={set('paid_on')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f3`}>Payment method</label>
          <input id={`${uid}-f3`} type="text" value={form.payment_method} onChange={set('payment_method')} placeholder="e.g. debit-card" />
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f4`}>Confirmation #</label>
          <input id={`${uid}-f4`} type="text" value={form.confirmation} onChange={set('confirmation')} />
        </div>
      </div>
      <p className="ledger-hint">
        Less than the balance is recorded as a partial payment. More than the balance is kept as credit for the next bill.
      </p>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>{submitLabel}</button>
      </div>
    </form>
  );
}

/** Copy the numbers from a vendor statement. Only dates and total due are required. */
export function StatementForm({ onSubmit, onCancel, busy, initial = {}, submitLabel = 'Save statement' }) {
  const uid = useId();
  const [more, setMore] = useState(false);
  const [form, setForm] = useState({
    statement_date: todayISO(), due_date: '', total_due: '',
    past_due_amount: '', new_charges: '', fees: '', minimum_due: '', previous_balance: '', payments_received: '',
    ...Object.fromEntries(Object.entries(initial).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])),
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
      <label htmlFor={`${uid}-${key}`}>{label}</label>
      <input id={`${uid}-${key}`} type="number" step="0.01" value={form[key]} onChange={set(key)} />
    </div>
  );

  return (
    <form className="ledger-form" onSubmit={submit}>
      <h4>New statement</h4>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f6`}>Statement date</label>
          <input id={`${uid}-f6`} type="date" required value={form.statement_date} onChange={set('statement_date')} />
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f7`}>Due date</label>
          <input id={`${uid}-f7`} type="date" required value={form.due_date} onChange={set('due_date')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f8`}>Total amount due</label>
          <input id={`${uid}-f8`} type="number" step="0.01" required value={form.total_due} onChange={set('total_due')} />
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
        <button type="button" className="link-btn" onClick={() => setMore(true)}>More statement fields</button>
      )}
      <p className="ledger-hint">
        This replaces the account's open bill with the statement total, so any unpaid balance isn't counted twice.
        After this, the account follows statements instead of a fixed amount.
      </p>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>{submitLabel}</button>
      </div>
    </form>
  );
}

/** Account defaults: name, cadence, how amounts are set. */
export function AccountSettingsForm({ account, onSubmit, onCancel, busy, isNew = false }) {
  const uid = useId();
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
    late_fee: account?.late_fee ?? '',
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
      late_fee: toNumberOrNull(form.late_fee),
    });
  };

  return (
    <form className="ledger-form" onSubmit={submit}>
      <h4>{isNew ? 'New account' : 'Account settings'}</h4>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f9`}>Name</label>
          <input id={`${uid}-f9`} type="text" required value={form.name} onChange={set('name')} autoFocus={isNew} />
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f10`}>Account info</label>
          <input id={`${uid}-f10`} type="text" value={form.account_info} onChange={set('account_info')} placeholder="e.g. ending 4821" />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f11`}>Category</label>
          <input id={`${uid}-f11`} type="text" value={form.category} onChange={set('category')} />
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f12`}>Payment method</label>
          <input id={`${uid}-f12`} type="text" value={form.payment_method} onChange={set('payment_method')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f13`}>Repeats</label>
          <select id={`${uid}-f13`} value={form.recurring} onChange={set('recurring')}>
            {RECURRING.map((r) => <option key={r} value={r}>{r === 'none' ? 'One-off' : r}</option>)}
          </select>
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f14`}>Amount comes from</label>
          <select id={`${uid}-f14`} value={form.billing_mode} onChange={set('billing_mode')}>
            <option value="fixed">A fixed amount (subscriptions, rent)</option>
            <option value="statement">Each statement (utilities, cards)</option>
          </select>
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f15`}>{form.billing_mode === 'fixed' ? 'Amount each cycle' : 'Typical amount'}</label>
          <input id={`${uid}-f15`} type="number" step="0.01" min="0" value={form.expected_amount} onChange={set('expected_amount')} />
          {form.billing_mode === 'fixed' && <small>New bills open automatically at this amount.</small>}
        </div>
        <div className="form-group">
          <label htmlFor={`${uid}-f16`}>Reminder (days before)</label>
          <input id={`${uid}-f16`} type="number" min="0" max="30" value={form.reminder_days} onChange={set('reminder_days')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor={`${uid}-f19`}>Late fee</label>
          <input id={`${uid}-f19`} type="number" step="0.01" min="0" value={form.late_fee} onChange={set('late_fee')} placeholder="None" />
          <small>Charged once if a bill goes past due. Stretch uses it to rank bills.</small>
        </div>
        <div className="form-group" />
      </div>
      {isNew && form.billing_mode === 'fixed' && (
        <div className="form-row">
          <div className="form-group">
            <label htmlFor={`${uid}-f17`}>First due date</label>
            <input id={`${uid}-f17`} type="date" value={form.first_due_date} onChange={set('first_due_date')} />
            <small>Opens the first bill. Leave empty to add one later.</small>
          </div>
          <div className="form-group" />
        </div>
      )}
      <div className="form-group">
        <label htmlFor={`${uid}-f18`}>Notes</label>
        <textarea id={`${uid}-f18`} rows="2" value={form.notes} onChange={set('notes')} />
      </div>
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>{isNew ? 'Create account' : 'Save'}</button>
      </div>
    </form>
  );
}
