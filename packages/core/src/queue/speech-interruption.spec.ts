import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { UnifiedQueueManager } from './unified-queue-manager.js';
import { stageRobotSpeech } from '../tts/robot-audio.js';

function fixture() {
  const manager = new UnifiedQueueManager();
  const render = (requestId: string, sessionId = 'robot') => manager.enqueue({
    type: 'generic', handler: 'tts.robot-speech', username: 'fixture', resource: 'robot-speech-render',
    input: { requestId, sessionId },
  });
  const chunk = (requestId: string, index: number, sessionId = 'robot') => manager.enqueue({
    type: 'environment_command', handler: 'environment.command', username: 'fixture',
    resource: `environment-speech:${sessionId}`, input: { type: 'speak', sessionId,
      id: `${sessionId}:${requestId}:${index}`, metadata: { speechRequestId: requestId, speechChunkIndex: index } },
  });
  return { manager, render, chunk };
}

test('new utterance replaces current speech without waiting for its receipt; chunks stay together', () => {
  const { manager, render, chunk } = fixture();
  const old = render('old'); manager.claim(old.id);
  const speaking = chunk('old', 0); assert.ok(manager.claim(speaking.id));
  const unsent = chunk('old', 1);
  const otherRobot = chunk('other', 0, 'second-robot'); manager.claim(otherRobot.id);
  const movement = manager.enqueue({ type: 'environment_command', username: 'fixture', resource: 'body:robot',
    input: { type: 'requestMotion', sessionId: 'robot', description: 'stand up' } });
  manager.claim(movement.id);
  render('new');
  assert.ok(old.cancellationRequestedAt);
  assert.ok(speaking.cancellationRequestedAt);
  assert.equal(unsent.state, 'cancelled');
  assert.equal(chunk('old', 2).state, 'cancelled', 'A late synthesis chunk cannot resurrect replaced speech');
  const next = chunk('new', 0); assert.ok(manager.claim(next.id), 'No old playback receipt has arrived');
  const remainder = chunk('new', 1); assert.equal(manager.claim(remainder.id), null);
  manager.acknowledgeCancellation(speaking.id);
  assert.ok(manager.hasCurrentBodyLease(next.id), 'Late old feedback cannot release the new speaker');
  assert.equal(movement.state, 'leased'); assert.equal(otherRobot.state, 'leased');
  manager.complete(next.id, true); assert.ok(manager.claim(remainder.id));
});

test('restored unknown speech requests reconciliation without blocking the next utterance', () => {
  const { manager, chunk } = fixture();
  const old = chunk('old', 0); manager.claim(old.id);
  const unsent = chunk('old', 1);
  for (const savedWaiting of [false, true]) {
    const saved = JSON.parse(JSON.stringify(manager.exportState()));
    if (savedWaiting) { saved.items[0].state = 'waiting'; saved.items[0].waitingReason = 'outcome_unknown'; }
    const restored = new UnifiedQueueManager(); restored.importState(saved);
    const pending = restored.getTask(old.id)!;
    assert.ok(pending.cancellationRequestedAt);
    assert.equal(restored.getTask(unsent.id)?.state, 'cancelled');
    assert.notEqual(pending.state, 'completed');
    const fresh = restored.enqueue({ type: 'environment_command', username: 'fixture', resource: 'environment-speech:robot',
      input: { type: 'speak', sessionId: 'robot', id: 'fresh' } });
    assert.ok(restored.claim(fresh.id));
    const restarted = new UnifiedQueueManager(); restarted.importState(JSON.parse(JSON.stringify(restored.exportState())));
    assert.equal(restarted.getTask(old.id)?.cancellationRequestedAt, pending.cancellationRequestedAt);
  }
});

test('direct prepared utterances replace speech without allowing delayed old chunks back in', () => {
  const { manager, chunk } = fixture();
  const old = chunk('old', 0); manager.claim(old.id);
  const newSpeech = chunk('new', 0);
  assert.ok(manager.claim(newSpeech.id));
  assert.ok(old.cancellationRequestedAt);
  assert.equal(chunk('old', 1).state, 'cancelled');
  assert.equal(newSpeech.cancellationRequestedAt, undefined);
  const same = chunk('new', 1); assert.equal(same.state, 'queued');
  assert.equal(manager.claim(same.id), null);
});

test('outward conversation speech still interrupts active inner and conversation speech immediately', () => {
  const { manager, chunk } = fixture();
  const renderMode = (requestId: string, mode?: 'conversation' | 'inner', sessionId = 'robot') => manager.enqueue({
    type: 'generic', handler: 'tts.robot-speech', username: 'fixture', resource: 'robot-speech-render',
    input: { requestId, sessionId, ...(mode ? { mode } : {}) },
  });

  const activeInner = renderMode('inner-1', 'inner');
  assert.ok(manager.claim(activeInner.id));
  const activeSpeak = chunk('inner-1', 0);
  assert.ok(manager.claim(activeSpeak.id));
  const queuedInner = renderMode('inner-2', 'inner');

  const outward = renderMode('conv-1', 'conversation');
  assert.equal(outward.state, 'queued');
  assert.ok(activeInner.cancellationRequestedAt, 'Outward conversation speech interrupts active inner synthesis');
  assert.ok(activeSpeak.cancellationRequestedAt, 'Outward conversation speech interrupts active playback');
  assert.equal(queuedInner.state, 'cancelled', 'Outward conversation speech cancels queued inner thought');

  // Explicit interruptSpeech still interrupts active outward speech
  manager.acknowledgeCancellation(activeInner.id);
  assert.ok(manager.claim(outward.id));
  manager.interruptSpeech('fixture', 'User interrupted');
  assert.ok(outward.cancellationRequestedAt);
});

test('same-execution outward speech queues FIFO while newer dev inner thoughts supersede unstarted stale inner thoughts without aborting active speech', () => {
  const { manager } = fixture();
  const renderMode = (
    requestId: string,
    mode?: 'conversation' | 'inner',
    sessionId = 'robot',
    executionId?: string,
  ) => manager.enqueue({
    type: 'generic', handler: 'tts.robot-speech', username: 'fixture', resource: 'robot-speech-render',
    ...(executionId ? { durable: { executionId, effectId: `effect:${requestId}`, recovery: 'resume' as const } } : {}),
    input: { requestId, sessionId, ...(mode ? { mode } : {}) },
  });
  const speakChunk = (
    requestId: string,
    index: number,
    speechMode?: 'conversation' | 'inner',
    sessionId = 'robot',
    executionId?: string,
  ) => manager.enqueue({
    type: 'environment_command', handler: 'environment.command', username: 'fixture',
    resource: `environment-speech:${sessionId}`,
    ...(executionId ? { durable: { executionId, effectId: `speak:${requestId}:${index}`, recovery: 'reconcile' as const } } : {}),
    input: {
      type: 'speak',
      sessionId,
      id: `${sessionId}:${requestId}:${index}`,
      metadata: {
        speechRequestId: requestId,
        speechChunkIndex: index,
        ...(speechMode ? { speechMode } : {}),
      },
    },
  });

  // Step 1 outward speech in execution 'exec-1' is playing while Step 2 outward speech in 'exec-1' is admitted:
  const step1Speak = speakChunk('step-1', 0, 'conversation', 'robot', 'exec-1');
  assert.ok(manager.claim(step1Speak.id));
  const step2Render = renderMode('step-2', 'conversation', 'robot', 'exec-1');
  assert.equal(step1Speak.cancellationRequestedAt, undefined, 'Step 2 of the same execution must queue FIFO behind Step 1');
  assert.equal(step2Render.state, 'queued');

  // Dev inner thoughts never abort active outward or inner playback, and multi-chunk active inner playback stays intact,
  // while completely unstarted stale inner requests are superseded by the latest thought instead of piling up unboundedly:
  assert.ok(manager.claim(step2Render.id));
  const innerActive0 = speakChunk('inner-active', 0, 'inner', 'robot', 'exec-1');
  // Simulate step1Speak completing so innerActive0 starts playing with a second chunk queued behind it:
  manager.complete(step1Speak.id, true);
  assert.ok(manager.claim(innerActive0.id));
  const innerActive1 = speakChunk('inner-active', 1, 'inner', 'robot', 'exec-1');

  const innerStaleRender = renderMode('inner-stale-1', 'inner', 'robot', 'exec-1');
  const innerStaleSpeak = speakChunk('inner-stale-2', 0, 'inner', 'robot', 'exec-1');
  const innerLatest = speakChunk('inner-latest', 0, 'inner', 'robot', 'exec-1');

  assert.equal(step2Render.cancellationRequestedAt, undefined, 'Inner thoughts never abort outward speech');
  assert.equal(innerActive0.cancellationRequestedAt, undefined, 'Actively playing inner utterance is not chopped mid-sentence');
  assert.equal(innerActive1.state, 'queued', 'Remaining chunk of an already-playing inner utterance stays intact');
  assert.equal(innerStaleRender.state, 'cancelled', 'Unstarted stale inner render is superseded');
  assert.equal(innerStaleRender.cancellationReason, 'Superseded by newer inner thought');
  assert.equal(innerStaleSpeak.state, 'cancelled', 'Unstarted stale inner speak command is superseded');
  assert.equal(innerStaleSpeak.cancellationReason, 'Superseded by newer inner thought');
  assert.equal(innerLatest.state, 'queued', 'Latest unstarted inner thought remains queued to play next');

  // Even under 25 rapid inner thoughts while innerActive0 is still playing, at most 1 unstarted inner request stays queued:
  let lastQueuedInner = innerLatest;
  for (let i = 0; i < 25; i++) {
    const nextInner = speakChunk(`inner-burst-${i}`, 0, 'inner', 'robot', 'exec-1');
    assert.equal(lastQueuedInner.state, 'cancelled');
    assert.equal(nextInner.state, 'queued');
    lastQueuedInner = nextInner;
  }

  // A new execution ('exec-2') outward turn DOES preempt prior execution speech immediately:
  const newTurnRender = renderMode('turn-2', 'conversation', 'robot', 'exec-2');
  assert.equal(newTurnRender.state, 'queued');
  assert.ok(innerActive0.cancellationRequestedAt, 'A new outward execution turn preempts prior execution playback');
  assert.ok(step2Render.cancellationRequestedAt, 'A new outward execution turn preempts prior execution synthesis');
  assert.equal(innerActive1.state, 'cancelled');
  assert.equal(lastQueuedInner.state, 'cancelled');
});

test('cancelling unstarted speak tasks or admitting cancelled late speak chunks discards their spooled PCM artifacts', () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-queue-speech-spool-'));
  const previousSpool = process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
  process.env.MH_ENVIRONMENT_SPEECH_SPOOL = spool;
  try {
    const manager = new UnifiedQueueManager();
    const activeArtifact = stageRobotSpeech({ pcm: Buffer.alloc(640, 1), durationMs: 20 });
    const queuedArtifact = stageRobotSpeech({ pcm: Buffer.alloc(640, 2), durationMs: 20 });
    const lateArtifact = stageRobotSpeech({ pcm: Buffer.alloc(640, 3), durationMs: 20 });

    const activeTask = manager.enqueue({
      type: 'environment_command',
      handler: 'environment.command',
      username: 'fixture',
      resource: 'environment-speech:robot',
      input: {
        type: 'speak',
        sessionId: 'robot',
        id: 'speak-active',
        speechArtifactId: activeArtifact.id,
        speechDurationMs: 20,
        metadata: { speechRequestId: 'req-spool', speechChunkIndex: 0 },
      },
    });
    assert.ok(manager.claim(activeTask.id));

    const queuedTask = manager.enqueue({
      type: 'environment_command',
      handler: 'environment.command',
      username: 'fixture',
      resource: 'environment-speech:robot',
      input: {
        type: 'speak',
        sessionId: 'robot',
        id: 'speak-queued',
        speechArtifactId: queuedArtifact.id,
        speechDurationMs: 20,
        metadata: { speechRequestId: 'req-spool', speechChunkIndex: 1 },
      },
    });

    manager.interruptSpeech('fixture', 'User interrupted');
    assert.equal(queuedTask.state, 'cancelled');
    assert.equal(
      fs.existsSync(path.join(spool, `${queuedArtifact.id}.pcm`)),
      false,
      'unstarted cancelled speak artifact must be removed from spool',
    );
    assert.equal(
      fs.existsSync(path.join(spool, `${activeArtifact.id}.pcm`)),
      true,
      'already-leased speak artifact must not be prematurely deleted',
    );

    const lateTask = manager.enqueue({
      type: 'environment_command',
      handler: 'environment.command',
      username: 'fixture',
      resource: 'environment-speech:robot',
      input: {
        type: 'speak',
        sessionId: 'robot',
        id: 'speak-late',
        speechArtifactId: lateArtifact.id,
        speechDurationMs: 20,
        metadata: { speechRequestId: 'req-spool', speechChunkIndex: 2 },
      },
    });
    assert.equal(lateTask.state, 'cancelled');
    assert.equal(
      fs.existsSync(path.join(spool, `${lateArtifact.id}.pcm`)),
      false,
      'late speak chunk admitted as cancelled must immediately discard its spool artifact',
    );
  } finally {
    if (previousSpool === undefined) delete process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
    else process.env.MH_ENVIRONMENT_SPEECH_SPOOL = previousSpool;
    fs.rmSync(spool, { recursive: true, force: true });
  }
});
