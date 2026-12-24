import { X, Check, Info, Plus } from 'lucide-react';
import React, { useState, useEffect, useRef } from 'react';
import NotificationTest from './NotificationTest';
import { apiFetch } from '../utils/apiFetch';
import { TOKEN_KEY, AUTH_KEY } from '../utils/storageKeys';
import './Settings.css';

// ─── Users panel ─────────────────────────────────────────────────────────────
// NOTE: deliberately NOT a <form> — it renders inside the outer settings <form>
// and nested forms in HTML are invalid. All actions use onClick instead.

const UsersPanel = ({ apiUrl }) => {
  const [users, setUsers] = useState([]);
  const [showAdd, setShowAdd] = useState(false);
  const [newUser, setNewUser] = useState({ email: '', name: '', password: '', role: 'member' });
  const [userError, setUserError] = useState(null);
  const [loading, setLoading] = useState(false);

  const fetchUsers = () => {
    apiFetch(`${apiUrl}/api/users`).then(setUsers).catch(() => {});
  };

  useEffect(() => { fetchUsers(); }, [apiUrl]);

  const handleAddUser = async () => {
    setUserError(null);
    if (!newUser.name.trim()) { setUserError('Name is required'); return; }
    if (!newUser.email.trim()) { setUserError('Email is required'); return; }
    if (newUser.password.length < 8) { setUserError('Password must be at least 8 characters'); return; }
    setLoading(true);
    try {
      await apiFetch(`${apiUrl}/api/users`, { method: 'POST', body: JSON.stringify(newUser) });
      setNewUser({ email: '', name: '', password: '', role: 'member' });
      setShowAdd(false);
      fetchUsers();
    } catch (err) {
      setUserError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (id, name) => {
    if (!window.confirm(`Remove user "${name}"? This cannot be undone.`)) return;
    try {
      await apiFetch(`${apiUrl}/api/users/${id}`, { method: 'DELETE' });
      fetchUsers();
    } catch (err) {
      alert(err.message);
    }
  };

  const handleRoleChange = async (id, role) => {
    try {
      await apiFetch(`${apiUrl}/api/users/${id}`, { method: 'PUT', body: JSON.stringify({ role }) });
      fetchUsers();
    } catch (err) {
      alert(err.message);
    }
  };

  return (
    <div className="users-panel">
      <div className="users-list">
        {users.length === 0 && (
          <p className="users-empty">No users yet.</p>
        )}
        {users.map(u => (
          <div key={u.id} className="user-row">
            <div className="user-row-info">
              <span className="user-row-name">{u.name}</span>
              <span className="user-row-email">{u.email}</span>
            </div>
            <div className="user-row-actions">
              <select value={u.role} onChange={e => handleRoleChange(u.id, e.target.value)} className="user-role-select">
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
              <button type="button" className="icon-btn danger" onClick={() => handleDelete(u.id, u.name)} title="Remove user" aria-label={`Remove ${u.name}`}><X size={15} strokeWidth={1.5} /></button>
            </div>
          </div>
        ))}
      </div>

      {showAdd ? (
        <div className="add-user-form">
          <div className="form-row">
            <div className="form-group">
              <label>Name</label>
              <input
                type="text"
                value={newUser.name}
                onChange={e => setNewUser(p => ({ ...p, name: e.target.value }))}
                placeholder="Full name"
                autoFocus
              />
            </div>
            <div className="form-group">
              <label>Email</label>
              <input
                type="email"
                value={newUser.email}
                onChange={e => setNewUser(p => ({ ...p, email: e.target.value }))}
                placeholder="email@example.com"
              />
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label>Password</label>
              <input
                type="password"
                value={newUser.password}
                onChange={e => setNewUser(p => ({ ...p, password: e.target.value }))}
                placeholder="8+ characters"
                onKeyDown={e => e.key === 'Enter' && handleAddUser()}
              />
            </div>
            <div className="form-group">
              <label>Role</label>
              <select value={newUser.role} onChange={e => setNewUser(p => ({ ...p, role: e.target.value }))}>
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
            </div>
          </div>
          {userError && <p className="user-error">{userError}</p>}
          <div className="add-user-actions">
            <button type="button" className="btn-secondary" onClick={() => { setShowAdd(false); setUserError(null); setNewUser({ email: '', name: '', password: '', role: 'member' }); }}>
              Cancel
            </button>
            <button type="button" className="btn-primary" onClick={handleAddUser} disabled={loading}>
              {loading ? 'Adding…' : 'Add user'}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="btn-secondary btn-add-user" onClick={() => setShowAdd(true)}>
          <Plus size={14} strokeWidth={1.5} /> Add user
        </button>
      )}
    </div>
  );
};

// ─── Email ingest panel ─────────────────────────────────────────────────────

const IngestPanel = ({ apiUrl }) => {
  const [cfg, setCfg] = useState(null);
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState(null); // { type, message }
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch(`${apiUrl}/api/ingest/settings`).then(setCfg).catch((err) => setStatus({ type: 'error', message: err.message }));
  }, [apiUrl]);

  if (!cfg) return <p className="users-empty">{status?.message || 'Loading…'}</p>;

  const set = (k) => (e) => {
    const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setCfg((c) => ({ ...c, [k]: v }));
  };
  const body = () => ({
    imap_host: cfg.imap_host, imap_port: Number(cfg.imap_port), imap_tls: cfg.imap_tls, imap_user: cfg.imap_user,
    imap_folder: cfg.imap_folder, imap_processed_folder: cfg.imap_processed_folder, poll_minutes: Number(cfg.poll_minutes),
    enabled: cfg.enabled, ...(password ? { imap_password: password } : {}),
  });
  const run = async (fn, ok) => {
    setBusy(true);
    setStatus(null);
    try {
      const r = await fn();
      setStatus({ type: 'success', message: ok(r) });
    } catch (err) {
      setStatus({ type: 'error', message: err.message });
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(async () => {
    const saved = await apiFetch(`${apiUrl}/api/ingest/settings`, { method: 'PUT', body: JSON.stringify(body()) });
    setCfg(saved);
    setPassword('');
    return saved;
  }, (r) => (r.enabled ? `Saved. Checking the mailbox every ${r.poll_minutes} min.` : 'Saved. Ingest is off.'));
  const test = () => run(
    () => apiFetch(`${apiUrl}/api/ingest/test`, { method: 'POST', body: JSON.stringify(body()) }),
    (r) => `Connected. ${r.folder} has ${r.messages} message(s), ${r.unseen} unread.`
  );
  const poll = () => run(async () => {
    const r = await apiFetch(`${apiUrl}/api/ingest/poll`, { method: 'POST' });
    setCfg(await apiFetch(`${apiUrl}/api/ingest/settings`));
    return r;
  }, (r) => (r.skipped ? 'A check is already running.' : `Fetched ${r.fetched}: ${r.added} new, ${r.duplicates} already in the inbox.`));

  return (
    <div className="settings-form">
      {!cfg.secret_key_configured && (
        <div className="import-status import-status-error">
          Set <code>BILLKEEP_SECRET_KEY</code> (16+ random characters) in the backend environment and restart. The mailbox
          password is encrypted with it.
        </div>
      )}
      <p className="data-action-label">
        Forward bill emails to a mailbox Billkeep can read. New mail lands in the Inbox for you to review; nothing is
        applied on its own.
      </p>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="ing-host">IMAP server</label>
          <input id="ing-host" type="text" value={cfg.imap_host} onChange={set('imap_host')} placeholder="imap.gmail.com" />
        </div>
        <div className="form-group">
          <label htmlFor="ing-port">Port</label>
          <input id="ing-port" type="number" value={cfg.imap_port} onChange={set('imap_port')} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="ing-user">Username</label>
          <input id="ing-user" type="text" autoComplete="off" value={cfg.imap_user} onChange={set('imap_user')} placeholder="bills@yourdomain" />
        </div>
        <div className="form-group">
          <label htmlFor="ing-pass">Password</label>
          <input
            id="ing-pass"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={cfg.password_set ? '••••• set (type to replace)' : 'App password'}
          />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="ing-folder">Folder</label>
          <input id="ing-folder" type="text" value={cfg.imap_folder} onChange={set('imap_folder')} />
        </div>
        <div className="form-group">
          <label htmlFor="ing-done">Move handled mail to</label>
          <input id="ing-done" type="text" value={cfg.imap_processed_folder} onChange={set('imap_processed_folder')} placeholder="(leave empty to mark as read)" />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="ing-poll">Check every (minutes)</label>
          <input id="ing-poll" type="number" min="1" max="1440" value={cfg.poll_minutes} onChange={set('poll_minutes')} />
        </div>
        <div className="form-group checkbox-group">
          <label>
            <input type="checkbox" checked={cfg.imap_tls} onChange={set('imap_tls')} />
            <span>Use TLS</span>
          </label>
          <label>
            <input type="checkbox" checked={cfg.enabled} onChange={set('enabled')} />
            <span>Check this mailbox automatically</span>
          </label>
        </div>
      </div>
      <small className="data-action-label">
        {cfg.last_poll_at ? `Last checked ${new Date(cfg.last_poll_at).toLocaleString()}.` : 'Not checked yet.'}
        {cfg.last_error && <span className="save-error"> Last error: {cfg.last_error}</span>}
      </small>
      {status && (
        <div className={`import-status import-status-${status.type}`}>
          {status.message}
          <button type="button" onClick={() => setStatus(null)} aria-label="Dismiss"><X size={14} strokeWidth={1.5} /></button>
        </div>
      )}
      <div className="form-actions">
        <button type="button" className="btn-secondary" onClick={test} disabled={busy}>Test connection</button>
        <button type="button" className="btn-secondary" onClick={poll} disabled={busy || !cfg.password_set}>Check now</button>
        <button type="button" className="btn-primary" onClick={save} disabled={busy}>Save</button>
      </div>
    </div>
  );
};

// ─── Settings (tabbed) ────────────────────────────────────────────────────────

const Settings = ({ onClose, apiUrl, isAdmin = true, currentUser = null }) => {
  const isJwt = !!localStorage.getItem(TOKEN_KEY);

  // Build tab list based on what's available for this user
  const tabs = [
    isAdmin && { id: 'notifications', label: 'Notifications' },
    isAdmin && { id: 'email',         label: 'Email' },
    isAdmin && { id: 'data',          label: 'Data' },
    isAdmin && isJwt && { id: 'users', label: 'Users' },
    currentUser  && { id: 'account',  label: 'Account' },
  ].filter(Boolean);

  const [activeTab, setActiveTab] = useState(tabs[0]?.id || 'account');

  const [settings, setSettings] = useState({
    notification_method: 'none',
    telegram_chat_id: '',
    telegram_bot_token: '',
    google_calendar_sync: 0,
  });
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [importStatus, setImportStatus] = useState(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    apiFetch(`${apiUrl}/api/settings`)
      .then(data => setSettings(data))
      .catch(() => {});
  }, [apiUrl]);

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    setSettings(prev => ({ ...prev, [name]: type === 'checkbox' ? (checked ? 1 : 0) : value }));
    setSaved(false);
    setSaveError(null);
  };

  const handleSaveNotifications = async (e) => {
    e.preventDefault();
    const { whatsapp_number, ...settingsToSave } = settings;
    try {
      await apiFetch(`${apiUrl}/api/settings`, { method: 'PUT', body: JSON.stringify(settingsToSave) });
      setSaved(true);
      setSaveError(null);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setSaveError(`Failed to save: ${err.message}`);
    }
  };

  const downloadFromApi = async (path, filename) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const password = sessionStorage.getItem(AUTH_KEY);
    const headers = {};
    if (token) headers['Authorization'] = 'Bearer ' + token;
    else if (password) headers['Authorization'] = 'Basic ' + btoa(':' + password);
    const res = await fetch(`${apiUrl}${path}`, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
  };

  const handleBackup = async () => {
    try {
      await downloadFromApi('/api/backup', `billkeep-backup-${new Date().toISOString().split('T')[0]}.json`);
    } catch (err) {
      setImportStatus({ type: 'error', message: `Backup failed: ${err.message}` });
    }
  };

  const handleExportCSV = async () => {
    try {
      await downloadFromApi('/api/bills/export', 'billkeep-export.csv');
    } catch (err) {
      setImportStatus({ type: 'error', message: `Export failed: ${err.message}` });
    }
  };

  const handleImportCSV = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setImportStatus({ type: 'loading', message: 'Importing…' });
    try {
      const text = await file.text();
      const token = localStorage.getItem(TOKEN_KEY);
      const password = sessionStorage.getItem(AUTH_KEY);
      const headers = { 'Content-Type': 'text/csv' };
      if (token) headers['Authorization'] = 'Bearer ' + token;
      else if (password) headers['Authorization'] = 'Basic ' + btoa(':' + password);
      const res = await fetch(`${apiUrl}/api/bills/import`, { method: 'POST', headers, body: text });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setImportStatus({ type: 'success', message: `Imported ${data.imported} bills${data.skipped ? `, skipped ${data.skipped} invalid` : ''}.` });
    } catch (err) {
      setImportStatus({ type: 'error', message: `Import failed: ${err.message}` });
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content settings-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Settings</h2>
          <button className="close-btn" onClick={onClose} aria-label="Close"><X size={16} strokeWidth={1.5} /></button>
        </div>

        {/* Tab navigation */}
        {tabs.length > 1 && (
          <div className="tabs settings-tabs" role="tablist">
            {tabs.map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`tab ${activeTab === tab.id ? 'active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        <div className="settings-body">

          {/* ── Notifications tab ── */}
          {activeTab === 'notifications' && (
            <form onSubmit={handleSaveNotifications} className="settings-form">
              <div className="form-group">
                <label>Notification method</label>
                <select name="notification_method" value={settings.notification_method} onChange={handleChange}>
                  <option value="none">None</option>
                  <option value="telegram">Telegram</option>
                </select>
              </div>

              {settings.notification_method === 'telegram' && (
                <>
                  <div className="form-group">
                    <label>Telegram bot token</label>
                    <input type="text" name="telegram_bot_token" value={settings.telegram_bot_token || ''} onChange={handleChange} placeholder="123456:ABC…" />
                    <small>Get a bot token from @BotFather on Telegram.</small>
                  </div>
                  <div className="form-group">
                    <label>Telegram chat ID</label>
                    <input type="text" name="telegram_chat_id" value={settings.telegram_chat_id || ''} onChange={handleChange} placeholder="Auto-fills after you message the bot" />
                    <small>Save your bot token, then send /start to your bot — this fills in automatically. (Or paste one manually from @userinfobot.)</small>
                  </div>
                </>
              )}

              <div className="form-group checkbox-group">
                <label>
                  <input type="checkbox" name="google_calendar_sync" checked={settings.google_calendar_sync === 1} onChange={handleChange} />
                  <span>Sync with Google Calendar</span>
                </label>
                <small>Adds each bill to your calendar as a reminder.</small>
              </div>

              {settings.notification_method === 'telegram' && <NotificationTest apiUrl={apiUrl} />}

              <div className="notice">
                <Info size={15} strokeWidth={1.5} aria-hidden="true" />
                <p>
                  Each bill sets how many days ahead it reminds you, and reminders are checked every 30 minutes.
                  Setup guides: <code>TELEGRAM_SETUP.md</code> and <code>GOOGLE_CALENDAR_SETUP.md</code>.
                </p>
              </div>

              <div className="form-actions">
                {saved && <span className="save-indicator" role="status"><Check size={14} strokeWidth={1.5} aria-hidden="true" /> Saved</span>}
                {saveError && <span className="save-error">{saveError}</span>}
                <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
                <button type="submit" className="btn-primary">Save</button>
              </div>
            </form>
          )}

          {/* ── Email ingest tab ── */}
          {activeTab === 'email' && <IngestPanel apiUrl={apiUrl} />}

          {/* ── Data tab ── */}
          {activeTab === 'data' && (
            <div className="settings-form">
              <div className="data-actions">
                <div className="data-action-group">
                  <p className="data-action-label">Backup all bills as JSON</p>
                  <button type="button" className="btn-secondary" onClick={handleBackup}>Download backup</button>
                </div>
                <div className="data-action-group">
                  <p className="data-action-label">Export all bills to CSV</p>
                  <button type="button" className="btn-secondary" onClick={handleExportCSV}>Export CSV</button>
                </div>
                <div className="data-action-group">
                  <p className="data-action-label">Import bills from CSV (Billkeep format)</p>
                  <button type="button" className="btn-secondary" onClick={() => fileInputRef.current?.click()}>Import CSV</button>
                  <input ref={fileInputRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={handleImportCSV} />
                </div>
              </div>
              {importStatus && (
                <div className={`import-status import-status-${importStatus.type}`}>
                  {importStatus.message}
                  <button type="button" onClick={() => setImportStatus(null)} aria-label="Dismiss"><X size={14} strokeWidth={1.5} /></button>
                </div>
              )}
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
              </div>
            </div>
          )}

          {/* ── Users tab ── */}
          {activeTab === 'users' && (
            <div className="settings-form">
              <UsersPanel apiUrl={apiUrl} />
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
              </div>
            </div>
          )}

          {/* ── Account tab ── */}
          {activeTab === 'account' && (
            <div className="settings-form">
              {currentUser && (
                <div className="form-group">
                  <label>Signed in as</label>
                  <p className="account-info">
                    {currentUser.name}
                    {' · '}
                    <span className="account-email">{currentUser.email}</span>
                    {' · '}
                    <span className="account-role">{currentUser.role}</span>
                  </p>
                </div>
              )}
              <div className="form-actions">
                <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
              </div>
            </div>
          )}

        </div>
      </div>
    </div>
  );
};

export default Settings;
