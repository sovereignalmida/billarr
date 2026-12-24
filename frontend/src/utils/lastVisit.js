// "Changed since your last visit" needs the previous visit's time. It is kept
// per browser: the first load of a session records `since` (the stored last
// visit, or 7 days ago on a first visit) for the rest of that session and
// moves the stored last visit to now.

export const LAST_VISIT_KEY = 'billkeep-last-visit';   // localStorage
export const VISIT_SINCE_KEY = 'billkeep-visit-since'; // sessionStorage

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function visitSince(now = new Date()) {
  try {
    const saved = sessionStorage.getItem(VISIT_SINCE_KEY);
    if (saved) return JSON.parse(saved);
    const last = localStorage.getItem(LAST_VISIT_KEY);
    const value = last && !Number.isNaN(Date.parse(last))
      ? { since: last, firstVisit: false }
      : { since: new Date(now.getTime() - WEEK_MS).toISOString(), firstVisit: true };
    sessionStorage.setItem(VISIT_SINCE_KEY, JSON.stringify(value));
    localStorage.setItem(LAST_VISIT_KEY, now.toISOString());
    return value;
  } catch {
    return { since: new Date(now.getTime() - WEEK_MS).toISOString(), firstVisit: true };
  }
}
