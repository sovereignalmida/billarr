import React, { useState, useEffect, useCallback, useRef } from 'react';
import { apiFetch, authHeaders } from '../utils/apiFetch';
import { Paperclip, Upload } from 'lucide-react';
import { fmt } from '../utils/dates';
import { PaymentForm, StatementForm } from './AccountForms';
import './InboxView.css';

const TABS = [
  { id: 'needs_review', label: 'To review' },
  { id: 'unmatched', label: 'Unmatched' },
  { id: 'applied', label: 'Applied' },
  { id: 'ignored', label: 'Ignored' },
  { id: 'error', label: 'Errors' },
];

const KIND_LABEL = { statement: 'Bill / statement', payment: 'Payment receipt', past_due: 'Past-due notice', unknown: 'Not sure' };

// The email body is shown in a sandboxed iframe (no scripts, no same-origin)
// with a CSP that blocks every remote load; the server already strips
// scripts and remote images.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`;
const frameDoc = (html) => `<!doctype html><html><head>${CSP}<base target="_blank">
<style>body{font-family:system-ui,sans-serif;font-size:14px;color:#222;background:#fff;margin:12px;word-wrap:break-word}img{max-width:100%}</style>
</head><body>${html}</body></html>`;

const PAGE = 100;
const received = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function MessageDetail({ id, accounts, onDone, onAuthError }) {
  const [msg, setMsg] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState(null);
  const [accountId, setAccountId] = useState('');
  const [rule, setRule] = useState('address');
  const [showText, setShowText] = useState(false);

  useEffect(() => {
    setMsg(null);
    setError(null);
    apiFetch(`/api/inbox/${id}`)
      .then((m) => {
        setMsg(m);
        setType(m.kind === 'payment' ? 'payment' : m.kind === 'past_due' ? 'past_due' : 'statement');
        setAccountId(m.account_id ? String(m.account_id) : '');
        setRule(m.account_id || !(m.original_from || m.from_address || '').includes('@') ? 'none' : 'address');
      })
      .catch((err) => (err.status === 401 ? onAuthError?.() : setError(err.message)));
  }, [id, onAuthError]);

  const act = async (path, body) => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/inbox/${id}/${path}`, { method: 'POST', body: JSON.stringify(body || {}) });
      onDone();
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!msg) return <div className="inbox-detail inbox-empty">{error || 'Loading…'}</div>;

  const s = msg.suggestion || {};
  const candidates = new Set(s.candidates || []);
  const sortedAccounts = [...accounts].sort((a, b) => (candidates.has(b.id) - candidates.has(a.id)) || a.name.localeCompare(b.name));
  const chosen = accounts.find((a) => String(a.id) === accountId);
  const needsAccount = !accountId;
  const reviewable = msg.state === 'needs_review';
  const sender = msg.original_from || msg.from_address || '';
  const hasAddress = sender.includes('@');
  // Asked only when the account is being set or changed. Re-pointing an
  // auto-matched email defaults to not remembering, so it can't leave one
  // sender pointing at two accounts by accident.
  const askRule = !!accountId && String(msg.account_id || '') !== accountId;
  const apply = (applyType, data) => act('apply', {
    type: applyType, data, account_id: accountId ? Number(accountId) : null, rule: askRule ? rule : 'none',
  });

  return (
    <div className="inbox-detail">
      <div className="inbox-detail-head">
        <h3>{msg.subject || '(no subject)'}</h3>
        <div className="inbox-meta">
          <span>{msg.from_name ? `${msg.from_name} · ` : ''}{sender}</span>
          {msg.original_from && <span className="inbox-pill">forwarded by {msg.from_address}</span>}
          <span>{received(msg.received_at)}</span>
          {msg.kind && <span className={`inbox-pill kind-${msg.kind}`}>{KIND_LABEL[msg.kind] || msg.kind}</span>}
          {msg.has_attachments ? <span className="inbox-pill"><Paperclip size={12} strokeWidth={1.5} aria-hidden="true" /> Attachment</span> : null}
        </div>
        {msg.error && <div className="notice error inbox-msg-error">{msg.error}</div>}
      </div>

      <div className="inbox-detail-body">
        <div className="inbox-mail">
          <div className="inbox-mail-toggle">
            {msg.html && (
              <button type="button" className="link-btn" onClick={() => setShowText((v) => !v)}>
                {showText ? 'Show formatted' : 'Show plain text'}
              </button>
            )}
          </div>
          {msg.html && !showText ? (
            <iframe
              title="Email content"
              className="inbox-frame"
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              srcDoc={frameDoc(msg.html)}
            />
          ) : (
            <pre className="inbox-text">{msg.text || '(empty)'}</pre>
          )}
        </div>

        <div className="inbox-actions">
          {error && <div className="notice error">{error}</div>}

          {msg.state === 'applied' && (
            <p className="inbox-note">
              Applied as a {msg.applied?.type === 'payment' ? 'payment' : msg.applied?.type === 'past_due' ? 'past-due flag' : 'statement'}
              {msg.account_name ? ` to ${msg.account_name}` : ''}.
            </p>
          )}

          {reviewable && (
            <>
              <div className="form-group">
                <label htmlFor="inbox-account">Account</label>
                <select id="inbox-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  <option value="">Choose an account…</option>
                  {sortedAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}{a.account_ref ? ` ••${a.account_ref}` : ''}{candidates.has(a.id) ? ' (suggested)' : ''}
                    </option>
                  ))}
                </select>
                {askRule && hasAddress && (
                  <div className="inbox-rule">
                    <label htmlFor="inbox-rule">Next time, mail from</label>
                    <select id="inbox-rule" value={rule} onChange={(e) => setRule(e.target.value)}>
                      <option value="address">{sender}</option>
                      <option value="domain">anyone @{sender.split('@')[1]}</option>
                      <option value="none">(don't remember)</option>
                    </select>
                    <span>goes to {chosen?.name}.</span>
                  </div>
                )}
                {msg.account_id ? <small>Matched automatically. Change it if this is wrong.</small> : null}
              </div>

              <div className="segmented inbox-type" role="radiogroup" aria-label="Apply as">
                {['statement', 'payment', 'past_due'].map((t) => (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={type === t}
                    className={type === t ? 'on' : ''}
                    onClick={() => setType(t)}
                  >{t === 'statement' ? 'Bill / statement' : t === 'payment' ? 'Payment' : 'Past-due notice'}</button>
                ))}
              </div>

              {needsAccount && <p className="inbox-note">Choose the account first. Unmatched mail never changes a balance on its own.</p>}

              {!needsAccount && type === 'statement' && (
                <StatementForm
                  key={`st-${id}`}
                  busy={busy}
                  initial={{ statement_date: s.statement_date, due_date: s.due_date, total_due: s.amount }}
                  submitLabel="Apply statement"
                  onCancel={() => setType(null)}
                  onSubmit={(data) => apply('statement', data)}
                />
              )}
              {!needsAccount && type === 'payment' && (
                <PaymentForm
                  key={`pay-${id}`}
                  account={chosen}
                  busy={busy}
                  initial={{ amount: s.amount, paid_on: s.statement_date }}
                  submitLabel="Apply payment"
                  onCancel={() => setType(null)}
                  onSubmit={(data) => apply('payment', data)}
                />
              )}
              {!needsAccount && type === 'past_due' && (
                <div className="inbox-pastdue">
                  <p className="inbox-note">
                    Flags {chosen?.name} as at risk. If the notice shows the amounts, record them as a statement too.
                  </p>
                  <button type="button" className="btn-primary" disabled={busy} onClick={() => apply('past_due', {})}>
                    Flag account at risk
                  </button>
                  <StatementForm
                    key={`pd-${id}`}
                    busy={busy}
                    initial={{ statement_date: s.statement_date, due_date: s.due_date, total_due: s.amount }}
                    submitLabel="Record statement and flag"
                    onCancel={() => setType(null)}
                    onSubmit={(data) => apply('past_due', data)}
                  />
                </div>
              )}

              {s.amount != null && (
                <p className="inbox-hint">
                  Found {fmt(s.amount)}{s.due_date ? `, due ${s.due_date}` : ''} in the email. Check it before applying.
                </p>
              )}

              <div className="inbox-secondary">
                <button type="button" className="btn-secondary" disabled={busy} onClick={() => act('ignore')}>Ignore</button>
              </div>
            </>
          )}

          {(msg.state === 'ignored' || msg.state === 'error') && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => act('reopen')}>
              {msg.state === 'error' ? 'Try again' : 'Move back to review'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const InboxView = ({ onAuthError, onChanged, refreshKey }) => {
  const [tab, setTab] = useState('needs_review');
  const [messages, setMessages] = useState(null);
  const [selected, setSelected] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const fileRef = useRef(null);
  const [hasMore, setHasMore] = useState(false);

  const load = useCallback(async () => {
    try {
      const [list, accts] = await Promise.all([apiFetch(`/api/inbox?state=${tab}&limit=${PAGE}`), apiFetch('/api/accounts')]);
      setMessages(list);
      setHasMore(list.length === PAGE);
      setAccounts(accts);
      setError(null);
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    }
  }, [tab, onAuthError]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const loadMore = async () => {
    try {
      const more = await apiFetch(`/api/inbox?state=${tab}&limit=${PAGE}&offset=${(messages || []).length}`);
      setMessages((prev) => [...(prev || []), ...more.filter((m) => !(prev || []).some((p) => p.id === m.id))]);
      setHasMore(more.length === PAGE);
    } catch (err) {
      if (err.status === 401) onAuthError?.();
      else setError(err.message);
    }
  };
  useEffect(() => { setSelected(null); }, [tab]);

  const done = () => {
    setSelected(null);
    load();
    onChanged?.();
  };

  const upload = async (e) => {
    const files = [...(e.target.files || [])];
    if (fileRef.current) fileRef.current.value = '';
    let added = 0;
    let dup = 0;
    const failed = [];
    setError(null);
    for (const file of files) {
      try {
        const res = await fetch('/api/inbox/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'message/rfc822', ...authHeaders() },
          body: await file.arrayBuffer(),
        });
        if (res.status === 401) { onAuthError?.(); return; }
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        if (body.duplicate) dup++; else added++;
      } catch (err) {
        failed.push(`${file.name}: ${err.message}`);
      }
    }
    // Refresh first: load() clears the error banner.
    await load();
    onChanged?.();
    if (failed.length) setError(failed.join(' · '));
    if (added || dup) {
      setNotice(`Added ${added} email${added === 1 ? '' : 's'}${dup ? `, ${dup} already in the inbox` : ''}.`);
      setTimeout(() => setNotice(null), 4000);
    }
  };

  return (
    <div className="inbox-view">
      <header className="page-head">
        <div>
          <h1 className="page-title">Inbox</h1>
          <p className="page-sub">Bill emails waiting for you. Nothing changes a balance until you apply it.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn-secondary" onClick={() => fileRef.current?.click()}>
            <Upload size={14} strokeWidth={1.5} /> Upload .eml
          </button>
          <input ref={fileRef} type="file" accept=".eml,message/rfc822" multiple style={{ display: 'none' }} onChange={upload} />
        </div>
      </header>

      <div className="tabs inbox-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`tab ${tab === t.id ? 'active' : ''}`}
            onClick={() => setTab(t.id)}
          >{t.label}</button>
        ))}
      </div>

      {error && <div className="notice error inbox-banner">{error}</div>}
      {notice && <div className="notice ok inbox-banner" role="status">{notice}</div>}

      {messages && messages.length === 0 ? (
        <div className="panel inbox-none">
          <p className="empty-state">
            {tab === 'needs_review'
              ? 'Nothing to review. Forward bill emails to your Billkeep mailbox, or upload a saved .eml.'
              : 'Nothing here.'}
          </p>
        </div>
      ) : (
      <div className="inbox-layout">
        <ul className="inbox-list" aria-label="Messages">
          {messages === null && <li className="inbox-empty">Loading…</li>}
          {messages && messages.length === 0 && (
            <li className="inbox-empty">
              {tab === 'needs_review'
                ? 'Nothing to review. Forward bill emails to your Billkeep mailbox, or upload a saved .eml.'
                : 'Nothing here.'}
            </li>
          )}
          {(messages || []).map((m) => (
            <li key={m.id}>
              <button
                type="button"
                className={`inbox-row ${selected === m.id ? 'selected' : ''}`}
                onClick={() => setSelected(m.id)}
              >
                <span className="inbox-row-top">
                  <span className="inbox-row-from">{m.account_name || m.from_name || m.original_from || m.from_address}</span>
                  <span className="inbox-row-date">{received(m.received_at)}</span>
                </span>
                <span className="inbox-row-subject">{m.subject || '(no subject)'}</span>
                <span className="inbox-row-tags">
                  {!m.account_id && m.state === 'needs_review' && <span className="inbox-pill warn">Unmatched</span>}
                  {m.kind && <span className={`inbox-pill kind-${m.kind}`}>{KIND_LABEL[m.kind] || m.kind}</span>}
                  {m.suggestion?.amount != null && <span className="inbox-pill amount">{fmt(m.suggestion.amount)}</span>}
                  {m.suggestion?.due_date && <span className="inbox-pill">due {m.suggestion.due_date}</span>}
                </span>
              </button>
            </li>
          ))}
          {hasMore && (
            <li className="inbox-more">
              <button type="button" className="link-btn" onClick={loadMore}>Show older</button>
            </li>
          )}
        </ul>
        {selected ? (
          <MessageDetail key={selected} id={selected} accounts={accounts} onDone={done} onAuthError={onAuthError} />
        ) : (
          <div className="inbox-detail inbox-empty">Select an email to review it.</div>
        )}
      </div>
      )}
    </div>
  );
};

export default InboxView;
