import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { loadPersonaCore, loadPersonaWithFacet } from '../../auth/identity.js';
import { buildPersonaSummary } from '../../persona/persona-summary.js';

const execute: NodeExecutor = async (_inputs, context, _properties) => {
  const rawUsername = context.username || context.userId;
  const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  if (!username) {
    throw new Error('Curator requires a username or userId to load persona context');
  }

  const persona = loadPersonaWithFacet(username) ?? loadPersonaCore(username);
  if (!persona) {
    throw new Error(`Curator requires an active persona context for user ${username}`);
  }

  const personaSummary = buildPersonaSummary(persona);
  if (!personaSummary) {
    throw new Error(`Curator persona context is empty for user ${username}`);
  }

  return {
    personaSummary,
  };
};

export const PersonaSummaryLoaderNode: NodeDefinition = defineNode({
  id: 'persona_summary_loader',
  name: 'Persona Summary Loader',
  category: 'curator',
  inputs: [],
  outputs: [
    { name: 'personaSummary', type: 'string', description: 'Formatted persona summary' },
  ],
  properties: {},
  propertySchemas: {},
  description: 'Loads and formats persona data for curator context',
  execute,
});
