import React, { useState, useEffect, useCallback } from 'react';
import { TOKEN_KEY, THEME_KEY, AUTH_KEY, setStored } from './utils/storageKeys';
import Calendar from './components/Calendar';
import Logo from './components/Logo';
import BillForm from './components/BillForm';
import BillDetails from './components/BillDetails';
import ListView from './components/ListView';
import Settings from './components/Settings';
import Login from './components/Login';
import ExpensesView from './components/ExpensesView';
import Dashboard from './components/Dashboard';
import AccountsView from './components/AccountsView';
import AccountDetail from './components/AccountDetail';
import InboxView from './components/InboxView';
import { apiFetch, clearAuth } from './utils/apiFetch';
import './App.css';

function App() {
  const [bills, setBills] = useState([]);
  const [selectedBill, setSelectedBill] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [editingBill, setEditingBill] = useState(null);
  const [view, setView] = useState('calendar');
  const [openAccountId, setOpenAccountId] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [inboxCount, setInboxCount] = useState(0);
  const [error, setError] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem(THEME_KEY) || 'light');

  // authStatus: null = loading | { mode: 'jwt'|'legacy'|'none', hasUsers: bool }
  const [authStatus, setAuthStatus] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const [needsLogin, setNeedsLogin] = useState(false);

  const API_URL = process.env.REACT_APP_API_URL || '';

  const showError = useCallback((message) => {
    setError(message);
    setTimeout(() => setError(null), 5000);
  }, []);

  const handleAuthError = useCallback(() => {
    clearAuth();
    setCurrentUser(null);
    setNeedsLogin(true);
  }, []);

  // Check auth status on mount
  useEffect(() => {
    fetch(`${API_URL}/api/auth/status`)
      .then(r => r.json())
      .then(status => {
        setAuthStatus(status);
        if (status.mode === 'none') {
          setNeedsLogin(false);
        } else if (status.mode === 'jwt') {
          if (!localStorage.getItem(TOKEN_KEY)) setNeedsLogin(true);
        } else if (status.mode === 'legacy') {
          if (!sessionStorage.getItem(AUTH_KEY)) setNeedsLogin(true);
        }
      })
      .catch(() => setAuthStatus({ mode: 'none' }));
  }, [API_URL]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    setStored(localStorage, THEME_KEY, theme);
  }, [theme]);

  const fetchBills = useCallback(async () => {
    try {
      const data = await apiFetch(`${API_URL}/api/bills`);
      setBills(data);
    } catch (err) {
      if (err.status === 401) handleAuthError();
      else showError(`Failed to load bills: ${err.message}`);
    }
  }, [API_URL, showError, handleAuthError]);

  useEffect(() => {
    if (authStatus && !needsLogin) fetchBills();
  }, [authStatus, needsLogin, fetchBills]);

  const fetchInboxCount = useCallback(() => {
    apiFetch(`${API_URL}/api/inbox/count`)
      .then((c) => setInboxCount(c.needs_review || 0))
      .catch(() => {});
  }, [API_URL]);

  // New bill emails arrive in the background: keep the badge current.
  useEffect(() => {
    if (!authStatus || needsLogin) return;
    fetchInboxCount();
    const interval = setInterval(fetchInboxCount, 60000);
    return () => clearInterval(interval);
  }, [authStatus, needsLogin, fetchInboxCount]);

  // Something in the ledger changed (payment, statement, rollover): reload views.
  const handleLedgerChanged = useCallback(() => {
    fetchBills();
    fetchInboxCount();
    setRefreshKey((k) => k + 1);
  }, [fetchBills, fetchInboxCount]);

  // Periodically re-sync currentUser.role — the backend now re-checks role
  // from the DB on every request, but the frontend only learns the role at
  // login. Without this, a demoted admin keeps seeing admin controls that
  // silently 403 until their next login.
  useEffect(() => {
    if (authStatus?.mode !== 'jwt' || needsLogin) return;
    const refreshCurrentUser = () => {
      apiFetch(`${API_URL}/api/auth/me`)
        .then(user => setCurrentUser(user))
        .catch(err => { if (err.status === 401) handleAuthError(); });
    };
    const interval = setInterval(refreshCurrentUser, 60000);
    return () => clearInterval(interval);
  }, [authStatus, needsLogin, API_URL, handleAuthError]);

  const toggleTheme = () => setTheme(prev => prev === 'light' ? 'dark' : 'light');

  const handleLogin = (user) => {
    setCurrentUser(user || null);
    setNeedsLogin(false);
  };

  const handleLogout = () => {
    clearAuth();
    setCurrentUser(null);
    setBills([]);
    setNeedsLogin(true);
  };

  const handleSaveBill = async (billData) => {
    try {
      const url = editingBill ? `${API_URL}/api/bills/${editingBill.id}` : `${API_URL}/api/bills`;
      const method = editingBill ? 'PUT' : 'POST';
      await apiFetch(url, { method, body: JSON.stringify(billData) });
      handleLedgerChanged();
      setShowForm(false);
      setEditingBill(null);
    } catch (err) {
      if (err.status === 401) handleAuthError();
      else showError(`Failed to save bill: ${err.message}`);
    }
  };

  const handleDeleteBill = async (id) => {
    if (!window.confirm('Are you sure you want to delete this bill?')) return;
    try {
      await apiFetch(`${API_URL}/api/bills/${id}`, { method: 'DELETE' });
      handleLedgerChanged();
      setSelectedBill(null);
    } catch (err) {
      if (err.status === 401) handleAuthError();
      else showError(`Failed to delete bill: ${err.message}`);
    }
  };

  const handleEditBill  = (bill) => { setEditingBill(bill); setShowForm(true); setSelectedBill(null); };
  const handleBillClick = (bill) => { setSelectedBill(bill); setShowForm(false); };
  const handleNewBill   = ()     => { setEditingBill(null); setShowForm(true); setSelectedBill(null); };
  const handleOpenAccount = (id) => { setSelectedBill(null); setOpenAccountId(id); };

  // Loading auth status
  if (!authStatus) return null;

  // Show login / first-run setup
  if (needsLogin) {
    const loginMode = authStatus.mode === 'jwt'
      ? (authStatus.hasUsers ? 'jwt' : 'setup')
      : 'legacy';
    return <Login mode={loginMode} onLogin={handleLogin} />;
  }

  // isAdmin: true when auth is off, legacy mode, or user has admin role
  const isAdmin = authStatus.mode === 'none'
    || authStatus.mode === 'legacy'
    || (currentUser && currentUser.role === 'admin');

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-content">
          <div className="app-brand">
            <Logo height={26} className="app-logo" />
          </div>
          <div className="header-actions">
            <button className={`view-toggle ${view === 'calendar' ? 'active' : ''}`} onClick={() => setView('calendar')}>
              Calendar
            </button>
            <button className={`view-toggle ${view === 'list' ? 'active' : ''}`} onClick={() => setView('list')}>
              List
            </button>
            <button className={`view-toggle ${view === 'accounts' ? 'active' : ''}`} onClick={() => setView('accounts')}>
              Accounts
            </button>
            <button
              className={`view-toggle ${view === 'inbox' ? 'active' : ''}`}
              onClick={() => setView('inbox')}
              aria-label={inboxCount ? `Inbox, ${inboxCount} to review` : 'Inbox'}
            >
              Inbox{inboxCount > 0 && <span className="nav-badge">{inboxCount}</span>}
            </button>
            <button className={`view-toggle ${view === 'expenses' ? 'active' : ''}`} onClick={() => setView('expenses')}>
              Expenses
            </button>
            <button className={`view-toggle ${view === 'dashboard' ? 'active' : ''}`} onClick={() => setView('dashboard')}>
              Dashboard
            </button>
            <button className="btn-primary" onClick={handleNewBill}>
              + New Bill
            </button>
            <button className="btn-theme-toggle" onClick={toggleTheme} title="Toggle theme">
              {theme === 'light' ? '🌙' : '☀️'}
            </button>
            {currentUser && (
              <div className="user-menu">
                <span className="user-name">{currentUser.name}</span>
                {currentUser.role === 'admin' && <span className="user-role-badge">admin</span>}
              </div>
            )}
            <button className="btn-settings" onClick={() => setShowSettings(true)} title="Settings">
              ⚙️
            </button>
            {authStatus.mode !== 'none' && (
              <button className="btn-logout" onClick={handleLogout} title="Sign out">
                ↩
              </button>
            )}
          </div>
        </div>
      </header>

      {error && (
        <div className="error-banner">
          <span>{error}</span>
          <button className="error-banner-close" onClick={() => setError(null)}>×</button>
        </div>
      )}

      <main className="app-main">
        {view === 'expenses' ? (
          <ExpensesView bills={bills} />
        ) : view === 'dashboard' ? (
          <Dashboard onAuthError={handleAuthError} refreshKey={refreshKey} />
        ) : view === 'inbox' ? (
          <InboxView onAuthError={handleAuthError} onChanged={handleLedgerChanged} refreshKey={refreshKey} />
        ) : view === 'accounts' ? (
          <AccountsView
            onOpenAccount={handleOpenAccount}
            onAuthError={handleAuthError}
            onChanged={handleLedgerChanged}
            refreshKey={refreshKey}
          />
        ) : view === 'calendar' ? (
          // Rolled-over bills live on inside the bill that absorbed them.
          <Calendar bills={bills.filter(b => b.status !== 'rolled_over')} onBillClick={handleBillClick} selectedBill={selectedBill} />
        ) : (
          <ListView bills={bills} selectedBill={selectedBill} onBillClick={handleBillClick} />
        )}
      </main>

      {showForm && (
        <BillForm
          bill={editingBill}
          onSave={handleSaveBill}
          onCancel={() => { setShowForm(false); setEditingBill(null); }}
        />
      )}

      {selectedBill && !showForm && (
        <BillDetails
          key={selectedBill.id}
          bill={selectedBill}
          onClose={() => setSelectedBill(null)}
          onEdit={handleEditBill}
          onDelete={handleDeleteBill}
          onChanged={handleLedgerChanged}
          onOpenAccount={handleOpenAccount}
          onAuthError={handleAuthError}
        />
      )}

      {openAccountId && (
        <AccountDetail
          accountId={openAccountId}
          onClose={() => setOpenAccountId(null)}
          onChanged={handleLedgerChanged}
          onAuthError={handleAuthError}
          isAdmin={isAdmin}
        />
      )}

      {showSettings && (
        <Settings
          onClose={() => setShowSettings(false)}
          apiUrl={API_URL}
          isAdmin={isAdmin}
          currentUser={currentUser}
        />
      )}
    </div>
  );
}

export default App;
