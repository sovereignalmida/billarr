import { X } from 'lucide-react';
import React, { useState, useEffect } from 'react';
import { apiFetch } from '../utils/apiFetch';
import { fmt, formatDueDate } from '../utils/dates';
import { findAccountFor } from '../utils/ledger';
import './BillForm.css';

const daysApart = (a, b) => Math.abs(Math.round((Date.parse(a) - Date.parse(b)) / 86400000));
const shortDate = (d) => formatDueDate(d, { weekday: undefined, month: 'short' });

const BillForm = ({ bill, onSave, onCancel }) => {
  const [formData, setFormData] = useState({
    vendor: '',
    amount: '',
    due_date: '',
    account_info: '',
    payment_method: '',
    category: '',
    notes: '',
    recurring: 'none',
    reminder_days: 3,
    status: 'pending',
    auto_renew: false,
    cancellation_url: '',
    on_hold: false,
  });

  const [categories, setCategories] = useState([]);
  const [addingCategory, setAddingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');

  const [paymentMethods, setPaymentMethods] = useState([]);
  const [addingPaymentMethod, setAddingPaymentMethod] = useState(false);
  const [newPaymentMethodName, setNewPaymentMethodName] = useState('');

  const [vendors, setVendors] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [cycleMode, setCycleMode] = useState(null); // null = automatic
  const [includesPastDue, setIncludesPastDue] = useState(false);

  useEffect(() => {
    if (bill) {
      setFormData({
        vendor: bill.vendor || '',
        amount: bill.amount || '',
        due_date: bill.due_date || '',
        account_info: bill.account_info || '',
        payment_method: bill.payment_method || '',
        category: bill.category || '',
        notes: bill.notes || '',
        recurring: bill.recurring || 'none',
        reminder_days: bill.reminder_days || 3,
        status: bill.status || 'pending',
        auto_renew: !!bill.auto_renew,
        cancellation_url: bill.cancellation_url || '',
        on_hold: !!bill.on_hold,
      });
    }
  }, [bill]);

  useEffect(() => {
    apiFetch('/api/categories')
      .then(setCategories)
      .catch(() => {
        setCategories([
          { id: 'utilities', name: 'utilities' },
          { id: 'rent', name: 'rent' },
          { id: 'insurance', name: 'insurance' },
          { id: 'subscription', name: 'subscription' },
          { id: 'credit-card', name: 'credit-card' },
          { id: 'loan', name: 'loan' },
          { id: 'other', name: 'other' },
        ]);
      });

    apiFetch('/api/payment-methods')
      .then(setPaymentMethods)
      .catch(() => {
        setPaymentMethods([
          { id: 'credit-card', name: 'credit-card' },
          { id: 'debit-card', name: 'debit-card' },
          { id: 'bank-transfer', name: 'bank-transfer' },
          { id: 'cash', name: 'cash' },
        ]);
      });

    apiFetch('/api/vendors')
      .then(setVendors)
      .catch(() => setVendors([]));

    apiFetch('/api/accounts')
      .then(setAccounts)
      .catch(() => setAccounts([]));
  }, []);

  // New bill for an account that already has an unpaid bill: ask how they relate.
  const candidate = !bill && formData.recurring !== 'none'
    ? findAccountFor(accounts, formData.vendor, formData.account_info)
    : null;
  const matchedAccount = candidate && candidate.recurring !== 'none' && candidate.open_bills.length > 0
    ? candidate
    : null;
  const openBill = matchedAccount ? matchedAccount.open_bills[matchedAccount.open_bills.length - 1] : null;
  const autoMode = openBill && formData.due_date && daysApart(openBill.due_date, formData.due_date) <= 10 ? 'replace' : 'new';
  const effectiveMode = cycleMode || autoMode;
  const unpaid = matchedAccount ? matchedAccount.open_bills.reduce((s, b) => s + b.balance, 0) : 0;
  const carriedPastDue = openBill ? Number(openBill.past_due_amount || 0) : 0;

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    if (name === 'category' && value === '__new__') {
      setAddingCategory(true);
      return;
    }
    if (name === 'payment_method' && value === '__new__') {
      setAddingPaymentMethod(true);
      return;
    }
    setFormData(prev => ({ ...prev, [name]: type === 'checkbox' ? checked : value }));
  };

  const handleAddCategory = async () => {
    const name = newCategoryName.trim();
    if (!name) return;
    try {
      const created = await apiFetch('/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name })
      });
      setCategories(prev => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setFormData(prev => ({ ...prev, category: created.name }));
    } catch (err) {
      if (err.status === 409) setFormData(prev => ({ ...prev, category: name }));
    }
    setAddingCategory(false);
    setNewCategoryName('');
  };

  const handleAddPaymentMethod = async () => {
    const name = newPaymentMethodName.trim();
    if (!name) return;
    try {
      const created = await apiFetch('/api/payment-methods', {
        method: 'POST',
        body: JSON.stringify({ name })
      });
      setPaymentMethods(prev => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setFormData(prev => ({ ...prev, payment_method: created.name }));
    } catch (err) {
      if (err.status === 409) setFormData(prev => ({ ...prev, payment_method: name }));
    }
    setAddingPaymentMethod(false);
    setNewPaymentMethodName('');
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (matchedAccount) {
      onSave({ ...formData, account_id: matchedAccount.id, cycle_mode: effectiveMode, includes_past_due: includesPastDue });
    } else {
      onSave(formData);
    }
  };

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal-content" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{bill ? 'Edit bill' : 'New bill'}</h2>
          <button className="close-btn" onClick={onCancel} aria-label="Close"><X size={16} strokeWidth={1.5} /></button>
        </div>

        <form onSubmit={handleSubmit} className="bill-form">
          <div className="form-row">
            <div className="form-group">
              <label>Vendor</label>
              <input
                type="text"
                name="vendor"
                value={formData.vendor}
                onChange={handleChange}
                required
                placeholder="Electric Company"
                list="vendor-suggestions"
                autoComplete="off"
              />
              <datalist id="vendor-suggestions">
                {vendors.map(v => <option key={v} value={v} />)}
              </datalist>
            </div>

            <div className="form-group">
              <label>Amount</label>
              <input
                type="number"
                name="amount"
                value={formData.amount}
                onChange={handleChange}
                required
                step="0.01"
                min="0"
                placeholder="0.00"
              />
            </div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label>Due date</label>
              <input
                type="date"
                name="due_date"
                value={formData.due_date}
                onChange={handleChange}
                required
              />
            </div>

            <div className="form-group">
              <label>Category</label>
              {!addingCategory ? (
                <select name="category" value={formData.category} onChange={handleChange}>
                  <option value="">No category</option>
                  {categories.map(cat => (
                    <option key={cat.id} value={cat.name}>{cat.name}</option>
                  ))}
                  <option value="__new__">New category…</option>
                </select>
              ) : (
                <div className="category-add-row">
                  <input
                    autoFocus
                    type="text"
                    value={newCategoryName}
                    onChange={e => setNewCategoryName(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), handleAddCategory())}
                    placeholder="New category name"
                  />
                  <button type="button" className="btn-secondary" onClick={handleAddCategory}>Add</button>
                  <button type="button" className="icon-btn" aria-label="Cancel" onClick={() => { setAddingCategory(false); setNewCategoryName(''); }}><X size={15} strokeWidth={1.5} /></button>
                </div>
              )}
            </div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label>Payment method</label>
              {!addingPaymentMethod ? (
                <select name="payment_method" value={formData.payment_method} onChange={handleChange}>
                  <option value="">None</option>
                  {paymentMethods.map(pm => (
                    <option key={pm.id} value={pm.name}>{pm.name}</option>
                  ))}
                  <option value="__new__">New payment method…</option>
                </select>
              ) : (
                <div className="category-add-row">
                  <input
                    autoFocus
                    type="text"
                    value={newPaymentMethodName}
                    onChange={e => setNewPaymentMethodName(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), handleAddPaymentMethod())}
                    placeholder="New payment method"
                  />
                  <button type="button" className="btn-secondary" onClick={handleAddPaymentMethod}>Add</button>
                  <button type="button" className="icon-btn" aria-label="Cancel" onClick={() => { setAddingPaymentMethod(false); setNewPaymentMethodName(''); }}><X size={15} strokeWidth={1.5} /></button>
                </div>
              )}
            </div>

            <div className="form-group">
              <label>Recurring</label>
              <select name="recurring" value={formData.recurring} onChange={handleChange}>
                <option value="none">Doesn't repeat</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
                <option value="quarterly">Quarterly</option>
                <option value="annually">Yearly</option>
              </select>
            </div>
          </div>

          {matchedAccount && (
            <div className="cycle-notice">
              <p>
                <strong>{matchedAccount.name}</strong> already has an open bill:{' '}
                {fmt(openBill.balance)} due {shortDate(openBill.due_date)}
                {unpaid > 0 && openBill.balance !== unpaid && ` (${fmt(unpaid)} unpaid in total)`}.
              </p>
              <label className="checkbox-label">
                <input type="radio" name="cycle_mode" checked={effectiveMode === 'replace'} onChange={() => setCycleMode('replace')} />
                Same bill: update it with this amount and date
              </label>
              <label className="checkbox-label">
                <input type="radio" name="cycle_mode" checked={effectiveMode === 'new'} onChange={() => setCycleMode('new')} />
                Next bill: carry the unpaid {fmt(unpaid)} into it
              </label>
              {(effectiveMode === 'new' || carriedPastDue > 0) && (
                <label className="checkbox-label">
                  <input type="checkbox" checked={includesPastDue} onChange={(e) => setIncludesPastDue(e.target.checked)} />
                  The amount I entered already includes the {fmt(effectiveMode === 'new' ? unpaid : carriedPastDue)} past due
                </label>
              )}
            </div>
          )}

          <div className="form-group">
            <label>Account info</label>
            <input
              type="text"
              name="account_info"
              value={formData.account_info}
              onChange={handleChange}
              placeholder="Account number or other details"
            />
          </div>

          <div className="form-row">
            <div className="form-group">
              <label>Reminder (days before)</label>
              <input
                type="number"
                name="reminder_days"
                value={formData.reminder_days}
                onChange={handleChange}
                min="0"
                max="30"
              />
            </div>

            <div className="form-group">
              <label>Status</label>
              <select name="status" value={formData.status} onChange={handleChange}>
                <option value="pending">Pending</option>
                <option value="paid">Paid</option>
                <option value="overdue">Overdue</option>
                {formData.status === 'partial' && <option value="partial">Partly paid</option>}
                {formData.status === 'rolled_over' && <option value="rolled_over">Rolled over</option>}
              </select>
            </div>
          </div>

          {formData.recurring !== 'none' && (
            <div className="form-row">
              <div className="form-group form-group-checkbox">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    name="auto_renew"
                    checked={formData.auto_renew}
                    onChange={handleChange}
                  />
                  Auto-renews
                </label>
              </div>
              <div className="form-group">
                <label>Cancellation page</label>
                <input
                  type="url"
                  name="cancellation_url"
                  value={formData.cancellation_url}
                  onChange={handleChange}
                  placeholder="https://"
                />
              </div>
            </div>
          )}

          {formData.recurring !== 'none' && (
            <div className="form-row">
              <div className="form-group form-group-checkbox">
                <label className="checkbox-label" title="Pause this recurring series — no future occurrences will be projected until you uncheck this">
                  <input
                    type="checkbox"
                    name="on_hold"
                    checked={formData.on_hold}
                    onChange={handleChange}
                  />
                  On hold (pause future occurrences)
                </label>
              </div>
            </div>
          )}

          <div className="form-group">
            <label>Notes</label>
            <textarea
              name="notes"
              value={formData.notes}
              onChange={handleChange}
              rows="3"
              placeholder="Anything worth remembering"
            />
          </div>

          <div className="form-actions">
            <button type="button" className="btn-secondary" onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              {bill ? 'Save changes' : 'Add bill'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default BillForm;
