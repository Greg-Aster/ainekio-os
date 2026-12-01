import assert from 'node:assert/strict'
import test from 'node:test'
import { DesireFeasibilityNode } from './desire-feasibility.node.js'
import { DesireCheckinEvaluatorNode } from './desire-checkin-evaluator.node.js'
import { QualityScorerNode } from '../cognitive/quality-scorer.node.js'
import { PersonaProfileExtractorNode } from '../persona/persona-profile-extractor.node.js'
import { ResponseLLMNode } from '../response/response-llm.node.js'

test('role selectors and executable defaults agree across reclassified consumers', () => {
  for (const [node, role] of [
    [DesireFeasibilityNode, 'psychotherapist'],
    [DesireCheckinEvaluatorNode, 'psychotherapist'],
    [QualityScorerNode, 'psychotherapist'],
    [PersonaProfileExtractorNode, 'psychotherapist'],
    [ResponseLLMNode, 'persona'],
  ] as const) {
    assert.equal(node.properties?.role, role, node.id)
    assert.equal(node.propertySchemas?.role.default, role, node.id)
    assert.equal(node.propertySchemas?.role.type, 'select', node.id)
  }
})
