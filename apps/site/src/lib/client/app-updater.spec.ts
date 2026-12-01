import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { get, writable } from 'svelte/store';
import {
  checkForUpdates,
  formatFileSize,
  initUpdateChecker,
  performUpdate,
  resolveValidatedMobileDownloadUrl,
  restartServer,
  updateState,
  type UpdateState,
} from './app-updater.js';

const require = createRequire(import.meta.url);

function resetState(overrides: Partial<UpdateState> = {}): void {
  updateState.set({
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
    ...overrides,
  });
}

function renderSvelteComponent(
  relativePath: string,
  dependencies: Record<string, unknown>,
  initialState: Record<string, unknown> = {},
): string {
  let component = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  if (Object.keys(initialState).length > 0) {
    const match = component.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)!;
    const offset = match.index! + match[0].indexOf('>') + 1;
    const script = ts.createSourceFile(relativePath, match[1], ts.ScriptTarget.Latest, true);
    const remaining = new Set(Object.keys(initialState));
    const edits: Array<{ start: number; end: number; value: string }> = [];
    for (const statement of script.statements.filter(ts.isVariableStatement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(script);
        if (!remaining.has(name) || !declaration.initializer) continue;
        edits.push({
          start: offset + declaration.initializer.getStart(script),
          end: offset + declaration.initializer.end,
          value: `__renderState[${JSON.stringify(name)}]`,
        });
        remaining.delete(name);
      }
    }
    assert.equal(remaining.size, 0, `Unknown render fields: ${[...remaining].join(', ')}`);
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      component = component.slice(0, edit.start) + edit.value + component.slice(edit.end);
    }
  }
  const compiled = compile(component, { filename: relativePath, generate: 'server' }).js.code;
  const code = ts.transpileModule(compiled, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const context = vm.createContext({
    __renderState: initialState,
    exports: {},
    require: (id: string) => (Object.hasOwn(dependencies, id) ? dependencies[id] : require(id)),
  });
  vm.runInContext(code, context);
  const { render } = require('svelte/server');
  return render(context.exports.default).body as string;
}

async function withMobileGlobals<T>(
  postMessage: (raw: string) => void,
  fn: (env: { win: EventTarget & { ReactNativeWebView: { postMessage: (raw: string) => void } }; doc: EventTarget }) => Promise<T>,
): Promise<T> {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const win = Object.assign(new EventTarget(), {
    ReactNativeWebView: { postMessage },
  });
  const doc = new EventTarget();
  globalThis.window = win as unknown as Window & typeof globalThis;
  globalThis.document = doc as unknown as Document;
  try {
    return await fn({ win, doc });
  } finally {
    if (prevWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) Reflect.deleteProperty(globalThis, 'document');
    else globalThis.document = prevDocument;
  }
}

test('resolveValidatedMobileDownloadUrl requires exact /api/mobile/download pathname and origin match', () => {
  assert.equal(
    resolveValidatedMobileDownloadUrl('/api/mobile/download?version=1.2.3', 'https://updates.example.com'),
    'https://updates.example.com/api/mobile/download?version=1.2.3',
  );
  assert.equal(
    resolveValidatedMobileDownloadUrl('https://updates.example.com/api/mobile/download?version=1.2.3', 'https://updates.example.com/base'),
    'https://updates.example.com/api/mobile/download?version=1.2.3',
  );

  for (const bad of [
    '/evil?next=/api/mobile/download',
    '/api/mobile/download/',
    '/api/mobile/download/extra',
    '/api/mobile/download/../../etc/passwd',
    'https://updates.example.com/other/path',
    'https://evil.example.com/api/mobile/download?version=1.2.3',
    'https://user:pass@updates.example.com/api/mobile/download',
    'javascript:alert(1)',
    'file:///api/mobile/download',
    '   ',
  ]) {
    assert.throws(
      () => resolveValidatedMobileDownloadUrl(bad, 'https://updates.example.com'),
      /Mobile release download URL/,
      `expected rejection for ${bad}`,
    );
  }
});

test('formatFileSize guards non-finite and negative values without rendering NaN MB', () => {
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(2 * 1024 * 1024), '2.0 MB');
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, undefined as unknown as number]) {
    const formatted = formatFileSize(invalid);
    assert.doesNotMatch(formatted, /NaN|Infinity/);
    assert.equal(formatted, 'Unknown size');
  }
});

test('mobile download matches exact pendingDownloadUrl, ignores mismatched messages, and clears stuck updating on timeout', async (t) => {
  const originalFetch = globalThis.fetch;
  const posted: Array<Record<string, unknown>> = [];

  await withMobileGlobals(
    raw => posted.push(JSON.parse(raw)),
    async ({ win }) => {
      resetState();
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url === '/api/app-info') {
          return Response.json({ version: '1.0.0', versionCode: 10, packageName: 'com.metahuman.os' });
        }
        if (url === '/api/profile-sync/config') {
          return Response.json({ configured: true, serverUrl: 'https://release.example.com' });
        }
        if (url.startsWith('https://release.example.com/api/mobile/version')) {
          return Response.json({
            updateAvailable: true,
            latest: {
              version: '1.1.0',
              versionCode: 11,
              releaseDate: '2026-11-29',
              releaseNotes: 'Fixes',
              downloadUrl: '/api/mobile/download?version=1.1.0',
              fileSize: 4096,
              checksum: 'a'.repeat(64),
              minAndroidVersion: 26,
            },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      try {
        const available = await checkForUpdates();
        assert.equal(available, true);
        assert.equal(get(updateState).latestMobileVersion?.checksum, 'a'.repeat(64));

        await performUpdate();
        // Double invocation while updating must be ignored
        await performUpdate();
        assert.equal(posted.length, 1);
        const expectedUrl = 'https://release.example.com/api/mobile/download?version=1.1.0';
        assert.equal(posted[0].url, expectedUrl);
        assert.equal(get(updateState).updating, true);

        // Unrelated message containing /api/mobile/download substring must NOT complete the download
        win.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: 'url-opened',
            url: 'https://other.example.com/api/mobile/download?version=9.9.9',
            success: true,
          }),
        }));
        assert.equal(get(updateState).updating, true, 'mismatched URL must be ignored');

        // Exact matching failure message clears updating and records error
        win.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: 'url-opened',
            url: expectedUrl,
            success: false,
            error: 'No browser installed',
          }),
        }));
        assert.equal(get(updateState).updating, false);
        assert.equal(get(updateState).error, 'No browser installed');

        // Retry and verify exact matching success message completes cleanly
        await performUpdate();
        assert.equal(posted.length, 2);
        win.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            type: 'url-opened',
            url: expectedUrl,
            success: true,
          }),
        }));
        assert.equal(get(updateState).updating, false);
        assert.equal(get(updateState).updateProgress, 100);
        assert.equal(get(updateState).error, null);

        // Verify missing native acknowledgement times out cleanly instead of hanging forever
        t.mock.timers.enable({ apis: ['setTimeout'] });
        await performUpdate();
        assert.equal(get(updateState).updating, true);
        t.mock.timers.tick(15_000);
        assert.equal(get(updateState).updating, false);
        assert.match(get(updateState).error ?? '', /Timed out/);
      } finally {
        t.mock.timers.reset();
        globalThis.fetch = originalFetch;
      }
    },
  );
});

test('server update preserves currentVersion when newCommit is absent, clears stale update state, and handles non-JSON errors', async () => {
  const originalFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  Reflect.deleteProperty(globalThis, 'window');

  let postBody: Response = Response.json({
    success: true,
    message: 'Already up to date',
    restarting: false,
    restartRequired: false,
  });
  let postCount = 0;

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === '/api/server-update' && (!init?.method || init.method === 'GET')) {
      return Response.json({
        updateAvailable: true,
        currentVersion: '0.2.0 (abc1234)',
        latestVersion: 'def5678',
        commitsAhead: 0,
        commitsBehind: 2,
        changesSummary: ['abc1234 -> def5678 fix perimeter'],
        canUpdate: true,
      });
    }
    if (url === '/api/server-update' && init?.method === 'POST') {
      postCount += 1;
      return postBody;
    }
    if (url === '/api/server-update/restart' && init?.method === 'POST') {
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    resetState();
    assert.equal(await checkForUpdates(), true);
    assert.equal(get(updateState).serverUpdateInfo?.currentVersion, '0.2.0 (abc1234)');

    // "Already up to date" (no newCommit): must preserve currentVersion and clear canUpdate/changesSummary
    await performUpdate();
    assert.equal(postCount, 1);
    const afterUpToDate = get(updateState);
    assert.equal(afterUpToDate.updating, false);
    assert.equal(afterUpToDate.updateAvailable, false);
    assert.equal(afterUpToDate.restartRequired, false);
    assert.equal(afterUpToDate.currentVersion, '0.2.0 (abc1234)');
    assert.equal(afterUpToDate.serverUpdateInfo?.currentVersion, '0.2.0 (abc1234)');
    assert.equal(afterUpToDate.serverUpdateInfo?.canUpdate, false);
    assert.deepEqual(afterUpToDate.serverUpdateInfo?.changesSummary, []);
    assert.equal(afterUpToDate.serverUpdateInfo?.commitsBehind, 0);

    // Calling performUpdate when no update is available must record error into updateState.error
    await assert.rejects(performUpdate(), /No update available/);
    assert.equal(get(updateState).error, 'No update available');

    // Non-JSON 502 on POST /api/server-update must record HTTP error without SyntaxError
    await checkForUpdates();
    postBody = new Response('<html>502 Bad Gateway</html>', { status: 502 });
    await assert.rejects(performUpdate(), /502/);
    assert.doesNotMatch(get(updateState).error ?? '', /SyntaxError/);
    assert.match(get(updateState).error ?? '', /502/);

    // Non-JSON 502 on restart must throw HTTP error without SyntaxError and not set restartRequested
    await assert.rejects(restartServer(), /502/);
    assert.equal(get(updateState).restartRequested, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevWindow !== undefined) globalThis.window = prevWindow;
  }
});

test('performUpdate records early guard errors for missing mobile version or blocked server updates and prevents double-invocation', async () => {
  const originalFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  Reflect.deleteProperty(globalThis, 'window');

  try {
    resetState({
      platform: 'mobile',
      updateAvailable: true,
      latestMobileVersion: null,
    });
    await assert.rejects(performUpdate(), /No update available to download/);
    assert.equal(get(updateState).error, 'No update available to download');

    resetState({
      platform: 'server',
      updateAvailable: true,
      serverUpdateInfo: {
        updateAvailable: true,
        currentVersion: '0.2.0 (1111111)',
        latestVersion: '2222222',
        commitsAhead: 0,
        commitsBehind: 1,
        changesSummary: ['pending'],
        canUpdate: false,
        reason: 'Local changes detected',
      },
    });
    await assert.rejects(performUpdate(), /Local changes detected/);
    assert.equal(get(updateState).error, 'Local changes detected');

    // In-flight server update ignores concurrent second performUpdate invocation
    let releasePost!: (response: Response) => void;
    let postCalls = 0;
    globalThis.fetch = async () => {
      postCalls += 1;
      return new Promise<Response>(resolve => { releasePost = resolve; });
    };
    resetState({
      platform: 'server',
      updateAvailable: true,
      serverUpdateInfo: {
        updateAvailable: true,
        currentVersion: '0.2.0 (1111111)',
        latestVersion: '2222222',
        commitsAhead: 0,
        commitsBehind: 1,
        changesSummary: ['commit 1'],
        canUpdate: true,
      },
    });
    const first = performUpdate();
    const second = performUpdate();
    await second;
    assert.equal(postCalls, 1, 'concurrent performUpdate must not issue a second POST');
    releasePost(Response.json({
      success: true,
      newCommit: '2222222',
      restartRequired: true,
    }));
    await first;
    assert.equal(get(updateState).restartRequired, true);
    assert.equal(get(updateState).restartRequested, false);
    assert.equal(get(updateState).serverUpdateInfo?.currentVersion, '2222222');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevWindow !== undefined) globalThis.window = prevWindow;
  }
});

test('slow initUpdateChecker and superseded checkForUpdates are aborted and cannot overwrite newer error or status', async () => {
  const originalFetch = globalThis.fetch;

  await withMobileGlobals(
    () => {},
    async () => {
      resetState();
      const pending: Array<{
        url: string;
        signal: AbortSignal | undefined;
        resolve: (response: Response) => void;
      }> = [];

      globalThis.fetch = (input, init) => new Promise<Response>(resolve => {
        pending.push({ url: String(input), signal: init?.signal ?? undefined, resolve });
      });

      try {
        // Start slow initUpdateChecker()
        const slowInit = initUpdateChecker();
        assert.equal(pending.length, 1);
        assert.equal(pending[0].url, '/api/app-info');

        // Start checkForUpdates() before init finishes — must abort slowInit
        const newerCheck = checkForUpdates();
        assert.equal(pending[0].signal?.aborted, true, 'newer check must abort slow initUpdateChecker');
        assert.equal(pending.length, 2);

        // Newer check fails on /api/app-info 503 HTML
        pending[1].resolve(new Response('<html>503</html>', { status: 503 }));
        await assert.rejects(newerCheck, /503/);
        assert.match(get(updateState).error ?? '', /503/);

        // Slow init resolves late with 200 OK — MUST NOT clear the newer error
        pending[0].resolve(Response.json({ version: '1.0.0', versionCode: 1, packageName: 'com.metahuman.os' }));
        await slowInit;
        assert.match(get(updateState).error ?? '', /503/, 'late init completion must not clear newer check error');

        // Two overlapping server checks — older resolves late and must be discarded
        const prevWin = globalThis.window;
        Reflect.deleteProperty(globalThis, 'window');
        try {
          const older = checkForUpdates();
          const latest = checkForUpdates();
          assert.equal(pending[2].signal?.aborted, true);
          pending[3].resolve(Response.json({
            updateAvailable: false,
            currentVersion: '0.3.0 (newest)',
            latestVersion: 'newest',
            commitsAhead: 0,
            commitsBehind: 0,
            changesSummary: [],
            canUpdate: false,
          }));
          await latest;
          assert.equal(get(updateState).currentVersion, '0.3.0 (newest)');

          pending[2].resolve(Response.json({
            updateAvailable: true,
            currentVersion: '0.1.0 (stale)',
            latestVersion: 'stale',
            commitsAhead: 0,
            commitsBehind: 5,
            changesSummary: ['stale commit'],
            canUpdate: true,
          }));
          await older;
          assert.equal(get(updateState).currentVersion, '0.3.0 (newest)');
          assert.equal(get(updateState).updateAvailable, false);
        } finally {
          globalThis.window = prevWin;
        }
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
});

test('mobile update check rejects missing or non-finite fileSize and non-JSON responses cleanly', async () => {
  const originalFetch = globalThis.fetch;

  await withMobileGlobals(
    () => {},
    async () => {
      resetState();
      let versionResponse: Response = Response.json({
        updateAvailable: true,
        latest: {
          version: '2.0.0',
          versionCode: 20,
          releaseDate: '2026-11-29',
          releaseNotes: 'Notes',
          downloadUrl: '/api/mobile/download?version=2.0.0',
          fileSize: 'not-a-number',
        },
      });
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url === '/api/app-info') {
          return Response.json({ version: '1.0.0', versionCode: 10, packageName: 'com.metahuman.os' });
        }
        if (url === '/api/profile-sync/config') {
          return Response.json({ configured: true, serverUrl: 'https://release.example.com' });
        }
        return versionResponse;
      };

      try {
        await assert.rejects(checkForUpdates(), /invalid release metadata/);
        assert.match(get(updateState).error ?? '', /invalid release metadata/);

        versionResponse = new Response('<html>502 Bad Gateway</html>', { status: 502 });
        await assert.rejects(checkForUpdates(), /502/);
        assert.doesNotMatch(get(updateState).error ?? '', /SyntaxError/);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
});

test('UpdateManager preserves restartRequested across remount, shows distinct errors, and displays mobile SHA-256 checksum', () => {
  const checksum = '0123456789abcdef'.repeat(4);
  const mobileStore = writable<UpdateState>({
    checking: false,
    updating: false,
    updateProgress: 0,
    updateAvailable: true,
    restartRequired: false,
    restartRequested: false,
    error: 'Update check failed',
    lastChecked: null,
    platform: 'mobile',
    currentVersion: '1.0.0',
    currentVersionCode: 1,
    latestMobileVersion: {
      version: '1.1.0',
      versionCode: 2,
      releaseDate: '2026-11-29',
      releaseNotes: 'Security fixes',
      downloadUrl: '/api/mobile/download?version=1.1.0',
      fileSize: Number.NaN,
      checksum,
      minAndroidVersion: 26,
    },
    serverUpdateInfo: null,
  });

  const mobileHtml = renderSvelteComponent(
    '../../components/UpdateManager.svelte',
    { '../lib/client/app-updater': { updateState: mobileStore, formatFileSize } },
    { restartError: 'Restart endpoint unreachable' },
  );
  // Both errors rendered distinctly without masking
  assert.match(mobileHtml, /Update check failed/);
  assert.match(mobileHtml, /Restart endpoint unreachable/);
  // Checksum rendered and non-finite fileSize does not render NaN MB
  assert.match(mobileHtml, new RegExp(`SHA-256:\\s*${checksum}`));
  assert.doesNotMatch(mobileHtml, /NaN/);

  // Simulate remount where local restartRequested starts false, but shared updateState.restartRequested is true
  const serverStore = writable<UpdateState>({
    checking: false,
    updating: false,
    updateProgress: 100,
    updateAvailable: false,
    restartRequired: true,
    restartRequested: true,
    error: null,
    lastChecked: null,
    platform: 'server',
    currentVersion: '0.2.0 (def5678)',
    currentVersionCode: 0,
    latestMobileVersion: null,
    serverUpdateInfo: {
      updateAvailable: false,
      currentVersion: '0.2.0 (def5678)',
      latestVersion: 'def5678',
      commitsAhead: 0,
      commitsBehind: 0,
      changesSummary: [],
      canUpdate: false,
    },
  });

  const remountedHtml = renderSvelteComponent(
    '../../components/UpdateManager.svelte',
    { '../lib/client/app-updater': { updateState: serverStore, formatFileSize } },
  );
  assert.match(remountedHtml, /Restart requested — reload when available/);
  assert.match(remountedHtml, /<button[^>]*disabled[^>]*>\s*Restart requested — reload when available/);
});

test('NetworkServerSettings normalizes https hostname, skips focus refresh during mutation, and handles 502 HTML safely', async () => {
  const html = renderSvelteComponent(
    '../../components/NetworkServerSettings.svelte',
    {
      '../lib/client/api-config': {},
      '../lib/client/server-health': { healthStatus: writable({ connected: true, latencyMs: 10, consecutiveFailures: 0 }) },
      '../stores/navigation': { statusStore: writable(null) },
      './SyncStatus.svelte': { default() {} },
      './UpdateManager.svelte': { default() {} },
    },
    {
      loading: false,
      tunnelStatus: { installed: true, running: true, enabled: true, hostname: 'https://demo.example.com' },
    },
  );
  assert.match(html, /href="https:\/\/demo\.example\.com"/);
  assert.doesNotMatch(html, /https:\/\/https:\/\//);

  // Exercise real script handlers for 502 HTML, focus-during-mutation, malformed runtime mode, and unmount guard
  const component = readFileSync(new URL('../../components/NetworkServerSettings.svelte', import.meta.url), 'utf8');
  const script = component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
  const source = ts.createSourceFile('NetworkServerSettings.ts', script, ts.ScriptTarget.Latest, true);
  const cleanup: Array<() => void> = [];
  let mounted!: () => (() => void) | void;
  const requests: string[] = [];
  let finishPost!: (response: Response) => void;
  const browser = Object.assign(new EventTarget(), { location: { origin: 'http://fixture.local' } });
  const status = writable<any>({ data: { runtime: { headless: false, changedAt: 't0', lastChangedBy: 'local' } } });
  const refresh = writable(0);

  const context = vm.createContext({
    AbortController,
    AbortSignal,
    URL,
    Error,
    console,
    clearTimeout() {},
    setTimeout,
    window: browser,
    isMobileApp: () => false,
    getApiBaseUrl: () => '',
    forceHealthCheck: async () => {},
    statusStore: status,
    statusRefreshTrigger: refresh,
    onMount: (cb: typeof mounted) => { mounted = cb; },
    apiFetch: async (url: string, init?: RequestInit) => {
      requests.push(url);
      if (init?.method === 'POST') {
        return new Promise<Response>(resolve => { finishPost = resolve; });
      }
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    },
  });
  vm.runInContext(
    ts.transpileModule(
      source.statements
        .filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node))
        .map(node => node.getText(source).replace(/^export\s+/, ''))
        .join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    context,
  );

  const unmount = mounted();
  if (typeof unmount === 'function') cleanup.push(unmount);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(vm.runInContext('error', context), /HTTP 502/);
  assert.doesNotMatch(vm.runInContext('error', context), /SyntaxError/);

  // Focus event while tunnel mutation is in flight must NOT trigger refreshSettings
  const countBeforeMutation = requests.length;
  const mutating = vm.runInContext("changeTunnel('stop')", context) as Promise<void>;
  assert.equal(vm.runInContext('tunnelMutating', context), true);
  browser.dispatchEvent(new Event('focus'));
  assert.equal(requests.length, countBeforeMutation + 1, 'focus during tunnel mutation must skip refreshSettings');
  finishPost(new Response('<html>503 Service Unavailable</html>', { status: 503 }));
  await mutating;
  assert.equal(vm.runInContext('tunnelMutating', context), false);
  assert.match(vm.runInContext('error', context), /HTTP 503/);
  assert.doesNotMatch(vm.runInContext('error', context), /SyntaxError/);

  // Malformed runtime mode payload must fail cleanly instead of crashing on data.mode.headless
  const badHeadless = vm.runInContext('toggleHeadlessMode(true)', context) as Promise<void>;
  finishPost(Response.json({ success: true, mode: { headless: 'yes' } }));
  await badHeadless;
  assert.match(vm.runInContext('error', context), /invalid runtime mode/i);
  assert.equal(get(status).data.runtime.headless, false);

  // Unmount while mutation is in flight guards all post-await state updates
  const unmountMutation = vm.runInContext("changeTunnel('start')", context) as Promise<void>;
  cleanup.splice(0).forEach(fn => fn());
  finishPost(Response.json({ success: true }));
  await unmountMutation;
  assert.equal(vm.runInContext('successMessage', context), null);
});
