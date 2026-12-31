/**
 * Image Output Node
 *
 * Publishes retained camera observation frame references (zero base64 bytes) to
 * Conversation chat so outward replies that refer to a camera observation show
 * a clickable thumbnail, expandable full-size viewer, and optional exact-frame
 * detection or depth overlays. Disconnecting or removing this node disables
 * chat thumbnails without affecting execution_frames retention or text delivery.
 */

import type {
  CameraObservationAttachment,
  CameraObservationDepthOverlay,
  CameraObservationDetection,
  ConversationMessage,
} from '../../buffers/conversation-buffer.js';
import type { EnvironmentVisualFrame } from '../../environment-interface/types.js';
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js';
import { defineNode, type NodeDefinition } from '../types.js';

export interface VisualObservationPublishInput {
  idempotencyKey: string;
  content?: string;
  timestamp?: number;
  observations: Array<{
    frameId: string;
    timestamp?: string;
    mimeType?: string;
    detections?: CameraObservationDetection[];
    depth?: CameraObservationDepthOverlay;
  }>;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeBox(raw: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!isRecord(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (![x, y, width, height].every(v => Number.isFinite(v) && v >= 0 && v <= 1) || width <= 0 || height <= 0) {
    return null;
  }
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

function normalizeDetections(raw: unknown, fallbackStatus?: 'candidate' | 'confirmed' | 'detected'): CameraObservationDetection[] {
  if (!Array.isArray(raw)) return [];
  const out: CameraObservationDetection[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.label !== 'string' || !item.label.trim()) continue;
    const box = normalizeBox(item.box);
    if (!box) continue;
    const score = typeof item.score === 'number' && Number.isFinite(item.score)
      ? Number(item.score.toFixed(3))
      : 0;
    const status = item.status === 'candidate' || item.status === 'confirmed' || item.status === 'detected'
      ? item.status
      : fallbackStatus;
    const rawId = isRecord(item.identity) ? item.identity : null;
    const identity = rawId
      && (rawId.state === 'face_match' || rawId.state === 'tracked')
      && typeof rawId.name === 'string'
      && rawId.name.trim()
      ? {
          state: rawId.state as 'face_match' | 'tracked',
          name: rawId.name.trim(),
          ...(typeof rawId.similarity === 'number' && Number.isFinite(rawId.similarity)
            ? { similarity: Number(rawId.similarity.toFixed(3)) }
            : {}),
        }
      : undefined;
    out.push({
      label: item.label.trim(),
      score,
      box,
      ...(typeof item.trackId === 'string' && item.trackId ? { trackId: item.trackId } : {}),
      ...(status ? { status } : {}),
      ...(identity ? { identity } : {}),
    });
  }
  return out;
}

function normalizeDepthOverlay(raw: unknown): CameraObservationDepthOverlay | undefined {
  if (!isRecord(raw)) return undefined;
  const rows = Number(raw.rows);
  const columns = Number(raw.columns);
  const hasGrid = Number.isInteger(rows) && rows > 0
    && Number.isInteger(columns) && columns > 0
    && Array.isArray(raw.values) && raw.values.length >= rows * columns
    && Array.isArray(raw.valid) && raw.valid.length >= rows * columns;
  const clearanceM = typeof raw.clearanceM === 'number' && Number.isFinite(raw.clearanceM)
    ? Number(raw.clearanceM.toFixed(2))
    : undefined;
  const rangeMetres = typeof raw.rangeMetres === 'number' && Number.isFinite(raw.rangeMetres)
    ? Number(raw.rangeMetres.toFixed(2))
    : undefined;
  const gc = isRecord(raw.groundContact)
    && typeof raw.groundContact.x === 'number' && Number.isFinite(raw.groundContact.x)
    && typeof raw.groundContact.y === 'number' && Number.isFinite(raw.groundContact.y)
    ? { x: Number(raw.groundContact.x.toFixed(4)), y: Number(raw.groundContact.y.toFixed(4)) }
    : undefined;
  if (!hasGrid && clearanceM === undefined && rangeMetres === undefined) return undefined;
  return {
    rows: hasGrid ? rows : 0,
    columns: hasGrid ? columns : 0,
    values: hasGrid ? raw.values.slice(0, rows * columns).map((v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : 0)) : [],
    valid: hasGrid ? raw.valid.slice(0, rows * columns).map((v: unknown) => v === true) : [],
    ...(clearanceM !== undefined ? { clearanceM } : {}),
    ...(rangeMetres !== undefined ? { rangeMetres } : {}),
    ...(gc ? { groundContact: gc } : {}),
  };
}

function extractFrameDetections(frame: EnvironmentVisualFrame): CameraObservationDetection[] {
  const recognition = isRecord(frame.metadata) && isRecord(frame.metadata.recognition)
    ? frame.metadata.recognition
    : null;
  if (!recognition) return [];
  return normalizeDetections(recognition.objects, 'detected');
}

export const ImageOutputNode: NodeDefinition = defineNode({
  id: 'image_output',
  name: 'Image Output',
  category: 'output',
  description: 'Attaches retained camera observation thumbnails and optional exact-frame detection or depth overlays to Conversation chat replies.',
  inputs: [
    {
      name: 'visualObservation',
      label: 'Visual Observation',
      type: 'object',
      optional: true,
      primary: true,
      description: 'Structured camera observation reference and exact-frame evidence for an outward conversation reply.',
    },
    {
      name: 'frames',
      label: 'Camera Frames',
      type: 'array',
      optional: true,
      description: 'Camera frames read in this workflow to retain and attach when paired with an admitted conversation entry.',
    },
    {
      name: 'entry',
      label: 'Conversation Entry',
      type: 'message',
      optional: true,
      description: 'Admitted conversation entry whose assistant message receives the camera observation thumbnail.',
    },
  ],
  outputs: [
    {
      name: 'published',
      type: 'boolean',
      description: 'Whether one or more camera observation thumbnails were published to Conversation chat.',
    },
    {
      name: 'skipped',
      type: 'boolean',
      description: 'Whether output was skipped because no referenced camera observation or assistant reply was present.',
    },
    {
      name: 'frameIds',
      type: 'array',
      description: 'Exact retained frame identifiers attached to the conversation message.',
    },
  ],
  properties: {
    showDetections: true,
    showDepth: true,
  },
  propertySchemas: {
    showDetections: {
      type: 'boolean',
      default: true,
      label: 'Detection Overlay',
      description: 'Include exact-frame object detection boxes and candidate or confirmed match badges when available.',
    },
    showDepth: {
      type: 'boolean',
      default: true,
      label: 'Depth Overlay',
      description: 'Include exact-frame metric depth grid and target range measurements when available.',
    },
  },

  execute: async (inputs, context, properties) => {
    const execution = context.graphExecution;
    if (!execution) {
      return { published: false, skipped: true, frameIds: [] };
    }

    const showDetections = properties?.showDetections !== false;
    const showDepth = properties?.showDepth !== false;
    const observations: CameraObservationAttachment[] = [];
    let idempotencyKey = '';
    let content: string | undefined;
    let timestamp: number | undefined;

    const visualInput = isRecord(inputs.visualObservation)
      ? inputs.visualObservation as VisualObservationPublishInput
      : null;

    if (visualInput && typeof visualInput.idempotencyKey === 'string' && visualInput.idempotencyKey.trim()) {
      idempotencyKey = visualInput.idempotencyKey.trim();
      content = typeof visualInput.content === 'string' && visualInput.content.trim() ? visualInput.content : undefined;
      timestamp = typeof visualInput.timestamp === 'number' && Number.isFinite(visualInput.timestamp) ? visualInput.timestamp : undefined;
      const items = Array.isArray(visualInput.observations) ? visualInput.observations : [];
      for (const item of items) {
        if (!isRecord(item) || typeof item.frameId !== 'string' || !item.frameId.trim()) continue;
        const retained = execution.frame(item.frameId.trim());
        if (!retained || !validEnvironmentJpegDataUrl(retained.dataUrl)) continue;
        const detections = showDetections
          ? (() => {
              const explicit = normalizeDetections(item.detections);
              return explicit.length > 0 ? explicit : extractFrameDetections(retained);
            })()
          : [];
        const depth = showDepth ? normalizeDepthOverlay(item.depth) : undefined;
        observations.push({
          executionId: execution.executionId,
          frameId: retained.id,
          timestamp: (typeof item.timestamp === 'string' && item.timestamp) || retained.timestamp || new Date().toISOString(),
          mimeType: retained.mimeType || 'image/jpeg',
          ...(detections.length > 0 ? { detections } : {}),
          ...(depth ? { depth } : {}),
        });
      }
    } else if (Array.isArray(inputs.frames) && inputs.frames.length > 0 && isRecord(inputs.entry)) {
      const entry = inputs.entry as ConversationMessage;
      const entryKey = isRecord(entry.meta) && typeof entry.meta.idempotencyKey === 'string'
        ? entry.meta.idempotencyKey.trim()
        : '';
      if (entry.role === 'assistant' && entry.content?.trim() && entryKey) {
        idempotencyKey = entryKey;
        content = entry.content;
        timestamp = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : undefined;
        const validFrames = (inputs.frames as unknown[])
          .filter((f): f is EnvironmentVisualFrame => Boolean(
            isRecord(f) && typeof f.id === 'string' && f.id.trim() && validEnvironmentJpegDataUrl(f.dataUrl),
          ));
        if (validFrames.length > 0) {
          execution.recordFrames(validFrames);
          for (const frame of validFrames) {
            const detections = showDetections ? extractFrameDetections(frame) : [];
            observations.push({
              executionId: execution.executionId,
              frameId: frame.id,
              timestamp: frame.timestamp || new Date().toISOString(),
              mimeType: frame.mimeType || 'image/jpeg',
              ...(detections.length > 0 ? { detections } : {}),
            });
          }
        }
      }
    }

    if (!idempotencyKey || observations.length === 0) {
      return { published: false, skipped: true, frameIds: [] };
    }

    execution.dispatch({
      kind: 'conversation_image',
      payload: {
        mode: 'conversation',
        idempotencyKey,
        ...(content ? { content } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(typeof context.cognitiveMode === 'string' && context.cognitiveMode ? { cognitiveMode: context.cognitiveMode } : {}),
        cameraObservations: observations,
      },
    });

    return {
      published: true,
      skipped: false,
      frameIds: observations.map(o => o.frameId),
    };
  },
});
