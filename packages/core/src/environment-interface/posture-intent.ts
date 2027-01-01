export const PARAMETERIZED_MOTION_PRESETS = [
  'stand',
  'sit',
  'crouch',
  'lay_down',
  'rest',
  'orient',
  'head_tilt',
  'nod',
  'perk_up',
  'wave',
  'bow',
  'stretch',
  'shrug',
] as const;

export type ParameterizedMotionPreset = typeof PARAMETERIZED_MOTION_PRESETS[number];

export type RobotPostureStance = 'stand' | 'sit' | 'crouch' | 'prone' | 'released';

export interface EnvironmentMotionIntent {
  preset?: ParameterizedMotionPreset;
  yaw_deg?: number;
  pitch_deg?: number;
  roll_deg?: number;
  dx_mm?: number;
  dy_mm?: number;
  dz_mm?: number;
  stance_width_deg?: number;
  side?: 'left' | 'right';
  cycles?: number;
  hold_s?: number;
  speed_pct?: number;
  face?: string;
}

const PRESET_SET = new Set<string>(PARAMETERIZED_MOTION_PRESETS);
const INTENT_KEYS = new Set([
  'preset',
  'yaw_deg',
  'pitch_deg',
  'roll_deg',
  'dx_mm',
  'dy_mm',
  'dz_mm',
  'stance_width_deg',
  'side',
  'cycles',
  'hold_s',
  'speed_pct',
  'face',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSilentAutonomyText(text: string, origin: 'human' | 'body_event' | 'autonomy'): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return origin === 'autonomy' && /^\[?\s*silent\s*\]?$/i.test(trimmed);
}

export function normalizeMotionIntent(raw: unknown): EnvironmentMotionIntent | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) throw new Error('Motion intent must be an object');
  for (const key of Object.keys(raw)) {
    if (!INTENT_KEYS.has(key)) throw new Error(`Unknown motion intent field: ${key}`);
  }
  const out: EnvironmentMotionIntent = {};
  if (raw.preset !== undefined && raw.preset !== null) {
    if (typeof raw.preset !== 'string') throw new Error('Motion intent preset must be a string');
    const normalizedPreset = raw.preset.trim().toLowerCase().replace(/[-\s]+/g, '_');
    if (normalizedPreset) {
      if (!PRESET_SET.has(normalizedPreset)) {
        throw new Error(`Unsupported motion intent preset: ${normalizedPreset}`);
      }
      out.preset = normalizedPreset as ParameterizedMotionPreset;
    }
  }
  for (const key of ['yaw_deg', 'pitch_deg', 'roll_deg', 'dx_mm', 'dy_mm', 'dz_mm', 'stance_width_deg', 'hold_s', 'speed_pct'] as const) {
    const val = raw[key];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`Motion intent ${key} must be a finite number`);
      }
      if (key === 'hold_s' && (val < 0 || val > 10)) {
        throw new Error('Motion intent hold_s must be between 0 and 10 seconds');
      }
      if (key === 'speed_pct' && (val < 10 || val > 100)) {
        throw new Error('Motion intent speed_pct must be between 10 and 100');
      }
      out[key] = val;
    }
  }
  if (raw.side !== undefined && raw.side !== null) {
    if (typeof raw.side !== 'string') throw new Error('Motion intent side must be left or right');
    const side = raw.side.trim().toLowerCase();
    if (side) {
      if (side !== 'left' && side !== 'right') throw new Error('Motion intent side must be left or right');
      out.side = side;
    }
  }
  if (raw.cycles !== undefined && raw.cycles !== null) {
    if (typeof raw.cycles !== 'number' || !Number.isInteger(raw.cycles) || raw.cycles < 1 || raw.cycles > 6) {
      throw new Error('Motion intent cycles must be an integer between 1 and 6');
    }
    out.cycles = raw.cycles;
  }
  if (raw.face !== undefined && raw.face !== null) {
    if (typeof raw.face !== 'string') throw new Error('Motion intent face must be a string');
    const face = raw.face.trim();
    if (face) out.face = face;
  }
  const hasPrimary = out.preset !== undefined
    || out.yaw_deg !== undefined
    || out.pitch_deg !== undefined
    || out.roll_deg !== undefined
    || out.dx_mm !== undefined
    || out.dy_mm !== undefined
    || out.dz_mm !== undefined
    || out.stance_width_deg !== undefined;
  return hasPrimary ? out : undefined;
}

export function describeMotionIntent(intent: EnvironmentMotionIntent): string {
  const preset = intent.preset ?? 'orient';
  const parts: string[] = [];
  if (intent.yaw_deg !== undefined) parts.push(`yaw=${intent.yaw_deg.toFixed(1)}`);
  if (intent.pitch_deg !== undefined) parts.push(`pitch=${intent.pitch_deg.toFixed(1)}`);
  if (intent.roll_deg !== undefined) parts.push(`roll=${intent.roll_deg.toFixed(1)}`);
  if (intent.dx_mm !== undefined) parts.push(`dx=${intent.dx_mm.toFixed(1)}`);
  if (intent.dy_mm !== undefined) parts.push(`dy=${intent.dy_mm.toFixed(1)}`);
  if (intent.dz_mm !== undefined) parts.push(`dz=${intent.dz_mm.toFixed(1)}`);
  if (intent.stance_width_deg !== undefined) parts.push(`wid=${intent.stance_width_deg.toFixed(1)}`);
  if (intent.side !== undefined) parts.push(`side=${intent.side}`);
  if (intent.cycles !== undefined) parts.push(`cycles=${intent.cycles}`);
  return parts.length > 0 ? `${preset} (${parts.join(', ')})` : preset;
}

export function describeMotionDsl(dsl: string): string {
  const compact = dsl.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join('; ');
  return `dsl: ${compact.slice(0, 120)}`;
}

export function extractToolMotionIntent(
  args: Record<string, unknown>,
  allowedExpressions?: readonly string[],
): { intent?: EnvironmentMotionIntent; freeFormDescription?: string; dsl?: string; error?: string } {
  const rawDescription = typeof args.description === 'string' ? args.description.trim() : '';

  if (args.dsl !== undefined && args.dsl !== null) {
    if (typeof args.dsl !== 'string') {
      return { error: 'Motion dsl must be a string' };
    }
    const trimmedDsl = args.dsl.trim();
    if (trimmedDsl) {
      if (typeof args.expression === 'string' && args.expression.trim()) {
        const expr = args.expression.trim();
        if (allowedExpressions && allowedExpressions.length > 0 && !allowedExpressions.includes(expr)) {
          return { error: `Unsupported face expression: "${expr}"` };
        }
      }
      return {
        dsl: trimmedDsl,
        ...(rawDescription ? { freeFormDescription: rawDescription } : {}),
      };
    }
  }

  const hasPrimaryStructuredTarget = (['preset', 'yaw_deg', 'pitch_deg', 'roll_deg', 'dx_mm', 'dy_mm', 'dz_mm', 'stance_width_deg'] as const)
    .some(key => args[key] !== undefined && args[key] !== null);

  if (!hasPrimaryStructuredTarget && rawDescription) {
    const modifiers: string[] = [];
    if (args.side !== undefined && args.side !== null) {
      if (typeof args.side !== 'string') {
        return { error: 'Motion intent side must be left or right' };
      }
      const side = args.side.trim().toLowerCase();
      if (side) {
        if (side !== 'left' && side !== 'right') {
          return { error: 'Motion intent side must be left or right' };
        }
        if (!new RegExp(`\\b${side}\\b`, 'i').test(rawDescription)) {
          modifiers.push(`${side} side`);
        }
      }
    }
    if (args.cycles !== undefined && args.cycles !== null) {
      if (typeof args.cycles !== 'number' || !Number.isInteger(args.cycles) || args.cycles < 1 || args.cycles > 6) {
        return { error: 'Motion intent cycles must be an integer between 1 and 6' };
      }
      if (args.cycles > 1) {
        modifiers.push(`${args.cycles} cycles`);
      }
    }
    if (typeof args.expression === 'string' && args.expression.trim()) {
      const expr = args.expression.trim();
      if (allowedExpressions && allowedExpressions.length > 0 && !allowedExpressions.includes(expr)) {
        return { error: `Unsupported face expression: "${expr}"` };
      }
      const escapedExpr = expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(`\\b${escapedExpr}\\b`, 'i').test(rawDescription)) {
        modifiers.push(`${expr} expression`);
      }
    }
    const freeFormDescription = modifiers.length > 0
      ? `${rawDescription} (${modifiers.join(', ')})`
      : rawDescription;
    return { freeFormDescription };
  }

  const rawCandidate: Record<string, unknown> = {};
  let sawStructuredField = false;
  for (const key of ['preset', 'yaw_deg', 'pitch_deg', 'roll_deg', 'dx_mm', 'dy_mm', 'dz_mm', 'stance_width_deg', 'side', 'cycles', 'hold_s', 'speed_pct'] as const) {
    if (args[key] !== undefined && args[key] !== null) {
      rawCandidate[key] = args[key];
      sawStructuredField = true;
    }
  }
  if (!sawStructuredField) return {};
  if (typeof args.expression === 'string' && args.expression.trim()) {
    const expr = args.expression.trim();
    if (allowedExpressions && allowedExpressions.length > 0 && !allowedExpressions.includes(expr)) {
      return { error: `Unsupported face expression: "${expr}"` };
    }
    rawCandidate.face = expr;
  }
  try {
    const intent = normalizeMotionIntent(rawCandidate);
    if (!intent) {
      return { error: 'Structured motion parameters require preset or yaw_deg/pitch_deg/roll_deg/dx_mm/dy_mm/dz_mm/stance_width_deg' };
    }
    return { intent };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function deriveRobotPostureStance(
  imuSource: Record<string, unknown> | null,
  outputsReleased: boolean,
): RobotPostureStance | undefined {
  if (outputsReleased) return 'released';
  const jf = isPlainRecord(imuSource?.joint_feedback) ? imuSource!.joint_feedback : null;
  if (!jf || jf.map === 1) return undefined;
  const filtered = Array.isArray(jf.filtered_model_deg) ? jf.filtered_model_deg : null;
  const commanded = Array.isArray(jf.commanded_model_deg) ? jf.commanded_model_deg : null;
  if ((!filtered || filtered.length < 12) && (!commanded || commanded.length < 12)) return undefined;
  const usableMask = typeof jf.usable_mask === 'number' && Number.isInteger(jf.usable_mask)
    ? jf.usable_mask
    : 0xfff;
  const crankAt = (idx: number): number | null => {
    const meas = filtered?.[idx];
    if ((usableMask & (1 << idx)) !== 0 && typeof meas === 'number' && Number.isFinite(meas)) {
      return meas;
    }
    const cmd = commanded?.[idx];
    if (typeof cmd === 'number' && Number.isFinite(cmd)) return cmd;
    return null;
  };
  const rlCr = crankAt(2);
  const rrCr = crankAt(5);
  const flCr = crankAt(8);
  const frCr = crankAt(11);
  if (rlCr === null || rrCr === null || flCr === null || frCr === null) return undefined;
  const rearCr = 0.5 * (rlCr + rrCr);
  const frontCr = 0.5 * (flCr + frCr);
  if (rearCr > -22.0 && frontCr > -22.0) return 'prone';
  if (rearCr > -28.0 && (frontCr <= -35.0 || (frontCr - rearCr) <= -20.0)) return 'sit';
  if (rearCr >= -48.0 && rearCr <= -22.0 && frontCr >= -48.0 && frontCr <= -22.0) return 'crouch';
  return 'stand';
}

export function shouldDispatchConcurrentTerminalEmote(
  toolCalls: readonly { function: { name: string; arguments: string } }[],
  options: {
    isInnerCompose: boolean;
    assistantText: string;
    origin: 'human' | 'body_event' | 'autonomy';
  },
): boolean {
  if (options.isInnerCompose || toolCalls.length < 2) return false;
  let hasTerminal = false;
  let hasEmote = false;
  let hasSpeech = !isSilentAutonomyText(options.assistantText, options.origin);
  for (const tc of toolCalls) {
    const name = tc.function.name;
    if (name === 'move_body' || name === 'sense_environment' || name === 'delegate_operator') {
      return false;
    }
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(tc.function.arguments || '{}');
      if (!isPlainRecord(parsed)) return false;
      args = parsed;
    } catch {
      return false;
    }
    if (name === 'complete_or_park_objective') {
      hasTerminal = true;
      if (typeof args.speak_final === 'string' && !isSilentAutonomyText(args.speak_final, options.origin)) {
        hasSpeech = true;
      }
      continue;
    }
    if (name === 'speak_aloud') {
      if (args.mode !== 'inner' && typeof args.text === 'string' && !isSilentAutonomyText(args.text, options.origin)) {
        hasSpeech = true;
      }
      continue;
    }
    if (name === 'control_posture_or_expression') {
      const kind = typeof args.kind === 'string' ? args.kind : '';
      if (kind === 'face_expression') {
        hasEmote = true;
        continue;
      }
      if (kind === 'posture' || kind === 'freestyle_gesture') {
        const extracted = extractToolMotionIntent(args);
        if (extracted.error || (!extracted.intent && !extracted.dsl)) return false;
        hasEmote = true;
        continue;
      }
      return false;
    }
    return false;
  }
  return hasTerminal && hasEmote && hasSpeech;
}
