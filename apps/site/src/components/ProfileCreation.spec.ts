import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';

// Reuse AuthGate's actual-handler approach; HTTP is simulated, accounts are not created.
const component = readFileSync(new URL('./ProfileCreation.svelte', import.meta.url), 'utf8');
const source = ts.createSourceFile('ProfileCreation.ts', component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true);
const code = ts.transpileModule(source.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function form(apiFetch: (url: string, options: RequestInit) => Promise<Response>) {
  const events: Array<{ type: string; detail: unknown }> = [];
  const state = vm.createContext({
    Error,
    Array,
    apiFetch,
    dispatch(type: string, detail?: unknown) { events.push({ type, detail }); },
    console: { error() {} },
    username: 'fixture',
    password: 'fixture-password',
    confirmPassword: 'fixture-password',
    displayName: ' Fixture ',
    email: ' fixture@example.invalid ',
    role: 'standard',
    creating: false,
    error: '',
    success: '',
    createdRecoveryCodes: [],
    showForm: true,
    events,
  });
  vm.runInContext(code, state);
  return state;
}

function renderCreation(locals: Record<string, unknown> = {}) {
  let text = component;
  for (const [name, value] of Object.entries(locals)) {
    text = text.replace(new RegExp(`(let ${name}(?:\\s*:[^=;]+)? = )[^;]+;`), `$1${JSON.stringify(value)};`);
  }
  const compiled = ts.transpileModule(compile(text, { filename: 'ProfileCreation.svelte', generate: 'server' }).js.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const req = createRequire(import.meta.url);
  const ctx = vm.createContext({
    exports: {},
    require(id: string) {
      if (id.includes('api-config')) return { apiFetch() { assert.fail('Rendering must not submit requests'); } };
      return req(id);
    },
  });
  vm.runInContext(compiled, ctx);
  return req('svelte/server').render(ctx.exports.default).body;
}

test('invalid account details stay editable, trimmed username is validated, and cancellation clears the existing draft and notices without a request', async () => {
  let requests = 0;
  const state = form(async () => { requests++; throw new Error('No request expected'); });
  state.username = '  ab  ';
  await state.handleCreate();
  assert.equal(requests, 0);
  assert.equal(state.error, 'Username must be 3-50 characters');
  state.username = 'fixture';
  state.confirmPassword = 'different-password';
  await state.handleCreate();
  assert.equal(requests, 0);
  assert.equal(state.error, 'Passwords do not match');
  assert.equal(state.password, 'fixture-password');
  assert.equal(state.showForm, true);
  state.success = 'Previous notice';
  state.createdRecoveryCodes = ['CODE-1'];
  state.handleCancel();
  assert.equal(state.showForm, false);
  assert.equal(state.password, '');
  assert.equal(state.confirmPassword, '');
  assert.equal(state.username, '');
  assert.equal(state.displayName, '');
  assert.equal(state.email, '');
  assert.equal(state.role, 'standard');
  assert.equal(state.error, '');
  assert.equal(state.success, '');
  assert.deepEqual(Array.from(state.createdRecoveryCodes), []);
});

test('each valid role uses the canonical create route, trims username, displays recovery codes, dispatches created, and resets only after acknowledgement', async () => {
  for (const [role, message] of [['standard', 'full access to their own profile'], ['guest', 'read-only guest']]) {
    let finish!: (response: Response) => void;
    const requests: Record<string, unknown>[] = [];
    const state = form(async (url, options) => {
      assert.equal(url, '/api/profiles/create');
      assert.equal(options.method, 'POST');
      requests.push(JSON.parse(String(options.body)));
      return new Promise(resolve => { finish = resolve; });
    });
    state.username = '  fixture  ';
    state.role = role;
    const failed = state.handleCreate();
    assert.equal(state.creating, true);
    assert.equal(state.username, '  fixture  ', 'admission alone cannot clear the draft');
    finish(Response.json({ error: 'Profile initialization failed' }, { status: 500 }));
    await failed;
    assert.equal(state.error, 'Profile initialization failed');
    assert.equal(state.success, '');
    assert.equal(state.password, 'fixture-password');
    assert.equal(state.role, role);
    assert.equal(state.showForm, true);
    assert.equal(state.creating, false);
    assert.equal(state.events.length, 0);

    const created = state.handleCreate();
    assert.deepEqual(requests[1], { username: 'fixture', password: 'fixture-password', displayName: 'Fixture', email: 'fixture@example.invalid', role });
    finish(Response.json({ success: true, recoveryCodes: ['AAAA-BBBB-CCCC-DDDD'] }, { status: 201 }));
    await created;
    assert.match(state.success, new RegExp(`Profile 'fixture' created successfully!.*${message}`));
    assert.deepEqual(Array.from(state.createdRecoveryCodes), ['AAAA-BBBB-CCCC-DDDD']);
    assert.deepEqual(JSON.parse(JSON.stringify(state.events)), [{ type: 'created', detail: { username: 'fixture', role } }]);
    assert.equal(state.username, '');
    assert.equal(state.password, '');
    assert.equal(state.confirmPassword, '');
    assert.equal(state.displayName, '');
    assert.equal(state.email, '');
    assert.equal(state.role, 'standard');
    assert.equal(state.showForm, false);
    assert.equal(state.error, '');
    assert.equal(state.creating, false);
    state.handleCancel();
    assert.equal(state.success, '', 'the shared reset also clears notices on cancellation');
    assert.deepEqual(Array.from(state.createdRecoveryCodes), []);
  }
});

test('compiled form omits invalid owner role, uses prefixed field IDs, and renders returned recovery codes', () => {
  const formHtml = renderCreation({ showForm: true });
  assert.doesNotMatch(formHtml, /value="owner"/);
  assert.match(formHtml, /value="standard"/);
  assert.match(formHtml, /value="guest"/);
  for (const id of ['create-username', 'create-password', 'create-confirmPassword', 'create-displayName', 'create-email', 'create-role']) {
    assert.match(formHtml, new RegExp(`id="${id}"`));
    assert.match(formHtml, new RegExp(`for="${id}"`));
  }
  const codesHtml = renderCreation({ createdRecoveryCodes: ['1111-2222-3333-4444'] });
  assert.match(codesHtml, /1111-2222-3333-4444/);
});
