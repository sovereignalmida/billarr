import React, { useId, useMemo, useState } from 'react';
import Money from './Money';
import { buildPlans } from '../utils/stretch';
import { stateLabel, dueState, daysBetween } from '../utils/billState';
import { apiFetch } from '../utils/apiFetch';
import './Stretch.css';

const shortDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function whenLabel(item, todayStr) {
  if (item.carried) {
    const days = daysBetween(item.date, todayStr);
    const age = days > 0 ? ` ${days} day${days === 1 ? '' : 's'}` : '';
    return `Past due${age}, carried to ${shortDate(item.bill.due_date)}`;
  }
  const bill = item.bill;
  return dueState(bill, todayStr) === 'upcoming' ? `Due ${shortDate(bill.due_date)}` : stateLabel(bill, todayStr);
}

/**
 * Stretch: "I have $___" and four plans side by side for spending it on the
 * bills that are overdue or due this month. "Pay these" records the plan's
 * payments; the toast's Undo (in App) takes them all back.
 */
export default function Stretch({ bills, todayStr, apiUrl, onAuthError, onPaid }) {
  const uid = useId();
  const [amount, setAmount] = useState('');
  const [partial, setPartial] = useState(false);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const value = Number(amount);
  const budget = Number.isFinite(value) && value > 0 ? value : 0;
  const result = useMemo(() => buildPlans(bills, budget, { partial, todayStr }), [bills, budget, partial, todayStr]);
  if (!result.count) return null;

  const pay = async (plan) => {
    setBusy(plan.key);
    setError(null);
    try {
      const res = await apiFetch(`${apiUrl}/api/stretch/pay`, {
        method: 'POST',
        body: JSON.stringify({ payments: plan.items.map((i) => ({ bill_id: i.bill.id, amount: i.amount })) }),
      });
      setAmount('');
      onPaid(plan, res);
    } catch (err) {
      if (err.status === 401) onAuthError();
      else setError(err.message);
    } finally {
      setBusy(null);
    }
  };

  // When the money covers everything, one plan is the whole answer.
  const plans = result.coversAll ? [{ ...result.plans[0], title: 'Pay everything', blurb: 'Covers everything overdue or due this month.' }] : result.plans;

  return (
    <section className="stretch" aria-labelledby={`${uid}-title`}>
      <div className="stretch-bar">
        <h2 id={`${uid}-title`}>Stretch</h2>
        <label className="stretch-amount" htmlFor={`${uid}-amount`}>
          I have
          <span className="stretch-input">
            <span aria-hidden="true">$</span>
            <input
              id={`${uid}-amount`}
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              placeholder="0.00"
              value={amount}
              onChange={(e) => { setAmount(e.target.value); setError(null); }}
            />
          </span>
        </label>
        <label className="stretch-partial">
          <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
          Allow partial payments
        </label>
      </div>

      {!budget ? (
        <p className="stretch-hint">
          {plural(result.count, 'bill')} overdue or due this month, <Money value={result.owed} /> in all.
          Type what you can pay today to see four ways to spend it.
        </p>
      ) : (
        <>
          {error && <p className="stretch-error" role="alert">{error}</p>}
          <div className={`stretch-plans count-${plans.length}`}>
            {plans.map((plan) => (
              <PlanColumn
                key={plan.key}
                plan={plan}
                sameAsTitle={plan.sameAs && !result.coversAll ? result.plans.find((p) => p.key === plan.sameAs).title : null}
                showFees={result.anyFees}
                todayStr={todayStr}
                busy={busy}
                onPay={() => pay(plan)}
              />
            ))}
          </div>
          {!result.anyFees && (
            <p className="stretch-hint small">Add a late fee to an account to rank bills by the fees they would add.</p>
          )}
        </>
      )}
    </section>
  );
}

function PlanColumn({ plan, sameAsTitle, showFees, todayStr, busy, onPay }) {
  const headId = useId();
  return (
    <div className="stretch-plan" role="group" aria-labelledby={headId}>
      <h3 id={headId}>{plan.title}</h3>
      <p className="stretch-blurb">{plan.blurb}</p>
      {sameAsTitle ? (
        <p className="stretch-same">Same bills as {sameAsTitle}.</p>
      ) : plan.items.length === 0 ? (
        <p className="stretch-same">Not enough for any bill in full. Turn on partial payments to pay part of one.</p>
      ) : (
        <>
          <ul>
            {plan.items.map((i) => (
              <li key={i.bill.id}>
                <span className="stretch-name">
                  {i.bill.vendor}
                  <span className={`stretch-when ${i.carried ? 'overdue' : dueState(i.bill, todayStr)}`}>
                    {whenLabel(i, todayStr)}{i.full ? '' : ' · part'}
                  </span>
                </span>
                <Money value={i.amount} />
              </li>
            ))}
          </ul>
          <dl className="stretch-totals">
            <div><dt>Pays</dt><dd><Money value={plan.total} /></dd></div>
            <div><dt>Clears</dt><dd>{plural(plan.cleared, 'bill')}</dd></div>
            {plan.left > 0 && <div><dt>Left over</dt><dd><Money value={plan.left} /></dd></div>}
            {showFees && <div><dt>Late fees avoided</dt><dd><Money value={plan.feesAvoided} /></dd></div>}
          </dl>
          <button type="button" className="btn-secondary" disabled={!!busy} onClick={onPay}>
            {busy === plan.key ? 'Paying…' : 'Pay these'}
          </button>
        </>
      )}
    </div>
  );
}
