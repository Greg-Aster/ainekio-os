import { getUserContext } from '../../storage/context.js';
import { loadModelRegistry } from '../../models/model-resolver.js';
import {
  isPersonaSummaryGloballyEnabled,
  loadMoodSettings,
} from '../../settings/mood-settings.js';
import {
  loadPersonaFacetConfig,
  readPersonaFacetFile,
  type PersonaFacetDefinition,
} from '../../persona/persona-facets.js';
import { resolveActivePersonaLoraDescriptor } from '../../persona/persona-lora-lifecycle.js';
import { loadBufferForUser, type ConversationMessage } from '../../buffers/conversation-buffer.js';
import { getUser } from '../../auth/users.js';
import { defineNode, type NodeDefinition } from '../types.js';

interface MoodPersonaCandidate {
  id: string;
  name: string;
  description: string;
  usageHints: string[];
  personaSummary: Record<string, unknown>;
}

function resolveMoodUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) return fromContext;
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') return fromAls;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

function clipMessages(messages: ConversationMessage[], limit: number, maxChars: number): Array<Record<string, unknown>> {
  const selected = messages
    .filter(message => typeof message.content === 'string' && message.content.trim())
    .slice(-limit)
    .map(message => ({
      role: message.role,
      content: message.content.slice(0, 2_000),
      timestamp: message.timestamp,
      type: message.meta?.type,
    }));
  while (JSON.stringify(selected).length > maxChars && selected.length > 1) selected.shift();
  return selected;
}

function personaSummary(username: string, facet: PersonaFacetDefinition): Record<string, unknown> {
  if (!facet.personaFile) {
    throw new Error(`Mood persona candidate is missing its configured persona file: ${facet.name}`);
  }
  const persona = readPersonaFacetFile(facet.personaFile, username) as Record<string, any>;
  return {
    identity: persona.identity ? {
      name: persona.identity.name,
      role: persona.identity.role,
      purpose: persona.identity.purpose,
    } : undefined,
    communicationStyle: persona.personality?.communicationStyle,
    traits: persona.personality?.traits ?? persona.traits,
    currentFocus: persona.context?.currentFocus,
  };
}

export const MoodContextLoaderNode: NodeDefinition = defineNode({
  id: 'mood_context_loader',
  name: 'Mood Context Loader',
  category: 'persona',
  inputs: [],
  outputs: [
    { name: 'reviewContext', type: 'object', description: 'Mood evidence, eligible personas, and safety settings' },
    { name: 'eligible', type: 'boolean', description: 'Whether Mood may perform a persona review' },
    { name: 'activeFacet', type: 'string', description: 'Current active persona facet' },
  ],
  properties: {},
  propertySchemas: {},
  description: 'Loads the configured per-user conversation and inner-dialog buffers plus enabled persona facets.',
  execute: async (_inputs, context) => {
    const username = resolveMoodUsername(context);
    if (!username || username === 'anonymous') throw new Error('Mood Context Loader requires a user context');
    const settings = loadMoodSettings(username);
    const facets = loadPersonaFacetConfig(username);
    const activeFacet = facets.activeFacet;
    const personaSummaryEnabled = isPersonaSummaryGloballyEnabled(username);
    const personaLoraActive = !personaSummaryEnabled
      && resolveActivePersonaLoraDescriptor(loadModelRegistry(false, username)) !== null;
    const personaDisabled = activeFacet === 'inactive' || (!personaSummaryEnabled && !personaLoraActive);
    const candidates: MoodPersonaCandidate[] = Object.entries(facets.facets)
      .filter(([id, facet]) => id !== 'inactive' && facet.enabled && Boolean(facet.personaFile))
      .map(([id, facet]) => ({
        id,
        name: facet.name || id,
        description: facet.description || '',
        usageHints: Array.isArray(facet.usageHints) ? facet.usageHints : [],
        personaSummary: personaSummary(username, facet),
      }));
    const baselineAvailable = candidates.some(candidate => candidate.id === settings.baselineFacet);
    const maxPerSource = Math.max(1_000, Math.floor(settings.maxContextChars / (settings.bufferSource === 'both' ? 2 : 1)));
    const conversation = settings.bufferSource === 'inner'
      ? []
      : clipMessages(loadBufferForUser(username, 'conversation').messages, settings.maxMessagesPerBuffer, maxPerSource);
    const inner = settings.bufferSource === 'conversation'
      ? []
      : clipMessages(loadBufferForUser(username, 'inner').messages, settings.maxMessagesPerBuffer, maxPerSource);
    const eligible = candidates.length > 0
      && baselineAvailable
      && (!personaDisabled || settings.overridePersonaDisabled);
    const reviewContext = {
      username,
      activeFacet,
      personaDisabled,
      personaSummaryEnabled,
      forceBaseline: context.forceBaseline === true,
      trigger: context.triggerData || {},
      settings,
      candidates,
      buffers: { conversation, inner },
      eligible,
      ineligibleReason: !baselineAvailable
        ? `Baseline facet is unavailable or disabled: ${settings.baselineFacet}`
        : personaDisabled && !settings.overridePersonaDisabled
          ? 'Persona is disabled and the Mood override is off.'
          : candidates.length === 0
            ? 'No enabled persona facets are available.'
            : undefined,
    };
    return { reviewContext, eligible, activeFacet };
  },
});
