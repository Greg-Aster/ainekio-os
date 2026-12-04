/**
 * Browser transport owner. Local web and mobile use their same-origin API;
 * the hosted static UI uses the backend selected in this browser.
 * Profile sync has its own server selection, independent of UI transport.
 */

declare const __METAHUMAN_STATIC_UI__: boolean | undefined;
const BACKEND_STORAGE_KEY = 'mh_backend_url';

export function isHostedUi(): boolean {
  return typeof __METAHUMAN_STATIC_UI__ !== 'undefined' && __METAHUMAN_STATIC_UI__;
}

/** Save only the chosen address. Authentication remains on that backend. */
export function setBackendUrl(url: string): void {
  const normalized = normalizeUrl(url);
  if (normalized) localStorage.setItem(BACKEND_STORAGE_KEY, normalized);
  else localStorage.removeItem(BACKEND_STORAGE_KEY);
}

/**
 * Check if running in React Native WebView.
 * React Native WebView injects window.ReactNativeWebView when the native bridge is attached.
 */
export function isReactNativeWebView(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as any).ReactNativeWebView);
}

/**
 * Check if running in mobile app (React Native WebView)
 * Use this for mobile-specific features like app updates
 */
export function isMobileApp(): boolean {
  return isReactNativeWebView();
}

/**
 * Get the selected API destination synchronously.
 *
 * The hosted UI stores its backend address in the browser. This never changes
 * the local web/mobile execution contract or the profile sync destination.
 */
export function getApiBaseUrl(): string {
  if (isHostedUi() && typeof window !== 'undefined') {
    const stored = localStorage.getItem(BACKEND_STORAGE_KEY);
    if (!stored) return '';
    try {
      return normalizeUrl(stored);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Build a full API URL from a path
 * @param path - API path starting with /api/ (e.g., '/api/status')
 * @returns A backend URL for hosted UI API paths; otherwise the original path.
 *
 * @example
 * // In mobile app:
 * apiUrl('/api/status') // => '/api/status'
 *
 * // Hosted UI with desktop.ainek.io selected:
 * apiUrl('/api/status') // => 'https://desktop.ainek.io/api/status'
 *
 * // In web browser:
 * apiUrl('/api/status') // => '/api/status'
 */
export function apiUrl(path: string): string {
  if (!path.startsWith('/api/')) return path;
  return `${getApiBaseUrl()}${path}`;
}

function shouldReportAuthFailure(path: string): boolean {
  return ![
    '/api/auth/me',
    '/api/auth/login',
    '/api/auth/register',
    '/api/auth/guest',
    '/api/auth/sync-user',
    '/api/auth/users',
    '/api/auth/reset-password',
    '/api/auth/logout',
  ].some(authPath => path.startsWith(authPath));
}

/**
 * Only an unauthenticated response invalidates the current login.
 *
 * A 403 means the session is valid but the current role cannot perform the
 * requested action. Reporting it as an auth failure would make AuthGate call
 * logout and destroy an otherwise healthy standard-user session.
 */
export function isSessionAuthenticationFailure(status: number): boolean {
  return status === 401;
}

function isMutatingMethod(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

function shouldReportAction(path: string, method: string): boolean {
  if (!isMutatingMethod(method)) return false;
  return ![
    '/api/auth/',
    '/api/llm/chat',
    '/api/profile-sync/import',
    '/api/addons/install-stream',
  ].some(prefix => path.startsWith(prefix));
}

function actionLabel(path: string, method: string): string {
  const normalized = path
    .replace(/^\/api\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/[-_/]+/g, ' ')
    .trim();
  return `${method.toUpperCase()} ${normalized || 'API action'}`;
}

async function reportAuthFailure(path: string, response: Response): Promise<void> {
  if (typeof window === 'undefined' || !shouldReportAuthFailure(path)) return;
  if (response.headers?.get('x-auth-failure-reason')?.trim().toLowerCase() === 'invalid-password') {
    return;
  }

  let payload: unknown;
  try {
    payload = await response.clone().json();
  } catch {
    payload = undefined;
  }

  if (
    payload
    && typeof payload === 'object'
    && (
      (payload as { sessionExpired?: unknown }).sessionExpired === false
      || (payload as { code?: unknown }).code === 'INVALID_PASSWORD'
    )
  ) {
    return;
  }

  window.dispatchEvent(new CustomEvent('mh:api-auth-failure', {
    detail: {
      path,
      status: response.status,
      payload,
    },
  }));
}

function reportAction(detail: {
  id: string;
  path: string;
  method: string;
  state: 'pending' | 'success' | 'error';
  status?: number;
  message?: string;
}): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('mh:api-action', { detail }));
}

/**
 * Fetch wrapper that automatically uses the correct API base URL
 *
 * Cookies belong to the selected backend. Cross-origin hosted requests include
 * them; local web and mobile retain their existing same-origin behavior.
 *
 * @param path - API path starting with /api/
 * @param init - Fetch options
 * @returns Fetch response
 */
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const apiBaseUrl = path.startsWith('/api/') ? getApiBaseUrl() : '';
  const url = apiBaseUrl ? `${apiBaseUrl}${path}` : path;
  const options: RequestInit = {
    ...init,
    credentials: init?.credentials ?? (apiBaseUrl ? 'include' : 'same-origin'),
  };
  const method = options.method || 'GET';
  const shouldReport = shouldReportAction(path, method);
  const actionId = shouldReport
    ? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    : '';

  if (shouldReport) {
    reportAction({
      id: actionId,
      path,
      method,
      state: 'pending',
      message: `${actionLabel(path, method)} started`,
    });
  }

  try {
    const response = await fetch(url, options);
    if (isSessionAuthenticationFailure(response.status)) {
      void reportAuthFailure(path, response);
    }
    if (shouldReport) {
      reportAction({
        id: actionId,
        path,
        method,
        state: response.ok ? 'success' : 'error',
        status: response.status,
        message: response.ok
          ? `${actionLabel(path, method)} completed`
          : `${actionLabel(path, method)} failed (${response.status})`,
      });
    }
    return response;
  } catch (error) {
    if (shouldReport) {
      reportAction({
        id: actionId,
        path,
        method,
        state: 'error',
        message: `${actionLabel(path, method)} failed: ${error instanceof Error ? error.message : 'Network error'}`,
      });
    }
    throw error;
  }
}

/**
 * Safely parse a JSON response body, returning null for empty bodies,
 * invalid JSON, or non-JSON proxy error pages.
 */
export async function readJsonSafe<T = any>(response: Response): Promise<T | null> {
  try {
    const parsed = await response.json();
    return parsed === undefined ? null : (parsed as T);
  } catch {
    return null;
  }
}

/**
 * Create an EventSource for SSE streaming
 *
 * Uses the same destination and credentials as ordinary API requests.
 * Mounted views retain ownership of stream lifetime and browser reconnection.
 *
 * @param path - API path with query string
 * @returns EventSource instance
 */
export function apiEventSource(path: string): EventSource {
  const useHostedCredentials = path.startsWith('/api/') && Boolean(getApiBaseUrl());
  return new EventSource(apiUrl(path), { withCredentials: useHostedCredentials });
}

/** Normalize a server URL to its origin, preserving explicit HTTP for local servers. */
export function normalizeUrl(url: string): string {
  if (!url.trim()) return '';
  const input = url.trim();
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) || /^https?:/i.test(input);
  const normalized = new URL(hasExplicitScheme ? input : `https://${input}`);
  if (normalized.protocol !== 'http:' && normalized.protocol !== 'https:') {
    throw new Error('Server URL must use http or https');
  }
  if (normalized.username || normalized.password) {
    throw new Error('Server URL must not contain embedded credentials');
  }
  normalized.pathname = '';
  normalized.search = '';
  normalized.hash = '';
  return normalized.origin;
}
