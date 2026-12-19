const VALID_STATUSES  = ['pending', 'paid', 'overdue', 'partial', 'rolled_over'];
const OPEN_STATUSES   = ['pending', 'overdue', 'partial'];
const VALID_RECURRING = ['none', 'weekly', 'monthly', 'quarterly', 'annually'];
const BILLING_MODES   = ['fixed', 'statement'];

// Money comparisons tolerate sub-cent float noise.
const EPSILON = 0.005;

// Fixed-mode accounts open their next cycle this many days before its due
// date when the current cycle is still unpaid (mirrors a typical statement lead time).
const ROLLOVER_LEAD_DAYS = 14;

module.exports = { VALID_STATUSES, OPEN_STATUSES, VALID_RECURRING, BILLING_MODES, EPSILON, ROLLOVER_LEAD_DAYS };
