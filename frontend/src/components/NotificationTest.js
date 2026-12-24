import React, { useState } from 'react';
import { Check, AlertCircle } from 'lucide-react';
import { apiFetch } from '../utils/apiFetch';
import './NotificationTest.css';

const NotificationTest = ({ apiUrl }) => {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null);

  const testNotifications = async () => {
    setTesting(true);
    setResult(null);
    try {
      await apiFetch(`${apiUrl}/api/notifications/trigger`, { method: 'POST' });
      setResult({ success: true, message: 'Reminder check started. Anything due goes to your Telegram.' });
    } catch (err) {
      setResult({ success: false, message: `Failed: ${err.message}` });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="notification-test">
      <h4>Test notifications</h4>
      <p>Run the reminder check now. It only sends for bills inside their reminder window.</p>
      
      <button
        type="button"
        className="btn-secondary"
        onClick={testNotifications}
        disabled={testing}
      >
        {testing ? 'Checking…' : 'Send a test'}
      </button>

      {result && (
        <div className={`notice ${result.success ? 'ok' : 'error'}`} role="status">
          {result.success ? <Check size={15} strokeWidth={1.5} aria-hidden="true" /> : <AlertCircle size={15} strokeWidth={1.5} aria-hidden="true" />}
          <span>{result.message}</span>
        </div>
      )}

      <div className="test-tips">
        <strong>Tips:</strong>
        <ul>
          <li>Create a bill due in 1-3 days to test</li>
          <li>Make sure notification method is set to Telegram</li>
          <li>Check your Telegram for the message</li>
          <li>Check backend logs with: <code>docker compose logs backend</code></li>
        </ul>
      </div>
    </div>
  );
};

export default NotificationTest;
