export const TOOL_LOOP_SYSTEM_HEADER = 'Role: embodied_tool_loop_specialist'

export const EMBODIED_TOOL_NAMES = [
  'sense_environment', 'move_body', 'control_posture_or_expression',
  'speak_aloud', 'delegate_operator', 'complete_or_park_objective',
] as const

export type EmbodiedToolName = (typeof EMBODIED_TOOL_NAMES)[number]

export interface OpenAIToolDefinition {
  type: 'function'
  function: {
    name: EmbodiedToolName
    description: string
    parameters: {
      type: 'object'
      additionalProperties: false
      required: string[]
      properties: Record<string, Record<string, unknown>>
    }
  }
}

/** Exact 6 compact native OpenAI tools specified in `05-unified-reasoning-loop-architecture-and-migration-plan.md` §2.2. */
export const EMBODIED_NATIVE_TOOLS: readonly OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'sense_environment',
      description: 'Inspect live camera frame, capture high-res photo, project 2D [x,y] [0..1000] image points to MoGe-2 metric range/bearing, check depth clearance, read 8-sector curiosity, or mark track inspected.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: [],
        properties: {
          inspect_frame: { type: 'boolean' },
          capture_photo: { type: 'boolean' },
          points: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['label', 'point'],
              properties: {
                label: { type: 'string' },
                point: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              },
            },
          },
          depth: { type: 'boolean' },
          curiosity_sectors: { type: 'boolean' },
          mark_inspected_track_id: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_body',
      description: 'Move body via IMU relative_turn (+left/-right deg), metric walk, approach a 2D [x,y] [0..1000] image point or visible track, or stop/release.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['mode'],
        properties: {
          mode: { type: 'string', enum: ['walk', 'relative_turn', 'approach', 'stop'] },
          direction: { type: 'string', enum: ['forward', 'backward', 'left', 'right'], description: "Movement or turn direction: 'forward'/'backward' for walk, or 'left'/'right' for relative_turn ('right' forces clockwise -degrees; 'left' forces counter-clockwise +degrees)." },
          degrees: { type: 'number', description: "Signed yaw angle in degrees for relative_turn: positive (+degrees) turns LEFT (counter-clockwise, increasing IMU yaw_deg); negative (-degrees) turns RIGHT (clockwise, decreasing IMU yaw_deg). If direction ('left' or 'right') is also provided on relative_turn, direction sets the turn sign." },
          meters: { type: 'number' },
          target_point: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
          target_label_or_id: { type: 'string' },
          stop_meters: { type: 'number' },
          speed: { type: 'number', description: 'Speed percentage 10..200 (default 100; fractional multipliers 0.1..2.0 are automatically converted to 10..200%).' },
          release_servos: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_posture_or_expression',
      description: 'Physically enact a quadruped posture, front-paw/body gesture, or LCD face expression instead of writing *stage directions* in text: fast parameterized preset/attitude (preset and/or yaw_deg +left/-right, pitch_deg +up/-down, roll_deg +right/-left, dz_mm), free-form 12-servo choreography (kind="freestyle_gesture" with description), or kind="face_expression".',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['posture', 'freestyle_gesture', 'face_expression', 'head_pan_tilt'] },
          preset: { type: 'string', enum: ['stand', 'sit', 'crouch', 'lay_down', 'rest', 'orient', 'head_tilt', 'nod', 'perk_up', 'wave', 'bow', 'stretch', 'shrug'] },
          description: { type: 'string' },
          dsl: { type: 'string', description: "Optional compact freestyle-dsl-v1 semicolon script (e.g. 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4') for <2ms multi-beat choreography; prefer description when unsure of exact DSL syntax." },
          expression: { type: 'string' },
          yaw_deg: { type: 'number' },
          pitch_deg: { type: 'number' },
          roll_deg: { type: 'number' },
          dz_mm: { type: 'number' },
          side: { type: 'string', enum: ['left', 'right'] },
          cycles: { type: 'integer' },
          pan_deg: { type: 'number' },
          tilt_deg: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'speak_aloud',
      description: 'Emit mid-loop spoken words to TTS (mode="conversation", plain spoken dialogue only without *asterisk* stage directions) or private inner thought (mode="inner") without exiting loop.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string' },
          mode: { type: 'string', enum: ['conversation', 'inner'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delegate_operator',
      description: 'Delegate computer/web task to big_brother_tool, run memory_search, or dispatch background_agent.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'request'],
        properties: {
          target: { type: 'string', enum: ['big_brother_tool', 'memory_search', 'background_agent'] },
          request: { type: 'string' },
          agent_id: { type: 'string' },
          read_only: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'complete_or_park_objective',
      description: 'Terminate loop, commit objective status/evidence, and optionally speak final reply via TTS (speak_final: plain spoken words only, no *stage directions*).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'summary'],
        properties: {
          status: { type: 'string', enum: ['completed', 'parked', 'failed', 'await_user'] },
          summary: { type: 'string' },
          evidence_frame_id: { type: 'string' },
          next_hint: { type: 'string' },
          speak_final: { type: 'string' },
        },
      },
    },
  },
] as const

export const TOOL_SCHEMA_BY_NAME: Record<EmbodiedToolName, OpenAIToolDefinition['function']['parameters']> =
  Object.fromEntries(EMBODIED_NATIVE_TOOLS.map(tool => [tool.function.name, tool.function.parameters])) as Record<
    EmbodiedToolName,
    OpenAIToolDefinition['function']['parameters']
  >

/**
 * Mirrors runtime `buildEmbodiedNativeTools` (`packages/core/src/environment-interface/tool-loop.ts`):
 * returns the exact 6 native tools, omitting `head_pan_tilt` when the body (e.g., V2 12-servo quadruped)
 * does not advertise `look`.
 */
export function buildTrajectoryTools(hasLook = true): OpenAIToolDefinition[] {
  const cloned = structuredClone(EMBODIED_NATIVE_TOOLS) as OpenAIToolDefinition[]
  if (!hasLook) {
    const postureTool = cloned.find(t => t.function.name === 'control_posture_or_expression')
    const kindProp = postureTool?.function.parameters.properties.kind
    if (kindProp && Array.isArray(kindProp.enum)) {
      kindProp.enum = (kindProp.enum as string[]).filter(item => item !== 'head_pan_tilt')
    }
  }
  return cloned
}

export interface ToolLoopCall {
  id: string
  type: 'function'
  function: {
    name: EmbodiedToolName
    arguments: Record<string, unknown>
  }
}

export type ToolLoopMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant'
      content: string
      reasoning_content?: string
      tool_calls?: ToolLoopCall[]
    }
  | {
      role: 'tool'
      tool_call_id: string
      content: string
    }

export type ToolLoopScenarioType =
  | 'visual_search_multi_step'
  | 'visual_search_immediate'
  | 'visual_search_not_found'
  | 'visual_scene_description'
  | 'visual_scene_description_direct'
  | 'obstacle_stall_recovery'
  | 'live_user_steering'
  | 'subconscious_social_steering'
  | 'one_shot_physical'
  | 'embodied_simultaneous_speech_motion'
  | 'embodied_ordered_motion_speech'
  | 'full_auto_exploration'
  | 'full_auto_delegation'
  | 'cue_triggered_desire_pursuit'
  | 'dream_waking_continuity'
  | 'environment_transition_companion_checkin'
  | 'operator_delegation'
  | 'simple_chat_no_tool'

export interface ToolLoopTrajectoryRecord {
  id: string
  split: 'development' | 'evaluation'
  scenarioType: ToolLoopScenarioType
  origin: 'human' | 'body_event' | 'autonomy'
  enableThinking?: boolean
  targetObject?: string
  tools: OpenAIToolDefinition[]
  messages: ToolLoopMessage[]
  metadata: {
    owner: 'environment-action-selector'
    specialist: 'tool-loop'
    systemOwned: true
    fold: number
    stepCount: number
    hasSteering?: boolean
    hasObstacleRecovery?: boolean
  }
}

/**
 * Enforces canonical parameter key ordering required by
 * `vendor/llama.cpp/common/parsers/qwen3-coder.cpp`:
 * required parameters MUST be emitted before optional parameters.
 */
export function orderToolArguments(
  name: EmbodiedToolName,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const schema = TOOL_SCHEMA_BY_NAME[name]
  const ordered: Record<string, unknown> = {}
  const propKeys = Object.keys(schema.properties)
  for (const key of schema.required) {
    if (key in args && args[key] !== undefined) ordered[key] = args[key]
  }
  for (const key of propKeys) {
    if (!(key in ordered) && key in args && args[key] !== undefined) {
      ordered[key] = args[key]
    }
  }
  return ordered
}

export function validateToolCallArguments(
  name: string,
  args: Record<string, unknown>,
  checkOrder = true,
): string[] {
  const errors: string[] = []
  if (!EMBODIED_TOOL_NAMES.includes(name as EmbodiedToolName)) {
    return [`Unknown tool: ${name}`]
  }
  const schema = TOOL_SCHEMA_BY_NAME[name as EmbodiedToolName]
  const keys = Object.keys(args)

  for (const req of schema.required) {
    if (!(req in args) || args[req] === undefined) {
      errors.push(`${name}: missing required parameter "${req}"`)
    }
  }

  if (checkOrder && schema.required.length > 0) {
    const reqSet = new Set(schema.required)
    let seenOptional = false
    for (const key of keys) {
      if (reqSet.has(key)) {
        if (seenOptional) {
          errors.push(`${name}: required parameter "${key}" appears after optional parameter (violates qwen3-coder.cpp grammar)`)
        }
      } else {
        seenOptional = true
      }
    }
  }

  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key]
    if (!prop) {
      errors.push(`${name}: unexpected parameter "${key}"`)
      continue
    }
    const expectedType = prop.type as string
    if (expectedType === 'string') {
      if (typeof value !== 'string') errors.push(`${name}.${key}: expected string`)
      else if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
        errors.push(`${name}.${key}: value "${value}" not in enum ${(prop.enum as string[]).join('|')}`)
      }
    } else if (expectedType === 'boolean') {
      if (typeof value !== 'boolean') errors.push(`${name}.${key}: expected boolean`)
    } else if (expectedType === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${name}.${key}: expected finite number`)
    } else if (expectedType === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`${name}.${key}: expected array`)
      } else if (name === 'sense_environment' && key === 'points') {
        if (value.length === 0 || value.length > 16) {
          errors.push(`${name}.${key}: expected 1..16 point entries`)
        }
        for (const item of value) {
          const rec = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null
          const pt = rec && Array.isArray(rec.point) ? rec.point : null
          const validCoords = Boolean(
            pt
            && pt.length === 2
            && typeof pt[0] === 'number'
            && Number.isFinite(pt[0])
            && pt[0] >= 0
            && pt[0] <= 1000
            && typeof pt[1] === 'number'
            && Number.isFinite(pt[1])
            && pt[1] >= 0
            && pt[1] <= 1000,
          )
          if (!rec || typeof rec.label !== 'string' || !rec.label.trim() || !validCoords) {
            errors.push(`${name}.${key}: expected { label: string, point: [x, y] in [0, 1000] }`)
            break
          }
        }
      } else if (name === 'move_body' && key === 'target_point') {
        const validCoords =
          value.length === 2
          && typeof value[0] === 'number'
          && Number.isFinite(value[0])
          && value[0] >= 0
          && value[0] <= 1000
          && typeof value[1] === 'number'
          && Number.isFinite(value[1])
          && value[1] >= 0
          && value[1] <= 1000
        if (!validCoords) {
          errors.push(`${name}.${key}: expected [x, y] in [0, 1000]`)
        }
      } else if (value.some(item => typeof item !== 'string')) {
        errors.push(`${name}.${key}: expected string[]`)
      }
    }
  }
  return errors
}

export function findActiveToolLoopUserIndex(messages: readonly ToolLoopMessage[]): number {
  for (let idx = messages.length - 1; idx >= 1; idx -= 1) {
    if (messages[idx]?.role === 'user') {
      return idx
    }
  }
  return -1
}

export function validateToolLoopTrajectory(record: ToolLoopTrajectoryRecord): string[] {
  const errors: string[] = []
  if (!Array.isArray(record.messages) || record.messages.length < 3) {
    return [`${record.id}: trajectory requires at least system, user, and assistant messages`]
  }
  const [sys, firstUser] = record.messages
  if (sys?.role !== 'system' || sys.content !== TOOL_LOOP_SYSTEM_HEADER) {
    errors.push(`${record.id}: messages[0] must be immutable TOOL_LOOP_SYSTEM_HEADER`)
  }
  if (firstUser?.role !== 'user' || !firstUser.content.trim()) {
    errors.push(`${record.id}: messages[1] must be non-empty user turn`)
  }
  const activeUserIdx = findActiveToolLoopUserIndex(record.messages)
  if (activeUserIdx < 1 || activeUserIdx >= record.messages.length - 1) {
    errors.push(`${record.id}: missing active user turn followed by assistant turn`)
    return errors
  }
  for (let p = 1; p < activeUserIdx; p += 1) {
    const prefixMsg = record.messages[p]!
    if (prefixMsg.role !== 'user' && prefixMsg.role !== 'assistant') {
      errors.push(`${record.id}: prefix message at index ${p} must be user or assistant, got ${prefixMsg.role}`)
    }
    if (!prefixMsg.content.trim()) {
      errors.push(`${record.id}: prefix message at index ${p} must have non-empty plain-text content`)
    }
    if (prefixMsg.role === 'assistant') {
      if (prefixMsg.tool_calls && prefixMsg.tool_calls.length > 0) {
        errors.push(`${record.id}: prefix message at index ${p} must not contain tool_calls`)
      }
      if (typeof prefixMsg.reasoning_content === 'string' && prefixMsg.reasoning_content.trim().length > 0) {
        errors.push(`${record.id}: prefix message at index ${p} must not contain reasoning_content`)
      }
    }
  }
  const activeUserMsg = record.messages[activeUserIdx]!
  if (!activeUserMsg.content.trim()) {
    errors.push(`${record.id}: active user envelope at index ${activeUserIdx} must be non-empty`)
  } else {
    try {
      const parsedEnvelope = JSON.parse(activeUserMsg.content) as Record<string, unknown>
      if (!parsedEnvelope || typeof parsedEnvelope !== 'object' || Array.isArray(parsedEnvelope)) {
        errors.push(`${record.id}: active user envelope at index ${activeUserIdx} must be a JSON object`)
      } else if ('recent_dialogue' in parsedEnvelope) {
        errors.push(`${record.id}: active user envelope must not embed recent_dialogue (prior dialogue belongs in prefix messages)`)
      }
    } catch {
      errors.push(`${record.id}: active user envelope at index ${activeUserIdx} must be valid JSON`)
    }
  }
  const serializedTools = JSON.stringify(record.tools)
  const fullToolsJson = JSON.stringify(buildTrajectoryTools(true))
  const v2ToolsJson = JSON.stringify(buildTrajectoryTools(false))
  const allowsHeadPanTilt = serializedTools === fullToolsJson
  if (serializedTools !== fullToolsJson && serializedTools !== v2ToolsJson) {
    errors.push(`${record.id}: tools list must match either full EMBODIED_NATIVE_TOOLS or capability-filtered V2 tools (without head_pan_tilt)`)
  }

  let i = activeUserIdx + 1
  let assistantTurns = 0
  let terminated = false
  while (i < record.messages.length) {
    const msg = record.messages[i]!
    if (msg.role === 'system') {
      errors.push(`${record.id}: unexpected mid-conversation system message at index ${i}`)
      i += 1
      continue
    }
    if (msg.role !== 'assistant') {
      errors.push(`${record.id}: expected assistant message at index ${i}, got ${msg.role}`)
      i += 1
      continue
    }
    if (terminated) {
      errors.push(`${record.id}: assistant turn appears after terminal complete_or_park_objective`)
    }
    assistantTurns += 1
    if (record.enableThinking === false) {
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0) {
        errors.push(`${record.id}: assistant turn ${assistantTurns} must not include non-empty reasoning_content when enableThinking is false`)
      }
    } else if (typeof msg.reasoning_content !== 'string' || !msg.reasoning_content.trim()) {
      errors.push(`${record.id}: assistant turn ${assistantTurns} missing reasoning_content`)
    }
    const calls = msg.tool_calls ?? []
    if (calls.length === 0 && !msg.content.trim()) {
      errors.push(`${record.id}: assistant turn ${assistantTurns} has neither content nor tool_calls`)
    }
    for (const call of calls) {
      errors.push(...validateToolCallArguments(call.function.name, call.function.arguments, true).map(e => `${record.id}[turn ${assistantTurns}]: ${e}`))
      if (!allowsHeadPanTilt && call.function.name === 'control_posture_or_expression' && call.function.arguments.kind === 'head_pan_tilt') {
        errors.push(`${record.id}[turn ${assistantTurns}]: head_pan_tilt used when look capability is omitted from tools`)
      }
    }
    const hasTerminalCall = calls.some(c => c.function.name === 'complete_or_park_objective')
    if (hasTerminalCall) {
      terminated = true
      if (calls.length !== 1) {
        errors.push(`${record.id}[turn ${assistantTurns}]: complete_or_park_objective should not be mixed with extra tool calls`)
      }
      if (i !== record.messages.length - 1) {
        errors.push(`${record.id}[turn ${assistantTurns}]: complete_or_park_objective must be the final turn`)
      }
      i += 1
      continue
    }
    if (calls.length > 0) {
      for (const call of calls) {
        i += 1
        const toolMsg = record.messages[i]
        if (!toolMsg || toolMsg.role !== 'tool' || toolMsg.tool_call_id !== call.id) {
          errors.push(`${record.id}[turn ${assistantTurns}]: missing matching tool response for ${call.id}`)
          break
        }
        try {
          const parsed = JSON.parse(toolMsg.content)
          if (!parsed || typeof parsed !== 'object') throw new Error('not object')
        } catch {
          errors.push(`${record.id}[turn ${assistantTurns}]: tool response for ${call.id} must be JSON object`)
        }
      }
      i += 1
    } else {
      i += 1
    }
  }
  if (assistantTurns !== record.metadata.stepCount) {
    errors.push(`${record.id}: metadata.stepCount (${record.metadata.stepCount}) !== actual assistant turns (${assistantTurns})`)
  }
  return errors
}

export interface ParsedQwenOutput {
  thinking: string
  content: string
  toolCalls: Array<{
    name: string
    arguments: Record<string, unknown>
    rawParamOrder: string[]
    errors: string[]
  }>
  formatErrors: string[]
}

/**
 * Mirrors `vendor/llama.cpp/common/parsers/qwen3-coder.cpp` parsing of
 * `<think>...</think>` and `<tool_call><function=NAME><parameter=K>V</parameter></function></tool_call>`.
 */
export function parseQwenToolOutput(raw: string): ParsedQwenOutput {
  const formatErrors: string[] = []
  let rest = raw.trim()
  let thinking = ''

  if (rest.includes('</think>')) {
    const idx = rest.indexOf('</think>')
    thinking = rest.slice(0, idx).replace(/^<think>\s*/, '').trim()
    rest = rest.slice(idx + '</think>'.length).trim()
  }

  const toolCalls: ParsedQwenOutput['toolCalls'] = []
  const callRegex = /<tool_call>\s*<function=([a-zA-Z0-9_]+)>\s*([\s\S]*?)\s*<\/function>\s*<\/tool_call>/g
  let firstCallIdx = -1
  let match: RegExpExecArray | null

  while ((match = callRegex.exec(rest)) !== null) {
    if (firstCallIdx === -1) firstCallIdx = match.index
    const name = match[1]!
    const body = match[2]!
    const schema = TOOL_SCHEMA_BY_NAME[name as EmbodiedToolName]
    const args: Record<string, unknown> = {}
    const rawParamOrder: string[] = []
    const callErrors: string[] = []
    const paramRegex = /<parameter=([a-zA-Z0-9_]+)>\n?([\s\S]*?)\n?<\/parameter>/g
    let pMatch: RegExpExecArray | null
    while ((pMatch = paramRegex.exec(body)) !== null) {
      const pName = pMatch[1]!
      const pRaw = pMatch[2]!.trim()
      rawParamOrder.push(pName)
      const prop = schema?.properties[pName]
      if (!prop) {
        args[pName] = pRaw
        continue
      }
      const pType = prop.type as string
      if (pType === 'string') {
        args[pName] = pRaw
      } else if (pType === 'boolean') {
        if (pRaw === 'true') args[pName] = true
        else if (pRaw === 'false') args[pName] = false
        else {
          callErrors.push(`${name}.${pName}: non-JSON boolean "${pRaw}" (must be lowercase true/false)`)
          args[pName] = pRaw
        }
      } else if (pType === 'number') {
        const num = Number(pRaw)
        if (Number.isFinite(num)) args[pName] = num
        else {
          callErrors.push(`${name}.${pName}: invalid number "${pRaw}"`)
          args[pName] = pRaw
        }
      } else if (pType === 'array') {
        try {
          args[pName] = JSON.parse(pRaw)
        } catch {
          callErrors.push(`${name}.${pName}: invalid JSON array "${pRaw}"`)
          args[pName] = pRaw
        }
      }
    }
    callErrors.push(...validateToolCallArguments(name, args, true))
    toolCalls.push({ name, arguments: args, rawParamOrder, errors: callErrors })
  }

  if (rest.includes('<tool_call>') && toolCalls.length === 0) {
    formatErrors.push('Malformed <tool_call> block failed XML extraction')
  }

  const content = (firstCallIdx >= 0 ? rest.slice(0, firstCallIdx) : rest).trim()
  return { thinking, content, toolCalls, formatErrors }
}
