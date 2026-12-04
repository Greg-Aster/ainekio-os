import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { compile } from 'svelte/compiler'
import { writable } from 'svelte/store'
import { validatePropertyValue } from '@metahuman/core/nodes/types'
import { readJsonSafe } from '../../lib/client/api-config.js'
import * as authoring from '../../lib/client/flow-editor/graph-authoring.js'
import * as converter from '../../lib/client/flow-editor/template-converter.js'
import * as history from '../../lib/client/flow-editor/graph-history.js'
import {
  isSixDigitHexColor,
  validateSafeCssColor,
  withUpdatedNodeProperty,
} from '../../lib/client/flow-editor/node-property-state.js'
import { updateTimeline } from '../../lib/client/flow-editor/execution-observability.js'
import { readServerEvents } from '../../lib/client/sse.js'
import { groupWorkflows } from '../../lib/client/flow-editor/workflow-groups.js'
import {
  cognitiveModeGraphName,
  normalizeGraphFileName,
  overwritesDifferentGraph,
  saveDialogFileName,
} from '../../lib/client/flow-editor/graph-file-identity.js'
import { loadPropertySuggestions } from '../../lib/client/flow-editor/property-suggestions.js'

const require = createRequire(import.meta.url)
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const html502 = () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
const settled = () => new Promise(resolve => setImmediate(resolve))
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
type Call = { url: string; options?: RequestInit }

// Reuse the existing graph-history suite's real-component-script approach.
// Runes initialize view state; graph/stream behavior runs at its actual owner.
function component(file: string, bindings: Record<string, unknown> = {}) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const scriptText = source.includes('<script') ? source.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1] : source
  const script = ts.createSourceFile(file, scriptText, ts.ScriptTarget.Latest, true)
  const mounts: Array<() => unknown> = []
  const effects: Array<() => unknown> = []
  const destroys: Array<() => void> = []
  const context = vm.createContext({
    ...authoring, ...converter, ...history, withUpdatedNodeProperty, isSixDigitHexColor, validateSafeCssColor,
    validatePropertyValue, loadPropertySuggestions, updateTimeline, readServerEvents, readJsonSafe,
    groupWorkflows, cognitiveModeGraphName, normalizeGraphFileName, overwritesDifferentGraph, saveDialogFileName,
    $isOwner: true,
    HTMLInputElement: class {}, HTMLTextAreaElement: class {},
    AbortController, AbortSignal, DOMException, Map, Set, Symbol, Object,
    crypto: { randomUUID: () => 'fixture-node' },
    $state: (value: unknown) => value, $derived: Object.assign((value: unknown) => value, { by: (fn: () => unknown) => fn() }),
    $effect: (fn: () => unknown) => effects.push(fn), untrack: (fn: () => unknown) => fn(), $props: () => ({}), BaseNode() {}, provideFlowEditorActions() {},
    onMount: (fn: () => unknown) => mounts.push(fn), onDestroy: (fn: () => void) => destroys.push(fn),
    window: { confirm: () => true, addEventListener() {}, removeEventListener() {} },
    console: { log() {}, error() {}, warn() {} }, setTimeout: () => 0, clearTimeout() {},
    apiFetch() { assert.fail('unexpected real API boundary') }, ...bindings,
  })
  vm.runInContext(transpile(script.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isExportDeclaration(node))
    .map(node => node.getText(script).replace(/^export\s+/, '')).join('\n')), context)
  return { context, source, script, scriptText, mounts, effects, destroy: () => destroys.forEach(fn => fn()),
    run: (expression: string): any => vm.runInContext(expression, context),
    snapshot: (expression: string) => JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context)),
  }
}

function render(
  file: string,
  props: Record<string, unknown>,
  initial: Record<string, unknown> = {},
  options: { owner?: boolean } = {},
): string {
  const f = component(file, { $isOwner: options.owner ?? true, $props: () => props })
  let source = f.source
  const offset = source.indexOf(f.scriptText)
  const declarations = f.script.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
  for (const node of declarations.reverse()) {
    if (node.initializer && Object.hasOwn(initial, node.name.getText(f.script))) {
      source = source.slice(0, offset + node.initializer.getStart(f.script)) + JSON.stringify(initial[node.name.getText(f.script)]) + source.slice(offset + node.initializer.end)
    }
  }
  const code = ts.transpileModule(compile(source, { filename: file, generate: 'server' }).js.code,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const componentRequire = createRequire(new URL(file, import.meta.url))
  const noopComponent = () => {}
  const context = vm.createContext({
    exports: {},
    AbortController,
    AbortSignal,
    require: (id: string) => id === 'svelte'
      ? { onMount() {}, onDestroy() {}, untrack: (fn: () => unknown) => fn() }
      : id.endsWith('/api-config')
        ? { apiFetch() { assert.fail('SSR must not fetch') }, readJsonSafe }
        : id.endsWith('/security-policy')
          ? { isOwner: writable(options.owner ?? true) }
          : id.endsWith('.svelte')
            ? { default: noopComponent }
            : componentRequire(id),
  })
  vm.runInContext(code, context)
  return require('svelte/server').render(context.exports.default, { props }).body
}

function editor() {
  const f = component('./FlowEditor.svelte')
  f.run(`nodes = ['a', 'b', 'c'].map(id => ({ id, type: 'genericNode', position: { x: 0, y: 0 }, data: {
    nodeType: 'fixture', schema: { id: 'fixture', name: 'Fixture', category: 'utility', inputs: [], outputs: [],
      propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }, properties: {}, executionState: 'idle' } }))`)
  const names = ['getCurrentGraph', 'getGraphIdentity', 'resetExecutionStates', 'setNodeExecutionState', 'updateNodeOutputs', 'updateDisplayNodes', 'addNode', 'clearGraph', 'loadGraph']
  return { ...f, methods: Object.fromEntries(names.map(name => [name, f.run(`typeof ${name} === 'function' ? ${name} : undefined`)])) }
}

function pendingRead() {
  let finish!: (response: Response) => void
  const promise = new Promise<Response>(resolve => { finish = resolve })
  return { promise, finish: (response: Response) => finish(response) }
}

test('automatic first fit updates only baseline viewport; real graph edits and later view changes remain dirty', () => {
  for (const editBeforeFit of [false, true]) {
    const canvas = editor()
    const f = component('./FlowEditorLayout.svelte')
    canvas.context.callback = f.run('handleGraphChange')
    canvas.run('onGraphChange = callback')
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas; handleGraphChange(canvas.getCurrentGraph())')
    if (editBeforeFit) canvas.run("updateNodeProperty('a', 'text', 'Keep edit')")
    canvas.run('handleViewportMoveEnd(null, {x:29,y:275,zoom:0.95})')
    assert.equal(f.run('isDirty'), editBeforeFit)
    assert.equal(f.snapshot('JSON.parse(cleanGraphSignature).viewport.x'), 29)
    canvas.run("updateNodeProperty('a', 'text', 'Later edit')")
    assert.equal(f.run('isDirty'), true)
    f.run('markGraphClean(canvas.getCurrentGraph())')
    canvas.run('handleViewportMoveEnd(null, {x:30,y:275,zoom:0.95})')
    assert.equal(f.run('isDirty'), true, 'subsequent control-driven viewport changes are document edits')
  }
})

test('only the latest selected workflow can replace the canvas, including after New', async () => {
  for (const next of ['load', 'new']) {
    const reads = [pendingRead(), pendingRead()]
    let index = 0
    const canvas = editor()
    const graph = canvas.snapshot('getCurrentGraph()')
    const f = component('./FlowEditorLayout.svelte', { apiFetch: () => reads[index++].promise, loadSchemas: async () => [] })
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas')
    const first = f.run("loadGraph('first')")
    if (next === 'load') {
      const second = f.run("loadGraph('second')")
      reads[1].finish(json({ graph: { ...graph, name: 'Second' }, name: 'second' }))
      await second
    } else f.run('newGraph()')
    reads[0].finish(json({ graph: { ...graph, name: 'First' }, name: 'first' }))
    await first
    assert.equal(canvas.snapshot('getCurrentGraph().name'), next === 'load' ? 'Second' : 'Untitled Graph')
    assert.equal(f.run('graphFileName'), next === 'load' ? 'second' : '')
  }
})

test('leaving a running graph detaches its stream without writing old results into the next document', async () => {
  for (const next of ['load', 'new']) {
    let stream!: ReadableStreamDefaultController<Uint8Array>
    let cancelled = false
    const canvas = editor()
    const graph = canvas.snapshot('getCurrentGraph()')
    const f = component('./FlowEditorLayout.svelte', { loadSchemas: async () => [], apiFetch: async (url: string) => url.includes('execute-graph')
      ? new Response(new ReadableStream({ start(controller) { stream = controller }, cancel() { cancelled = true } }))
      : json({ graph: { ...graph, name: 'Second' }, name: 'second' }) })
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas')
    const running = f.run('executeGraph()')
    await settled()
    if (next === 'load') await f.run("loadGraph('second')")
    else {
      f.run('newGraph()')
      canvas.run(`loadGraph(${JSON.stringify({ ...graph, name: 'New with same node IDs' })})`)
    }
    if (!cancelled) {
      stream.enqueue(new TextEncoder().encode('event: node_complete\ndata: {"nodeId":"a"}\n\nevent: graph_complete\ndata: {"response":"Old response","nodeOutputs":{"a":{"output":"old"}}}\n\n'))
      stream.close()
    }
    await running
    assert.equal(f.run('executionOutcome'), 'idle')
    assert.equal(f.run('isExecuting'), false)
    assert.deepEqual(f.snapshot('lastNodeOutputs'), {})
    assert.equal(canvas.snapshot('nodes[0].data.executionState'), 'idle')
    assert.equal(cancelled, true, 'only the observation ends; no job cancellation endpoint is called')
  }
})

test('the initial mode read shares the file-loading owner and cannot undo manual Load or New', async () => {
  for (const next of ['load', 'new']) {
    const initial = pendingRead()
    const canvas = editor()
    const graph = canvas.snapshot('getCurrentGraph()')
    const calls: string[] = []
    const f = component('./FlowEditorLayout.svelte', { $props: () => ({ cognitiveMode: 'dual' }), loadSchemas: async () => [],
      apiFetch: (url: string) => {
        calls.push(url)
        return url.includes('dual-mode') ? initial.promise : Promise.resolve(json({ graph: { ...graph, name: 'Manual' }, name: 'manual' }))
      } })
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas')
    f.effects[0]()
    assert.match(calls[0], /name=dual-mode/)
    if (next === 'load') await f.run("loadGraph('manual')")
    else f.run('newGraph()')
    initial.finish(json({ graph: { ...graph, name: 'Initial mode' }, name: 'dual-mode', scope: 'builtin' }))
    await settled()
    assert.equal(canvas.snapshot('getCurrentGraph().name'), next === 'load' ? 'Manual' : 'Untitled Graph')
    assert.equal(f.run('graphLoading'), false)
    assert.equal(f.run('graphLoadError'), '')
    assert.equal(f.run('isDirty'), false)
  }
})

test('a failed initial load remains recoverable through the same Load and New controls', async () => {
  for (const next of ['load', 'new', 'retry']) {
    let fail = true
    const canvas = editor()
    const graph = canvas.snapshot('getCurrentGraph()')
    const f = component('./FlowEditorLayout.svelte', { $props: () => ({ cognitiveMode: 'dual' }), loadSchemas: async () => [],
      apiFetch: async () => fail ? json({ error: 'Initial file unavailable' }, 503) : json({ graph: { ...graph, name: 'Recovered' }, name: 'recovered' }) })
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas')
    f.effects[0]()
    await settled()
    assert.equal(f.run('graphLoadError'), 'Initial file unavailable')
    assert.equal(f.run('graphLoading'), false)
    fail = false
    if (next === 'retry') {
      f.run('retryGraphLoad()')
      await settled()
    } else if (next === 'load') await f.run("loadGraph('recovered')")
    else f.run('newGraph()')
    assert.equal(f.run('graphLoadError'), '')
    assert.equal(f.run('graphLoading'), false)
    assert.equal(canvas.snapshot('getCurrentGraph().name'), next === 'new' ? 'Untitled Graph' : 'Recovered')
  }
})

test('superseded and unmounted trace reads release their transport and cannot replace newer evidence', async () => {
  const reads = [pendingRead(), pendingRead(), pendingRead()]
  const signals: AbortSignal[] = []
  const f = component('./ExecutionPanel.svelte', { $props: () => ({ graph: null, entries: [], nodeOutputs: {}, status: 'idle' }),
    apiFetch: (_url: string, options: RequestInit) => { signals.push(options.signal as AbortSignal); return reads[signals.length - 1].promise } })
  const cleanup = f.mounts[0]() as () => void
  const second = f.run('refreshTraces()')
  reads[1].finish(json({ traces: [{ graph: 'Newer' }] }))
  await second
  reads[0].finish(json({ traces: [{ graph: 'Older' }] }))
  await settled()
  assert.equal(signals[0].aborted, true)
  assert.equal(f.snapshot('traces[0].graph'), 'Newer')
  const third = f.run('refreshTraces()')
  cleanup()
  reads[2].finish(json({ traces: [{ graph: 'After unmount' }] }))
  await third
  assert.equal(signals[2].aborted, true)
  assert.equal(f.snapshot('traces[0].graph'), 'Newer')
})

test('unmount releases pending file and execution observations without late state changes or replay', async () => {
  const read = pendingRead()
  const canvas = editor()
  const f = component('./FlowEditorLayout.svelte', { loadSchemas: async () => [], apiFetch: () => read.promise })
  f.context.canvas = canvas.methods
  f.run('flowEditorRef = canvas')
  const loading = f.run("loadGraph('pending')")
  f.destroy()
  read.finish(json({ graph: { ...canvas.snapshot('getCurrentGraph()'), name: 'Late' }, name: 'pending' }))
  await loading
  assert.equal(canvas.snapshot('getCurrentGraph().name'), 'Untitled Graph')
  assert.equal(f.run('graphFileName'), '')
})

function execution(frames: Array<[string, Record<string, unknown>]>, status = 200) {
  const calls: Call[] = []
  const canvas = editor()
  const f = component('./FlowEditorLayout.svelte', { apiFetch: async (url: string, options?: RequestInit) => {
    calls.push({ url, options })
    assert.equal(url, '/api/execute-graph-stream')
    return status === 200 ? new Response(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
      : json({ error: 'Execution request rejected' }, status)
  } })
  f.context.canvas = canvas.methods
  f.run('flowEditorRef = canvas')
  return { ...f, canvas, calls }
}

test('execution outcome comes from the graph receipt, including waiting, failure and recovered node errors', async () => {
  for (const [event, outcome] of [['graph_waiting', 'waiting'], ['graph_error', 'failed'], ['graph_complete', 'completed']]) {
    const f = execution([['node_start', { nodeId: 'a' }], ['node_error', { nodeId: 'a', error: 'Node error' }],
      [event, { status: outcome, executionId: 'saved-execution', error: event === 'graph_error' ? 'Graph failed' : undefined, durationMs: 12 }]])
    await f.run('executeGraph()')
    assert.equal(f.run('isExecuting'), false)
    const html = render('./ExecutionPanel.svelte', { graph: null, entries: f.snapshot('executionTimeline'), nodeOutputs: {}, status: outcome })
    assert.match(html, new RegExp(`>${outcome}<`))
    assert.equal(f.run('executionOutcome'), outcome)
    if (outcome !== 'completed') assert.doesNotMatch(html, />complete</)
    assert.equal(f.calls.length, 1, 'an observed outcome must not replay execution')
  }
})

test('stream end without a graph receipt remains interrupted rather than successful or a fabricated node failure', async () => {
  const f = execution([['node_start', { nodeId: 'a' }]])
  await f.run('executeGraph()')
  const html = render('./ExecutionPanel.svelte', { graph: null, entries: f.snapshot('executionTimeline'), nodeOutputs: {}, status: 'interrupted' })
  assert.match(html, />interrupted</)
  assert.equal(f.run('executionOutcome'), 'interrupted')
  assert.equal(f.canvas.snapshot('nodes[0].data.executionState'), 'running')
  assert.equal(f.canvas.snapshot('nodes[1].data.executionState'), 'idle')
  assert.match(f.run('executionError'), /outcome|unconfirmed/i)
})

test('an explicit graph error retains completed and skipped node receipts', async () => {
  const f = execution([['node_start', { nodeId: 'a' }], ['node_complete', { nodeId: 'a' }],
    ['node_skip', { nodeId: 'b', reason: 'inactive branch' }], ['graph_error', { error: 'Graph failed elsewhere' }]])
  await f.run('executeGraph()')
  assert.deepEqual(f.canvas.snapshot('nodes.map(node => node.data.executionState)'), ['completed', 'skipped', 'idle'])
  assert.equal(f.run('executionError'), 'Graph failed elsewhere')
})

test('HTTP rejection does not claim that unexecuted nodes failed', async () => {
  const f = execution([], 503)
  await f.run('executeGraph()')
  assert.deepEqual(f.canvas.snapshot('nodes.map(node => node.data.executionState)'), ['idle', 'idle', 'idle'])
  assert.equal(f.run('executionOutcome'), 'failed')
  assert.equal(f.run('executionError'), 'Execution request rejected')
  assert.deepEqual(f.canvas.snapshot('nodes.map(node => node.data.executionState)'), ['idle', 'idle', 'idle'])
})

test('display formatting preserves node execution receipts instead of marking skipped widgets complete', () => {
  const f = editor()
  f.run("nodes[0].data.schema.id = 'chat_view'; nodes[0].data.executionState = 'skipped'")
  f.run("updateDisplayNodes('Fixture response', {})")
  assert.equal(f.snapshot('nodes[0].data.executionState'), 'skipped')
})

test('one schema loader supports failure recovery, shared pending reads, cached results and alias lookup', async () => {
  let fail = true
  let finish!: (response: Response) => void
  const calls: string[] = []
  const schema = { id: 'fixture-input', name: 'Fixture Input', category: 'input', color: '#60a5fa', bgColor: '#1e3a8a',
    aliases: ['fixture-alias'], inputs: [], outputs: [], properties: { text: 'Keep default' }, propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }
  const f = component('../../lib/client/flow-editor/template-converter.ts', { apiFetch: (url: string) => {
    calls.push(url)
    return fail ? Promise.resolve(json({ error: 'Schema catalog unavailable' }, 503)) : new Promise(resolve => { finish = resolve })
  } })
  await assert.rejects(f.run('loadSchemas()'), /Schema catalog unavailable/)
  fail = false
  const first = f.run('loadSchemas()')
  const second = f.run('loadSchemas()')
  finish(json([schema]))
  assert.deepEqual(JSON.parse(JSON.stringify(await first)), [schema])
  assert.deepEqual(JSON.parse(JSON.stringify(await second)), [schema])
  assert.deepEqual(JSON.parse(JSON.stringify(await f.run('loadSchemas()'))), [schema])
  assert.equal(calls.length, 2, 'retry and concurrent consumers must share the existing cache')
  assert.equal(f.run("getCachedSchema('cognitive/fixture-alias').id"), 'fixture-input')
})

test('Palette failure is visible, retry keeps search choices, and selection uses the canonical cached schema', async () => {
  let fail = true
  const schema = { id: 'fixture-input', name: 'Fixture Input', category: 'input', description: 'Fixture source', color: '#60a5fa', bgColor: '#1e3a8a',
    inputs: [], outputs: [], properties: { text: 'Keep default' }, propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }
  const apiFetch = async () => fail ? json({ error: 'Catalog unavailable' }, 503) : json([schema])
  const cache = component('../../lib/client/flow-editor/template-converter.ts', { apiFetch })
  const f = component('../NodePalette.svelte', { apiFetch, loadSchemas: cache.run('loadSchemas'), $props: () => ({ onNodeSelected() {} }) })
  await f.mounts[0]()
  await settled()
  const error = f.run("typeof catalogError === 'string' ? catalogError : ''")
  const html = render('../NodePalette.svelte', { onNodeSelected() {} }, { loading: false, catalogError: error })
  assert.match(html, /Catalog unavailable/)
  assert.match(html, /Retry node catalog/)
  assert.doesNotMatch(html, /No nodes available/)
  f.run("searchQuery = 'fixture'")
  fail = false
  await f.run('loadNodes()')
  assert.equal(f.run('catalogError'), '')
  assert.equal(f.run('searchQuery'), 'fixture')
  assert.equal(f.snapshot('allNodes[0].id'), 'fixture-input')
  const canvas = editor()
  const layout = component('./FlowEditorLayout.svelte', { getCachedSchema: cache.run('getCachedSchema') })
  layout.context.canvas = canvas.methods
  layout.run('flowEditorRef = canvas; handleNodeSelected("cognitive/fixture-input")')
  assert.equal(canvas.snapshot('nodes.at(-1).data.schema.id'), 'fixture-input')
  assert.equal(canvas.snapshot('nodes.at(-1).data.properties.text'), 'Keep default')
})

test('trace reads expose loading and errors while preserving last successful evidence and a failed trace reason', async () => {
  let fail = false
  const traces = [{ timestamp: '2026-11-05T00:00:00Z', graph: 'Fixture', status: 'failed', error: 'Recorded graph error' }]
  const f = component('./ExecutionPanel.svelte', { $props: () => ({ graph: null, entries: [], nodeOutputs: {}, status: 'idle' }),
    apiFetch: async () => fail ? json({ error: 'Trace store unavailable' }, 503) : json({ traces }) })
  await f.run('refreshTraces()')
  fail = true
  await f.run('refreshTraces()')
  const html = render('./ExecutionPanel.svelte', { graph: null, entries: [], nodeOutputs: {}, status: 'idle' },
    { traces: f.snapshot('traces'), traceError: f.run('traceError') })
  assert.match(html, /Trace store unavailable/)
  assert.match(html, /Recorded graph error/)
  fail = false
  await f.run('refreshTraces()')
  assert.equal(f.run('traceError'), '')
})

test('workflow catalog and file-read failures remain recoverable without replacing the current graph', async () => {
  let fail = true
  const canvas = editor()
  const original = canvas.snapshot('getCurrentGraph()')
  const f = component('./FlowEditorLayout.svelte', { loadSchemas: async () => [], apiFetch: async (url: string) => fail ? json({ error: 'Workflow store unavailable' }, 503)
    : json(url.includes('cognitive-graphs?') ? { graphs: [{ name: 'saved', title: 'Saved', scope: 'custom' }], backups: [] }
    : { graph: { ...original, name: 'Loaded fixture' }, name: 'saved', scope: 'custom' }) })
  f.context.canvas = canvas.methods
  f.run('flowEditorRef = canvas; showLoadMenu = true')
  await f.run('refreshSavedGraphs()')
  assert.equal(f.run('graphListError'), 'Workflow store unavailable')
  await f.run("loadGraph('saved')")
  assert.equal(f.run('graphLoadError'), 'Workflow store unavailable')
  assert.equal(f.run('showLoadMenu'), true)
  assert.deepEqual(canvas.snapshot('getCurrentGraph()'), original)
  fail = false
  await f.run('refreshSavedGraphs()')
  assert.equal(f.run('graphListError'), '')
  assert.equal(f.snapshot('savedGraphs[0].name'), 'saved')
  await f.run("loadGraph('saved')")
  assert.equal(f.run('graphLoadError'), '')
  assert.equal(f.run('showLoadMenu'), false)
  assert.equal(f.run('graphFileName'), 'saved')
  assert.equal(canvas.snapshot('getCurrentGraph().name'), 'Loaded fixture')
})

test('a completed save retains newer edits and cannot replace a document opened after the request', async () => {
  for (const next of ['edit', 'new']) {
    let finish!: (response: Response) => void
    const canvas = editor()
    const f = component('./FlowEditorLayout.svelte', { apiFetch: async (_url: string, options?: RequestInit) => options?.method === 'POST'
      ? new Promise(resolve => { finish = resolve }) : json({ graphs: [], backups: [] }) })
    f.context.canvas = canvas.methods
    f.run("flowEditorRef = canvas; saveFileName = 'saved-old'; showSaveDialog = true")
    const saving = f.run('saveGraph()')
    // Cancel closes the dialog; the admitted write still owns its original payload.
    f.run('closeSaveDialog()')
    if (next === 'new') f.run('newGraph()')
    else canvas.run("updateNodeProperty('a', 'newer', 'Keep this edit')")
    finish(json({ success: true }))
    await saving
    if (next === 'new') {
      assert.equal(f.run('graphFileName'), '')
      assert.equal(f.snapshot('currentGraph.nodes.length'), 0)
    } else {
      assert.equal(f.run('isDirty'), true)
      assert.equal(f.snapshot('currentGraph.nodes[0].data.properties.newer'), 'Keep this edit')
    }
  }
})

test('non-owners cannot invoke owner-only workflow or trace endpoints and see owner-only notices', async () => {
  const calls: string[] = []
  let keyListener: ((event: any) => void) | undefined
  const canvas = editor()
  const layout = component('./FlowEditorLayout.svelte', {
    $isOwner: false,
    $props: () => ({ cognitiveMode: 'dual' }),
    window: {
      confirm: () => true,
      addEventListener: (event: string, listener: (e: any) => void) => {
        if (event === 'keydown') keyListener = listener
      },
      removeEventListener() {},
    },
    apiFetch: async (url: string) => {
      calls.push(url)
      return json({})
    },
  })
  layout.context.canvas = canvas.methods
  layout.run('flowEditorRef = canvas; saveFileName = "blocked"')
  layout.mounts[0]()
  layout.effects.forEach(effect => effect())
  layout.run('newGraph()')
  layout.run('openSaveDialog()')
  await layout.run('refreshSavedGraphs()')
  await layout.run("loadGraph('dual-mode')")
  await layout.run('saveGraph()')
  await layout.run('executeGraph()')
  assert.ok(keyListener)
  let prevented = false
  keyListener!({ ctrlKey: true, key: 's', target: {}, preventDefault() { prevented = true } })
  keyListener!({ ctrlKey: true, key: 'e', target: {}, preventDefault() { prevented = true } })
  assert.equal(prevented, false)
  assert.equal(layout.run('showSaveDialog'), false)
  assert.deepEqual(calls, [])

  const layoutHtml = render('./FlowEditorLayout.svelte', { cognitiveMode: 'dual' }, {}, { owner: false })
  assert.match(layoutHtml, /Owner Access Required/)
  assert.doesNotMatch(layoutHtml, />Execute</)
  assert.doesNotMatch(layoutHtml, />Save</)

  const panelCalls: string[] = []
  const panel = component('./ExecutionPanel.svelte', {
    $isOwner: false,
    $props: () => ({ graph: null, entries: [], nodeOutputs: {}, status: 'completed' }),
    apiFetch: async (url: string) => {
      panelCalls.push(url)
      return json({ traces: [] })
    },
  })
  panel.mounts[0]()
  panel.effects.forEach(effect => effect())
  await panel.run('refreshTraces()')
  assert.deepEqual(panelCalls, [])
  assert.equal(panel.run('tracesLoading'), false)

  const panelHtml = render('./ExecutionPanel.svelte', { graph: null, entries: [], nodeOutputs: {}, status: 'idle' }, {}, { owner: false })
  assert.match(panelHtml, /Owner access is required/i)
  assert.doesNotMatch(panelHtml, />Refresh</)
})

test('initial auto-load maps agent and emulation modes to dual-mode and never overwrites on later mode refreshes', async () => {
  for (const [mode, expectedGraph] of [
    ['agent', 'dual-mode'],
    ['emulation', 'dual-mode'],
    ['environment', 'environment-mode'],
  ] as const) {
    const calls: string[] = []
    const canvas = editor()
    const fixtureGraph = canvas.snapshot('getCurrentGraph()')
    const f = component('./FlowEditorLayout.svelte', {
      $props: () => ({ cognitiveMode: mode }),
      loadSchemas: async () => [],
      apiFetch: async (url: string) => {
        calls.push(url)
        return json({ graph: { ...fixtureGraph, name: `Loaded ${expectedGraph}` }, name: expectedGraph, scope: 'builtin' })
      },
    })
    f.context.canvas = canvas.methods
    f.run('flowEditorRef = canvas')
    f.effects[0]()
    await settled()
    assert.equal(calls.length, 1)
    assert.match(calls[0], new RegExp(`name=${expectedGraph}`))

    // Simulate user editing or loading another graph and then policy/focus refreshing cognitiveMode
    canvas.run("updateNodeProperty('a', 'text', 'User edit')")
    f.run("cognitiveMode = 'environment'")
    f.effects[0]()
    await settled()
    assert.equal(calls.length, 1, 'subsequent mode refreshes must not overwrite the loaded/edited graph')
    assert.equal(canvas.snapshot('nodes[0].data.properties.text'), 'User edit')
  }
})

test('readJsonSafe surfaces clean errors on non-JSON 502 responses across editor fetches', async () => {
  const canvas = editor()
  const layout = component('./FlowEditorLayout.svelte', {
    loadSchemas: async () => [],
    apiFetch: async () => html502(),
  })
  layout.context.canvas = canvas.methods
  layout.run("flowEditorRef = canvas; saveFileName = 'test-graph'")

  await layout.run('refreshSavedGraphs()')
  assert.match(layout.run('graphListError'), /502/)

  await layout.run("loadGraph('dual-mode')")
  assert.match(layout.run('graphLoadError'), /502/)

  await layout.run('saveGraph()')
  assert.match(layout.run('saveError'), /502/)

  await layout.run('executeGraph()')
  assert.equal(layout.run('executionOutcome'), 'failed')
  assert.match(layout.run('executionError'), /502/)

  const panel = component('./ExecutionPanel.svelte', {
    $props: () => ({ graph: null, entries: [], nodeOutputs: {}, status: 'idle' }),
    apiFetch: async () => html502(),
  })
  await panel.run('refreshTraces()')
  assert.match(panel.run('traceError'), /502/)
})

test('isSaving blocks concurrent saves and refreshSavedGraphs drops stale responses', async () => {
  const saveDeferred = pendingRead()
  let postCount = 0
  const listReads = [pendingRead(), pendingRead()]
  const listSignals: AbortSignal[] = []
  const canvas = editor()
  const f = component('./FlowEditorLayout.svelte', {
    apiFetch: (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        postCount += 1
        return saveDeferred.promise
      }
      if (url.includes('/api/cognitive-graphs')) {
        listSignals.push(options!.signal as AbortSignal)
        return listReads[listSignals.length - 1].promise
      }
      return Promise.resolve(json({}))
    },
  })
  f.context.canvas = canvas.methods
  f.run("flowEditorRef = canvas; saveFileName = 'concurrent-test'")

  const firstSave = f.run('saveGraph()')
  assert.equal(f.run('isSaving'), true)
  const secondSave = f.run('saveGraph()')
  f.run('openSaveDialog()')
  assert.equal(f.run('showSaveDialog'), false, 'cannot reopen save dialog while saving')
  assert.equal(postCount, 1, 'concurrent save must be ignored while in flight')

  // Exercise refreshSavedGraphs race protection
  const firstList = f.run('refreshSavedGraphs()')
  const secondList = f.run('refreshSavedGraphs()')
  assert.equal(listSignals[0].aborted, true)
  listReads[1].finish(json({ graphs: [{ name: 'newer', title: 'Newer', scope: 'custom' }], backups: [] }))
  await secondList
  listReads[0].finish(json({ graphs: [{ name: 'older', title: 'Older', scope: 'custom' }], backups: [] }))
  await firstList
  assert.equal(f.snapshot('savedGraphs[0].name'), 'newer')

  // Resolve save (it also triggers refreshSavedGraphs; supply a third response)
  listReads.push(pendingRead())
  saveDeferred.finish(json({ success: true }))
  await settled()
  listReads[2].finish(json({ graphs: [{ name: 'after-save', title: 'After Save', scope: 'custom' }], backups: [] }))
  await Promise.all([firstSave, secondSave])
  assert.equal(f.run('isSaving'), false)
  assert.equal(f.snapshot('savedGraphs[0].name'), 'after-save')
})

test('ExecutionPanel refreshes traces automatically after a run finishes for owners', async () => {
  let traceCalls = 0
  const panel = component('./ExecutionPanel.svelte', {
    $props: () => ({ graph: null, entries: [], nodeOutputs: {}, status: 'idle' }),
    apiFetch: async () => {
      traceCalls += 1
      return json({ traces: [{ timestamp: '2026-12-01T00:00:00Z', graph: `Run ${traceCalls}`, status: 'completed' }] })
    },
  })
  panel.mounts[0]()
  await settled()
  assert.equal(traceCalls, 1)

  // Transition idle -> running does not re-fetch
  panel.run("status = 'running'")
  panel.effects[0]()
  await settled()
  assert.equal(traceCalls, 1)

  // Transition running -> completed triggers a fresh trace read
  panel.run("status = 'completed'")
  panel.effects[0]()
  await settled()
  assert.equal(traceCalls, 2)
  assert.equal(panel.snapshot('traces[0].graph'), 'Run 2')
})

test('FlowEditor preserves cognitiveMode/version across load & undo, fixes undo coalescing, clipboard/duplicate, orphan ungroup, header sync, and removes deleteSelected', () => {
  const canvas = component('./FlowEditor.svelte', {
    $props: () => ({ cognitiveMode: 'dual' }),
  })
  assert.equal(canvas.run('typeof deleteSelected'), 'undefined', 'dead deleteSelected must be removed')

  // 1. Loaded cognitiveMode & version survive getCurrentGraph and undo/redo, while brand-new graphs fall back to prop
  canvas.run(`loadGraph({
    version: '2.4',
    name: 'Env Workflow',
    description: 'test',
    cognitiveMode: 'environment',
    scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 0 },
    nodes: [
      { id: 'frame-1', type: 'noteNode', position: { x: 100, y: 100 }, selected: true, data: { nodeType: 'cognitive/graph_note', schema: { id: 'graph_note', name: 'Note', category: 'utility', inputs: [], outputs: [], propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }, properties: { frame: true } } },
      { id: 'child-1', type: 'genericNode', parentId: 'frame-1', position: { x: 20, y: 30 }, selected: false, data: { nodeType: 'cognitive/test', schema: { id: 'test', name: 'Test', category: 'utility', inputs: [], outputs: [], propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }, properties: { prompt: 'v1' } } },
      { id: 'orphan-1', type: 'genericNode', parentId: 'missing-frame', position: { x: 55, y: 65 }, selected: false, data: { nodeType: 'cognitive/test', schema: { id: 'test', name: 'Test', category: 'utility', inputs: [], outputs: [], propertySchemas: {}, execution: { activation: 'any-input', requiredInputs: [] } }, properties: {} } }
    ],
    edges: []
  })`)
  assert.equal(canvas.snapshot('getCurrentGraph().version'), '2.4')
  assert.equal(canvas.snapshot('getCurrentGraph().cognitiveMode'), 'environment')

  // 2. Undo coalescing reset: edit -> undo -> immediate edit within 800ms must record a fresh undo step
  canvas.run("updateNodeProperty('child-1', 'prompt', 'v2')")
  canvas.run('undo()')
  assert.equal(canvas.snapshot("nodes.find(n => n.id === 'child-1').data.properties.prompt"), 'v1')
  canvas.run("updateNodeProperty('child-1', 'prompt', 'v3')")
  assert.equal(canvas.snapshot('history.past.length'), 1, 'edit after undo must push pre-edit snapshot instead of coalescing')
  canvas.run('undo()')
  assert.equal(canvas.snapshot("nodes.find(n => n.id === 'child-1').data.properties.prompt"), 'v1')
  assert.equal(canvas.snapshot('getCurrentGraph().version'), '2.4')
  assert.equal(canvas.snapshot('getCurrentGraph().cognitiveMode'), 'environment')

  // 3. Paste a copied frame + child: frame offsets by +48, child keeps exact relative position (no double-offset), clipboard stays intact
  canvas.run('copySelected()')
  const originalClipboard = canvas.snapshot('clipboard.nodes.map(n => ({ id: n.id, pos: n.position }))')
  canvas.run('paste()')
  const pastedFrame1 = canvas.snapshot("nodes.find(n => n.id !== 'frame-1' && n.data.properties.frame === true)")
  const pastedChild1 = canvas.snapshot(`nodes.find(n => n.parentId === ${JSON.stringify(pastedFrame1.id)})`)
  assert.deepEqual(pastedFrame1.position, { x: 148, y: 148 })
  assert.deepEqual(pastedChild1.position, { x: 20, y: 30 }, 'child inside pasted frame must not be double-offset')
  assert.deepEqual(canvas.snapshot('clipboard.nodes.map(n => ({ id: n.id, pos: n.position }))'), originalClipboard)

  // 4. duplicateSelected does not mutate clipboard and does not paste stale clipboard when nothing is selected
  canvas.run('clearSelection()')
  const countBeforeEmptyDuplicate = canvas.snapshot('nodes.length')
  canvas.run('duplicateSelected()')
  assert.equal(canvas.snapshot('nodes.length'), countBeforeEmptyDuplicate)
  canvas.run("selectNode('orphan-1')")
  canvas.run('duplicateSelected()')
  assert.equal(canvas.snapshot('nodes.length'), countBeforeEmptyDuplicate + 1)
  assert.deepEqual(canvas.snapshot('clipboard.nodes.map(n => ({ id: n.id, pos: n.position }))'), originalClipboard)

  // 5. ungroupSelected handles orphan parentId safely without crashing
  canvas.run("selectNode('orphan-1')")
  canvas.run('ungroupSelected()')
  const ungroupedOrphan = canvas.snapshot("nodes.find(n => n.id === 'orphan-1')")
  assert.equal(ungroupedOrphan.parentId, undefined)
  assert.deepEqual(ungroupedOrphan.position, { x: 55, y: 65 })

  // 6. clearGraph resets to brand-new graph falling back to cognitiveMode prop & version 1.0
  canvas.run('clearGraph()')
  assert.equal(canvas.snapshot('getCurrentGraph().version'), '1.0')
  assert.equal(canvas.snapshot('getCurrentGraph().cognitiveMode'), 'dual')

  // 7. Header desync: renaming a graph back to 'Untitled Graph' updates FlowEditorLayout.graphName
  const layout = component('./FlowEditorLayout.svelte')
  layout.run("graphName = 'Custom Workflow'")
  layout.run("handleGraphChange({ version: '1.0', name: 'Untitled Graph', description: '', scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 0 }, nodes: [], edges: [] })")
  assert.equal(layout.run('graphName'), 'Untitled Graph')
})

test('NodePropertyField preserves jsonError during edits, blocks unsafe CSS colors, and aborts stale/unmounted suggestion fetches', async () => {
  // 1. JSON invalid draft keeps jsonError when parent echoes value back and re-runs effect
  const emittedJson: unknown[] = []
  const jsonField = component('./NodePropertyField.svelte', {
    $props: () => ({
      contextId: 'test',
      propertyKey: 'payload',
      schema: { type: 'json', default: {} },
      value: {},
      onValueChange: (next: unknown) => {
        emittedJson.push(next)
        jsonField.context.__next = next
        jsonField.run('value = __next')
      },
    }),
  })
  jsonField.run("updateJson('{')")
  jsonField.effects[0]()
  assert.match(jsonField.run('jsonError'), /valid JSON/i)
  assert.equal(emittedJson.at(-1), '{')
  jsonField.run('updateJson(\'{"ok":true}\')')
  jsonField.effects[0]()
  assert.equal(jsonField.run('jsonError'), '')
  assert.deepEqual(JSON.parse(JSON.stringify(emittedJson.at(-1))), { ok: true })
  // External reload/undo to an invalid JSON draft also preserves jsonError
  jsonField.run("value = '{bad'; lastJsonValue = Symbol('other')")
  jsonField.effects[0]()
  assert.match(jsonField.run('jsonError'), /valid JSON/i)

  // 2. Color validation blocks unsafe CSS strings from entering graph properties and shows inline feedback
  const emittedColors: unknown[] = []
  const colorField = component('./NodePropertyField.svelte', {
    $props: () => ({
      contextId: 'test',
      propertyKey: 'displayColor',
      schema: { type: 'color', default: '' },
      value: '#8b5cf6',
      onValueChange: (next: unknown) => emittedColors.push(next),
    }),
  })
  colorField.run("updateColor('red; background: url(https://evil.example)')")
  assert.match(colorField.run('colorError'), /valid CSS color/i)
  assert.deepEqual(emittedColors, [])
  colorField.run("updateColor('rgb(10, 20, 30)')")
  assert.equal(colorField.run('colorError'), '')
  assert.deepEqual(emittedColors, ['rgb(10, 20, 30)'])

  // 3. Suggestion fetch aborts superseded and unmounted requests cleanly
  const suggestionSignals: AbortSignal[] = []
  const suggestionResolvers: Array<(value: Array<{ value: string; label: string }>) => void> = []
  const sugField = component('./NodePropertyField.svelte', {
    $props: () => ({
      contextId: 'test',
      propertyKey: 'sessionId',
      schema: { type: 'text', default: '', suggestions: 'environment-sessions' },
      value: '',
      onValueChange() {},
    }),
    loadPropertySuggestions: (_source: string, signal?: AbortSignal) => {
      suggestionSignals.push(signal!)
      return new Promise((resolve) => { suggestionResolvers.push(resolve) })
    },
  })
  const firstRefresh = sugField.run('refreshSuggestions()')
  const secondRefresh = sugField.run('refreshSuggestions()')
  assert.equal(suggestionSignals[0].aborted, true)
  suggestionResolvers[1]([{ value: 's-new', label: 'New Session' }])
  await secondRefresh
  suggestionResolvers[0]([{ value: 's-old', label: 'Old Session' }])
  await firstRefresh
  assert.deepEqual(sugField.snapshot('suggestions'), [{ value: 's-new', label: 'New Session' }])

  const thirdRefresh = sugField.run('refreshSuggestions()')
  sugField.destroy()
  assert.equal(suggestionSignals[2].aborted, true)
  suggestionResolvers[2]([{ value: 's-late', label: 'After Unmount' }])
  await thirdRefresh
  assert.deepEqual(sugField.snapshot('suggestions'), [{ value: 's-new', label: 'New Session' }])
})

test('GraphInspector displays human node titles rather than raw IDs for event input receivers', () => {
  const graph = {
    version: '1.0',
    name: 'Receiver Test',
    description: '',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 0,
      eventInputNodeId: 'node-raw-123',
    },
    nodes: [{
      id: 'node-raw-123',
      type: 'inputNode',
      position: { x: 0, y: 0 },
      data: {
        title: 'User Message Receiver',
        schema: {
          id: 'user_input',
          name: 'User Input',
          category: 'input',
          color: '#60a5fa',
          bgColor: '#1e3a8a',
          description: '',
          inputs: [],
          outputs: [],
          execution: { activation: 'always', requiredInputs: [], eventInput: true },
        },
      },
    }],
    edges: [],
  }
  const html = render('./GraphInspector.svelte', { graph, issues: [], schemaHealth: null })
  assert.match(html, />User Message Receiver</)
  assert.doesNotMatch(html, />node-raw-123</)
})
