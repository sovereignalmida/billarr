import React from 'react';
import { CalendarDays, LayoutDashboard, Receipt, Inbox, Landmark, Settings, Sun, Moon, LogOut } from 'lucide-react';
import Logo from './Logo';
import './Sidebar.css';

const NAV = [
  { id: 'bills', label: 'Bills', Icon: CalendarDays },
  { id: 'dashboard', label: 'Dashboard', Icon: LayoutDashboard },
  { id: 'expenses', label: 'Expenses', Icon: Receipt },
  { id: 'inbox', label: 'Inbox', Icon: Inbox },
  { id: 'accounts', label: 'Accounts', Icon: Landmark },
];

const ICON = { size: 16, strokeWidth: 1.5, 'aria-hidden': true };

// The app shell's navigation (DESIGN.md: Layout). Becomes a top bar on
// narrow screens; see Sidebar.css.
export default function Sidebar({
  section, onNavigate, inboxCount, theme, onToggleTheme, onOpenSettings, currentUser, canSignOut, onSignOut,
}) {
  return (
    <nav className="sidebar" aria-label="Main">
      <div className="sidebar-brand">
        <Logo height={22} className="sidebar-logo" />
      </div>

      <ul className="sidebar-nav">
        {NAV.map(({ id, label, Icon }) => (
          <li key={id}>
            <button
              className={`sidebar-item ${section === id ? 'active' : ''}`}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => onNavigate(id)}
              aria-label={id === 'inbox' && inboxCount ? `Inbox, ${inboxCount} to review` : undefined}
            >
              <Icon {...ICON} />
              <span className="sidebar-label">{label}</span>
              {id === 'inbox' && inboxCount > 0 && <span className="sidebar-count">{inboxCount}</span>}
            </button>
          </li>
        ))}
      </ul>

      <div className="sidebar-foot">
        <button className="sidebar-item" onClick={onOpenSettings}>
          <Settings {...ICON} />
          <span className="sidebar-label">Settings</span>
        </button>
        <button className="sidebar-item" onClick={onToggleTheme} aria-label={theme === 'light' ? 'Use dark theme' : 'Use light theme'}>
          {theme === 'light' ? <Moon {...ICON} /> : <Sun {...ICON} />}
          <span className="sidebar-label">{theme === 'light' ? 'Dark theme' : 'Light theme'}</span>
        </button>
        {(currentUser || canSignOut) && (
          <div className="sidebar-user">
            {currentUser && (
              <span className="sidebar-user-name" title={currentUser.role === 'admin' ? 'Admin' : undefined}>
                {currentUser.name}
                {currentUser.role === 'admin' && <span className="sidebar-user-role">admin</span>}
              </span>
            )}
            {canSignOut && (
              <button className="sidebar-icon-btn" onClick={onSignOut} aria-label="Sign out" title="Sign out">
                <LogOut {...ICON} />
              </button>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}
