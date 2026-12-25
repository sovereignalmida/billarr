import React from 'react';

// An amount set the Billkeep way (DESIGN.md: Typography): tabular figures,
// thousands separators, and the currency symbol and cents in muted ink so
// "$1,240.00" reads as "$1,240" at a glance. `estimate` prefixes "~".
export default function Money({ value, estimate = false, className = '' }) {
  const n = Number(value) || 0;
  const negative = n < 0;
  const [whole, cents] = Math.abs(n).toFixed(2).split('.');
  return (
    <span className={`money ${className}`}>
      {negative && '−'}
      <span className="money-cur">{estimate ? '~$' : '$'}</span>
      {Number(whole).toLocaleString('en-US')}
      <span className="money-cents">.{cents}</span>
    </span>
  );
}
