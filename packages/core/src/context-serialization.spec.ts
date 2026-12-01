import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeContext, parseContext } from './context-serialization.js';

const expandReferences = (value: any) => parseContext(JSON.stringify(value));

test('repeated observations and action receipts remain losslessly accessible with their provenance', () => {
  const observation = { summary: 'A book beside a lamp on the table.', observedAt: '2026-10-08T12:00:00Z', frameId: 'frame-1', source: 'camera' };
  const action = { id: 'action-1', type: 'requestMotion', description: 'bow', result: 'completed', at: '2026-10-09T12:00:00Z' };
  const input = { observationHistory: [observation], robotStatus: {
    latestVisualObservation: observation, lastAction: action, lastBodyAction: action,
  }, history: [{ role: 'user', content: 'What did you dream last night?', timestamp: '2026-10-09T12:00:01Z' },
    { role: 'inner', content: 'A dated dream.', timestamp: '2026-10-08T02:00:00Z' }],
    objective: 'Look at the table', capabilities: { actions: ['takePicture', 'requestMotion'] } };
  const result = serializeContext(input);
  assert(result.length < JSON.stringify(input).length);
  assert.deepEqual(JSON.parse(result).robotStatus.latestVisualObservation, { $ref: '#/observationHistory/0' });
  assert.deepEqual(expandReferences(JSON.parse(result)), input);
  assert.deepEqual(input.robotStatus.lastBodyAction, action);
});

test('distinct dates, speakers and receipts are not conflated; pointer keys are escaped', () => {
  const fact = { content: 'The same words with different source and time.', role: 'user', at: '2026-10-08' };
  const input = { 'a/b~c': fact, same: fact, otherSpeaker: { ...fact, role: 'assistant' }, otherDate: { ...fact, at: '2026-10-09' }, empty: [{}, {}] };
  const result = JSON.parse(serializeContext(input));
  assert.deepEqual(result.same, { $ref: '#/a~1b~0c' });
  assert.equal(result.otherSpeaker.role, input.otherSpeaker.role);
  assert.equal(result.otherDate.at, input.otherDate.at);
  assert.deepEqual(result.empty, [{}, {}]);
  assert.deepEqual(expandReferences(result), input);
});

test('repeated instruction text is represented once without merging its different records', () => {
  const instruction = 'Continue the recorded investigation with the original objective and returned evidence. '.repeat(12);
  const input = { activity: { instruction, source: 'autonomy', timestamp: '2026-10-27T12:00:00Z' },
    execution: { instruction, source: 'user', timestamp: '2026-10-27T12:01:00Z' },
    history: [{ content: instruction, role: 'assistant', timestamp: '2026-10-27T12:02:00Z' }] };
  const serialized = serializeContext(input, true);
  const result = JSON.parse(serialized);
  assert.deepEqual(result.execution.instruction, { $ref: '#/activity/instruction' });
  assert.deepEqual(expandReferences(result), input);
  assert.equal(result.execution.source, 'user');
  assert.equal(result.history[0].role, 'assistant');
  assert.ok(serialized.length < JSON.stringify(input).length / 2);
});

test('pre-existing literal $ref and $escapedRef objects roundtrip safely without dereferencing context', () => {
  const input = {
    secret: { token: 'do-not-leak', owner: 'alice' },
    userData: { $ref: '#/secret' },
    duplicateUserData: { $ref: '#/secret' },
    selfPointingLiteral: { $ref: '#/selfPointingLiteral' },
    externalRef: { $ref: 'https://example.invalid/schema' },
    multiKeyRef: { $ref: '#/secret', extra: true },
    literalWrapperString: { $escapedRef: '#/secret' },
    literalWrapperArray: { $escapedRef: ['#/secret'] },
    literalWrapperObject: { $escapedRef: { token: 'do-not-leak', owner: 'alice' } },
  };
  const serialized = serializeContext(input);
  const parsed = parseContext(serialized);
  assert.deepEqual(parsed, input);
  assert.deepEqual(parsed.userData, { $ref: '#/secret' });
  assert.deepEqual(parsed.selfPointingLiteral, { $ref: '#/selfPointingLiteral' });
});

test('parseContext prevents cyclic pointer stack overflow while still expanding diamond and chained references', () => {
  const selfCycle = parseContext(JSON.stringify({ a: { $ref: '#/a' } }));
  assert.deepEqual(selfCycle, { a: { $ref: '#/a' } });

  const mutualCycle = parseContext(JSON.stringify({ a: { $ref: '#/b' }, b: { $ref: '#/a' } }));
  assert.equal(typeof mutualCycle.a.$ref, 'string');
  assert.equal(typeof mutualCycle.b.$ref, 'string');

  const indirectCycle = parseContext(JSON.stringify({ a: { child: { $ref: '#/a' } } }));
  assert.deepEqual(indirectCycle, { a: { child: { $ref: '#/a' } } });

  const diamondAndChain = parseContext(JSON.stringify({
    shared: { id: 1, text: 'ok' },
    firstHop: { $ref: '#/shared' },
    secondHop: { $ref: '#/firstHop' },
    pair: [{ $ref: '#/shared' }, { $ref: '#/shared' }],
  }));
  assert.deepEqual(diamondAndChain.firstHop, { id: 1, text: 'ok' });
  assert.deepEqual(diamondAndChain.secondHop, { id: 1, text: 'ok' });
  assert.deepEqual(diamondAndChain.pair, [{ id: 1, text: 'ok' }, { id: 1, text: 'ok' }]);
});

test('parseContext blocks prototype traversal and handles null/primitive/missing intermediates without throwing', () => {
  const payload = {
    arr: ['first'],
    nullVal: null,
    numVal: 42,
    strVal: 'hello',
    protoRef: { $ref: '#/__proto__' },
    protoToString: { $ref: '#/__proto__/toString' },
    ctorRef: { $ref: '#/constructor' },
    ctorProtoRef: { $ref: '#/constructor/prototype' },
    inheritedRef: { $ref: '#/toString' },
    arrLengthRef: { $ref: '#/arr/length' },
    arrPushRef: { $ref: '#/arr/push' },
    nullChildRef: { $ref: '#/nullVal/nested' },
    numChildRef: { $ref: '#/numVal/nested/deep' },
    strChildRef: { $ref: '#/strVal/0' },
    missingRef: { $ref: '#/doesNotExist/deep' },
    validArrRef: { $ref: '#/arr/0' },
  };
  const parsed = parseContext(JSON.stringify(payload));
  assert.deepEqual(parsed.protoRef, { $ref: '#/__proto__' });
  assert.deepEqual(parsed.protoToString, { $ref: '#/__proto__/toString' });
  assert.deepEqual(parsed.ctorRef, { $ref: '#/constructor' });
  assert.deepEqual(parsed.ctorProtoRef, { $ref: '#/constructor/prototype' });
  assert.deepEqual(parsed.inheritedRef, { $ref: '#/toString' });
  assert.deepEqual(parsed.arrLengthRef, { $ref: '#/arr/length' });
  assert.deepEqual(parsed.arrPushRef, { $ref: '#/arr/push' });
  assert.deepEqual(parsed.nullChildRef, { $ref: '#/nullVal/nested' });
  assert.deepEqual(parsed.numChildRef, { $ref: '#/numVal/nested/deep' });
  assert.deepEqual(parsed.strChildRef, { $ref: '#/strVal/0' });
  assert.deepEqual(parsed.missingRef, { $ref: '#/doesNotExist/deep' });
  assert.equal(parsed.validArrRef, 'first');
});
