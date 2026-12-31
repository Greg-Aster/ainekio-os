import { AsyncLocalStorage } from 'node:async_hooks'
import { defineNode } from '../types.js'
import { loadGraphForMode } from '../../graph/graph-streaming.js'
import { collectNodeOutputs, extractGraphOutput, findResponseEntryReference } from '../../graph/graph-runtime.js'

const VALID_WORKFLOW_NAME_RE = /^[a-z0-9_-]+$/i
const FORBIDDEN_WORKFLOW_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const workflowCallStack = new AsyncLocalStorage<ReadonlySet<string>>()

export const workflowCallNode = defineNode({
  id: 'workflow_call', name: 'Run Child Workflow', category: 'utility',
  description: 'Runs the selected editable workflow inside this execution and returns its outputs. A waiting child releases the worker and resumes here when its result arrives.',
  inputs: [
    { name: 'invocation', type: 'object', optional: true, description: 'Selected workflow name and its input context' },
    { name: 'context', type: 'object', optional: true, description: 'Explicit inputs for the configured child workflow' },
  ],
  outputs: [
    { name: 'childResult', type: 'object', description: 'Child workflow output' },
    { name: 'nodeOutputs', type: 'object', description: 'Saved outputs from the child nodes' },
    { name: 'completed', type: 'boolean', description: 'Child workflow reached its end' },
    { name: 'summary', type: 'string', description: 'Optional autonomy or workflow summary string returned by the child graph' },
    { name: 'responseEntry', type: 'object', optional: true, description: 'Saved conversation entry identity persisted by the child workflow, when proven by wiring' },
  ],
  properties: { graph: '' },
  propertySchemas: { graph: { type: 'text', default: '', label: 'Child Workflow', description: 'Configured workflow; a connected invocation can select it instead.' } },
  async execute(inputs, context, properties) {
    context.abortSignal?.throwIfAborted()
    const name = inputs.invocation?.graph || properties?.graph
    if (typeof name !== 'string' || !name.trim()) throw new Error('Run Child Workflow requires a selected graph')
    const trimmedName = name.trim()
    if (!VALID_WORKFLOW_NAME_RE.test(trimmedName) || FORBIDDEN_WORKFLOW_NAMES.has(trimmedName)) {
      throw new Error(`Invalid child workflow name: ${trimmedName}`)
    }
    if (!context.graphExecution) throw new Error('Child workflows require the durable graph runtime')

    const normalizedKey = trimmedName.toLowerCase()
    const activeStack = workflowCallStack.getStore() ?? new Set<string>()
    if (activeStack.has(normalizedKey)) {
      throw new Error(`Recursive workflow_call cycle detected for workflow "${trimmedName}"`)
    }

    const loaded = await loadGraphForMode(trimmedName, context.username)
    context.abortSignal?.throwIfAborted()

    const extraContext = inputs.context && typeof inputs.context === 'object' && !Array.isArray(inputs.context)
      ? inputs.context
      : {}
    const invocationContext = inputs.invocation?.context && typeof inputs.invocation.context === 'object' && !Array.isArray(inputs.invocation.context)
      ? inputs.invocation.context
      : {}
    const childContext: Record<string, any> = {
      ...context,
      ...extraContext,
      ...invocationContext,
      graphExecution: undefined,
    }
    // Never let untrusted child inputs overwrite authenticated caller identity or role.
    for (const protectedKey of ['username', 'userId', 'userRole'] as const) {
      if (Object.hasOwn(context, protectedKey)) {
        childContext[protectedKey] = context[protectedKey]
      } else {
        delete childContext[protectedKey]
      }
    }

    const nextStack = new Set(activeStack)
    nextStack.add(normalizedKey)
    const child = await workflowCallStack.run(nextStack, () =>
      context.graphExecution.callGraph(loaded.graph, childContext))

    const childResult = extractGraphOutput(child)
    const nodeOutputs = collectNodeOutputs(child)
    const executedGraph = child.executedGraph ?? loaded.graph
    const responseEntry = childResult
      ? findResponseEntryReference(executedGraph, child, childResult, childResult.output !== undefined ? 'output' : 'response')
      : undefined
    const toolWaitSummary = Object.values(nodeOutputs).find(out => typeof out?.autonomySummary === 'string' && out.autonomySummary.trim())?.autonomySummary
    const summary = typeof childResult?.autonomySummary === 'string' && childResult.autonomySummary.trim()
      ? childResult.autonomySummary.trim()
      : (typeof toolWaitSummary === 'string' ? toolWaitSummary.trim() : '')
    return {
      childResult,
      nodeOutputs,
      completed: child.status === 'completed',
      summary,
      ...(responseEntry ? { responseEntry } : {}),
    }
  },
})
