import { TOKEN_KEY, AUTH_KEY, setStored, removeStored } from './storageKeys';
export function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...options.headers };

  // JWT mode takes priority
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    headers['Authorization'] = 'Bearer ' + token;
  } else {
    // Legacy Basic Auth fallback
    const password = sessionStorage.getItem(AUTH_KEY);
    if (password) headers['Authorization'] = 'Basic ' + btoa(':' + password);
  }

  return fetch(path, { ...options, headers }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const message = body.errors ? body.errors.join(', ') : (body.error || `HTTP ${res.status}`);
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  });
}

/** Persist JWT token after login */
export function setAuthToken(token) {
  if (token) setStored(localStorage, TOKEN_KEY, token);
  else removeStored(localStorage, TOKEN_KEY);
}

/** Clear all auth state */
export function clearAuth() {
  removeStored(localStorage, TOKEN_KEY);
  removeStored(sessionStorage, AUTH_KEY);
}

/** Auth headers for requests apiFetch can't make (file uploads, downloads). */
export function authHeaders() {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) return { Authorization: 'Bearer ' + token };
  const password = sessionStorage.getItem(AUTH_KEY);
  return password ? { Authorization: 'Basic ' + btoa(':' + password) } : {};
}
