import { TOKEN_KEY, THEME_KEY, setStored, removeStored, migrateLegacyStorage } from './storageKeys';

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

test('an old billarr-token is brought in, and kept for old tabs', () => {
  localStorage.setItem('billarr-token', 'jwt-1');
  migrateLegacyStorage();
  expect(localStorage.getItem(TOKEN_KEY)).toBe('jwt-1');
  expect(localStorage.getItem('billarr-token')).toBe('jwt-1');
});

test('writes are mirrored to the old key', () => {
  setStored(localStorage, THEME_KEY, 'dark');
  expect(localStorage.getItem('billarr-theme')).toBe('dark');
});

test('logging out clears both keys, so a reload does not log back in', () => {
  setStored(localStorage, TOKEN_KEY, 'jwt-1');
  removeStored(localStorage, TOKEN_KEY);
  migrateLegacyStorage();
  expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  expect(localStorage.getItem('billarr-token')).toBeNull();
});

test('a newer token written by an old-bundle tab wins', () => {
  setStored(localStorage, TOKEN_KEY, 'jwt-1');
  localStorage.setItem('billarr-token', 'jwt-2'); // old bundle re-logged in
  migrateLegacyStorage();
  expect(localStorage.getItem(TOKEN_KEY)).toBe('jwt-2');
});
