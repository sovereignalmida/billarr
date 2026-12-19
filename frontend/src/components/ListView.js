import React, { useState } from 'react';
import { fmt } from '../utils/dates';
import { isOpen, balanceOf, statusLabel, displayStatus, todayISO, pastDueLeft } from '../utils/ledger';

const INITIAL_FILTER = {
  status: '', category: '', paymentMethod: '', sortBy: 'due_date', sortDir: 'asc'
};

const ListView = ({ bills, selectedBill, onBillClick }) => {
  const [filter, setFilter] = useState(INITIAL_FILTER);

  const setField = (field, value) => setFilter(f => ({ ...f, [field]: value }));
  const hasActiveFilter = filter.status || filter.category || filter.paymentMethod;

  const today = todayISO();
  const filtered = bills
    // Rolled-over bills are folded into a newer bill; only show them on request.
    .filter(b => filter.status === 'rolled_over' || b.status !== 'rolled_over')
    .filter(b => !filter.status      || displayStatus(b, today) === filter.status)
    .filter(b => !filter.category    || b.category        === filter.category)
    .filter(b => !filter.paymentMethod || b.payment_method === filter.paymentMethod)
    .sort((a, b) => {
      let av = a[filter.sortBy], bv = b[filter.sortBy];
      if (filter.sortBy === 'amount') { av = Number(av); bv = Number(bv); }
      if (av < bv) return filter.sortDir === 'asc' ? -1 : 1;
      if (av > bv) return filter.sortDir === 'asc' ?  1 : -1;
      return 0;
    });

  const uniqueSorted = (arr) => [...new Set(arr.filter(Boolean))].sort();

  return (
    <div className="list-view">
      <div className="list-filters">
        <select value={filter.status} onChange={e => setField('status', e.target.value)}>
          <option value="">All Statuses</option>
          <option value="pending">Pending</option>
          <option value="paid">Paid</option>
          <option value="overdue">Overdue</option>
          <option value="partial">Partly paid</option>
          <option value="rolled_over">Rolled over</option>
        </select>

        <select value={filter.category} onChange={e => setField('category', e.target.value)}>
          <option value="">All Categories</option>
          {uniqueSorted(bills.map(b => b.category)).map(c => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>

        <select value={filter.paymentMethod} onChange={e => setField('paymentMethod', e.target.value)}>
          <option value="">All Payment Methods</option>
          {uniqueSorted(bills.map(b => b.payment_method)).map(m => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>

        <select
          value={`${filter.sortBy}:${filter.sortDir}`}
          onChange={e => {
            const [sortBy, sortDir] = e.target.value.split(':');
            setFilter(f => ({ ...f, sortBy, sortDir }));
          }}
        >
          <option value="due_date:asc">Due Date ↑</option>
          <option value="due_date:desc">Due Date ↓</option>
          <option value="amount:asc">Amount ↑</option>
          <option value="amount:desc">Amount ↓</option>
          <option value="vendor:asc">Vendor A–Z</option>
          <option value="vendor:desc">Vendor Z–A</option>
        </select>

        {hasActiveFilter && (
          <button
            className="btn-clear-filters"
            onClick={() => setFilter(f => ({ ...f, status: '', category: '', paymentMethod: '' }))}
          >
            Clear filters
          </button>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          <p>{bills.length === 0 ? 'No bills yet. Create your first one!' : 'No bills match the current filters.'}</p>
        </div>
      ) : (
        <div className="bills-list">
          {filtered.map(bill => (
            <div
              key={bill.id}
              className={`bill-card ${selectedBill?.id === bill.id ? 'selected' : ''}`}
              onClick={() => onBillClick(bill)}
            >
              <div className="bill-card-header">
                <h3>{bill.vendor}</h3>
                {bill.on_hold && <span className="status-badge on-hold">on hold</span>}
                {bill.snoozed_until && bill.snoozed_until >= today && (
                  <span className="status-badge snoozed" title={`Snoozed until ${bill.snoozed_until}`}>😴 snoozed</span>
                )}
                <span className={`status-badge ${displayStatus(bill, today)}`}>{statusLabel(displayStatus(bill, today))}</span>
              </div>
              <div className="bill-card-body">
                <p className="amount">
                  {fmt(isOpen(bill) ? balanceOf(bill) : bill.amount)}
                  {pastDueLeft(bill) > 0.005 && (
                    <span className="pastdue-chip">{fmt(pastDueLeft(bill))} past due</span>
                  )}
                </p>
                <p className="due-date">Due: {new Date(bill.due_date + 'T00:00:00').toLocaleDateString()}</p>
                {bill.category       && <span className="category-tag">{bill.category}</span>}
                {bill.payment_method && <span className="category-tag">{bill.payment_method}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default ListView;
