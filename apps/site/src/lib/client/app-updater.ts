/**
 * App Update Checker
 *
 * Platform-aware update system:
 * - Mobile (React Native): Opens the configured server's APK download
 * - Web/Desktop: Uses git pull to update server code
 */

import { get, writable, type Writable } from 'svelte/store';
import { apiFetch, isMobileApp, isReactNativeWebView } from './api-config';
import { getRemoteSyncConfig } from './profile-sync';

// Types for mobile APK updates
interface MobileVersionInfo {
  version: string;
  versionCode: number;
  releaseDate: string;
  releaseNotes: string;
  downloadUrl: string;
  fileSize: number;
  checksum?: string;
  minAndroidVersion: number;
}

// Types for server (git) updates
interface ServerUpdateInfo {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  commitsAhead: number;
  commitsBehind: number;
  changesSummary: string[];
  canUpdate: boolean;
  reason?: string;
}

export interface UpdateState {
  // Common state
  checking: boolean;
  updating: boolean;
  updateProgress: number;
  updateAvailable: boolean;
  restartRequired: boolean;
  restartRequested: boolean;
  error: string | null;
  lastChecked: string | null;

  // Platform detection
  platform: 'mobile' | 'server' | 'unknown';

  // Mobile-specific
  currentVersion: string;
  currentVersionCode: number;
  latestMobileVersion: MobileVersionInfo | null;

  // Server-specific
  serverUpdateInfo: ServerUpdateInfo | null;
}

interface AppInfo {
  version: string;
  versionCode: number;
  packageName: string;
}

// Initial state
const initialState: UpdateState = {
  checking: false,
  updating: false,
  updateProgress: 0,
  updateAvailable: false,
  restartRequired: false,
  restartRequested: false,
  error: null,
  lastChecked: null,
  platform: 'unknown',
  currentVersion: '0.0.0',
  currentVersionCode: 0,
  latestMobileVersion: null,
  serverUpdateInfo: null,
};

const NATIVE_DOWNLOAD_ACK_TIMEOUT_MS = 15_000;

// Stores
export const updateState: Writable<UpdateState> = writable(initialState);
let nativeListenerWindow: Window | null = null;
let nativeListenerDocument: Document | null = null;
let mobileReleaseBaseUrl: string | null = null;
let pendingDownloadUrl: string | null = null;
let pendingDownloadTimer: ReturnType<typeof setTimeout> | null = null;
let checkEpoch = 0;
let activeCheckController: AbortController | null = null;

function clearPendingDownload(): void {
  pendingDownloadUrl = null;
  if (pendingDownloadTimer !== null) {
    clearTimeout(pendingDownloadTimer);
    pendingDownloadTimer = null;
  }
}

function cancelActiveCheck(): void {
  checkEpoch += 1;
  if (activeCheckController) {
    activeCheckController.abort();
    activeCheckController = null;
  }
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await response.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatResponseError(
  data: Record<string, unknown> | null,
  status: number,
  fallbackPrefix = 'Server returned',
): string {
  return typeof data?.error === 'string' && data.error.trim().length > 0
    ? data.error
    : `${fallbackPrefix} ${status}`;
}

function recordUpdateError(err: unknown, fallback: string): Error {
  const error = err instanceof Error ? err : new Error(fallback);
  const message = error.message || fallback;
  updateState.update(s => ({
    ...s,
    updating: false,
    error: message,
  }));
  return error;
}

function handleNativeUpdateMessage(event: Event): void {
  if (!pendingDownloadUrl) return;
  const raw = (event as MessageEvent).data;
  if (typeof raw !== 'string') return;

  let message: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    message = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  if (message.type !== 'url-opened' || typeof message.url !== 'string' || message.url !== pendingDownloadUrl) {
    return;
  }

  clearPendingDownload();

  if (message.success === true) {
    updateState.update(state => ({
      ...state,
      updating: false,
      updateProgress: 100,
      error: null,
    }));
    return;
  }

  const error = typeof message.error === 'string' && message.error.trim().length > 0
    ? message.error
    : 'The mobile release download could not be opened';
  updateState.update(state => ({
    ...state,
    updating: false,
    updateProgress: 0,
    error,
  }));
}

function installNativeUpdateListener(): void {
  if (typeof window !== 'undefined' && nativeListenerWindow !== window) {
    nativeListenerWindow?.removeEventListener?.('message', handleNativeUpdateMessage);
    window.addEventListener?.('message', handleNativeUpdateMessage);
    nativeListenerWindow = window;
  }
  if (typeof document !== 'undefined' && nativeListenerDocument !== document) {
    nativeListenerDocument?.removeEventListener?.('message', handleNativeUpdateMessage);
    document.addEventListener?.('message', handleNativeUpdateMessage);
    nativeListenerDocument = document;
  }
}

function parseAppInfo(value: unknown): AppInfo {
  if (!value || typeof value !== 'object') {
    throw new Error('App information response must be an object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.version !== 'string' || record.version.trim().length === 0) {
    throw new Error('App information is missing a version');
  }
  if (!Number.isInteger(record.versionCode) || (record.versionCode as number) < 0) {
    throw new Error('App information contains an invalid version code');
  }
  if (typeof record.packageName !== 'string' || record.packageName.trim().length === 0) {
    throw new Error('App information is missing a package name');
  }
  return {
    version: record.version.trim(),
    versionCode: record.versionCode as number,
    packageName: record.packageName.trim(),
  };
}

/**
 * Detect current platform
 */
function detectPlatform(): 'mobile' | 'server' {
  return isMobileApp() ? 'mobile' : 'server';
}

/**
 * Get current app info from the maintained React Native bridge
 */
async function getCurrentAppInfo(signal?: AbortSignal): Promise<AppInfo> {
  if (!isMobileApp()) {
    throw new Error('Mobile app information was requested outside the mobile app');
  }

  if (isReactNativeWebView()) {
    const response = await apiFetch('/api/app-info', signal ? { signal } : undefined);
    if (!response.ok) {
      const errorData = await readJsonSafe(response);
      throw new Error(formatResponseError(errorData, response.status, 'App information request returned'));
    }
    const data = await readJsonSafe(response);
    if (!data) {
      throw new Error('App information response was not valid JSON');
    }
    return parseAppInfo(data);
  }

  throw new Error('This mobile runtime does not expose the maintained React Native update bridge');
}

/**
 * Check for available updates (platform-aware)
 */
export async function checkForUpdates(): Promise<boolean> {
  const platform = detectPlatform();
  activeCheckController?.abort();
  const epoch = ++checkEpoch;
  const controller = new AbortController();
  activeCheckController = controller;

  updateState.update(s => ({
    ...s,
    checking: true,
    error: null,
    platform,
  }));

  try {
    if (platform === 'mobile') {
      return await checkMobileUpdate(controller.signal, epoch);
    } else {
      return await checkServerUpdate(controller.signal, epoch);
    }
  } catch (e) {
    if (epoch !== checkEpoch || controller.signal.aborted) {
      return false;
    }
    const errorMsg = e instanceof Error ? e.message : 'Failed to check for updates';
    updateState.update(s => ({
      ...s,
      checking: false,
      error: errorMsg,
    }));
    throw e instanceof Error ? e : new Error(errorMsg);
  } finally {
    if (activeCheckController === controller) {
      activeCheckController = null;
    }
  }
}

export function resolveValidatedMobileDownloadUrl(rawDownloadUrl: string, releaseBaseUrl: string): string {
  if (typeof rawDownloadUrl !== 'string' || !rawDownloadUrl.trim()) {
    throw new Error('Mobile release download URL is missing');
  }

  let expectedBase: URL;
  try {
    expectedBase = new URL(releaseBaseUrl);
  } catch {
    throw new Error('Configured mobile release server URL is invalid');
  }
  if (expectedBase.protocol !== 'http:' && expectedBase.protocol !== 'https:') {
    throw new Error('Configured mobile release server URL must use http or https');
  }

  let resolved: URL;
  try {
    resolved = new URL(rawDownloadUrl.trim(), expectedBase);
  } catch {
    throw new Error('Mobile release download URL is invalid');
  }

  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error('Mobile release download URL must use http or https');
  }
  if (resolved.username || resolved.password) {
    throw new Error('Mobile release download URL must not contain embedded credentials');
  }
  if (resolved.origin !== expectedBase.origin) {
    throw new Error('Mobile release download URL must match the configured release server origin');
  }
  if (resolved.pathname !== '/api/mobile/download') {
    throw new Error('Mobile release download URL must point to /api/mobile/download');
  }

  return resolved.toString();
}

/**
 * Check for mobile APK updates
 */
async function checkMobileUpdate(signal: AbortSignal, epoch: number): Promise<boolean> {
  const appInfo = await getCurrentAppInfo(signal);
  if (epoch !== checkEpoch || signal.aborted) return false;

  const remoteConfig = await getRemoteSyncConfig({ signal });
  if (epoch !== checkEpoch || signal.aborted) return false;

  if (!remoteConfig.configured || !remoteConfig.serverUrl) {
    throw new Error('Configure a remote Ainekio OS server before checking for mobile updates');
  }
  const versionUrl = new URL('/api/mobile/version', remoteConfig.serverUrl);
  versionUrl.searchParams.set('current', appInfo.version);
  versionUrl.searchParams.set('versionCode', String(appInfo.versionCode));

  updateState.update(s => ({
    ...s,
    currentVersion: appInfo.version,
    currentVersionCode: appInfo.versionCode,
  }));

  const response = await fetch(versionUrl, { credentials: 'omit', signal });
  if (epoch !== checkEpoch || signal.aborted) return false;

  if (!response.ok) {
    const errorData = await readJsonSafe(response);
    if (epoch !== checkEpoch || signal.aborted) return false;
    throw new Error(formatResponseError(errorData, response.status));
  }

  const data = await readJsonSafe(response);
  if (epoch !== checkEpoch || signal.aborted) return false;

  const latestRaw = data?.latest;
  if (!latestRaw || typeof latestRaw !== 'object' || Array.isArray(latestRaw)) {
    throw new Error('Mobile update server returned invalid release metadata');
  }
  const latest = latestRaw as Record<string, unknown>;
  if (
    typeof latest.downloadUrl !== 'string'
    || typeof latest.version !== 'string'
    || latest.version.trim().length === 0
    || typeof latest.fileSize !== 'number'
    || !Number.isFinite(latest.fileSize)
    || latest.fileSize < 0
  ) {
    throw new Error('Mobile update server returned invalid release metadata');
  }
  resolveValidatedMobileDownloadUrl(latest.downloadUrl, remoteConfig.serverUrl);
  mobileReleaseBaseUrl = remoteConfig.serverUrl;

  const updateAvailable = Boolean(data?.updateAvailable);
  const parsedLatest: MobileVersionInfo = {
    version: latest.version.trim(),
    versionCode: typeof latest.versionCode === 'number' && Number.isFinite(latest.versionCode) ? latest.versionCode : 0,
    releaseDate: typeof latest.releaseDate === 'string' ? latest.releaseDate : '',
    releaseNotes: typeof latest.releaseNotes === 'string' ? latest.releaseNotes : '',
    downloadUrl: latest.downloadUrl,
    fileSize: latest.fileSize,
    checksum: typeof latest.checksum === 'string' && latest.checksum.trim().length > 0 ? latest.checksum.trim() : undefined,
    minAndroidVersion: typeof latest.minAndroidVersion === 'number' && Number.isFinite(latest.minAndroidVersion) ? latest.minAndroidVersion : 0,
  };

  updateState.update(s => ({
    ...s,
    checking: false,
    latestMobileVersion: parsedLatest,
    updateAvailable,
    lastChecked: new Date().toISOString(),
  }));

  return updateAvailable;
}

/**
 * Check for server (git) updates
 */
async function checkServerUpdate(signal: AbortSignal, epoch: number): Promise<boolean> {
  const response = await apiFetch('/api/server-update', { signal });
  if (epoch !== checkEpoch || signal.aborted) return false;

  if (!response.ok) {
    const errorData = await readJsonSafe(response);
    if (epoch !== checkEpoch || signal.aborted) return false;
    throw new Error(formatResponseError(errorData, response.status));
  }

  const data = await readJsonSafe(response);
  if (epoch !== checkEpoch || signal.aborted) return false;

  if (!data || typeof data.currentVersion !== 'string' || typeof data.updateAvailable !== 'boolean') {
    throw new Error('Server returned invalid update status');
  }

  const info: ServerUpdateInfo = {
    updateAvailable: data.updateAvailable,
    currentVersion: data.currentVersion,
    latestVersion: typeof data.latestVersion === 'string' ? data.latestVersion : null,
    commitsAhead: typeof data.commitsAhead === 'number' && Number.isFinite(data.commitsAhead) ? data.commitsAhead : 0,
    commitsBehind: typeof data.commitsBehind === 'number' && Number.isFinite(data.commitsBehind) ? data.commitsBehind : 0,
    changesSummary: Array.isArray(data.changesSummary)
      ? data.changesSummary.filter((entry): entry is string => typeof entry === 'string')
      : [],
    canUpdate: data.canUpdate === true,
    reason: typeof data.reason === 'string' ? data.reason : undefined,
  };

  updateState.update(s => ({
    ...s,
    checking: false,
    serverUpdateInfo: info,
    updateAvailable: info.updateAvailable,
    currentVersion: info.currentVersion,
    lastChecked: new Date().toISOString(),
  }));

  return info.updateAvailable;
}

/**
 * Perform update (platform-aware)
 */
export async function performUpdate(): Promise<void> {
  const state = get(updateState);

  if (state.updating) {
    return;
  }

  if (!state.updateAvailable) {
    throw recordUpdateError(new Error('No update available'), 'No update available');
  }

  if (state.platform === 'mobile') {
    return await downloadMobileRelease();
  } else {
    return await updateServer();
  }
}

/**
 * Download and install APK (mobile)
 */
async function downloadMobileRelease(): Promise<void> {
  const state = get(updateState);

  if (state.updating) {
    return;
  }

  if (!state.latestMobileVersion) {
    throw recordUpdateError(new Error('No update available to download'), 'No update available to download');
  }

  cancelActiveCheck();
  clearPendingDownload();
  installNativeUpdateListener();
  updateState.update(s => ({ ...s, checking: false, updating: true, updateProgress: 0, error: null }));

  try {
    // Get and validate full download URL against the configured release origin
    if (!mobileReleaseBaseUrl) {
      throw new Error('Check for mobile updates before starting a download');
    }
    const downloadUrl = resolveValidatedMobileDownloadUrl(
      state.latestMobileVersion.downloadUrl,
      mobileReleaseBaseUrl,
    );

    if (isReactNativeWebView()) {
      // React Native: ask the native layer to open the signed APK download.
      const bridge = (window as any).ReactNativeWebView;
      if (!bridge || typeof bridge.postMessage !== 'function') {
        throw new Error('React Native update bridge is unavailable');
      }
      pendingDownloadUrl = downloadUrl;
      if (typeof setTimeout === 'function') {
        pendingDownloadTimer = setTimeout(() => {
          if (pendingDownloadUrl !== downloadUrl) return;
          clearPendingDownload();
          updateState.update(s => ({
            ...s,
            updating: false,
            updateProgress: 0,
            error: 'Timed out waiting for the mobile app to open the release download',
          }));
        }, NATIVE_DOWNLOAD_ACK_TIMEOUT_MS);
      }
      bridge.postMessage(JSON.stringify({
        type: 'open-url',
        url: downloadUrl,
        purpose: 'mobile-update',
      }));
      if (pendingDownloadUrl === downloadUrl) {
        updateState.update(s => ({ ...s, updateProgress: 10 }));
      }
    } else {
      throw new Error('This mobile runtime cannot install Ainekio OS updates');
    }
  } catch (e) {
    clearPendingDownload();
    throw recordUpdateError(e, 'Download failed');
  }
}

/**
 * Update server via git pull
 */
async function updateServer(): Promise<void> {
  const state = get(updateState);

  if (state.updating) {
    return;
  }

  if (!state.serverUpdateInfo?.canUpdate) {
    throw recordUpdateError(
      new Error(state.serverUpdateInfo?.reason || 'Cannot update'),
      'Cannot update',
    );
  }

  cancelActiveCheck();
  updateState.update(s => ({ ...s, checking: false, updating: true, updateProgress: 0, error: null }));

  try {
    // Perform git pull
    updateState.update(s => ({ ...s, updateProgress: 30 }));

    const response = await apiFetch('/api/server-update', {
      method: 'POST',
    });

    if (!response.ok) {
      const errorData = await readJsonSafe(response);
      throw new Error(formatResponseError(errorData, response.status, 'Update failed with HTTP'));
    }

    const result = await readJsonSafe(response);
    updateState.update(s => ({ ...s, updateProgress: 80 }));

    if (!result) {
      throw new Error('Server returned an invalid update response');
    }

    if (!result.success) {
      const msg = typeof result.message === 'string' && result.message.trim().length > 0
        ? result.message
        : typeof result.error === 'string' && result.error.trim().length > 0
          ? result.error
          : 'Update failed';
      throw new Error(msg);
    }

    const newCommit = typeof result.newCommit === 'string' && result.newCommit.trim().length > 0
      ? result.newCommit.trim()
      : undefined;
    const restartRequired = result.restartRequired === true;

    updateState.update(s => {
      const resolvedVersion = newCommit ?? s.serverUpdateInfo?.currentVersion ?? s.currentVersion;
      return {
        ...s,
        updating: false,
        updateProgress: 100,
        updateAvailable: false,
        restartRequired,
        restartRequested: restartRequired ? false : s.restartRequested,
        currentVersion: resolvedVersion,
        serverUpdateInfo: s.serverUpdateInfo
          ? {
              ...s.serverUpdateInfo,
              updateAvailable: false,
              canUpdate: false,
              changesSummary: [],
              currentVersion: resolvedVersion,
              commitsBehind: 0,
              reason: undefined,
            }
          : null,
      };
    });

    // Show restart message
    if (typeof result.restartMessage === 'string' && result.restartMessage) {
      console.log('[app-updater]', result.restartMessage);
    }
  } catch (e) {
    throw recordUpdateError(e, 'Update failed');
  }
}

/**
 * Restart server (web/desktop only)
 */
export async function restartServer(): Promise<void> {
  if (isMobileApp()) {
    throw new Error('Server restart is not available on mobile');
  }

  const response = await apiFetch('/api/server-update/restart', {
    method: 'POST',
  });
  if (!response.ok) {
    const errorData = await readJsonSafe(response);
    throw new Error(formatResponseError(errorData, response.status, 'Restart failed with HTTP'));
  }

  updateState.update(s => ({
    ...s,
    restartRequested: true,
  }));
}

/**
 * Format file size for display
 */
export function formatFileSize(bytes: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown size';
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Format relative time
 */
export function formatRelativeTime(isoString: string | null): string {
  if (!isoString) return 'Never';

  const date = new Date(isoString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffMins < 1440) return `${Math.floor(diffMins / 60)}h ago`;
  return date.toLocaleDateString();
}

/**
 * Initialize update checker (call on app start)
 */
export async function initUpdateChecker(): Promise<void> {
  const platform = detectPlatform();

  updateState.update(s => ({ ...s, platform }));

  if (platform === 'mobile') {
    installNativeUpdateListener();
    activeCheckController?.abort();
    const epoch = ++checkEpoch;
    const controller = new AbortController();
    activeCheckController = controller;

    try {
      const appInfo = await getCurrentAppInfo(controller.signal);
      if (epoch !== checkEpoch || controller.signal.aborted) {
        return;
      }
      updateState.update(s => ({
        ...s,
        currentVersion: appInfo.version,
        currentVersionCode: appInfo.versionCode,
        error: null,
      }));
    } catch (error) {
      if (epoch !== checkEpoch || controller.signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to load mobile app information';
      updateState.update(s => ({ ...s, error: message }));
      throw error instanceof Error ? error : new Error(message);
    } finally {
      if (activeCheckController === controller) {
        activeCheckController = null;
      }
    }
  }
}
