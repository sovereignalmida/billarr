// "Changed since your last visit" needs the previous visit's time. It is kept
// per browser and per user. The first load of a session fixes `since` (the
// stored last visit, or 7 days ago on a first visit) and `sessionStart` for
// the rest of that session. The stored last visit only moves to
// `sessionStart` once the changes have actually loaded (commitVisit), so a
// failed load doesn't lose them.

const lastKey = (user) => `billkeep-last-visit:${user}`;   // localStorage
const sessionKey = (user) => `billkeep-visit-since:${user}`; // sessionStorage

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function visitSince(user = 'default', now = new Date()) {
  const fallback = { since: new Date(now.getTime() - WEEK_MS).toISOString(), firstVisit: true, sessionStart: now.toISOString() };
  try {
    const saved = sessionStorage.getItem(sessionKey(user));
    if (saved) return JSON.parse(saved);
    const last = localStorage.getItem(lastKey(user));
    const value = last && !Number.isNaN(Date.parse(last))
      ? { since: last, firstVisit: false, sessionStart: now.toISOString() }
      : fallback;
    sessionStorage.setItem(sessionKey(user), JSON.stringify(value));
    return value;
  } catch {
    return fallback;
  }
}

/** Record this session as the last visit, once its changes have been shown. */
export function commitVisit(user, visit) {
  try {
    const stored = localStorage.getItem(lastKey(user));
    if (!stored || stored < visit.sessionStart) localStorage.setItem(lastKey(user), visit.sessionStart);
  } catch {
    // Storage blocked: every session shows the last 7 days.
  }
}
