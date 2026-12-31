import assert from 'node:assert/strict'
import test, { after, mock } from 'node:test'
const identity = await import('../../auth/identity.js')
let persona: any = identity.getDefaultPersonaCore()
const loadCalls: Array<string | undefined> = []
const facetCalls: Array<string | undefined> = []
mock.module('../../auth/identity.js', { namedExports: { ...identity,
  loadPersonaWithFacet: (username?: string) => { loadCalls.push(username); return persona },
  getActiveFacet: (username?: string) => { facetCalls.push(username); return persona ? 'default' : 'inactive' },
} })
const { PersonaLoaderNode } = await import('./persona-loader.node.js')
const { PersonaFormatterNode } = await import('../cognitive/persona-formatter.node.js')
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
after(() => { eventBus.disconnect(); mock.restoreAll() })

test('unified persona loading preserves the formatter output for every section combination', async () => {
  persona = identity.getDefaultPersonaCore()
  persona.background = 'Fixture background'
  persona.goals = { shortTerm: [{ goal: 'Fixture active goal', status: 'active' }], midTerm: [], longTerm: [] }
  for (const includePersonality of [false, true]) for (const includeValues of [false, true]) for (const includeGoals of [false, true]) {
    const properties = { formatContext: true, includePersonality, includeValues, includeGoals }
    const result = await PersonaLoaderNode.execute({}, {}, properties)
    const expected = await PersonaFormatterNode.execute({ persona }, {}, properties)
    assert.equal(result.persona, persona)
    assert.equal(result.formatted, expected.formatted)
    assert.match(result.formatted, /Fixture background/)
    assert.equal(result.formatted.includes('Fixture active goal'), includeGoals)
    assert.equal(result.formatted.includes('## Core Values'), includeValues)
    assert.equal(result.formatted.includes('## Personality'), includePersonality)
  }
})

test('existing load-only workflows and inactive persona retain their behavior', async () => {
  const loadOnly = await PersonaLoaderNode.execute({}, {}, {})
  assert.equal(loadOnly.persona, persona)
  assert.equal(loadOnly.formatted, '')
  persona = null
  const inactive = await PersonaLoaderNode.execute({}, {}, { formatContext: true })
  assert.equal(inactive.persona, null)
  assert.equal(inactive.formatted, '')
  assert.equal(inactive.inactive, true)
})

test('routed persona sections differ per consumer without implicit identity or background', async () => {
  persona = identity.getDefaultPersonaCore()
  persona.background = 'Unselected background'
  const result = await PersonaLoaderNode.execute({ routingAnalysis: {
    taskContext: ['persona.values'], conversationContext: ['persona.personality'],
  } }, {}, { formatContext: true })
  assert.match(result.taskFormatted, /## Core Values/)
  assert.doesNotMatch(result.taskFormatted, /## Identity|## Background|## Personality/)
  assert.match(result.conversationFormatted, /## Personality/)
  assert.doesNotMatch(result.conversationFormatted, /## Identity|## Background|## Core Values/)
  const none = await PersonaLoaderNode.execute({ routingAnalysis: {
    taskContext: [], conversationContext: ['persona.identity'],
  } }, {}, { formatContext: true })
  assert.equal(none.taskFormatted, '')
  assert.match(none.conversationFormatted, /## Identity/)
  assert.doesNotMatch(none.conversationFormatted, /Unselected background/)
})

test('persona loader forwards context.username and derives snapshot state without live disk reads', async () => {
  persona = identity.getDefaultPersonaCore()
  loadCalls.length = 0
  facetCalls.length = 0
  await PersonaLoaderNode.execute({}, { username: 'alice' }, {})
  assert.deepEqual(loadCalls, ['alice'])
  assert.deepEqual(facetCalls, ['alice'])

  // Supplied inactive snapshot must not mix with live disk activeFacet
  loadCalls.length = 0
  facetCalls.length = 0
  const inactiveSnap = await PersonaLoaderNode.execute(
    { selectedContext: { sources: { persona: { value: null, scope: {} } } } },
    { username: 'alice' },
    {},
  )
  assert.equal(inactiveSnap.inactive, true)
  assert.equal(inactiveSnap.activeFacet, 'inactive')
  assert.deepEqual(loadCalls, [])
  assert.deepEqual(facetCalls, [])

  // Supplied active snapshot derives activeFacet from snapshot without disk reads
  persona = null
  const snapPersona = identity.getDefaultPersonaCore()
  const activeSnap = await PersonaLoaderNode.execute(
    { selectedContext: { sources: { persona: { value: snapPersona, scope: { activeFacet: 'work' } } } } },
    { username: 'alice' },
    {},
  )
  assert.equal(activeSnap.inactive, false)
  assert.equal(activeSnap.activeFacet, 'work')
  assert.equal(activeSnap.persona, snapPersona)
  assert.deepEqual(loadCalls, [])
  assert.deepEqual(facetCalls, [])
})
