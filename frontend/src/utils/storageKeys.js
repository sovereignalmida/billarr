// Browser storage keys. The app was renamed from Billarr to Billkeep.
//
// For a transition period every write also goes to the old billarr-* key, so
// tabs still running the old bundle, or a rollback to an older image, keep
// the same login. Removing a key removes both, so logging out cannot leave an
// old token behind for the next load to migrate back in. Write through
// setStored/removeStored, never store.setItem/removeItem directly.
//
// Imported for its side effect at the top of index.js, before anything reads.

export const TOKEN_KEY = 'billkeep-token';   // localStorage: JWT
export const THEME_KEY = 'billkeep-theme';   // localStorage: light/dark
export const AUTH_KEY = 'billkeep-auth';     // sessionStorage: legacy password

const LEGACY = {
  [TOKEN_KEY]: 'billarr-token',
  [THEME_KEY]: 'billarr-theme',
  [AUTH_KEY]: 'billarr-auth',
};
const AREA = { [TOKEN_KEY]: 'localStorage', [THEME_KEY]: 'localStorage', [AUTH_KEY]: 'sessionStorage' };

export function setStored(store, key, value) {
  store.setItem(key, value);
  if (LEGACY[key]) store.setItem(LEGACY[key], value);
}

export function removeStored(store, key) {
  store.removeItem(key);
  if (LEGACY[key]) store.removeItem(LEGACY[key]);
}

// Copy an old value in. This bundle mirrors every write, so a legacy value
// that differs from the new one was written by an old bundle since: it wins.
export function migrateLegacyStorage() {
  for (const [key, oldKey] of Object.entries(LEGACY)) {
    try {
      const store = window[AREA[key]];
      const old = store.getItem(oldKey);
      if (old !== null && old !== store.getItem(key)) store.setItem(key, old);
    } catch {
      // Storage unavailable (private mode, blocked): nothing to migrate.
    }
  }
}

migrateLegacyStorage();
