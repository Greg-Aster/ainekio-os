import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  DEFAULT_VLM_MAX_HEIGHT,
  DEFAULT_VLM_MAX_WIDTH,
  buildPointTargetGeometry,
  computeVisualFrameChange,
  projectPointsFromDepthSpatial,
  projectVlmJpegDataUrl,
  readJpegDimensions,
} from './vlm-image.js';
import { getNode } from '../nodes/index.js';
import {
  publishEnvironmentObservation,
  setEnvironmentBridgeEnabled,
  subscribeEnvironmentActions,
} from './store.js';

const embodiedToolDispatchNode = getNode('embodied_tool_dispatch')!;
const embodiedToolWaitNode = getNode('embodied_tool_wait')!;

const require = createRequire(import.meta.url);
const sharp = require('sharp') as typeof import('sharp')['default'];

async function makeSolidPatternJpegDataUrl(
  width: number,
  height: number,
  variant: 'left-bar' | 'right-bar',
): Promise<string> {
  const raw = Buffer.alloc(width * height * 3, 40);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      const inBar = variant === 'left-bar'
        ? (x >= Math.floor(width * 0.15) && x <= Math.floor(width * 0.35))
        : (x >= Math.floor(width * 0.65) && x <= Math.floor(width * 0.85));
      if (inBar) {
        raw[idx] = 235;
        raw[idx + 1] = 210;
        raw[idx + 2] = 60;
      }
    }
  }
  const jpeg = await sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

test('projectVlmJpegDataUrl downscales 1280x960 frames to 896x672 while leaving <=896x672 or stub JPEGs untouched', async () => {
  const full960p = await makeSolidPatternJpegDataUrl(1280, 960, 'left-bar');
  const origDims = readJpegDimensions(Buffer.from(full960p.split(',')[1]!, 'base64'));
  assert.deepEqual(origDims, { width: 1280, height: 960 });

  const projected = await projectVlmJpegDataUrl(full960p);
  const projDims = readJpegDimensions(Buffer.from(projected.split(',')[1]!, 'base64'));
  assert.deepEqual(projDims, { width: DEFAULT_VLM_MAX_WIDTH, height: DEFAULT_VLM_MAX_HEIGHT });
  assert.ok(projected.length < full960p.length, '896x672 VLM payload should be smaller than raw 960P');

  const vga = await makeSolidPatternJpegDataUrl(640, 480, 'left-bar');
  assert.equal(await projectVlmJpegDataUrl(vga), vga);

  const small = await makeSolidPatternJpegDataUrl(320, 240, 'left-bar');
  assert.equal(await projectVlmJpegDataUrl(small), small);

  const syntheticStub = 'data:image/jpeg;base64,/9j/2gAA/9k=';
  assert.equal(await projectVlmJpegDataUrl(syntheticStub), syntheticStub);
});

test('computeVisualFrameChange distinguishes static/stalled frames from real visual motion', async () => {
  const frameA = await makeSolidPatternJpegDataUrl(640, 480, 'left-bar');
  const frameA2 = await makeSolidPatternJpegDataUrl(640, 480, 'left-bar');
  const frameB = await makeSolidPatternJpegDataUrl(640, 480, 'right-bar');

  const staticChange = await computeVisualFrameChange(frameA, frameA2);
  assert.ok(staticChange);
  assert.equal(staticChange.visual_change_mad, 0);
  assert.equal(staticChange.visual_change_ncc, 1);

  const movedChange = await computeVisualFrameChange(frameA, frameB);
  assert.ok(movedChange);
  assert.ok(movedChange.visual_change_mad > 0.15, `Expected MAD > 0.15, got ${movedChange.visual_change_mad}`);
  assert.ok(movedChange.visual_change_ncc < 0.2, `Expected NCC < 0.2, got ${movedChange.visual_change_ncc}`);

  assert.equal(await computeVisualFrameChange('data:image/jpeg;base64,/9j/2gAA/9k=', frameB), null);
});

test('projectPointsFromDepthSpatial projects [x, y] [0..1000] points with +left / -right body bearing convention', () => {
  const values = new Array(64).fill(1.4);
  const valid = new Array(64).fill(true);
  values[5 * 8 + 2] = 0.85; // left-of-center lower row
  values[5 * 8 + 6] = 1.25; // right-of-center lower row

  const obs: any = {
    visual: { id: 'ainekio-camera-gw-bot-1-50' },
    state: {
      locomotionMeasurement: {
        position: {
          available: true,
          frameId: 'ainekio-camera-gw-bot-1-50',
          depthSpatial: {
            available: true,
            schema: 'ainekio-depth-grid-v1',
            rows: 8,
            columns: 8,
            values,
            valid,
          },
        },
      },
    },
  };

  const projected = projectPointsFromDepthSpatial(
    [
      { label: 'left sneaker', point: [280, 680] },
      { label: 'right mug', point: [780, 680] },
    ],
    obs,
  );
  assert.equal(projected.length, 2);
  assert.equal(projected[0]!.available, true);
  assert.ok(
    Math.abs((projected[0]!.range_m ?? 0) - 0.88) <= 0.02,
    `Expected pinhole radial range ~0.88m for Z=0.85m off-axis, got ${projected[0]!.range_m}`,
  );
  assert.ok((projected[0]!.bearing_deg ?? 0) > 10, `Expected +left bearing > 10 deg, got ${projected[0]!.bearing_deg}`);
  assert.equal(projected[1]!.available, true);
  assert.ok(
    Math.abs((projected[1]!.range_m ?? 0) - 1.33) <= 0.03,
    `Expected pinhole radial range ~1.33m for Z=1.25m off-axis, got ${projected[1]!.range_m}`,
  );
  assert.ok((projected[1]!.bearing_deg ?? 0) < -10, `Expected -right bearing < -10 deg, got ${projected[1]!.bearing_deg}`);
});

test('inspect_frame downscales VLM image_url to 896x672 while retaining full-res frame in execution.recordFrames and anchoring move_body(approach, target_point)', async () => {
  const sessionId = `vlm-inspect-${Date.now()}`;
  setEnvironmentBridgeEnabled(true);
  const disconnect = subscribeEnvironmentActions(sessionId, () => {});
  try {
    const fullFrameUrl = await makeSolidPatternJpegDataUrl(1280, 960, 'left-bar');
    const nextFrameUrl = await makeSolidPatternJpegDataUrl(640, 480, 'right-bar');
    const baseObs: any = {
      id: 'obs-vlm-1',
      sessionId,
      environmentId: 'ainekio-test',
      timestamp: new Date().toISOString(),
      capabilities: {
        visual: true,
        actions: ['move', 'stop', 'captureImage', 'requestMotion', 'faceExpression'],
        locomotion: { goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'], lateral: true },
      },
      state: {
        adapterConnected: true,
        body: { authenticated: true, robotId: 'bot1', cameraReady: true, motionAvailable: true },
      },
    };
    publishEnvironmentObservation(baseObs, { username: 'owner-test' });

    const dispatches: any[] = [];
    const retainedById = new Map<string, any>();
    const fakeExec1: any = {
      executionId: 'exec-vlm-1',
      occurrenceId: 'occ-vlm-1',
      task: () => null,
      recordTask: () => {},
      dispatch: (intent: any) => {
        const effectId = `eff_${dispatches.length + 1}`;
        dispatches.push({ effectId, ...intent });
        return { effectId };
      },
      frame: (fid: string) => retainedById.get(fid),
      recordFrames: (frames: any[]) => {
        for (const f of frames) retainedById.set(f.id, f);
      },
    };

    // Step 1: sense_environment(inspect_frame=true, points=[{label:"mug", point:[320,740]}])
    const d1 = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
        toolCalls: [{
          id: 'call_inspect_1',
          type: 'function',
          function: {
            name: 'sense_environment',
            arguments: JSON.stringify({
              inspect_frame: true,
              points: [{ label: 'mug', point: [320, 740] }],
            }),
          },
        }],
        supportsImages: true,
        sessionId,
        observation: baseObs,
        origin: 'human',
      },
      { username: 'owner-test', sessionId, graphExecution: fakeExec1 } as any,
      {},
    );

    const inspectOp = dispatches.find(d => d.payload?.input?.vision?.operation === 'freshPerception');
    const pointOp = dispatches.find(d => d.payload?.input?.vision?.operation === 'pointRanges');
    assert.ok(inspectOp, 'Expected freshPerception dispatch');
    assert.equal(inspectOp.payload.input.vision.includeVisual, true);
    assert.ok(pointOp, 'Expected pointRanges dispatch');

    const previewFrame = {
      id: 'ainekio-camera-gw1-bot1-1-200',
      timestamp: new Date().toISOString(),
      mimeType: 'image/jpeg',
      dataUrl: fullFrameUrl,
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 1, counter: 200 },
    };
    const w1Exec: any = {
      ...fakeExec1,
      events: () => dispatches.map(d => {
        const op = d.payload?.input?.vision?.operation;
        if (op === 'freshPerception') {
          return {
            kind: 'work_result',
            payload: {
              effectId: d.effectId,
              result: {
                state: 'completed',
                result: {
                  vision: { operation: 'freshPerception', frameId: previewFrame.id },
                  visual: previewFrame,
                },
              },
            },
          };
        }
        if (op === 'pointRanges') {
          return {
            kind: 'work_result',
            payload: {
              effectId: d.effectId,
              result: {
                state: 'completed',
                result: {
                  vision: {
                    operation: 'pointRanges',
                    points: [{
                      label: 'mug',
                      point: [320, 740],
                      available: true,
                      range_m: 1.08,
                      bearing_deg: 11.2,
                      frame_id: previewFrame.id,
                    }],
                  },
                },
              },
            },
          };
        }
        return {
          kind: 'work_result',
          payload: { effectId: d.effectId, result: { state: 'completed', result: { vision: { enabled: true } } } },
        };
      }),
      pendingEvents: () => [],
    };

    const w1 = await embodiedToolWaitNode.execute(
      { dispatchState: d1.dispatchState },
      { username: 'owner-test', sessionId, graphExecution: w1Exec } as any,
      {},
    );

    // Retained frame in ExecutionStore must stay full 1280x960 for chat Image Output!
    const retained = retainedById.get(previewFrame.id);
    assert.ok(retained);
    assert.deepEqual(
      readJpegDimensions(Buffer.from(retained.dataUrl.split(',')[1]!, 'base64')),
      { width: 1280, height: 960 },
    );

    // Attached image_url in LLM messages must be downscaled to 896x672!
    const toolMsg1 = (w1.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'call_inspect_1');
    assert.ok(Array.isArray(toolMsg1.content));
    const delta1 = JSON.parse(toolMsg1.content[0].text);
    assert.equal(delta1.vision_operations, undefined, 'Raw bridge vision_operations must never leak into LLM tool deltas');
    assert.equal(delta1.projected_points[0].range_m, 1.08);
    assert.equal(delta1.projected_points[0].bearing_deg, 11.2);
    const vlmImgUrl = toolMsg1.content[1].image_url.url as string;
    assert.deepEqual(
      readJpegDimensions(Buffer.from(vlmImgUrl.split(',')[1]!, 'base64')),
      { width: DEFAULT_VLM_MAX_WIDTH, height: DEFAULT_VLM_MAX_HEIGHT },
    );

    // Step 2: move_body(mode="approach", target_point=[320, 740], stop_meters=0.45) anchors directly to previewFrame without OWLv2!
    const d2 = await embodiedToolDispatchNode.execute(
      {
        loopState: w1.loopState,
        toolCalls: [{
          id: 'call_approach_1',
          type: 'function',
          function: {
            name: 'move_body',
            arguments: JSON.stringify({
              mode: 'approach',
              target_point: [320, 740],
              target_label_or_id: 'red mug',
              stop_meters: 0.45,
            }),
          },
        }],
        supportsImages: true,
        sessionId,
        observation: baseObs,
        origin: 'human',
      },
      { username: 'owner-test', sessionId, graphExecution: fakeExec1 } as any,
      {},
    );
    const pendingApproach = (d2.dispatchState as any).pendingItems[0];
    assert.equal(pendingApproach.kind, 'active_task');
    const goal = pendingApproach.activeTaskProgram.steps[0].action.locomotionGoal;
    assert.equal(goal.kind, 'approach');
    assert.equal(goal.target.frameId, previewFrame.id);
    assert.deepEqual(goal.target.groundContact, buildPointTargetGeometry([320, 740]).groundContact);
    assert.equal(goal.proximity.kind, 'metric');
    assert.equal(goal.proximity.metres, 0.45);

    // Step 3: Next inspect_frame computes factual visual_change_mad & visual_change_ncc against previewFrame!
    dispatches.length = 0;
    const d3 = await embodiedToolDispatchNode.execute(
      {
        loopState: w1.loopState,
        toolCalls: [{
          id: 'call_inspect_2',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        supportsImages: true,
        sessionId,
        observation: baseObs,
        origin: 'human',
      },
      { username: 'owner-test', sessionId, graphExecution: fakeExec1 } as any,
      {},
    );
    const previewFrame2 = {
      id: 'ainekio-camera-gw1-bot1-1-205',
      timestamp: new Date().toISOString(),
      mimeType: 'image/jpeg',
      dataUrl: nextFrameUrl,
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 1, counter: 205 },
    };
    const w3Exec: any = {
      ...fakeExec1,
      events: () => [{
        kind: 'work_result',
        payload: {
          effectId: dispatches[0].effectId,
          result: {
            state: 'completed',
            result: {
              vision: { operation: 'freshPerception', frameId: previewFrame2.id },
              visual: previewFrame2,
            },
          },
        },
      }],
      pendingEvents: () => [],
    };
    const w3 = await embodiedToolWaitNode.execute(
      { dispatchState: d3.dispatchState },
      { username: 'owner-test', sessionId, graphExecution: w3Exec } as any,
      {},
    );
    const toolMsg3 = (w3.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'call_inspect_2');
    const delta3 = JSON.parse(toolMsg3.content[0].text);
    assert.ok(typeof delta3.visual_change_mad === 'number' && delta3.visual_change_mad > 0.15);
    assert.ok(typeof delta3.visual_change_ncc === 'number' && delta3.visual_change_ncc < 0.2);
  } finally {
    disconnect();
  }
});
