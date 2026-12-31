import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { ModelRegistry } from '../../models/model-resolver.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-persona-formatter-'));
process.env.METAHUMAN_ROOT = tempRoot;

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { getProfilePaths } = await import('../../storage/path-builder.js');
const { invalidateModelCache, migrateModelRegistry } = await import('../../models/model-resolver.js');
const { getDefaultPersonaCore } = await import('../../auth/identity.js');
const { getNodeSchema } = await import('../index.js');
const { PersonaLoaderNode } = await import('../persona/persona-loader.node.js');
const { PersonaFormatterNode } = await import('./persona-formatter.node.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function writeProfileModels(username: string, registry: ModelRegistry): void {
  const etcDir = getProfilePaths(username).etc;
  fs.mkdirSync(etcDir, { recursive: true });
  fs.writeFileSync(
    path.join(etcDir, 'models.json'),
    JSON.stringify(migrateModelRegistry(registry).registry, null, 2),
  );
  invalidateModelCache();
}

test('Persona Formatter uses the canonical persona shape', async () => {
  const output = await PersonaFormatterNode.execute(
    { persona: getDefaultPersonaCore() },
    {},
    {},
  );

  assert.equal(output.inactive, false);
  assert.match(output.formatted, /Name: MetaHuman/);
  assert.match(output.formatted, /autonomy: Act with agency/);
  assert.match(output.formatted, /transparency: Make decisions visible/);
  assert.doesNotMatch(output.formatted, /- Value:/);
});

test('Persona Formatter distinguishes explicit inactive mode from malformed input', async () => {
  assert.deepEqual(
    await PersonaFormatterNode.execute({ persona: null }, {}, {}),
    { formatted: '', sectionCount: 0, inactive: true },
  );
  await assert.rejects(
    () => PersonaFormatterNode.execute({}, {}, {}),
    /requires the canonical persona object/,
  );
});

test('Persona Formatter preserves editable identity prose and conversational character', async () => {
  const persona = getDefaultPersonaCore();
  persona.background = 'You are Rowan, a curious companion who enjoys shared discoveries.';
  persona.personality.communicationStyle = {
    tone: ['warm', 'wry'], humor: 'quietly mischievous', verbosity: 'brief', emphasis: 'shared curiosity',
  };
  persona.personality.narrativeStyle = 'Reflective and playful';
  persona.writingStyle = { structure: 'Informal and unhurried' };
  const output = await PersonaFormatterNode.execute({ persona }, {}, {});
  assert.match(output.formatted, /You are Rowan, a curious companion/);
  assert.match(output.formatted, /warm, wry/);
  assert.match(output.formatted, /quietly mischievous/);
  assert.match(output.formatted, /Reflective and playful/);
  assert.match(output.formatted, /Informal and unhurried/);

  const identityOnly = await PersonaFormatterNode.execute({ persona }, {}, {
    includePersonality: false, includeValues: false, includeGoals: false,
  });
  assert.match(identityOnly.formatted, /You are Rowan/);
  assert.doesNotMatch(identityOnly.formatted, /quietly mischievous|Reflective and playful|Informal and unhurried/);
});

test('Persona Formatter browser schema matches the executable handle contract', () => {
  const schema = getNodeSchema('persona_formatter');
  assert.deepEqual(schema?.inputs.map(input => input.name), PersonaFormatterNode.inputs.map(input => input.name));
  assert.deepEqual(schema?.outputs.map(output => output.name), PersonaFormatterNode.outputs.map(output => output.name));
  assert.equal(schema?.category, PersonaFormatterNode.category);
});

test('Persona Loader browser schema matches the executable handle contract', () => {
  const schema = getNodeSchema('persona_loader');
  assert.deepEqual(schema?.inputs.map(input => input.name), PersonaLoaderNode.inputs.map(input => input.name));
  assert.deepEqual(schema?.outputs.map(output => output.name), PersonaLoaderNode.outputs.map(output => output.name));
  assert.equal(schema?.category, PersonaLoaderNode.category);
});

test('standing goal context retains complete recorded identity, horizon and status without changing default conversation context', async () => {
  const persona = getDefaultPersonaCore();
  persona.goals = {
    shortTerm: Array.from({ length: 13 }, (_, index) => ({ id: `proposed-${index}`, status: 'proposed', goal: `Recorded proposal ${index} suffix` })),
    midTerm: [{ id: 'planning', status: 'planning', goal: 'Recorded plan' }],
    longTerm: [{ id: 'aspiration', status: 'aspirational', goal: 'Recorded aspiration' }, { id: 'finished', status: 'completed', goal: 'Finished goal' }],
  };
  const standing = await PersonaFormatterNode.execute({ persona, sections: ['goals'] }, {}, { goalContext: 'standing' });
  assert.match(standing.formatted, /## Standing Persona Goals/);
  assert.match(standing.formatted, /Their presence does not establish an active task, new evidence, or reinforcement\./);
  for (const goal of persona.goals.shortTerm) assert.ok(standing.formatted.includes(`id=${goal.id} | tier=shortTerm | status=proposed | ${goal.goal}`));
  assert.match(standing.formatted, /id=planning \| tier=midTerm \| status=planning/);
  assert.match(standing.formatted, /id=aspiration \| tier=longTerm \| status=aspirational/);
  assert.doesNotMatch(standing.formatted, /Finished goal/);
  assert.equal((await PersonaFormatterNode.execute({ persona, sections: ['goals'] }, {}, {})).formatted, '');
  assert.equal((await PersonaFormatterNode.execute({ persona, sections: [] }, {}, { goalContext: 'standing' })).formatted, '');
  assert.equal(getNodeSchema('persona_formatter')?.properties?.goalContext, 'active');
  assert.deepEqual(getNodeSchema('persona_formatter')?.propertySchemas?.goalContext, PersonaFormatterNode.propertySchemas?.goalContext);
});

test('Persona Formatter handles non-array communicationStyle.tone without throwing', async () => {
  const stringTonePersona = getDefaultPersonaCore();
  stringTonePersona.personality.communicationStyle = {
    tone: 'warm and direct' as unknown as string[],
    verbosity: 'brief',
    emphasis: 'clarity',
  };
  const stringResult = await PersonaFormatterNode.execute({ persona: stringTonePersona }, {}, {});
  assert.match(stringResult.formatted, /- Tone: warm and direct/);

  const invalidTonePersona = getDefaultPersonaCore();
  invalidTonePersona.personality.communicationStyle = {
    tone: { unexpected: true } as unknown as string[],
    verbosity: 'brief',
    emphasis: 'clarity',
  };
  const invalidResult = await PersonaFormatterNode.execute({ persona: invalidTonePersona }, {}, {});
  assert.doesNotMatch(invalidResult.formatted, /- Tone:/);
});

test('Persona Formatter suppresses static prompt text in Stage 3/4 when includePersonaSummary is false', async () => {
  const username = 'stage3-formatter-user';
  const persona = getDefaultPersonaCore();
  persona.identity.name = 'Ainekio';

  // Profile without models.json formats normally
  const noRegistry = await PersonaFormatterNode.execute({ persona }, { username: 'unconfigured-user', cognitiveMode: 'agent' }, {});
  assert.equal(noRegistry.inactive, false);
  assert.match(noRegistry.formatted, /Name: Ainekio/);

  // Stage 3/4: includePersonaSummary === false => return inactive empty output
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 3/4 LoRA-only mode',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'base' },
    models: {
      base: {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['persona'],
        description: 'Base',
        options: {},
      },
    },
  });
  const suppressed = await PersonaFormatterNode.execute({ persona }, { username, cognitiveMode: 'agent' }, {});
  assert.deepEqual(suppressed, {
    formatted: '',
    sectionCount: 0,
    inactive: true,
  });

  // Stage 1/2: includePersonaSummary === true => format normally
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 1/2 bootstrap mode',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'base' },
    models: {
      base: {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['persona'],
        description: 'Base',
        options: {},
      },
    },
  });
  const enabled = await PersonaFormatterNode.execute({ persona }, { username, cognitiveMode: 'agent' }, {});
  assert.equal(enabled.inactive, false);
  assert.ok(enabled.sectionCount > 0);
  assert.match(enabled.formatted, /Name: Ainekio/);
});
