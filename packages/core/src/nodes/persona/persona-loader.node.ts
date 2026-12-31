/**
 * Persona Loader Node
 * Loads persona core configuration
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { getActiveFacet, loadPersonaWithFacet } from '../../auth/identity.js';
import { PersonaFormatterNode } from '../cognitive/persona-formatter.node.js';
import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';

const execute: NodeExecutor = async (inputs, context, properties) => {
  const source = inputs.selectedContext?.sources?.persona;
  const hasSuppliedPersona = Boolean(source && Object.prototype.hasOwnProperty.call(source, 'value'));
  const username = typeof context.username === 'string' && context.username.trim()
    ? context.username.trim()
    : undefined;
  const persona = hasSuppliedPersona ? source.value : loadPersonaWithFacet(username);
  const suppliedActiveFacet = typeof source?.activeFacet === 'string' && source.activeFacet.trim()
    ? source.activeFacet.trim()
    : typeof source?.scope?.activeFacet === 'string' && source.scope.activeFacet.trim()
      ? source.scope.activeFacet.trim()
      : typeof (persona as Record<string, any> | null)?.activeFacet === 'string'
        && ((persona as Record<string, any>).activeFacet as string).trim()
        ? ((persona as Record<string, any>).activeFacet as string).trim()
        : undefined;
  const activeFacet = hasSuppliedPersona
    ? (persona === null ? 'inactive' : suppliedActiveFacet ?? 'default')
    : getActiveFacet(username);

  // Inactive persona is an explicit operating mode, not a load failure.
  if (persona === null) {
    return {
      success: true,
      persona: null,
      identity: null,
      personality: null,
      values: null,
      goals: null,
      activeFacet,
      inactive: true,
      formatted: '', taskFormatted: '', conversationFormatted: '',
    };
  }

  const promptInjectionEnabled = hasSuppliedPersona
    ? true
    : isPersonaPromptInjectionEnabled(
        username,
        typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
      );
  const routing = inputs.routingAnalysis;
  const routed = Array.isArray(routing?.taskContext) && Array.isArray(routing?.conversationContext);
  const sections = (entries: string[]) => [...new Set(entries.filter(entry => entry.startsWith('persona.')).map(entry => entry.slice(8)))];
  const format = async (selected?: string[]) => (promptInjectionEnabled && properties?.formatContext === true)
    ? (await PersonaFormatterNode.execute({ persona, ...(selected ? { sections: selected } : {}) }, context, properties)).formatted
    : '';
  const taskFormatted = routed ? await format(sections(routing.taskContext)) : '';
  const conversationFormatted = routed ? await format(sections(routing.conversationContext)) : '';
  const formatted = routed ? await format(sections([...routing.taskContext, ...routing.conversationContext])) : await format();

  return {
    success: true,
    persona,
    identity: persona.identity,
    personality: persona.personality,
    values: persona.values,
    goals: persona.goals,
    activeFacet,
    inactive: false,
    formatted, taskFormatted, conversationFormatted,
  };
};

export const PersonaLoaderNode: NodeDefinition = defineNode({
  id: 'persona_loader',
  name: 'Persona Loader',
  category: 'persona',
  inputs: [{ name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' }, { name: 'routingAnalysis', type: 'object', optional: true, description: 'Intent-selected persona sections for task and conversation' }],
  outputs: [
    { name: 'persona', type: 'object', description: 'Full persona object (null if inactive)' },
    { name: 'formatted', type: 'string', description: 'Selected persona sections formatted for model context, when enabled' },
    { name: 'taskFormatted', type: 'string', description: 'Persona sections selected for task decisions' },
    { name: 'conversationFormatted', type: 'string', description: 'Persona sections selected for conversation' },
    { name: 'identity', type: 'object', description: 'Identity data' },
    { name: 'personality', type: 'object', description: 'Personality traits' },
    { name: 'values', type: 'object', description: 'Core values' },
    { name: 'goals', type: 'object', description: 'Goals' },
    { name: 'activeFacet', type: 'string', description: 'Active facet' },
    { name: 'inactive', type: 'boolean', description: 'True if persona is inactive (LoRA-only mode)' },
    { name: 'success', type: 'boolean', description: 'Whether persona loading completed' },
  ],
  properties: { formatContext: false, includeIdentity: true, includeBackground: true, includeValues: true, includeGoals: true, includePersonality: true },
  propertySchemas: {
    includeIdentity: { type: 'toggle', default: true, label: 'Include Identity' },
    includeBackground: { type: 'toggle', default: true, label: 'Include Background' },
    formatContext: { type: 'toggle', default: false, label: 'Format Model Context', description: 'Produce formatted persona text as well as the full persona object' },
    includeValues: { type: 'toggle', default: true, label: 'Include Values' },
    includeGoals: { type: 'toggle', default: true, label: 'Include Goals' },
    includePersonality: { type: 'toggle', default: true, label: 'Include Personality' },
  },
  description: 'Loads persona core configuration',
  execute,
});
