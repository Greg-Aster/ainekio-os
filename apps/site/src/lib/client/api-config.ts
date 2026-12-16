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

const SHARED_SNAPSHOT_STREAM_PREFIXES = [
  '/api/queue-stream',
  '/api/monitor/stream',
  '/api/training/stream',
  '/api/buffer-stream',
] as const;

function isSharedSnapshotStreamPath(path: string): boolean {
  return SHARED_SNAPSHOT_STREAM_PREFIXES.some(
    prefix => path === prefix || path.startsWith(`${prefix}?`),
  );
}

function canMultiplexAcrossTabs(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof BroadcastChannel === 'function'
    && typeof navigator !== 'undefined'
    && Boolean(navigator.locks && typeof navigator.locks.request === 'function')
  );
}

type SharedSseBusMessage =
  | { kind: 'hello'; clientId: string }
  | { kind: 'welcome'; target: string; readyState: number; replay: string[] }
  | { kind: 'open' }
  | { kind: 'message'; data: string }
  | { kind: 'error'; closed: boolean };

/**
 * Multiplexes read-only snapshot/buffer SSE streams across same-origin browser
 * tabs using Web Locks leader election + BroadcastChannel so N open tabs on
 * HTTP/1.1 (`http://localhost:4321`) share 1 TCP connection per stream instead
 * of exhausting Chromium's 6-connection-per-origin pool (which otherwise
 * starves `/api/tts-stream` and `/api/tts-queue-delivery` fetches).
 */
export class SharedTabEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly url: string;
  readonly withCredentials: boolean;

  readyState = 0;
  onopen: ((this: EventSource, ev: Event) => any) | null = null;
  onmessage: ((this: EventSource, ev: MessageEvent) => any) | null = null;
  onerror: ((this: EventSource, ev: Event) => any) | null = null;

  readonly #clientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  readonly #channel: BroadcastChannel;
  readonly #abort = new AbortController();
  #native: EventSource | null = null;
  #isLeader = false;
  #latestSnapshot: string | null = null;
  readonly #latestByMode = new Map<string, string>();

  constructor(fullUrl: string, withCredentials: boolean) {
    super();
    this.url = fullUrl;
    this.withCredentials = withCredentials;
    const channelKey = `mh:shared-sse:v1:${fullUrl}`;
    this.#channel = new BroadcastChannel(channelKey);
    this.#channel.onmessage = (ev: MessageEvent<SharedSseBusMessage>) => {
      if (this.readyState === 2) return;
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'hello') {
        if (!this.#isLeader || msg.clientId === this.#clientId) return;
        const replay = this.#collectReplay();
        this.#channel.postMessage({
          kind: 'welcome',
          target: msg.clientId,
          readyState: this.#native ? this.#native.readyState : 0,
          replay,
        } satisfies SharedSseBusMessage);
        return;
      }
      if (msg.kind === 'welcome') {
        if (this.#isLeader || msg.target !== this.#clientId) return;
        if (msg.readyState === 1 && this.readyState !== 1) {
          this.#deliverOpen();
        }
        for (const payload of msg.replay) {
          this.#deliverMessage(payload);
        }
        return;
      }
      if (this.#isLeader) return;
      if (msg.kind === 'open') {
        this.#deliverOpen();
      } else if (msg.kind === 'message') {
        this.#rememberReplay(msg.data);
        this.#deliverMessage(msg.data);
      } else if (msg.kind === 'error') {
        this.#deliverError(msg.closed);
      }
    };

    // Ask any existing leader tab for immediate cached state
    this.#channel.postMessage({ kind: 'hello', clientId: this.#clientId } satisfies SharedSseBusMessage);

    // Join Web Lock leader election; if leader tab closes, browser promotes next tab automatically
    void navigator.locks.request(
      channelKey,
      { signal: this.#abort.signal },
      async () => {
        if (this.readyState === 2) return;
        this.#becomeLeader();
        await new Promise<void>(resolve => {
          if (this.#abort.signal.aborted) {
            resolve();
            return;
          }
          this.#abort.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        this.#stepDownLeader();
      },
    ).catch(() => {
      // Aborted when close() is called before lock acquisition
    });
  }

  #rememberReplay(rawData: string): void {
    try {
      const parsed = JSON.parse(rawData) as { type?: unknown; mode?: unknown; messages?: unknown };
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.type === 'snapshot') {
        this.#latestSnapshot = rawData;
      } else if (parsed.type === 'update' && typeof parsed.mode === 'string' && Array.isArray(parsed.messages)) {
        this.#latestByMode.set(parsed.mode, rawData);
      }
    } catch {
      // Non-JSON or transient frames do not need replay caching
    }
  }

  #collectReplay(): string[] {
    const out: string[] = [];
    if (this.#latestSnapshot !== null) out.push(this.#latestSnapshot);
    for (const slice of this.#latestByMode.values()) out.push(slice);
    return out;
  }

  #becomeLeader(): void {
    if (this.readyState === 2) return;
    this.#isLeader = true;
    const real = new EventSource(this.url, { withCredentials: this.withCredentials });
    this.#native = real;
    real.onopen = () => {
      if (this.#native !== real || this.readyState === 2) return;
      this.#deliverOpen();
      this.#channel.postMessage({ kind: 'open' } satisfies SharedSseBusMessage);
    };
    real.onmessage = (ev: MessageEvent) => {
      if (this.#native !== real || this.readyState === 2) return;
      const data = String(ev.data ?? '');
      this.#rememberReplay(data);
      this.#deliverMessage(data);
      this.#channel.postMessage({ kind: 'message', data } satisfies SharedSseBusMessage);
    };
    real.onerror = () => {
      if (this.#native !== real || this.readyState === 2) return;
      const isClosed = real.readyState === 2;
      this.#deliverError(isClosed);
      this.#channel.postMessage({ kind: 'error', closed: isClosed } satisfies SharedSseBusMessage);
    };
  }

  #stepDownLeader(): void {
    this.#isLeader = false;
    if (this.#native) {
      this.#native.onopen = null;
      this.#native.onmessage = null;
      this.#native.onerror = null;
      this.#native.close();
      this.#native = null;
    }
  }

  #deliverOpen(): void {
    if (this.readyState === 2) return;
    this.readyState = 1;
    const ev = new Event('open');
    this.onopen?.call(this as unknown as EventSource, ev);
    this.dispatchEvent(ev);
  }

  #deliverMessage(data: string): void {
    if (this.readyState === 2) return;
    if (this.readyState === 0) this.readyState = 1;
    const ev = new MessageEvent('message', { data });
    this.onmessage?.call(this as unknown as EventSource, ev);
    this.dispatchEvent(ev);
  }

  #deliverError(closed: boolean): void {
    if (this.readyState === 2) return;
    this.readyState = closed ? 2 : 0;
    const ev = new Event('error');
    this.onerror?.call(this as unknown as EventSource, ev);
    this.dispatchEvent(ev);
    if (closed) this.close();
  }

  close(): void {
    if (this.readyState === 2) return;
    this.readyState = 2;
    this.#abort.abort();
    this.#stepDownLeader();
    this.#channel.onmessage = null;
    this.#channel.close();
  }
}

type TtsOwnerBusMessage =
  | { kind: 'claim'; tabId: string; claimedAt: number }
  | { kind: 'released'; tabId: string };

/**
 * Ensures only the newest open tab holds an active `/api/tts-queue-stream`
 * HTTP/1.1 connection while older tabs release their underlying socket and
 * automatically reclaim ownership if the active tab closes.
 */
class SingleOwnerTtsEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly url: string;
  readonly withCredentials: boolean;

  readyState = 0;
  onopen: ((this: EventSource, ev: Event) => any) | null = null;
  onmessage: ((this: EventSource, ev: MessageEvent) => any) | null = null;
  onerror: ((this: EventSource, ev: Event) => any) | null = null;

  readonly #tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  readonly #claimedAt = Date.now() + Math.random();
  readonly #channel: BroadcastChannel;
  readonly #abort = new AbortController();
  #native: EventSource | null = null;
  #supersededBy: string | null = null;

  constructor(fullUrl: string, withCredentials: boolean) {
    super();
    this.url = fullUrl;
    this.withCredentials = withCredentials;
    this.#channel = new BroadcastChannel('mh:tts-owner:v1');
    this.#channel.onmessage = (ev: MessageEvent<TtsOwnerBusMessage>) => {
      if (this.readyState === 2) return;
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'claim' && msg.tabId !== this.#tabId) {
        if (msg.claimedAt >= this.#claimedAt) {
          this.#supersededBy = msg.tabId;
          this.#parkNativeSocket();
          this.#watchActiveOwnerLock(msg.tabId);
        } else if (this.#native) {
          // Re-assert newer ownership so an older tab doesn't steal the socket
          this.#channel.postMessage({
            kind: 'claim',
            tabId: this.#tabId,
            claimedAt: this.#claimedAt,
          } satisfies TtsOwnerBusMessage);
        }
      } else if (msg.kind === 'released' && this.#supersededBy === msg.tabId) {
        this.#supersededBy = null;
        this.#connectNativeSocket();
      }
    };

    // Hold a per-tab Web Lock while active so abrupt tab crash/close wakes standbys instantly
    void navigator.locks.request(
      `mh:tts-owner-tab:${this.#tabId}`,
      { signal: this.#abort.signal },
      () => new Promise<void>(resolve => {
        if (this.#abort.signal.aborted) {
          resolve();
          return;
        }
        this.#abort.signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    ).catch(() => {});

    this.#connectNativeSocket();
  }

  #watchActiveOwnerLock(ownerTabId: string): void {
    void navigator.locks.request(
      `mh:tts-owner-tab:${ownerTabId}`,
      { signal: this.#abort.signal },
      async () => {
        if (this.readyState !== 2 && this.#supersededBy === ownerTabId) {
          this.#supersededBy = null;
          this.#connectNativeSocket();
        }
      },
    ).catch(() => {});
  }

  #connectNativeSocket(): void {
    if (this.readyState === 2 || this.#native) return;
    this.#channel.postMessage({
      kind: 'claim',
      tabId: this.#tabId,
      claimedAt: this.#claimedAt,
    } satisfies TtsOwnerBusMessage);

    const real = new EventSource(this.url, { withCredentials: this.withCredentials });
    this.#native = real;
    real.onopen = () => {
      if (this.#native !== real || this.readyState === 2) return;
      this.readyState = 1;
      const ev = new Event('open');
      this.onopen?.call(this as unknown as EventSource, ev);
      this.dispatchEvent(ev);
    };
    real.onmessage = (ev: MessageEvent) => {
      if (this.#native !== real || this.readyState === 2) return;
      this.readyState = 1;
      const msgEv = new MessageEvent('message', { data: ev.data });
      this.onmessage?.call(this as unknown as EventSource, msgEv);
      this.dispatchEvent(msgEv);
    };
    real.onerror = () => {
      if (this.#native !== real || this.readyState === 2) return;
      const isClosed = real.readyState === 2;
      this.readyState = isClosed ? 2 : 0;
      const errEv = new Event('error');
      this.onerror?.call(this as unknown as EventSource, errEv);
      this.dispatchEvent(errEv);
      if (isClosed) this.close();
    };
  }

  #parkNativeSocket(): void {
    if (!this.#native) return;
    this.#native.onopen = null;
    this.#native.onmessage = null;
    this.#native.onerror = null;
    this.#native.close();
    this.#native = null;
    if (this.readyState !== 2) this.readyState = 1;
  }

  close(): void {
    if (this.readyState === 2) return;
    this.readyState = 2;
    const wasActive = this.#native !== null;
    this.#parkNativeSocket();
    this.#abort.abort();
    if (wasActive) {
      try {
        this.#channel.postMessage({ kind: 'released', tabId: this.#tabId } satisfies TtsOwnerBusMessage);
      } catch {}
    }
    this.#channel.onmessage = null;
    this.#channel.close();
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
  const fullUrl = apiUrl(path);
  if (canMultiplexAcrossTabs()) {
    if (isSharedSnapshotStreamPath(path)) {
      return new SharedTabEventSource(fullUrl, useHostedCredentials) as unknown as EventSource;
    }
    if (path === '/api/tts-queue-stream' || path.startsWith('/api/tts-queue-stream?')) {
      return new SingleOwnerTtsEventSource(fullUrl, useHostedCredentials) as unknown as EventSource;
    }
  }
  return new EventSource(fullUrl, { withCredentials: useHostedCredentials });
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
