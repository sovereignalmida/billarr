import React, { useState, useEffect, useCallback } from 'react';
import { TOKEN_KEY, THEME_KEY, AUTH_KEY, setStored } from './utils/storageKeys';
import Sidebar from './components/Sidebar';
import BillsView from './components/BillsView';
import BillForm from './components/BillForm';
import BillDetails from './components/BillDetails';
import Settings from './components/Settings';
import Login from './components/Login';
import ExpensesView from './components/ExpensesView';
import Dashboard from './components/Dashboard';
import AccountsView from './components/AccountsView';
import AccountDetail from './components/AccountDetail';
import InboxView from './components/InboxView';
import Toast from './components/Toast';
import { X } from 'lucide-react';
import { fmt } from './utils/dates';
import { apiFetch, clearAuth } from './utils/apiFetch';
import './App.css';

function App() {
  const [bills, setBills] = useState([]);
  const [selectedBill, setSelectedBill] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [editingBill, setEditingBill] = useState(null);
  const [view, setView] = useState('bills');
  const [openAccountId, setOpenAccountId] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toast, setToast] = useState(null);
  const dismissToast = useCallback(() => setToast(null), []);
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
    refreshCurrentUser(); // know who is signed in after a reload, not 60s later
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

  // "Mark paid" closes the bill and confirms it. Undo removes that payment
  // (and the next cycle it opened, if untouched) on the server.
  const handleBillPaid = (bill, amount, result) => {
    setSelectedBill(null);
    setToast({
      key: Date.now(),
      message: `${bill.vendor} marked paid, ${fmt(amount)}.`,
      onAction: result?.id ? async () => {
        setToast(null);
        try {
          await apiFetch(`${API_URL}/api/bills/${bill.id}/undo-pay`, {
            method: 'POST', body: JSON.stringify({ payment_id: result.id, next_bill_id: result.nextBillId ?? null, next_bill_version: result.nextBillVersion ?? null }),
          });
          handleLedgerChanged();
        } catch (err) {
          if (err.status === 401) handleAuthError();
          else showError(`Couldn't undo: ${err.message}`);
        }
      } : null,
    });
  };


  // Stretch's "Pay these": one toast for the whole plan, and its Undo takes
  // back every payment it can (a payment whose next bill was edited stays).
  const handlePlanPaid = (plan, result) => {
    const payments = result?.payments || [];
    handleLedgerChanged();
    setToast({
      key: Date.now(),
      message: `Paid ${payments.length} bill${payments.length === 1 ? '' : 's'}, ${fmt(result?.total || 0)}.`,
      onAction: payments.length ? async () => {
        setToast(null);
        try {
          const undo = await apiFetch(`${API_URL}/api/stretch/undo`, {
            method: 'POST',
            body: JSON.stringify({ payments: payments.map((p) => ({
              bill_id: p.bill_id, payment_id: p.payment_id, next_bill_id: p.nextBillId ?? null, next_bill_version: p.nextBillVersion ?? null,
            })) }),
          });
          handleLedgerChanged();
          if (undo.kept?.length) {
            showError(`Undid ${undo.undone} of ${payments.length} payments. ${undo.kept.length === 1 ? 'One stays' : `${undo.kept.length} stay`}: ${undo.kept[0].reason}`);
          }
        } catch (err) {
          if (err.status === 401) handleAuthError();
          else showError(`Couldn't undo: ${err.message}`);
        }
      } : null,
    });
  };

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
      <Sidebar
        section={view}
        onNavigate={setView}
        inboxCount={inboxCount}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenSettings={() => setShowSettings(true)}
        currentUser={currentUser}
        canSignOut={authStatus.mode !== 'none'}
        onSignOut={handleLogout}
      />

      <div className="app-body">
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button className="close-btn" onClick={() => setError(null)} aria-label="Dismiss"><X size={15} strokeWidth={1.5} /></button>
          </div>
        )}

        <main className="app-main">
          {view === 'expenses' ? (
            <ExpensesView bills={bills} onBillClick={handleBillClick} selectedBill={selectedBill} />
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
          ) : (
            <BillsView
              bills={bills}
              selectedBill={selectedBill}
              onBillClick={handleBillClick}
              onNewBill={handleNewBill}
              onOpenInbox={() => setView('inbox')}
              inboxCount={inboxCount}
              apiUrl={API_URL}
              onAuthError={handleAuthError}
              refreshKey={refreshKey}
              visitUser={authStatus.mode === 'jwt' ? (currentUser ? `user-${currentUser.id}` : null) : 'default'}
              onPlanPaid={handlePlanPaid}
            />
          )}
        </main>
      </div>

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
          onPaid={handleBillPaid}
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

      {toast && (
        <Toast key={toast.key} message={toast.message} actionLabel="Undo" onAction={toast.onAction} onDismiss={dismissToast} />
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
