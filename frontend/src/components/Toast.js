import React, { useEffect } from 'react';
import { Check } from 'lucide-react';

// A short, quiet confirmation (DESIGN.md: Motion) with an optional action,
// such as Undo. It dismisses itself after `duration` ms.
export default function Toast({ message, actionLabel, onAction, onDismiss, duration = 6000 }) {
  useEffect(() => {
    const t = setTimeout(onDismiss, duration);
    return () => clearTimeout(t);
  }, [onDismiss, duration, message]);

  return (
    <div className="toast" role="status" aria-live="polite">
      <Check size={15} strokeWidth={1.5} aria-hidden="true" />
      <span>{message}</span>
      {onAction && <button type="button" onClick={onAction}>{actionLabel}</button>}
    </div>
  );
}
