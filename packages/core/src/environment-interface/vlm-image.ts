import { createRequire } from 'node:module';
import type { EnvironmentNormalizedBox, EnvironmentObservation } from './types.js';

export const DEFAULT_VLM_MAX_WIDTH = 896;
export const DEFAULT_VLM_MAX_HEIGHT = 672;
export const DEFAULT_VLM_JPEG_QUALITY = 85;

const JPEG_DATA_URL_PREFIX = 'data:image/jpeg;base64,';
const DIFF_WIDTH = 160;
const DIFF_HEIGHT = 120;

const OPTICAL_TO_BODY: ReadonlyArray<ReadonlyArray<number>> = [
  [0, 0, 1, 0],
  [-1, 0, 0, 0],
  [0, -1, 0, 0],
  [0, 0, 0, 1],
];

type SharpPipeline = {
  resize(
    width: number,
    height: number,
    options?: { fit?: 'inside' | 'fill'; withoutEnlargement?: boolean },
  ): SharpPipeline;
  jpeg(options?: { quality?: number }): SharpPipeline;
  greyscale(): SharpPipeline;
  raw(): SharpPipeline;
  toBuffer(): Promise<Buffer>;
};

type SharpFactory = (input: Buffer) => SharpPipeline;

let cachedSharp: SharpFactory | null | undefined;

function getSharp(): SharpFactory | null {
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('sharp');
    const fn = (typeof mod === 'function' ? mod : mod?.default) as SharpFactory | undefined;
    cachedSharp = typeof fn === 'function' ? fn : null;
  } catch {
    cachedSharp = null;
  }
  return cachedSharp;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parses JPEG SOF marker dimensions in pure TypeScript without native decoding.
 * Returns null for tiny synthetic test stubs (`FF D8 FF D9`) or malformed inputs.
 */
export function readJpegDimensions(jpegBytes: Uint8Array): { width: number; height: number } | null {
  if (jpegBytes.length < 11 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 3 < jpegBytes.length) {
    if (jpegBytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < jpegBytes.length && jpegBytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= jpegBytes.length) break;
    const marker = jpegBytes[offset]!;
    offset += 1;
    // Standalone markers without length payload
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      if (marker === 0xd9) break;
      continue;
    }
    if (offset + 1 >= jpegBytes.length) break;
    const segLen = (jpegBytes[offset]! << 8) | jpegBytes[offset + 1]!;
    if (segLen < 2 || offset + segLen > jpegBytes.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof = (
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    );
    if (isSof && segLen >= 7) {
      const height = (jpegBytes[offset + 3]! << 8) | jpegBytes[offset + 4]!;
      const width = (jpegBytes[offset + 5]! << 8) | jpegBytes[offset + 6]!;
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return null;
    }
    offset += segLen;
  }
  return null;
}

/**
 * Downscales large camera JPEGs (e.g., `1280x960` or `1920x1080`) to `<= 896x672`
 * strictly for VLM `image_url` prompts (`~750` image tokens on Qwen4-VL),
 * while leaving `<= 896x672` images (such as `640x480`) and synthetic test stubs untouched.
 */
export async function projectVlmJpegDataUrl(
  dataUrl: string,
  maxWidth = DEFAULT_VLM_MAX_WIDTH,
  maxHeight = DEFAULT_VLM_MAX_HEIGHT,
  quality = DEFAULT_VLM_JPEG_QUALITY,
): Promise<string> {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(JPEG_DATA_URL_PREFIX)) {
    return dataUrl;
  }
  const b64 = dataUrl.slice(JPEG_DATA_URL_PREFIX.length);
  if (!b64) return dataUrl;
  const buf = Buffer.from(b64, 'base64');
  const dims = readJpegDimensions(buf);
  if (!dims || (dims.width <= maxWidth && dims.height <= maxHeight)) {
    return dataUrl;
  }
  const sharp = getSharp();
  if (!sharp) return dataUrl;
  try {
    const resized = await sharp(buf)
      .resize(maxWidth, maxHeight, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
    return `${JPEG_DATA_URL_PREFIX}${resized.toString('base64')}`;
  } catch {
    return dataUrl;
  }
}

export interface VisualFrameChangeMetrics {
  visual_change_mad: number;
  visual_change_ncc: number;
}

/**
 * Computes factual `160x120` grayscale Mean Absolute Difference (`0..255`) and
 * Normalized Cross-Correlation (`-1..1`) between two JPEG data URLs.
 * Returns null for synthetic test stubs or undecodable inputs.
 */
export async function computeVisualFrameChange(
  beforeDataUrl: string | undefined | null,
  afterDataUrl: string | undefined | null,
): Promise<VisualFrameChangeMetrics | null> {
  if (
    typeof beforeDataUrl !== 'string'
    || typeof afterDataUrl !== 'string'
    || !beforeDataUrl.startsWith(JPEG_DATA_URL_PREFIX)
    || !afterDataUrl.startsWith(JPEG_DATA_URL_PREFIX)
  ) {
    return null;
  }
  const bufA = Buffer.from(beforeDataUrl.slice(JPEG_DATA_URL_PREFIX.length), 'base64');
  const bufB = Buffer.from(afterDataUrl.slice(JPEG_DATA_URL_PREFIX.length), 'base64');
  if (!readJpegDimensions(bufA) || !readJpegDimensions(bufB)) {
    return null;
  }
  const sharp = getSharp();
  if (!sharp) return null;
  try {
    const [rawA, rawB] = await Promise.all([
      sharp(bufA).resize(DIFF_WIDTH, DIFF_HEIGHT, { fit: 'fill' }).greyscale().raw().toBuffer(),
      sharp(bufB).resize(DIFF_WIDTH, DIFF_HEIGHT, { fit: 'fill' }).greyscale().raw().toBuffer(),
    ]);
    const n = Math.min(rawA.length, rawB.length, DIFF_WIDTH * DIFF_HEIGHT);
    if (n === 0) return null;
    let absSum = 0;
    let sumA = 0;
    let sumB = 0;
    for (let i = 0; i < n; i += 1) {
      const a = rawA[i]!;
      const b = rawB[i]!;
      absSum += Math.abs(a - b);
      sumA += a;
      sumB += b;
    }
    const meanA = sumA / n;
    let num = 0;
    let varA = 0;
    let varB = 0;
    const meanB = sumB / n;
    for (let i = 0; i < n; i += 1) {
      const da = rawA[i]! - meanA;
      const db = rawB[i]! - meanB;
      num += da * db;
      varA += da * da;
      varB += db * db;
    }
    const denom = Math.sqrt(varA * varB);
    const ncc = denom > 1e-8 ? Math.max(-1, Math.min(1, num / denom)) : (absSum === 0 ? 1 : 0);
    return {
      visual_change_mad: Number((absSum / n).toFixed(2)),
      visual_change_ncc: Number(ncc.toFixed(4)),
    };
  } catch {
    return null;
  }
}

export interface ImagePointQuery {
  label: string;
  point: [number, number];
}

export interface ProjectedImagePointMetric {
  label: string;
  point: [number, number];
  available: boolean;
  frameId?: string;
  range_m?: number;
  bearing_deg?: number;
  reason?: string;
}

export function parseImagePointPair(raw: unknown): [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const x = raw[0];
  const y = raw[1];
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  if (x < 0 || x > 1000 || y < 0 || y > 1000) {
    return null;
  }
  return [Number(x.toFixed(1)), Number(y.toFixed(1))];
}

export function parseImagePointQueries(raw: unknown): ImagePointQuery[] {
  if (!Array.isArray(raw)) return [];
  const out: ImagePointQuery[] = [];
  for (const item of raw.slice(0, 16)) {
    if (!isRecord(item)) continue;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const pt = parseImagePointPair(item.point);
    if (label && pt) {
      out.push({ label, point: pt });
    }
  }
  return out;
}

/**
 * Builds a bounded normalized target box (`[0..1]`) and `groundContact` around a
 * `[x, y]` (`[0..1000]`) 2D image point so `robot-active-task` + `MoGe-2`
 * `groundRange` optical-flow tracking can approach a VLM-selected point directly.
 */
export function buildPointTargetGeometry(point1000: [number, number]): {
  groundContact: { x: number; y: number };
  box: EnvironmentNormalizedBox;
} {
  const nx = Math.min(1, Math.max(0, point1000[0] / 1000));
  const ny = Math.min(1, Math.max(0, point1000[1] / 1000));
  const halfW = 0.06;
  const height = 0.12;
  const x = Math.min(1 - 0.02, Math.max(0, nx - halfW));
  const width = Math.max(0.02, Math.min(1 - x, halfW * 2));
  const y = Math.min(1 - 0.02, Math.max(0, ny - height));
  const boxH = Math.max(0.02, Math.min(1 - y, Math.max(0.04, ny - y)));
  return {
    groundContact: {
      x: Number(nx.toFixed(4)),
      y: Number(ny.toFixed(4)),
    },
    box: {
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: Number(width.toFixed(4)),
      height: Number(boxH.toFixed(4)),
    },
  };
}

/**
 * Projects 2D `[x, y]` (`[0..1000]`) image points onto `ainekio-depth-grid-v1`
 * (`depthSpatial`) + `cameraMatrix` + `cameraToBody` when full-frame gateway
 * `pointRanges` is not returned (e.g. cached snapshot or simulator).
 */
export function projectPointsFromDepthSpatial(
  queries: readonly ImagePointQuery[],
  observation: EnvironmentObservation | null | undefined,
): ProjectedImagePointMetric[] {
  if (queries.length === 0) return [];
  const state = isRecord(observation?.state) ? observation!.state : null;
  const measurement = isRecord(state?.locomotionMeasurement) ? state!.locomotionMeasurement : null;
  const position = isRecord(measurement?.position) ? measurement!.position : null;
  const frameId = typeof position?.frameId === 'string' ? position.frameId : undefined;
  const spatial = isRecord(position?.depthSpatial) ? position!.depthSpatial : null;
  if (
    !spatial
    || spatial.available !== true
    || spatial.schema !== 'ainekio-depth-grid-v1'
    || spatial.rows !== 8
    || spatial.columns !== 8
    || !Array.isArray(spatial.values)
    || !Array.isArray(spatial.valid)
    || spatial.values.length < 64
    || spatial.valid.length < 64
  ) {
    return queries.map(q => ({
      label: q.label,
      point: q.point,
      available: false,
      reason: 'depth_unavailable',
    }));
  }

  const imageSize = Array.isArray(spatial.imageSize) && spatial.imageSize.length === 2
    && typeof spatial.imageSize[0] === 'number' && typeof spatial.imageSize[1] === 'number'
    && spatial.imageSize[0] > 0 && spatial.imageSize[1] > 0
    ? [spatial.imageSize[0], spatial.imageSize[1]] as const
    : [640, 480] as const;

  const kMat = Array.isArray(spatial.cameraMatrix) && spatial.cameraMatrix.length === 3
    ? spatial.cameraMatrix as number[][]
    : null;
  const fx = kMat && typeof kMat[0]?.[0] === 'number' && kMat[0][0] > 0 ? kMat[0][0] : 520;
  const fy = kMat && typeof kMat[1]?.[1] === 'number' && kMat[1][1] > 0 ? kMat[1][1] : 520;
  const cx = kMat && typeof kMat[0]?.[2] === 'number' ? kMat[0][2] : imageSize[0] * 0.5;
  const cy = kMat && typeof kMat[1]?.[2] === 'number' ? kMat[1][2] : imageSize[1] * 0.5;

  const rawT = Array.isArray(spatial.cameraToBody) && spatial.cameraToBody.length === 4
    ? spatial.cameraToBody as number[][]
    : null;
  const tMat = rawT && rawT.every(r => Array.isArray(r) && r.length === 4 && r.every(v => typeof v === 'number' && Number.isFinite(v)))
    ? rawT
    : OPTICAL_TO_BODY;

  const values = spatial.values as unknown[];
  const valid = spatial.valid as unknown[];

  return queries.map(q => {
    const nx = Math.min(1, Math.max(0, q.point[0] / 1000));
    const ny = Math.min(1, Math.max(0, q.point[1] / 1000));
    const col = Math.min(7, Math.max(0, Math.floor(nx * 8)));
    const row = Math.min(7, Math.max(0, Math.floor(ny * 8)));
    const idx = row * 8 + col;
    const zVal = values[idx];
    const ok = valid[idx] === true && typeof zVal === 'number' && Number.isFinite(zVal) && zVal > 0;
    if (!ok) {
      return {
        label: q.label,
        point: q.point,
        available: false,
        ...(frameId ? { frameId } : {}),
        reason: 'invalid_depth_cell',
      };
    }
    const px = nx * imageSize[0];
    const py = ny * imageSize[1];
    const camX = ((px - cx) / fx) * zVal;
    const camY = ((py - cy) / fy) * zVal;
    const camZ = zVal;
    const bodyX = tMat[0]![0]! * camX + tMat[0]![1]! * camY + tMat[0]![2]! * camZ + tMat[0]![3]!;
    const bodyY = tMat[1]![0]! * camX + tMat[1]![1]! * camY + tMat[1]![2]! * camZ + tMat[1]![3]!;
    const rangeM = Math.hypot(bodyX, bodyY);
    const bearingDeg = (Math.atan2(bodyY, bodyX) * 180) / Math.PI;
    return {
      label: q.label,
      point: q.point,
      available: true,
      ...(frameId ? { frameId } : {}),
      range_m: Number(rangeM.toFixed(2)),
      bearing_deg: Number(bearingDeg.toFixed(1)),
    };
  });
}
