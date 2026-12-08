import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ACTION_SELECTOR_DIRECTORY, sha256 } from './corpus.js'
import {
  EMBODIED_NATIVE_TOOLS,
  TOOL_LOOP_SYSTEM_HEADER,
  buildTrajectoryTools,
  orderToolArguments,
  validateToolLoopTrajectory,
  type EmbodiedToolName,
  type ToolLoopCall,
  type ToolLoopMessage,
  type ToolLoopTrajectoryRecord,
} from './tool-loop-contract.js'

export const TOOL_LOOP_DEV_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'tool-loop-development.jsonl')
export const TOOL_LOOP_EVAL_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'tool-loop-evaluation.jsonl')
export const TOOL_LOOP_MANIFEST_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'tool-loop.manifest.json')

const FULL_TOOLS = buildTrajectoryTools(true)
const V2_QUAD_TOOLS = buildTrajectoryTools(false)

class SeededRng {
  private state: number
  constructor(seed: number) {
    this.state = seed >>> 0
  }
  next(): number {
    this.state = (Math.imul(1664525, this.state) + 1013904223) >>> 0
    return this.state / 0x100000000
  }
  int(min: number, maxInclusive: number): number {
    return min + Math.floor(this.next() * (maxInclusive - min + 1))
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!
  }
  chance(probability: number): boolean {
    return this.next() < probability
  }
}

interface SearchObjectSpec {
  name: string
  queries: string[]
  locationHint: string
}

const DEV_SEARCH_OBJECTS: readonly SearchObjectSpec[] = [
  { name: 'wallet', queries: ['wallet', 'leather wallet'], locationHint: 'on the side table' },
  { name: 'red mug', queries: ['red mug', 'mug'], locationHint: 'near the workbench' },
  { name: 'blue backpack', queries: ['blue backpack', 'backpack'], locationHint: 'by the corner chair' },
  { name: 'water bottle', queries: ['water bottle', 'bottle'], locationHint: 'beside the bookshelf' },
  { name: 'yellow notebook', queries: ['yellow notebook', 'notebook'], locationHint: 'on the low shelf' },
  { name: 'headphones', queries: ['headphones', 'headset'], locationHint: 'next to the monitor' },
  { name: 'green umbrella', queries: ['green umbrella', 'umbrella'], locationHint: 'by the front doorway' },
  { name: 'charging cable', queries: ['charging cable', 'usb cable'], locationHint: 'near the power strip' },
  { name: 'coffee thermos', queries: ['coffee thermos', 'thermos'], locationHint: 'on the counter edge' },
  { name: 'canvas tote', queries: ['canvas tote', 'tote bag'], locationHint: 'beside the sofa' },
  { name: 'camera lens cap', queries: ['lens cap', 'camera cap'], locationHint: 'near the tripod leg' },
  { name: 'stapler', queries: ['stapler', 'desk stapler'], locationHint: 'by the paper tray' },
  { name: 'toolbox', queries: ['toolbox', 'tool case'], locationHint: 'under the workbench' },
  { name: 'striped scarf', queries: ['striped scarf', 'scarf'], locationHint: 'draped over the chair' },
  { name: 'measuring tape', queries: ['measuring tape', 'tape measure'], locationHint: 'beside the wooden crate' },
  { name: 'white lunchbox', queries: ['white lunchbox', 'lunchbox'], locationHint: 'on the kitchen bench' },
  { name: 'wristwatch', queries: ['wristwatch', 'watch'], locationHint: 'on the nightstand' },
  { name: 'remote control', queries: ['remote control', 'tv remote'], locationHint: 'near the coffee table' },
  { name: 'sunglasses', queries: ['sunglasses', 'shades'], locationHint: 'by the window ledge' },
  { name: 'sneakers', queries: ['sneakers', 'shoes'], locationHint: 'near the entry mat' },
  { name: 'baseball cap', queries: ['baseball cap', 'cap'], locationHint: 'on the storage bin' },
  { name: 'pencil case', queries: ['pencil case', 'zipper pouch'], locationHint: 'next to the lamp' },
  { name: 'tennis ball', queries: ['tennis ball', 'green ball'], locationHint: 'under the wooden table' },
  { name: 'garden gloves', queries: ['garden gloves', 'gloves'], locationHint: 'by the back door' },
  { name: 'clipboard', queries: ['clipboard', 'wooden clipboard'], locationHint: 'against the cabinet' },
  { name: 'ceramic bowl', queries: ['ceramic bowl', 'bowl'], locationHint: 'on the dining table' },
  { name: 'wooden ruler', queries: ['wooden ruler', 'ruler'], locationHint: 'beside the toolbox' },
  { name: 'car fob', queries: ['car fob', 'key fob'], locationHint: 'on the entry console' },
  { name: 'lanyard', queries: ['lanyard', 'badge lanyard'], locationHint: 'near the coat rack' },
  { name: 'padlock', queries: ['padlock', 'metal lock'], locationHint: 'on the shelf corner' },
  { name: 'flash drive', queries: ['flash drive', 'usb stick'], locationHint: 'beside the keyboard' },
  { name: 'brass bell', queries: ['brass bell', 'small bell'], locationHint: 'on the display stand' },
]

// Strictly held-out targets never present in development trajectories.
const EVAL_SEARCH_OBJECTS: readonly SearchObjectSpec[] = [
  { name: 'keys', queries: ['keys', 'keychain'], locationHint: 'on the right edge of the desk' },
  { name: 'house keys', queries: ['house keys', 'keys', 'keychain'], locationHint: 'beside the hallway tray' },
  { name: 'eyeglasses', queries: ['eyeglasses', 'glasses'], locationHint: 'next to the reading lamp' },
  { name: 'orange ball', queries: ['orange ball', 'ball'], locationHint: 'by the cabinet base' },
  { name: 'green couch', queries: ['green couch', 'couch'], locationHint: 'along the left wall' },
  { name: 'silver thermos', queries: ['silver thermos', 'thermos'], locationHint: 'near the desk corner' },
  { name: 'red pouch', queries: ['red pouch', 'pouch'], locationHint: 'beside the floor mat' },
  { name: 'blue folder', queries: ['blue folder', 'folder'], locationHint: 'on the lower shelf' },
  { name: 'bicycle pump', queries: ['bicycle pump', 'pump'], locationHint: 'against the storage rack' },
  { name: 'white teapot', queries: ['white teapot', 'teapot'], locationHint: 'on the tea tray' },
]

const DEV_SEARCH_TEMPLATES = [
  (obj: string) => `Find my ${obj}.`,
  (obj: string) => `Can you look around the room and find the ${obj}?`,
  (obj: string) => `Search the room for my ${obj} and let me know where it is.`,
  (obj: string) => `Please locate the ${obj} and walk over to check it.`,
  (obj: string) => `Walk around until you spot the ${obj}.`,
  (obj: string) => `I misplaced my ${obj}; can you find it for me?`,
  (obj: string) => `Scan around here and find my ${obj}.`,
]

const EVAL_SEARCH_TEMPLATES = [
  (obj: string) => `Find my ${obj}`,
  (obj: string) => `look around the room and find my ${obj}`,
  (obj: string) => `Could you search the area for the ${obj} and confirm when you see it?`,
  (obj: string) => `Please hunt around for my ${obj} and head over once you spot it.`,
]

const HUMAN_SPEAKERS = ['user', 'Alex', 'Maya'] as const

const DEV_DIALOGUE_SNIPPETS: ReadonlyArray<ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>> = [
  [
    { role: 'user', content: 'Good morning, how are your servos feeling?' },
    { role: 'assistant', content: 'Good morning! Everything is calibrated and standing steady.' },
  ],
  [
    { role: 'user', content: 'Sorry about the bump earlier, we are testing in the workshop.' },
    { role: 'assistant', content: 'No problem at all—my balance recovered right away.' },
    { role: 'user', content: 'Great, let us try another thing.' },
    { role: 'assistant', content: 'Ready whenever you are!' },
  ],
  [
    { role: 'user', content: 'Are you connected to the simulator right now?' },
    { role: 'assistant', content: 'Yes, my link is active and my battery reads healthy.' },
  ],
  [
    { role: 'user', content: 'Thanks for checking the shelf earlier.' },
    { role: 'assistant', content: 'Happy to help! Let me know what you want to do next.' },
  ],
  [
    { role: 'user', content: 'Can you hear me clearly?' },
    { role: 'assistant', content: 'Loud and clear!' },
    { role: 'user', content: 'Awesome, stay tuned for my next instruction.' },
    { role: 'assistant', content: 'All ears.' },
  ],
  [
    { role: 'user', content: 'Nice stretch a moment ago.' },
  ],
]

const EVAL_DIALOGUE_SNIPPETS: ReadonlyArray<ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>> = [
  [
    { role: 'user', content: 'Hello there, ready for a quick check?' },
    { role: 'assistant', content: 'Hi! Ready and standing by.' },
  ],
  [
    { role: 'user', content: 'How is the studio lighting looking?' },
    { role: 'assistant', content: 'Bright and clear from where I am standing.' },
    { role: 'user', content: 'Perfect, one more request.' },
    { role: 'assistant', content: 'Go right ahead!' },
  ],
  [
    { role: 'user', content: 'You are in the virtual test room right now.' },
    { role: 'assistant', content: 'Got it, keeping an eye on the room around me.' },
  ],
  [
    { role: 'user', content: 'Quick check before we continue.' },
  ],
]

const DEV_INNER_THOUGHTS: ReadonlyArray<{ type: string; content: string; source: string }> = [
  { type: 'reasoning', content: 'Checked sector 2 near the workbench; floor ahead is open and clear.', source: 'environment-mode' },
  { type: 'reflection', content: 'Workshop sessions go smoothly when I keep spoken updates concise and natural.', source: 'reflector' },
  { type: 'autonomy-intention', content: 'Room has been calm for a few minutes; staying attentive for the next interaction.', source: 'robot-autonomy-controller' },
  { type: 'reasoning', content: 'Battery voltage is above 7.8V and all twelve joints are tracking cleanly.', source: 'environment-mode' },
]

const EVAL_INNER_THOUGHTS: ReadonlyArray<{ type: string; content: string; source: string }> = [
  { type: 'reasoning', content: 'Observed open floor space near the center mat with steady posture.', source: 'environment-mode' },
  { type: 'reflection', content: 'Clear step-by-step execution keeps movements and spoken replies aligned.', source: 'reflector' },
  { type: 'autonomy-intention', content: 'Listening quietly while remaining ready to assist.', source: 'robot-autonomy-controller' },
]

const AUTONOMY_AGENTS_CATALOG = [
  { id: 'reflector', name: 'Reflector', description: 'Examine recent experiences and summarize takeaways.' },
  { id: 'curiosity', name: 'Unified Curiosity', description: 'Explore sensory or internal questions.' },
  { id: 'dreamer', name: 'Dreamer', description: 'Synthesize imaginative associations from memories.' },
  { id: 'sleep', name: 'Sleep Workflow', description: 'Consolidate memories and run maintenance.' },
] as const

function wrapDeg(deg: number): number {
  let d = deg % 360
  if (d > 180) d -= 360
  if (d <= -180) d += 360
  return d
}

function sectorOf(yawDeg: number): number {
  const norm = ((yawDeg % 360) + 360) % 360
  return Math.floor(((norm + 22.5) % 360) / 45)
}

function shortestTurnDeg(fromSector: number, toSector: number): number {
  let diff = ((toSector - fromSector) % 8 + 8) % 8
  if (diff > 4) diff -= 8
  return diff * 45
}

function buildCompactCuriosity(
  yawDeg: number,
  unvisited: number[],
  blocked: number[],
  includeOpen = false,
  topAffordance?: Record<string, unknown>,
): Record<string, unknown> {
  const wrapped = wrapDeg(yawDeg)
  const currentSector = sectorOf(wrapped)
  const blockedSet = new Set(blocked)
  const unvisitedTurns = unvisited
    .filter(s => !blockedSet.has(s))
    .map(s => ({ sector: s, turn_deg: wrapDeg(s * 45 - wrapped) }))
    .sort((a, b) => Math.abs(a.turn_deg) - Math.abs(b.turn_deg) || a.sector - b.sector)
  const open = includeOpen
    ? [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !blockedSet.has(s))
    : []
  return {
    yaw_deg: wrapped,
    sector: currentSector,
    unvisited,
    ...(unvisitedTurns.length ? { unvisited_turns: unvisitedTurns } : {}),
    blocked,
    ...(open.length ? { open } : {}),
    ...(topAffordance ? { top_affordance: topAffordance } : {}),
  }
}

function makeCall(id: string, name: EmbodiedToolName, args: Record<string, unknown>): ToolLoopCall {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: orderToolArguments(name, args),
    },
  }
}

function pickToolsAndLook(rng: SeededRng): { hasLook: boolean; tools: typeof FULL_TOOLS } {
  const hasLook = rng.chance(0.5)
  return { hasLook, tools: hasLook ? FULL_TOOLS : V2_QUAD_TOOLS }
}

function sampleContextExtras(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  origin: 'human' | 'body_event' | 'autonomy',
  timestamp: string,
): {
  speaker: string
  recentDialogue?: Array<{ role: 'user' | 'assistant'; content: string }>
  recentInnerDialogue?: Array<{ type: string; content: string; source: string; timestamp: string }>
} {
  const speaker = origin === 'human' ? rng.pick(HUMAN_SPEAKERS) : origin
  const dialoguePool = split === 'development' ? DEV_DIALOGUE_SNIPPETS : EVAL_DIALOGUE_SNIPPETS
  const innerPool = split === 'development' ? DEV_INNER_THOUGHTS : EVAL_INNER_THOUGHTS

  const recentDialogue = origin === 'human' && rng.chance(0.35)
    ? [...rng.pick(dialoguePool)]
    : undefined

  let recentInnerDialogue: Array<{ type: string; content: string; source: string; timestamp: string }> | undefined
  if (rng.chance(0.25)) {
    const count = rng.chance(0.5) ? 1 : 2
    const first = rng.pick(innerPool)
    const second = innerPool[(innerPool.indexOf(first) + 1) % innerPool.length]!
    const chosen = count === 1 ? [first] : [first, second]
    recentInnerDialogue = chosen.map(entry => ({
      type: entry.type,
      content: entry.content,
      source: entry.source,
      timestamp,
    }))
  }

  return { speaker, recentDialogue, recentInnerDialogue }
}

/**
 * Matches runtime `buildToolLoopInitialUserMessage` (`packages/core/src/environment-interface/tool-loop.ts:382-413`)
 * top-level keys and nested `robot` / `quiet_hours` / `autonomy` schemas byte-for-byte.
 */
function baselineUserEnvelope(params: {
  origin: 'human' | 'body_event' | 'autonomy'
  speaker: string
  request: string
  hasLook: boolean
  yawDeg: number
  unvisited: number[]
  blocked: number[]
  batteryV: number
  posture?: string
  perception?: Record<string, unknown>
  topAffordance?: Record<string, unknown>
  quietHours?: boolean
  bodyEvent?: Record<string, unknown>
  autonomy?: Record<string, unknown>
  parkedObjective?: { objectiveId: string; objective: string; nextHint?: string; evidenceFrameId?: string }
  recentDialogue?: Array<{ role: 'user' | 'assistant'; content: string }>
  recentInnerDialogue?: Array<{ type?: string; content: string; source?: string; timestamp?: string }>
  recalledMemories?: Array<string | Record<string, unknown>>
  companion?: Record<string, unknown>
  timestamp: string
}): string {
  const wrappedYaw = wrapDeg(params.yawDeg)
  const actions = params.hasLook
    ? ['faceExpression', 'requestMotion', 'look', 'stop', 'move', 'captureImage']
    : ['faceExpression', 'requestMotion', 'stop', 'move', 'captureImage']

  const envelope: Record<string, unknown> = {
    origin: params.origin,
    speaker: params.speaker,
    request: params.request,
    ...(params.bodyEvent ? { body_event: params.bodyEvent } : {}),
    ...(params.autonomy ? { autonomy: params.autonomy } : {}),
    ...(params.parkedObjective ? { parked_objective: params.parkedObjective } : {}),
    robot: {
      session_id: 'env_v2_sim',
      connected: true,
      battery_v: params.batteryV,
      body_state: params.posture ?? 'standing',
      camera_ready: true,
      motion_available: true,
      capabilities: {
        actions,
        locomotion: {
          goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'],
          lateral: true,
        },
        expressions: ['neutral', 'happy', 'curious', 'thinking', 'excited', 'sleep', 'sad'],
        vision_operations: ['search', 'select', 'release'],
      },
      ...(params.perception ? { perception: params.perception } : {}),
      curiosity: buildCompactCuriosity(wrappedYaw, params.unvisited, params.blocked, true, params.topAffordance),
    },
    quiet_hours: {
      enabled: Boolean(params.quietHours),
      active: Boolean(params.quietHours),
    },
    ...(params.recentDialogue?.length ? { recent_dialogue: params.recentDialogue } : {}),
    ...(params.recentInnerDialogue?.length ? { recent_inner_dialogue: params.recentInnerDialogue } : {}),
    ...(params.recalledMemories?.length ? { recalled_memories: params.recalledMemories.slice(0, 3) } : {}),
    ...(params.companion ? { companion: params.companion } : {}),
    timestamp: params.timestamp,
  }
  return JSON.stringify(envelope)
}

function makeCameraFrameId(frameCounter: number): string {
  return `ainekio-camera-gw1-ainekio-1-${frameCounter}`
}

function buildAmbientPerception(index: number, frameCounter: number, timestamp: string): Record<string, unknown> | undefined {
  const mode = index % 5
  if (mode === 0 || mode === 3) return undefined
  if (mode === 1) {
    return {
      frame_id: makeCameraFrameId(frameCounter),
      observed_at: timestamp,
      objects: [],
    }
  }
  if (mode === 2) {
    return {
      frame_id: makeCameraFrameId(frameCounter),
      observed_at: timestamp,
      summary: 'chair (0.88)',
      objects: [
        {
          id: `trk_bg_${frameCounter}`,
          label: 'chair',
          conf: 0.88,
          bearing_deg: -11,
          box: { x: 0.56, y: 0.24, width: 0.24, height: 0.52 },
        },
      ],
    }
  }
  return {
    frame_id: makeCameraFrameId(frameCounter),
    observed_at: timestamp,
    summary: 'dining table (0.84)',
    objects: [
      {
        id: `trk_bg_${frameCounter}`,
        label: 'dining table',
        conf: 0.84,
        bearing_deg: 9,
        box: { x: 0.21, y: 0.38, width: 0.29, height: 0.44 },
      },
    ],
  }
}

function makeTimestamp(split: 'development' | 'evaluation', index: number): string {
  const day = 10 + (index % 18)
  const hour = 8 + (index % 12)
  const min = (index * 7) % 60
  const year = split === 'development' ? 2030 : 2031
  const month = split === 'development' ? '04' : '09'
  return `${year}-${month}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`
}

const SEARCH_ACK_TEMPLATES: ReadonlyArray<(name: string) => string> = [
  name => `On it — scanning around for your ${name} now.`,
  name => `Let me look around here for your ${name}.`,
  name => `Sure, checking the scene for your ${name} right now.`,
  name => `I'll scan around and see if I can spot your ${name}.`,
  name => `Looking around for your ${name} now.`,
  name => `Got it — starting a visual scan for your ${name}.`,
]

const SEARCH_SIGHTING_TEMPLATES: ReadonlyArray<(name: string) => string> = [
  name => `I think I spotted your ${name}, moving closer to check.`,
  name => `I see a candidate for your ${name} ahead — heading over to confirm.`,
  name => `Spotted something that looks like your ${name}, walking closer for a clear look.`,
  name => `Found a match candidate for your ${name} — approaching to verify.`,
]

function pickSearchAckLine(name: string, index: number, split: 'development' | 'evaluation'): string {
  const offset = split === 'development' ? 0 : 3
  return SEARCH_ACK_TEMPLATES[(index + offset) % SEARCH_ACK_TEMPLATES.length]!(name)
}

function pickSearchSightingLine(name: string, index: number, split: 'development' | 'evaluation'): string {
  const offset = split === 'development' ? 0 : 2
  return SEARCH_SIGHTING_TEMPLATES[(index + offset) % SEARCH_SIGHTING_TEMPLATES.length]!(name)
}

function makeConcurrentSpeechReceipt(deliveryId: string, useRobotRoute: boolean): string {
  return JSON.stringify(
    useRobotRoute
      ? { queued: true, route: 'robot', delivery_id: deliveryId, status: 'admitted_to_robot_speaker' }
      : { queued: true, route: 'local', delivery_id: deliveryId, status: 'submitted_to_local_playback' },
  )
}

function buildMultiStepSearchTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
  forcedObj?: SearchObjectSpec,
  forcedRequest?: string,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = forcedObj ?? pool[index % pool.length]!
  const request = forcedRequest ?? (split === 'development' ? rng.pick(DEV_SEARCH_TEMPLATES) : rng.pick(EVAL_SEARCH_TEMPLATES))(obj.name)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const blockedSector = (startSector + rng.pick([3, 5])) % 8
  const openNonStart = [1, 2, 3, 4, 5, 6, 7].map(o => (startSector + o) % 8).filter(s => s !== blockedSector)
  const sweepSteps = rng.chance(0.55) ? 1 : 2
  const candOffset = rng.pick([2, 6])
  const firstTurnSector = (startSector + candOffset) % 8 !== blockedSector
    ? (startSector + candOffset) % 8
    : openNonStart[0]!
  const secondTurnSector = openNonStart.find(s => s !== firstTurnSector) ?? openNonStart[0]!
  const targetSector = sweepSteps === 1 ? firstTurnSector : secondTurnSector
  const batteryV = Number((7.6 + rng.next() * 0.7).toFixed(2))
  const frameBase = 100 + index * 10
  const actBase = 200 + index * 10

  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const quietHours = !forcedRequest && index % 10 === 9
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [...unvisited],
        blocked: [blockedSector],
        batteryV,
        perception: buildAmbientPerception(index, frameBase - 1, timestamp),
        quietHours,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  let curSector = startSector
  let curYaw = startYaw
  const visited = new Set<number>([startSector])

  // Step 1: fast live preview inspection + curiosity scan in current sector (inspect_frame=true -> 448x336 VLM frame, no 960P still switch)
  const step1Calls: ToolLoopCall[] = []
  let c1Ack: string | null = null
  if (!quietHours) {
    c1Ack = nextCallId()
    step1Calls.push(makeCall(c1Ack, 'speak_aloud', {
      text: pickSearchAckLine(obj.name, index, split),
      mode: 'conversation',
    }))
  }
  const c1 = nextCallId()
  step1Calls.push(makeCall(c1, 'sense_environment', {
    inspect_frame: true,
    curiosity_sectors: true,
  }))
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: quietHours
      ? `Quiet hours are active, so skip mid-loop speech and inspect the live camera frame (inspect_frame=true) for ${obj.name} while reading 8-sector SpatialCuriosity.`
      : `Acknowledge ${extras.speaker}'s search request briefly with speak_aloud while inspecting the live camera frame (inspect_frame=true) for ${obj.name} and reading 8-sector SpatialCuriosity.`,
    tool_calls: step1Calls,
  })
  if (c1Ack) {
    messages.push({
      role: 'tool',
      tool_call_id: c1Ack,
      content: makeConcurrentSpeechReceipt(`tts_ack_${actBase}`, index % 2 === 0),
    })
  }
  messages.push({
    role: 'tool',
    tool_call_id: c1,
    content: JSON.stringify({
      status: 'ok',
      frame_id: makeCameraFrameId(frameBase),
      observed_at: timestamp,
      yaw_deg: curYaw,
      sector: curSector,
      detections: [],
      curiosity: buildCompactCuriosity(
        curYaw,
        [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !visited.has(s) && s !== blockedSector),
        [blockedSector],
      ),
    }),
  })

  const sweepPlan = sweepSteps === 1 ? [firstTurnSector] : [firstTurnSector, secondTurnSector]
  const hitRange = Number((0.95 + rng.next() * 0.75).toFixed(2))
  const hitBearing = rng.pick([-14, -8, 6, 11, 16])
  const hitConf = Number((0.36 + rng.next() * 0.28).toFixed(2))
  const trackId = `trk_${(index % 40) + 1}`
  const targetPoint: [number, number] = [
    Math.max(80, Math.min(920, Math.round(500 - (hitBearing / 62.2) * 1000))),
    660 + ((index * 23) % 180),
  ]
  const staleTurnIdx = index % 3 === 0 ? -1 : (index % 2 === 0 ? sweepPlan.length - 1 : 0)

  for (let sIdx = 0; sIdx < sweepPlan.length; sIdx++) {
    const nextSec = sweepPlan[sIdx]!
    const turnDeg = shortestTurnDeg(curSector, nextSec)
    const isHit = nextSec === targetSector
    const isStaleAfterTurn = sIdx === staleTurnIdx
    const cTurn = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `No ${obj.name} visible in sector ${curSector}. Sector ${nextSec} is open and unvisited, so turn ${turnDeg} degrees to inspect it.`,
      tool_calls: [makeCall(cTurn, 'move_body', {
        mode: 'relative_turn',
        degrees: turnDeg,
      })],
    })
    curSector = nextSec
    curYaw = wrapDeg(curSector * 45)
    visited.add(curSector)
    const remUnvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !visited.has(s) && s !== blockedSector)
    messages.push({
      role: 'tool',
      tool_call_id: cTurn,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_${actBase + sIdx}`,
        yaw_delta_deg: turnDeg,
        yaw_deg: curYaw,
        distance_m: 0,
        sector: curSector,
        clearance_m: Number((1.1 + rng.next() * 0.6).toFixed(2)),
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !isStaleAfterTurn,
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
      }),
    })

    const cSense = nextCallId()
    const senseFrameId = makeCameraFrameId(frameBase + 1 + sIdx)
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Turned to sector ${curSector}. Inspect the live camera frame (inspect_frame=true) in this sector for ${obj.name}.`,
      tool_calls: [makeCall(cSense, 'sense_environment', { inspect_frame: true })],
    })
    messages.push({
      role: 'tool',
      tool_call_id: cSense,
      content: JSON.stringify({
        status: 'ok',
        frame_id: senseFrameId,
        observed_at: timestamp,
        yaw_deg: curYaw,
        sector: curSector,
        detections: [],
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
        visual_change_mad: 0.142,
        visual_change_ncc: 0.418,
      }),
    })
    if (isHit && index % 4 === 0) {
      const cProj = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Spotted ${obj.name} at image point [${targetPoint[0]}, ${targetPoint[1]}] in ${senseFrameId}. Project its 2D ground contact through MoGe-2 to measure exact metric range and bearing.`,
          tool_calls: [makeCall(cProj, 'sense_environment', {
            points: [{ label: obj.name, point: targetPoint }],
          })],
        },
        {
          role: 'tool',
          tool_call_id: cProj,
          content: JSON.stringify({
            status: 'ok',
            frame_id: senseFrameId,
            observed_at: timestamp,
            yaw_deg: curYaw,
            sector: curSector,
            detections: [],
            depth_clearance_m: Number((hitRange + 0.15).toFixed(2)),
            projected_points: [{
              label: obj.name,
              point: targetPoint,
              available: true,
              range_m: hitRange,
              bearing_deg: hitBearing,
              frame_id: senseFrameId,
            }],
          }),
        },
      )
    }
  }

  // Mid-loop spoken sighting update + direct point approach (suppressed during quiet_hours.active)
  const drawMid = rng.chance(0.5)
  const speakMid = !quietHours && (drawMid || sweepSteps >= 1)
  const cApproach = nextCallId()
  const approachCalls: ToolLoopCall[] = []
  if (speakMid) {
    const cSpeak = nextCallId()
    const useRobotRoute = rng.chance(0.5)
    approachCalls.push(makeCall(cSpeak, 'speak_aloud', {
      text: pickSearchSightingLine(obj.name, index, split),
      mode: 'conversation',
    }))
    approachCalls.push(makeCall(cApproach, 'move_body', {
      mode: 'approach',
      target_point: targetPoint,
      target_label_or_id: obj.queries[0]!,
      stop_meters: 0.4,
    }))
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Visually spotted ${obj.name} in sector ${curSector} at ground-contact point [${targetPoint[0]}, ${targetPoint[1]}]. Announce progress and approach target_point [${targetPoint[0]}, ${targetPoint[1]}] to 0.4m for close confirmation.`,
      tool_calls: approachCalls,
    })
    messages.push({
      role: 'tool',
      tool_call_id: cSpeak,
      content: JSON.stringify(useRobotRoute
        ? { queued: true, route: 'robot', delivery_id: `tts_${actBase}`, status: 'admitted_to_robot_speaker' }
        : { queued: true, route: 'local', delivery_id: `tts_${actBase}`, status: 'submitted_to_local_playback' }),
    })
  } else {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Visually spotted ${obj.name} in sector ${curSector} at ground-contact point [${targetPoint[0]}, ${targetPoint[1]}]. Approach target_point [${targetPoint[0]}, ${targetPoint[1]}] to 0.4m to confirm visually.`,
      tool_calls: [makeCall(cApproach, 'move_body', {
        mode: 'approach',
        target_point: targetPoint,
        target_label_or_id: obj.queries[0]!,
        stop_meters: 0.4,
      })],
    })
  }
  messages.push({
    role: 'tool',
    tool_call_id: cApproach,
    content: JSON.stringify({
      status: 'completed',
      action_id: `act_${actBase + 5}`,
      yaw_delta_deg: hitBearing,
      distance_m: Number((hitRange - 0.39).toFixed(2)),
      sector: curSector,
      clearance_m: 0.41,
      stall_mask: 0,
      battery_v: batteryV,
      visible_hits: [],
      perception_observed_at: timestamp,
      perception_fresh_after_motion: true,
    }),
  })

  // Close-up full-resolution photo confirmation (single 960P capture_photo=true!)
  const cVerify = nextCallId()
  const verifyFrame = makeCameraFrameId(frameBase + 7)
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Arrived at 0.39m from ${obj.name}. Take a single close-up full-resolution confirmation photo (capture_photo=true).`,
    tool_calls: [makeCall(cVerify, 'sense_environment', {
      capture_photo: true,
    })],
  })
  messages.push({
    role: 'tool',
    tool_call_id: cVerify,
    content: JSON.stringify({
      status: 'ok',
      frame_id: verifyFrame,
      observed_at: timestamp,
      yaw_deg: curYaw,
      sector: curSector,
      detections: [{ id: trackId, label: obj.queries[0]!, conf: 0.84, bearing_deg: 1, range_m: 0.39 }],
      depth_clearance_m: 0.41,
      visual_change_mad: 0.118,
      visual_change_ncc: 0.612,
    }),
  })

  // Terminal completion
  const cDone = nextCallId()
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Close-up frame ${verifyFrame} visually confirms the ${obj.name} at 0.39m. Complete the objective and inform the user.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: 'completed',
      summary: `Located and visually confirmed the ${obj.name} in sector ${curSector} (${obj.locationHint}).`,
      evidence_frame_id: verifyFrame,
      speak_final: `Found your ${obj.name} in sector ${curSector}, right ${obj.locationHint}!`,
    })],
  })

  const stepCount = messages.filter(m => m.role === 'assistant').length
  return {
    id: `tl-${split}-search-multi-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_search_multi_step',
    origin: 'human',
    enableThinking: true,
    targetObject: obj.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount,
    },
  }
}

function buildImmediateSearchTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = pool[index % pool.length]!
  const request = (split === 'development' ? rng.pick(DEV_SEARCH_TEMPLATES) : rng.pick(EVAL_SEARCH_TEMPLATES))(obj.name)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const alreadyClose = rng.chance(0.45)
  const rangeM = alreadyClose ? Number((0.35 + rng.next() * 0.15).toFixed(2)) : Number((0.85 + rng.next() * 0.6).toFixed(2))
  const baseCounter = 5000 + index * 4
  const frameId = makeCameraFrameId(baseCounter + 1)
  const verifyFrame = makeCameraFrameId(baseCounter + 2)
  const trackId = `trk_imm_${index}`
  const batteryV = 8.05
  const quietHours = index % 10 === 9
  const alreadyInBaselinePerception = index % 3 === 0

  if (alreadyInBaselinePerception) {
    const baselineBox = alreadyClose
      ? { x: 0.29, y: 0.34, width: 0.36, height: 0.46 }
      : { x: 0.40, y: 0.50, width: 0.12, height: 0.16 }
    const baselinePerception = {
      frame_id: frameId,
      observed_at: timestamp,
      summary: `${obj.name} (0.85)`,
      objects: [
        {
          id: trackId,
          label: obj.name,
          conf: 0.85,
          bearing_deg: 4,
          box: baselineBox,
        },
      ],
    }
    const messages: ToolLoopMessage[] = [
      { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request,
          hasLook,
          yawDeg: startYaw,
          unvisited: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector),
          blocked: [],
          batteryV,
          perception: baselinePerception,
          quietHours,
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
    ]

    if (alreadyClose) {
      const calls: ToolLoopCall[] = []
      if (!quietHours) {
        calls.push(makeCall('call_ack', 'speak_aloud', {
          text: pickSearchAckLine(obj.name, index + 1, split),
          mode: 'conversation',
        }))
      }
      calls.push(makeCall('call_01', 'sense_environment', { capture_photo: true }))
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Live robot.perception already detects ${obj.name} (${trackId}) close ahead in frame ${frameId}. Capture a confirmation photo directly without running a redundant scan.`,
        tool_calls: calls,
      })
      if (!quietHours) {
        messages.push({
          role: 'tool',
          tool_call_id: 'call_ack',
          content: makeConcurrentSpeechReceipt(`tts_imm_ack_${index}`, index % 2 === 0),
        })
      }
      messages.push(
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({
            status: 'ok',
            frame_id: verifyFrame,
            observed_at: timestamp,
            yaw_deg: startYaw,
            sector: startSector,
            detections: [{ id: trackId, label: obj.name, conf: 0.89, bearing_deg: 2, box: baselineBox }],
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Frame ${verifyFrame} visually confirms the ${obj.name} right ahead. Complete the objective.`,
          tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
            status: 'completed',
            summary: `Visually confirmed ${obj.name} already visible ahead in sector ${startSector}.`,
            evidence_frame_id: verifyFrame,
            speak_final: `Your ${obj.name} is right in front of me!`,
          })],
        },
      )
    } else {
      const calls: ToolLoopCall[] = []
      if (!quietHours) {
        calls.push(makeCall('call_ack', 'speak_aloud', {
          text: pickSearchSightingLine(obj.name, index, split),
          mode: 'conversation',
        }))
      }
      calls.push(makeCall('call_01', 'move_body', {
        mode: 'approach',
        target_label_or_id: obj.name,
        stop_meters: 0.4,
      }))
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Live robot.perception already shows ${obj.name} (${trackId}) ahead at bearing +4 deg in ${frameId}. Approach directly to 0.4m for close visual confirmation.`,
        tool_calls: calls,
      })
      if (!quietHours) {
        messages.push({
          role: 'tool',
          tool_call_id: 'call_ack',
          content: makeConcurrentSpeechReceipt(`tts_imm_ack_${index}`, index % 2 === 0),
        })
      }
      messages.push(
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_imm_${index}`,
            yaw_delta_deg: 4,
            distance_m: Number((rangeM - 0.4).toFixed(2)),
            sector: startSector,
            clearance_m: 0.42,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [{ id: trackId, label: obj.name, conf: 0.88, bearing_deg: 0, range_m: 0.4 }],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Reached 0.4m from ${obj.name}. Capture a close confirmation photo.`,
          tool_calls: [makeCall('call_02', 'sense_environment', { capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_02',
          content: JSON.stringify({
            status: 'ok',
            frame_id: verifyFrame,
            observed_at: timestamp,
            yaw_deg: startYaw,
            sector: startSector,
            detections: [{ id: trackId, label: obj.name, conf: 0.91, bearing_deg: 0, range_m: 0.4 }],
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Confirmed ${obj.name} in ${verifyFrame}. Complete the objective.`,
          tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
            status: 'completed',
            summary: `Approached and visually confirmed ${obj.name} ahead in sector ${startSector}.`,
            evidence_frame_id: verifyFrame,
            speak_final: `Found your ${obj.name} right ahead ${obj.locationHint}!`,
          })],
        },
      )
    }

    return {
      id: `tl-${split}-search-imm-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'visual_search_immediate',
      origin: 'human',
      enableThinking: true,
      targetObject: obj.name,
      tools,
      messages,
      metadata: {
        owner: 'environment-action-selector',
        specialist: 'tool-loop',
        systemOwned: true,
        fold: index % 4,
        stepCount: messages.filter(m => m.role === 'assistant').length,
      },
    }
  }

  const immTargetPoint: [number, number] = [460 + ((index * 17) % 90), 690 + ((index * 19) % 130)]
  const immStep1Calls: ToolLoopCall[] = []
  if (!quietHours) {
    immStep1Calls.push(makeCall('call_ack', 'speak_aloud', {
      text: pickSearchAckLine(obj.name, index + 1, split),
      mode: 'conversation',
    }))
  }
  immStep1Calls.push(makeCall('call_01', 'sense_environment', {
    inspect_frame: true,
    depth: true,
  }))
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector),
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index + 1, baseCounter, timestamp),
        quietHours,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? `Quiet hours are active; inspect the live camera frame (inspect_frame=true) and MoGe-2 depth ahead for ${obj.name} silently.`
        : `Acknowledge the search request briefly while inspecting the live camera frame (inspect_frame=true) and MoGe-2 depth for ${obj.name}.`,
      tool_calls: immStep1Calls,
    },
    ...(!quietHours
      ? [{
          role: 'tool' as const,
          tool_call_id: 'call_ack',
          content: makeConcurrentSpeechReceipt(`tts_imm_ack_${index}`, index % 2 === 0),
        }]
      : []),
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'ok',
        frame_id: frameId,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        depth_clearance_m: Number((rangeM + 0.1).toFixed(2)),
      }),
    },
  ]

  if (alreadyClose) {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Spotted ${obj.name} right ahead at image point [${immTargetPoint[0]}, ${immTargetPoint[1]}] in ${frameId}. Capture a full-resolution confirmation photo and project [${immTargetPoint[0]}, ${immTargetPoint[1]}] via MoGe-2 for exact metric distance.`,
      tool_calls: [makeCall('call_02', 'sense_environment', {
        capture_photo: true,
        points: [{ label: obj.name, point: immTargetPoint }],
      })],
    })
    messages.push({
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'ok',
        frame_id: verifyFrame,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        depth_clearance_m: Number((rangeM + 0.1).toFixed(2)),
        projected_points: [{
          label: obj.name,
          point: immTargetPoint,
          available: true,
          range_m: rangeM,
          bearing_deg: 3,
          frame_id: verifyFrame,
        }],
      }),
    })
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Confirmed ${obj.name} at ${rangeM}m in ${verifyFrame}. Finish and reply.`,
      tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Found and visually confirmed the ${obj.name} immediately ahead at ${rangeM}m.`,
        evidence_frame_id: verifyFrame,
        speak_final: `Your ${obj.name} is right in front of me, about ${rangeM} meters away!`,
      })],
    })
  } else {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Spotted ${obj.name} ahead at ground-contact point [${immTargetPoint[0]}, ${immTargetPoint[1]}] in ${frameId}. Approach target_point [${immTargetPoint[0]}, ${immTargetPoint[1]}] to 0.4m to confirm visually.`,
      tool_calls: [makeCall('call_02', 'move_body', {
        mode: 'approach',
        target_point: immTargetPoint,
        target_label_or_id: obj.queries[0]!,
        stop_meters: 0.4,
      })],
    })
    messages.push({
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_imm_${index}`,
        yaw_delta_deg: 4,
        distance_m: Number((rangeM - 0.4).toFixed(2)),
        sector: startSector,
        clearance_m: 0.42,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
      }),
    })
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Reached ${obj.name} at 0.4m. Take a close full-resolution confirmation photo (capture_photo=true).`,
      tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
    })
    messages.push({
      role: 'tool',
      tool_call_id: 'call_03',
      content: JSON.stringify({
        status: 'ok',
        frame_id: verifyFrame,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        depth_clearance_m: 0.42,
      }),
    })
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Confirmed ${obj.name} in ${verifyFrame}. Complete the objective.`,
      tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Located and approached the ${obj.name} ahead in sector ${startSector}.`,
        evidence_frame_id: verifyFrame,
        speak_final: `Found your ${obj.name} right ahead ${obj.locationHint}!`,
      })],
    })
  }

  return {
    id: `tl-${split}-search-imm-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_search_immediate',
    origin: 'human',
    enableThinking: true,
    targetObject: obj.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
    },
  }
}

function buildNotFoundTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = pool[index % pool.length]!
  const request = (split === 'development' ? rng.pick(DEV_SEARCH_TEMPLATES) : rng.pick(EVAL_SEARCH_TEMPLATES))(obj.name)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 800 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const secA = (startSector + 2) % 8
  const secB = (startSector + 6) % 8
  const yawA = wrapDeg(secA * 45)
  const yawB = wrapDeg(secB * 45)
  const turn1 = shortestTurnDeg(startSector, secA)
  const turn2 = shortestTurnDeg(secA, secB)
  const blocked = [3, 4, 5].map(o => (startSector + o) % 8)
  const remaining = [secA, secB]
  const quietHours = index % 10 === 9
  const staleSecondTurn = index % 2 === 0
  const nfBase = 8000 + index * 4
  const nfStep1Calls: ToolLoopCall[] = []
  if (!quietHours) {
    nfStep1Calls.push(makeCall('call_ack', 'speak_aloud', {
      text: pickSearchAckLine(obj.name, index + 2, split),
      mode: 'conversation',
    }))
  }
  nfStep1Calls.push(makeCall('call_01', 'sense_environment', {
    inspect_frame: true,
    curiosity_sectors: true,
  }))
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited: remaining,
        blocked,
        batteryV: 7.9,
        perception: buildAmbientPerception(index + 2, nfBase, timestamp),
        quietHours,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? `Quiet hours are active; inspect the live camera frame (inspect_frame=true) for ${obj.name} in sector ${startSector} without mid-loop speech.`
        : `Acknowledge the search request with speak_aloud and inspect the live camera frame (inspect_frame=true) for ${obj.name} in sector ${startSector}.`,
      tool_calls: nfStep1Calls,
    },
    ...(!quietHours
      ? [{
          role: 'tool' as const,
          tool_call_id: 'call_ack',
          content: makeConcurrentSpeechReceipt(`tts_nf_ack_${index}`, index % 2 === 1),
        }]
      : []),
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'ok',
        frame_id: makeCameraFrameId(nfBase + 1),
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        curiosity: buildCompactCuriosity(startYaw, remaining, blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Not visible in sector ${startSector}. Turn ${turn1 > 0 ? `+${turn1}` : turn1} degrees to check open unvisited sector ${secA}.`,
      tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: turn1 })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_nf_${index}_1`,
        yaw_delta_deg: turn1,
        yaw_deg: yawA,
        sector: secA,
        clearance_m: 1.2,
        stall_mask: 0,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(yawA, [secB], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Turned to sector ${secA}. Inspect the live camera frame (inspect_frame=true) for ${obj.name}.`,
      tool_calls: [makeCall('call_02b', 'sense_environment', { inspect_frame: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02b',
      content: JSON.stringify({
        status: 'ok',
        frame_id: makeCameraFrameId(nfBase + 2),
        observed_at: timestamp,
        yaw_deg: yawA,
        sector: secA,
        detections: [],
        curiosity: buildCompactCuriosity(yawA, [secB], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Not visible in sector ${secA}. Turn ${turn2} degrees to inspect the last open unvisited sector ${secB}.`,
      tool_calls: [makeCall('call_03', 'move_body', { mode: 'relative_turn', degrees: turn2 })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_03',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_nf_${index}_2`,
        yaw_delta_deg: turn2,
        yaw_deg: yawB,
        sector: secB,
        clearance_m: 1.15,
        stall_mask: 0,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !staleSecondTurn,
        curiosity: buildCompactCuriosity(yawB, [], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Turned to sector ${secB}. Inspect the live camera frame (inspect_frame=true) before concluding.`,
      tool_calls: [makeCall('call_03b', 'sense_environment', { inspect_frame: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_03b',
      content: JSON.stringify({
        status: 'ok',
        frame_id: makeCameraFrameId(nfBase + 3),
        observed_at: timestamp,
        yaw_deg: yawB,
        sector: secB,
        detections: [],
        curiosity: buildCompactCuriosity(yawB, [], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Visually inspected all open sectors (${startSector}, ${secA}, ${secB}) with no sign of ${obj.name}, and unvisited is now empty while sectors ${blocked.join(', ')} are blocked. Never claim found without evidence; park the objective and report honestly.`,
      tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
        status: 'parked',
        summary: `Inspected open sectors ${startSector}, ${secA}, and ${secB} for ${obj.name} without finding it; sectors ${blocked.join(', ')} were blocked.`,
        next_hint: `Check another area or clear path toward sectors ${blocked.join(', ')} for ${obj.name}.`,
        speak_final: `I checked every open direction around me and didn't spot your ${obj.name}. Want me to look in another room?`,
      })],
    },
  ]

  return {
    id: `tl-${split}-search-nf-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_search_not_found',
    origin: 'human',
    enableThinking: true,
    targetObject: obj.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
    },
  }
}

function buildObstacleRecoveryTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const variant = index % 3
  const batteryV = 7.85
  const timestamp = makeTimestamp(split, 1100 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
  ]

  if (variant === 0) {
    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: `Find my ${obj.name} and go check it.`,
          hasLook,
          yawDeg: 0,
          unvisited: [1, 2, 6, 7],
          blocked: [0],
          batteryV,
          perception: buildAmbientPerception(index, 11000 + index * 4, timestamp),
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Acknowledge the search request and inspect the live camera frame + MoGe-2 depth clearance (inspect_frame=true, depth=true) first; sector 0 is flagged blocked.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 4, split),
            mode: 'conversation',
          }),
          makeCall('call_01', 'sense_environment', {
            inspect_frame: true,
            depth: true,
            curiosity_sectors: true,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_ack',
        content: makeConcurrentSpeechReceipt(`tts_obs0_ack_${index}`, index % 2 === 0),
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_obs_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: { unvisited: [1, 2, 6, 7], blocked: [0] },
          depth_clearance_m: 0.28,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Forward clearance is only 0.28m (blocked obstacle). Back up 0.35m first before turning around the obstacle.`,
        tool_calls: [makeCall('call_02', 'move_body', {
          mode: 'walk',
          direction: 'backward',
          meters: 0.35,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_obs_${index}_1`,
          yaw_delta_deg: 0,
          distance_m: 0.35,
          sector: 0,
          clearance_m: 0.68,
          stall_mask: 0,
          battery_v: batteryV,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Clearance improved to 0.68m. Turn +45 degrees toward open sector 1 to clear the obstacle and inspect for ${obj.name}.`,
        tool_calls: [makeCall('call_03', 'move_body', {
          mode: 'relative_turn',
          degrees: 45,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_obs_${index}_2`,
          yaw_delta_deg: 45,
          yaw_deg: 45,
          sector: 1,
          clearance_m: 1.15,
          stall_mask: 0,
          visible_hits: [],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Clear line of sight in open sector 1. Capture a full-resolution confirmation photo to verify ${obj.name}.`,
        tool_calls: [makeCall('call_04', 'sense_environment', { capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_04',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_obs_${index}_2`,
          yaw_deg: 45,
          sector: 1,
          detections: [],
          depth_clearance_m: 0.62,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Recovered around the obstacle and visually confirmed ${obj.name}. Complete the objective.`,
        tool_calls: [makeCall('call_05', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Backed clear of a 0.28m obstacle, turned to open sector 1, and confirmed ${obj.name} at 0.62m.`,
          evidence_frame_id: `f_obs_${index}_2`,
          speak_final: `I backed around an obstacle in front of me and spotted your ${obj.name} right ${obj.locationHint}!`,
        })],
      },
    )
  } else if (variant === 1) {
    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: `Walk forward 2 meters toward the ${obj.name}.`,
          hasLook,
          yawDeg: 0,
          unvisited: [1, 2, 6, 7],
          blocked: [],
          batteryV,
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Command metric walk forward 2 meters as requested.`,
        tool_calls: [makeCall('call_01', 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: 2,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'stalled',
          action_id: `act_stall_${index}`,
          yaw_delta_deg: 0,
          distance_m: 0.22,
          sector: 0,
          clearance_m: 0.21,
          stall_mask: 6,
          battery_v: batteryV,
          error: 'servo_stall_abort',
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Body Control aborted with stall_mask=6 and 0.21m clearance after 0.22m. Do not retry blindly; stop cleanly and report the obstruction.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'stop', release_servos: false })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({ status: 'completed', action_id: `act_stop_${index}`, stall_mask: 0 }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Stopped safely. Report the physical stall and low clearance honestly to the user.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'failed',
          summary: `Forward walk stalled after 0.22m (stall_mask=6, clearance=0.21m); stopped safely instead of retrying.`,
          speak_final: `I hit a stall after about twenty centimeters with an obstacle right ahead, so I stopped safely.`,
        })],
      },
    )
  } else {
    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: `Look around for the ${obj.name}.`,
          hasLook,
          yawDeg: 0,
          unvisited: [2, 4, 6],
          blocked: [],
          batteryV,
          perception: buildAmbientPerception(index + 1, 11500 + index * 4, timestamp),
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Acknowledge the user and inspect the live camera view (inspect_frame=true) for ${obj.name}.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 5, split),
            mode: 'conversation',
          }),
          makeCall('call_01', 'sense_environment', {
            inspect_frame: true,
            curiosity_sectors: true,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_ack',
        content: makeConcurrentSpeechReceipt(`tts_obs2_ack_${index}`, index % 2 === 1),
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_dup_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: { unvisited: [2, 4, 6], blocked: [] },
          duplicate_of_call_id: 'call_00',
          unchanged_since_frame_id: `f_dup_${index}_0`,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Sensor state is unchanged in sector 0. Pivot immediately by turning -90 degrees to open unvisited sector 6 instead of re-sensing here.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: -90 })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_dup_${index}_1`,
          yaw_delta_deg: -90,
          yaw_deg: -90,
          sector: 6,
          clearance_m: 1.3,
          stall_mask: 0,
          visible_hits: [],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Pivoted to sector 6. Capture a confirmation photo in the new direction to verify ${obj.name}.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_dup_${index}_2`,
          yaw_deg: -90,
          sector: 6,
          detections: [],
          depth_clearance_m: 0.52,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${obj.name} in ${`f_dup_${index}_2`}. Finish cleanly.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Pivoted from unchanged sector 0 to sector 6 and confirmed ${obj.name} at 0.52m.`,
          evidence_frame_id: `f_dup_${index}_2`,
          speak_final: `Found your ${obj.name} to my right, ${obj.locationHint}!`,
        })],
      },
    )
  }

  return {
    id: `tl-${split}-obs-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'obstacle_stall_recovery',
    origin: 'human',
    enableThinking: true,
    targetObject: obj.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
      hasObstacleRecovery: true,
    },
  }
}

function buildLiveSteeringTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const objA = pool[index % pool.length]!
  const objB = pool[(index + 3) % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const mode = index % 3
  const batteryV = 8.0
  const timestamp = makeTimestamp(split, 1500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: `Find my ${objA.name}.`,
        hasLook,
        yawDeg: 0,
        unvisited: [1, 2, 3, 4, 5, 6, 7],
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index + 3, 15000 + index * 4, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Acknowledge the search request and inspect the live camera frame (inspect_frame=true) for ${objA.name} with SpatialCuriosity.`,
      tool_calls: [
        makeCall('call_ack', 'speak_aloud', {
          text: pickSearchAckLine(objA.name, index + 3, split),
          mode: 'conversation',
        }),
        makeCall('call_01', 'sense_environment', {
          inspect_frame: true,
          curiosity_sectors: true,
        }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_ack',
      content: makeConcurrentSpeechReceipt(`tts_st_ack_${index}`, index % 2 === 0),
    },
  ]

  if (mode === 0) {
    messages.push(
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: { unvisited: [1, 2, 3, 4, 5, 6, 7], blocked: [] },
          live_user_steering: [{ speaker: extras.speaker, text: 'Never mind, I found it myself. Stop searching.' }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `User steered to stop searching immediately. Park cleanly without turning.`,
        tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
          status: 'parked',
          summary: `Cancelled ${objA.name} search immediately per live user steering.`,
          speak_final: `Got it, glad you found it! Stopping the search now.`,
        })],
      },
    )
  } else if (mode === 1) {
    const dirLeft = rng.chance(0.5)
    const turnDeg = dirLeft ? 90 : -90
    const targetSector = dirLeft ? 2 : 6
    messages.push(
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: { unvisited: [1, 2, 3, 4, 5, 6, 7], blocked: [] },
          live_user_steering: [{ speaker: extras.speaker, text: dirLeft ? 'Check to your left instead.' : 'Look to your right instead.' }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Live user steering directed me to look ${dirLeft ? 'left' : 'right'}. Turn ${turnDeg} degrees immediately.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_st_${index}_1`,
          yaw_delta_deg: turnDeg,
          yaw_deg: turnDeg,
          sector: targetSector,
          clearance_m: 1.25,
          stall_mask: 0,
          visible_hits: [],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Turned to the steered direction. Capture a full-resolution photo to verify ${objA.name}.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_2`,
          yaw_deg: turnDeg,
          sector: targetSector,
          detections: [],
          depth_clearance_m: 0.48,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${objA.name} in ${`f_st_${index}_2`}. Finish cleanly.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Followed live user steering ${dirLeft ? 'left' : 'right'} and confirmed ${objA.name} at 0.48m.`,
          evidence_frame_id: `f_st_${index}_2`,
          speak_final: `Good call—found your ${objA.name} right ${objA.locationHint}!`,
        })],
      },
    )
  } else {
    const steerPoint: [number, number] = [520, 705]
    messages.push(
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: { unvisited: [1, 2, 3, 4, 5, 6, 7], blocked: [] },
          live_user_steering: [{ speaker: extras.speaker, text: `Actually look for my ${objB.name} instead.` }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `User retargeted search via live_user_steering to ${objB.name}, which is visible in the current view at [${steerPoint[0]}, ${steerPoint[1]}]. Capture a confirmation photo and project [${steerPoint[0]}, ${steerPoint[1]}] via MoGe-2.`,
        tool_calls: [makeCall('call_02', 'sense_environment', {
          capture_photo: true,
          points: [{ label: objB.name, point: steerPoint }],
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_3`,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          projected_points: [{
            label: objB.name,
            point: steerPoint,
            available: true,
            range_m: 0.55,
            bearing_deg: -1.2,
            frame_id: `f_st_${index}_3`,
          }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${objB.name} at 0.55m in f_st_${index}_3; inform user.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Switched search to ${objB.name} per live steering and confirmed it at 0.55m.`,
          evidence_frame_id: `f_st_${index}_3`,
          speak_final: `Switched over and spotted your ${objB.name} right ahead ${objB.locationHint}!`,
        })],
      },
    )
  }

  return {
    id: `tl-${split}-steer-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'live_user_steering',
    origin: 'human',
    enableThinking: true,
    targetObject: objA.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
      hasSteering: true,
    },
  }
}

interface OneShotSpec {
  request: string
  tool: EmbodiedToolName
  args: Record<string, unknown>
  toolResult: Record<string, unknown>
  summary: string
  speakFinal: string
}

const DEV_ONE_SHOT_SPECS: readonly OneShotSpec[] = [
  {
    request: 'Please wave hello.',
    tool: 'control_posture_or_expression',
    args: { kind: 'freestyle_gesture', description: 'Wave hello with front right paw.' },
    toolResult: { status: 'completed', action_id: 'act_os_1', applied: true, worst_joint_err_deg: 1.9, stall_mask: 0 },
    summary: 'Performed a waving hello gesture.',
    speakFinal: 'Hello there!',
  },
  {
    request: 'Sit down please.',
    tool: 'control_posture_or_expression',
    args: { kind: 'posture', description: 'sit' },
    toolResult: { status: 'completed', action_id: 'act_os_2', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
    summary: 'Moved into seated posture.',
    speakFinal: 'Sitting down now.',
  },
  {
    request: 'Give me a happy face.',
    tool: 'control_posture_or_expression',
    args: { kind: 'face_expression', expression: 'happy' },
    toolResult: { status: 'completed', action_id: 'act_os_3', applied: true },
    summary: 'Applied the happy face expression.',
    speakFinal: 'Smiling for you!',
  },
  {
    request: 'Turn left 90 degrees.',
    tool: 'move_body',
    args: { mode: 'relative_turn', degrees: 90 },
    toolResult: { status: 'completed', action_id: 'act_os_4', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
    summary: 'Turned left 90 degrees.',
    speakFinal: 'Turned left ninety degrees.',
  },
  {
    request: 'Walk forward 1.5 meters.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'forward', meters: 1.5 },
    toolResult: { status: 'completed', action_id: 'act_os_5', distance_m: 1.49, clearance_m: 1.2, stall_mask: 0 },
    summary: 'Walked forward 1.5 meters.',
    speakFinal: 'Moved forward one and a half meters.',
  },
  {
    request: 'Stop and relax your motors.',
    tool: 'move_body',
    args: { mode: 'stop', release_servos: true },
    toolResult: { status: 'completed', action_id: 'act_os_6', applied: true, stall_mask: 0 },
    summary: 'Stopped and released servos.',
    speakFinal: 'Stopped and relaxed my servos.',
  },
  {
    request: 'What do you see right now?',
    tool: 'sense_environment',
    args: { capture_photo: true },
    toolResult: { status: 'ok', frame_id: 'ainekio-camera-gw1-ainekio-1-2001', yaw_deg: 0, sector: 0, detections: [{ id: 'trk_1', label: 'chair', conf: 0.91, bearing_deg: -4 }] },
    summary: 'Captured a camera photo and described the visible scene in frame ainekio-camera-gw1-ainekio-1-2001.',
    speakFinal: 'I see a wooden chair slightly to my right in front of an open floor.',
  },
  {
    request: 'Take a look ahead and describe the scene in front of you.',
    tool: 'sense_environment',
    args: { capture_photo: true },
    toolResult: { status: 'ok', frame_id: 'ainekio-camera-gw1-ainekio-1-2002', yaw_deg: 0, sector: 0, detections: [{ id: 'trk_2', label: 'dining table', conf: 0.87, bearing_deg: 5 }] },
    summary: 'Captured a fresh photo and described the scene ahead in frame ainekio-camera-gw1-ainekio-1-2002.',
    speakFinal: 'Ahead of me is a well-lit room with a dining table slightly to my left.',
  },
  {
    request: 'Do a quick celebratory wiggle.',
    tool: 'control_posture_or_expression',
    args: { kind: 'freestyle_gesture', description: 'Do a quick celebratory wiggle.' },
    toolResult: { status: 'completed', action_id: 'act_os_8', applied: true, worst_joint_err_deg: 2.1, stall_mask: 0 },
    summary: 'Performed celebratory wiggle.',
    speakFinal: 'Woohoo!',
  },
]

const EVAL_ONE_SHOT_SPECS: readonly OneShotSpec[] = [
  {
    request: 'wave hello',
    tool: 'control_posture_or_expression',
    args: { kind: 'freestyle_gesture', description: 'Wave hello.' },
    toolResult: { status: 'completed', action_id: 'act_ev_1', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
    summary: 'Waved hello.',
    speakFinal: 'Hey there!',
  },
  {
    request: 'Rotate right 45 degrees.',
    tool: 'move_body',
    args: { mode: 'relative_turn', degrees: -45 },
    toolResult: { status: 'completed', action_id: 'act_ev_2', yaw_delta_deg: -45, sector: 7, stall_mask: 0 },
    summary: 'Rotated right 45 degrees.',
    speakFinal: 'Turned forty-five degrees right.',
  },
  {
    request: 'Show a curious face.',
    tool: 'control_posture_or_expression',
    args: { kind: 'face_expression', expression: 'curious' },
    toolResult: { status: 'completed', action_id: 'act_ev_3', applied: true },
    summary: 'Displayed curious face.',
    speakFinal: 'Curious mode on!',
  },
  {
    request: 'Stand up straight.',
    tool: 'control_posture_or_expression',
    args: { kind: 'posture', description: 'stand' },
    toolResult: { status: 'completed', action_id: 'act_ev_4', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
    summary: 'Stood upright.',
    speakFinal: 'Standing upright now.',
  },
  {
    request: 'Look ahead and describe what is in front of you.',
    tool: 'sense_environment',
    args: { capture_photo: true },
    toolResult: { status: 'ok', frame_id: 'ainekio-camera-gw1-ainekio-1-2099', yaw_deg: 0, sector: 0, detections: [{ id: 'trk_ev_1', label: 'chair', conf: 0.89, bearing_deg: 3 }] },
    summary: 'Captured a fresh photo and described the view ahead in frame ainekio-camera-gw1-ainekio-1-2099.',
    speakFinal: 'Right ahead of me I see an open floor with a chair just to my left.',
  },
]

function buildOneShotTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_ONE_SHOT_SPECS : EVAL_ONE_SHOT_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 2000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const frameEvidence = typeof spec.toolResult.frame_id === 'string' ? spec.toolResult.frame_id : undefined
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: 0,
        unvisited: [1, 2, 3, 4, 5, 6, 7],
        blocked: [],
        batteryV: 8.1,
        perception: buildAmbientPerception(index, 20000 + index * 2, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [makeCall('call_01', spec.tool, spec.args)],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify(spec.toolResult),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
        status: 'completed',
        summary: spec.summary,
        ...(frameEvidence ? { evidence_frame_id: frameEvidence } : {}),
        speak_final: spec.speakFinal,
      })],
    },
  ]

  return {
    id: `tl-${split}-oneshot-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'one_shot_physical',
    origin: 'human',
    enableThinking: false,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

interface SimultaneousSpeechMotionSpec {
  request: string
  physicalTool: 'control_posture_or_expression' | 'move_body'
  physicalArgs: Record<string, unknown>
  physicalResult: Record<string, unknown>
  spokenLine: string
  summary: string
  recalledMemories?: Array<Record<string, unknown>>
}

// Strictly disjoint from V2 live prompts ("Execute this motion now: lift your front-right paw off the floor. As you do it, say aloud, 'Here comes my right paw.'" and "Lift your front-left paw, recite the first five digits of pi, and dance.").
const DEV_SIMULTANEOUS_SPECS: readonly SimultaneousSpeechMotionSpec[] = [
  {
    request: "Perform this motion now: lift your front-left paw off the ground. As you do it, say aloud, 'Left paw coming up.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Lift front-left paw off the ground.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_01', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
    spokenLine: 'Left paw coming up.',
    summary: 'Lifted front-left paw off the ground while speaking aloud.',
  },
  {
    request: "Carry out this posture change: settle into a seated stance. While sitting down, say aloud, 'Taking a seat.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'sit' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_02', applied: true, worst_joint_err_deg: 1.3, stall_mask: 0 },
    spokenLine: 'Taking a seat.',
    summary: 'Moved into seated posture while announcing it aloud.',
  },
  {
    request: "Run this movement immediately: walk forward 1 meter. As you step off, announce aloud, 'Moving forward one meter.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'walk', direction: 'forward', meters: 1 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_03', distance_m: 1.0, clearance_m: 1.35, stall_mask: 0 },
    spokenLine: 'Moving forward one meter.',
    summary: 'Walked forward 1 meter while announcing movement aloud.',
  },
  {
    request: "Try this gesture right now: dip into a polite bow. As you bow, speak aloud, 'At your service.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Dip into a polite bow.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_04', applied: true, worst_joint_err_deg: 1.8, stall_mask: 0 },
    spokenLine: 'At your service.',
    summary: 'Performed a polite bow while speaking aloud.',
  },
  {
    request: "Do this movement now: raise your back-left foot slightly off the mat. While lifting it, say aloud, 'Back left foot up.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Raise back-left foot slightly off the mat.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_05', applied: true, worst_joint_err_deg: 2.0, stall_mask: 0 },
    spokenLine: 'Back left foot up.',
    summary: 'Raised back-left foot slightly while speaking aloud.',
  },
  {
    request: "Start this turn right away: rotate left 90 degrees. As you turn, say aloud, 'Turning ninety degrees left.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: 90 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_06', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
    spokenLine: 'Turning ninety degrees left.',
    summary: 'Rotated left 90 degrees while speaking aloud.',
  },
  {
    request: "Perform this stretch now: stretch your front legs forward. While stretching, say aloud, 'Big morning stretch.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Stretch front legs forward.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_07', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
    spokenLine: 'Big morning stretch.',
    summary: 'Stretched front legs forward while speaking aloud.',
  },
  {
    request: "Make this expression change now: put on a happy smile. As your face changes, say aloud, 'Happy to see you.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'face_expression', expression: 'happy' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_08', applied: true },
    spokenLine: 'Happy to see you.',
    summary: 'Displayed happy expression while speaking aloud.',
  },
  {
    request: "Execute this step now: walk backward 0.5 meters. While backing up, say aloud, 'Stepping back half a meter.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'walk', direction: 'backward', meters: 0.5 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_09', distance_m: 0.5, clearance_m: 1.4, stall_mask: 0 },
    spokenLine: 'Stepping back half a meter.',
    summary: 'Walked backward 0.5 meters while speaking aloud.',
  },
  {
    request: "Carry out this salute now: give a crisp paw salute. As you salute, say aloud, 'Reporting in.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Give a crisp paw salute.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_10', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
    spokenLine: 'Reporting in.',
    summary: 'Performed a paw salute while speaking aloud.',
  },
  {
    request: "Perform this turn immediately: pivot right 45 degrees. While pivoting, say aloud, 'Angling to the right.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: -45 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_11', yaw_delta_deg: -45, sector: 7, stall_mask: 0 },
    spokenLine: 'Angling to the right.',
    summary: 'Pivoted right 45 degrees while speaking aloud.',
  },
  {
    request: "Do this posture transition now: rise into a tall standing pose. As you stand tall, say aloud, 'Up on all fours.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'stand' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_12', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
    spokenLine: 'Up on all fours.',
    summary: 'Stood tall while speaking aloud.',
  },
  {
    request: "Try this playful emote right now: do a cheerful body wiggle. While wiggling, say aloud, 'Wiggle time!'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Do a cheerful body wiggle.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_13', applied: true, worst_joint_err_deg: 2.0, stall_mask: 0 },
    spokenLine: 'Wiggle time!',
    summary: 'Performed cheerful wiggle while speaking aloud.',
  },
  {
    request: "Run this gesture now: nod your body twice. As you nod, say aloud, 'Understood loud and clear.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Nod body twice.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_14', applied: true, worst_joint_err_deg: 1.4, stall_mask: 0 },
    spokenLine: 'Understood loud and clear.',
    summary: 'Nodded twice while speaking aloud.',
  },
  {
    request: 'Wave and greet me warmly.',
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Friendly wave hello.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_15', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
    spokenLine: 'Hello! So glad to see you today!',
    summary: 'Waved hello and greeted warmly.',
  },
  {
    request: 'Give a cheerful wiggle while cheering aloud.',
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Cheerful celebratory wiggle.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_16', applied: true, worst_joint_err_deg: 1.9, stall_mask: 0 },
    spokenLine: 'Woohoo, way to go!',
    summary: 'Performed a cheerful wiggle while cheering aloud.',
  },
  {
    request: 'Turn left 90 degrees and announce that you are turning left.',
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: 90 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_17', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
    spokenLine: 'Turning left ninety degrees now.',
    summary: 'Turned left 90 degrees while announcing the turn.',
  },
  {
    request: "Show an excited face and say 'Let's go!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'face_expression', expression: 'excited' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_18', applied: true },
    spokenLine: "Let's go!",
    summary: 'Set excited face expression while saying Let us go.',
  },
  {
    request: 'Sit down and tell me what our saved notes say about the orchard.',
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'sit' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_19', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
    spokenLine: 'Our saved notes say the north row apple trees were pruned on Tuesday.',
    summary: 'Sat down while sharing the recalled orchard note.',
    recalledMemories: [
      { id: 'mem_orchard_1', content: 'Orchard note: north row apple trees were pruned on Tuesday.', speaker: 'user' },
    ],
  },
  {
    request: "Bow politely while saying 'Welcome back!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Polite welcome bow.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_20', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
    spokenLine: 'Welcome back!',
    summary: 'Bowed politely while welcoming the user back.',
  },
  {
    request: "Walk forward 1.2 meters and say 'Coming closer' as you walk.",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'walk', direction: 'forward', meters: 1.2 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_21', distance_m: 1.2, clearance_m: 1.1, stall_mask: 0 },
    spokenLine: 'Coming closer.',
    summary: 'Walked forward 1.2 meters while speaking aloud.',
  },
  {
    request: "Put on a curious face while asking 'What are we building today?'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'face_expression', expression: 'curious' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_22', applied: true },
    spokenLine: 'What are we building today?',
    summary: 'Displayed curious expression while asking about today’s build.',
  },
  {
    request: "Stand up straight and announce 'Ready when you are!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'stand' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_23', applied: true, worst_joint_err_deg: 1.0, stall_mask: 0 },
    spokenLine: 'Ready when you are!',
    summary: 'Stood upright while announcing readiness.',
  },
  {
    request: "Turn right 90 degrees while saying 'Checking to my right.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: -90 },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_24', yaw_delta_deg: -90, sector: 6, stall_mask: 0 },
    spokenLine: 'Checking to my right.',
    summary: 'Turned right 90 degrees while announcing it.',
  },
  {
    request: "Do a playful bounce and shout 'Hooray!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Playful celebratory bounce.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_25', applied: true, worst_joint_err_deg: 2.1, stall_mask: 0 },
    spokenLine: 'Hooray!',
    summary: 'Did a playful bounce while shouting Hooray.',
  },
  {
    request: 'Settle into a crouch and tell me what our saved note says about the soldering iron.',
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'crouch' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_26', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
    spokenLine: 'Our saved note says the soldering iron is stored in the top-left bench drawer.',
    summary: 'Settled into a crouch while reporting the soldering iron note.',
    recalledMemories: [
      { id: 'mem_bench_2', content: 'Workshop note: soldering iron is stored in the top-left bench drawer.', speaker: 'user' },
    ],
  },
  {
    request: "Tilt into a play-bow and say 'Want to play?'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Playful play-bow lowering front chest.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_27', applied: true, worst_joint_err_deg: 1.8, stall_mask: 0 },
    spokenLine: 'Want to play?',
    summary: 'Performed a play-bow while inviting play.',
  },
  {
    request: "Raise your front-left paw for a high-five and say 'Up top!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Raise front-left paw for a high-five.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_dev_28', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
    spokenLine: 'Up top!',
    summary: 'Raised front-left paw for a high-five while saying Up top.',
  },
]

const EVAL_SIMULTANEOUS_SPECS: readonly SimultaneousSpeechMotionSpec[] = [
  {
    request: "Execute this gesture now: raise your back-right paw slightly off the floor. As you do it, say aloud, 'Back right paw lifting.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Raise back-right paw slightly off the floor.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_01', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
    spokenLine: 'Back right paw lifting.',
    summary: 'Raised back-right paw while speaking aloud.',
  },
  {
    request: "Perform this posture change immediately: lie down flat. While lying down, say aloud, 'Resting on the mat.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'lie down' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_02', applied: true, worst_joint_err_deg: 1.4, stall_mask: 0 },
    spokenLine: 'Resting on the mat.',
    summary: 'Lay down while speaking aloud.',
  },
  {
    request: "Run this movement right now: walk forward 0.8 meters. As you walk, say aloud, 'Advancing point eight meters.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'walk', direction: 'forward', meters: 0.8 },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_03', distance_m: 0.8, clearance_m: 1.3, stall_mask: 0 },
    spokenLine: 'Advancing point eight meters.',
    summary: 'Walked forward 0.8 meters while speaking aloud.',
  },
  {
    request: "Carry out this turn now: rotate right 90 degrees. While turning, announce aloud, 'Rotating right ninety degrees.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: -90 },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_04', yaw_delta_deg: -90, sector: 6, stall_mask: 0 },
    spokenLine: 'Rotating right ninety degrees.',
    summary: 'Rotated right 90 degrees while announcing it.',
  },
  {
    request: "Give a polite bow and say 'Good evening!' at the same time.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Polite bow.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_05', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
    spokenLine: 'Good evening!',
    summary: 'Bowed politely while greeting good evening.',
  },
  {
    request: "Show a thinking face while saying 'Let me ponder that.'",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'face_expression', expression: 'thinking' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_06', applied: true },
    spokenLine: 'Let me ponder that.',
    summary: 'Displayed thinking face while speaking aloud.',
  },
  {
    request: "Turn left 45 degrees and say 'Checking forty-five left.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'relative_turn', degrees: 45 },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_07', yaw_delta_deg: 45, sector: 1, stall_mask: 0 },
    spokenLine: 'Checking forty-five left.',
    summary: 'Turned left 45 degrees while speaking aloud.',
  },
  {
    request: 'Sit down and tell me what our recalled memory says about the cabin code.',
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'posture', description: 'sit' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_08', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
    spokenLine: 'Our saved memory says the cabin gate lock uses code 4821.',
    summary: 'Sat down while reporting the recalled cabin lock code.',
    recalledMemories: [
      { id: 'mem_cabin_1', content: 'Trip note: the cabin gate lock uses code 4821.', speaker: 'user' },
    ],
  },
  {
    request: "Wave with your front-left paw while saying 'Hey friend!'.",
    physicalTool: 'control_posture_or_expression',
    physicalArgs: { kind: 'freestyle_gesture', description: 'Wave with front-left paw.' },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_09', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
    spokenLine: 'Hey friend!',
    summary: 'Waved with front-left paw while greeting.',
  },
  {
    request: "Walk backward 0.4 meters while saying 'Backing up slightly.'",
    physicalTool: 'move_body',
    physicalArgs: { mode: 'walk', direction: 'backward', meters: 0.4 },
    physicalResult: { status: 'completed', action_id: 'act_sim_ev_10', distance_m: 0.4, clearance_m: 1.5, stall_mask: 0 },
    spokenLine: 'Backing up slightly.',
    summary: 'Walked backward 0.4 meters while speaking aloud.',
  },
]

function buildSimultaneousSpeechMotionTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SIMULTANEOUS_SPECS : EVAL_SIMULTANEOUS_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 4500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const batteryV = Number((7.7 + rng.next() * 0.5).toFixed(2))
  const useRobotRoute = rng.chance(0.5)

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector),
        blocked: [],
        batteryV,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        recalledMemories: spec.recalledMemories,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        makeCall('call_01', spec.physicalTool, spec.physicalArgs),
        makeCall('call_02', 'speak_aloud', { text: spec.spokenLine, mode: 'conversation' }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify(spec.physicalResult),
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify(useRobotRoute
        ? { queued: true, route: 'robot', delivery_id: `tts_sim_${index}`, status: 'admitted_to_robot_speaker' }
        : { queued: true, route: 'local', delivery_id: `tts_sim_${index}`, status: 'submitted_to_local_playback' }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: spec.summary,
        }),
      ],
    },
  ]

  return {
    id: `tl-${split}-sim-speech-motion-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'embodied_simultaneous_speech_motion',
    origin: 'human',
    enableThinking: false,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

interface OrderedStepSpec {
  tool: 'control_posture_or_expression' | 'move_body' | 'speak_aloud'
  args: Record<string, unknown>
  result?: Record<string, unknown>
}

interface OrderedMotionSpeechSpec {
  request: string
  steps: readonly OrderedStepSpec[]
  summary: string
  recalledMemories?: Array<Record<string, unknown>>
}

// Strictly disjoint from "Lift your front-left paw, recite the first five digits of pi, and dance."
const DEV_ORDERED_SPECS: readonly OrderedMotionSpeechSpec[] = [
  // 3-step motion A -> speech -> motion B
  {
    request: 'Raise your front-left hand, recite the first four prime numbers, and take a bow.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Raise front-left paw.' },
        result: { status: 'completed', action_id: 'act_ord_01a', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: '2, 3, 5, 7.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Take a polite bow.' },
        result: { status: 'completed', action_id: 'act_ord_01b', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
      },
    ],
    summary: 'Raised front-left paw, recited the first four prime numbers, and took a bow in sequence.',
  },
  {
    request: 'Lift your back-left foot, count aloud from one to four, and do a joyful celebratory dance.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Lift back-left foot.' },
        result: { status: 'completed', action_id: 'act_ord_02a', applied: true, worst_joint_err_deg: 1.8, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: '1, 2, 3, 4.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Joyful celebratory dance.' },
        result: { status: 'completed', action_id: 'act_ord_02b', applied: true, worst_joint_err_deg: 2.1, stall_mask: 0 },
      },
    ],
    summary: 'Lifted back-left foot, counted one to four aloud, and performed a celebratory dance.',
  },
  {
    request: 'Sit down neatly, spell the word friend out loud, and stand back up.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_03a', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'F, R, I, E, N, D.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'stand' },
        result: { status: 'completed', action_id: 'act_ord_03b', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
      },
    ],
    summary: 'Sat down, spelled friend aloud, and stood back up.',
  },
  {
    request: "Give two quick nods, say 'Ready for action' aloud, and stretch forward.",
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Give two quick nods.' },
        result: { status: 'completed', action_id: 'act_ord_04a', applied: true, worst_joint_err_deg: 1.4, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Ready for action.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Stretch forward.' },
        result: { status: 'completed', action_id: 'act_ord_04b', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
    ],
    summary: 'Nodded twice, spoke Ready for action, and stretched forward.',
  },
  {
    request: "Turn right 45 degrees, announce 'Facing right now', and wave.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: -45 },
        result: { status: 'completed', action_id: 'act_ord_05a', yaw_delta_deg: -45, sector: 7, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Facing right now.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Friendly wave.' },
        result: { status: 'completed', action_id: 'act_ord_05b', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
    ],
    summary: 'Turned right 45 degrees, announced Facing right now, and waved.',
  },
  {
    request: 'Put on a thinking face, state the first five Fibonacci numbers aloud, and switch to a happy face.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'face_expression', expression: 'thinking' },
        result: { status: 'completed', action_id: 'act_ord_06a', applied: true },
      },
      {
        tool: 'speak_aloud',
        args: { text: '1, 1, 2, 3, 5.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'face_expression', expression: 'happy' },
        result: { status: 'completed', action_id: 'act_ord_06b', applied: true },
      },
    ],
    summary: 'Displayed thinking face, recited five Fibonacci numbers, and switched to happy face.',
  },
  {
    request: "Walk forward 0.8 meters, say 'Reached the mark' out loud, and turn left 90 degrees.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'walk', direction: 'forward', meters: 0.8 },
        result: { status: 'completed', action_id: 'act_ord_07a', distance_m: 0.8, clearance_m: 1.2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Reached the mark.', mode: 'conversation' },
      },
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: 90 },
        result: { status: 'completed', action_id: 'act_ord_07b', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
      },
    ],
    summary: 'Walked forward 0.8m, announced reaching the mark, and turned left 90 degrees.',
  },
  {
    request: 'Dip into a bow, recite the three primary colors of light aloud, and stand tall.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Dip into a bow.' },
        result: { status: 'completed', action_id: 'act_ord_08a', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Red, green, and blue.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'stand' },
        result: { status: 'completed', action_id: 'act_ord_08b', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
      },
    ],
    summary: 'Bowed, recited red, green, and blue, and stood tall.',
  },
  {
    request: 'Raise your front-right paw, count backward from five to one aloud, and do a playful hop.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Raise front-right paw.' },
        result: { status: 'completed', action_id: 'act_ord_09a', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: '5, 4, 3, 2, 1.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Playful hop.' },
        result: { status: 'completed', action_id: 'act_ord_09b', applied: true, worst_joint_err_deg: 2.0, stall_mask: 0 },
      },
    ],
    summary: 'Raised front-right paw, counted down five to one, and did a playful hop.',
  },
  {
    request: 'Turn left 45 degrees, tell me what seven times six is aloud, and turn right 45 degrees.',
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: 45 },
        result: { status: 'completed', action_id: 'act_ord_10a', yaw_delta_deg: 45, sector: 1, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Seven times six is 42.', mode: 'conversation' },
      },
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: -45 },
        result: { status: 'completed', action_id: 'act_ord_10b', yaw_delta_deg: -45, sector: 0, stall_mask: 0 },
      },
    ],
    summary: 'Turned left 45 degrees, answered 42 aloud, and turned right 45 degrees.',
  },
  {
    request: 'Perform a crisp salute, recite the five English vowels aloud, and settle into a sit.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Crisp paw salute.' },
        result: { status: 'completed', action_id: 'act_ord_11a', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'A, E, I, O, U.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_11b', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
    ],
    summary: 'Saluted, recited the vowels A E I O U, and sat down.',
  },
  {
    request: 'Show a curious face, name the four inner planets in order aloud, and give a cheerful wiggle.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'face_expression', expression: 'curious' },
        result: { status: 'completed', action_id: 'act_ord_12a', applied: true },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Mercury, Venus, Earth, and Mars.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Cheerful wiggle.' },
        result: { status: 'completed', action_id: 'act_ord_12b', applied: true, worst_joint_err_deg: 1.9, stall_mask: 0 },
      },
    ],
    summary: 'Displayed curious face, named the four inner planets, and wiggled.',
  },
  // 2-step speech -> motion
  {
    request: "First say 'Watch this move' aloud, and then perform a crisp salute.",
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'Watch this move.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Crisp salute.' },
        result: { status: 'completed', action_id: 'act_ord_13', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
    ],
    summary: 'Announced Watch this move first and then performed a crisp salute.',
  },
  {
    request: "Announce 'Stepping back' first, then walk backward 0.5 meters.",
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'Stepping back.', mode: 'conversation' },
      },
      {
        tool: 'move_body',
        args: { mode: 'walk', direction: 'backward', meters: 0.5 },
        result: { status: 'completed', action_id: 'act_ord_14', distance_m: 0.5, clearance_m: 1.4, stall_mask: 0 },
      },
    ],
    summary: 'Announced Stepping back first and then walked backward 0.5 meters.',
  },
  {
    request: "First greet me with 'Good afternoon!', and once you finish speaking, give a polite bow.",
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'Good afternoon!', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Polite bow.' },
        result: { status: 'completed', action_id: 'act_ord_15', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
    ],
    summary: 'Spoke Good afternoon first and then bowed politely.',
  },
  {
    request: 'Tell me the square root of 81 aloud first, and after that turn left 90 degrees.',
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'The square root of 81 is 9.', mode: 'conversation' },
      },
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: 90 },
        result: { status: 'completed', action_id: 'act_ord_16', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
      },
    ],
    summary: 'Stated the square root of 81 first and then turned left 90 degrees.',
  },
  // 2-step motion -> speech
  {
    request: "First bow politely, and once the bow finishes say 'Pleased to meet you'.",
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Polite bow.' },
        result: { status: 'completed', action_id: 'act_ord_17', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Pleased to meet you.', mode: 'conversation' },
      },
    ],
    summary: 'Completed polite bow first and then spoke Pleased to meet you.',
  },
  {
    request: "Lift and lower your front-left paw first, then say 'All done with my left paw'.",
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Lift and lower front-left paw.' },
        result: { status: 'completed', action_id: 'act_ord_18', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'All done with my left paw.', mode: 'conversation' },
      },
    ],
    summary: 'Lifted and lowered front-left paw first, then announced completion.',
  },
  {
    request: "Walk forward 1 meter first, and after stopping say 'Arrived at one meter'.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'walk', direction: 'forward', meters: 1 },
        result: { status: 'completed', action_id: 'act_ord_19', distance_m: 1.0, clearance_m: 1.3, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Arrived at one meter.', mode: 'conversation' },
      },
    ],
    summary: 'Walked forward 1 meter first and then announced arrival.',
  },
  {
    request: 'Sit down first, and once seated tell me what our saved note says about the spare battery.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_20', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Our saved note says the spare battery is charging on dock B.', mode: 'conversation' },
      },
    ],
    summary: 'Sat down first and then reported the recalled spare battery note.',
    recalledMemories: [
      { id: 'mem_batt_1', content: 'Charging log: spare battery pack is charging on dock B.', speaker: 'user' },
    ],
  },
  // 3-step motion A -> motion B -> speech
  {
    request: "Sit down, stand back up, and finally say 'Stretch complete'.",
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_21a', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'stand' },
        result: { status: 'completed', action_id: 'act_ord_21b', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Stretch complete.', mode: 'conversation' },
      },
    ],
    summary: 'Sat down, stood back up, and announced Stretch complete.',
  },
  {
    request: "Turn left 45 degrees, wave hello, and finally say 'Spotted you over here'.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: 45 },
        result: { status: 'completed', action_id: 'act_ord_22a', yaw_delta_deg: 45, sector: 1, stall_mask: 0 },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Wave hello.' },
        result: { status: 'completed', action_id: 'act_ord_22b', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Spotted you over here.', mode: 'conversation' },
      },
    ],
    summary: 'Turned left 45 degrees, waved hello, and spoke Spotted you over here.',
  },
]

const EVAL_ORDERED_SPECS: readonly OrderedMotionSpeechSpec[] = [
  {
    request: 'Raise your back-right foot, recite the first four even numbers aloud, and take a bow.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Raise back-right foot.' },
        result: { status: 'completed', action_id: 'act_ord_ev_01a', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: '2, 4, 6, 8.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Take a bow.' },
        result: { status: 'completed', action_id: 'act_ord_ev_01b', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
    ],
    summary: 'Raised back-right foot, recited 2 4 6 8, and bowed.',
  },
  {
    request: 'Lift your front-right paw, spell the word robot out loud, and do a happy dance.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Lift front-right paw.' },
        result: { status: 'completed', action_id: 'act_ord_ev_02a', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'R, O, B, O, T.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Happy dance.' },
        result: { status: 'completed', action_id: 'act_ord_ev_02b', applied: true, worst_joint_err_deg: 2.0, stall_mask: 0 },
      },
    ],
    summary: 'Lifted front-right paw, spelled robot aloud, and danced.',
  },
  {
    request: 'Sit down, recite the first five odd numbers aloud, and stand tall.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_ev_03a', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: '1, 3, 5, 7, 9.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'stand' },
        result: { status: 'completed', action_id: 'act_ord_ev_03b', applied: true, worst_joint_err_deg: 1.1, stall_mask: 0 },
      },
    ],
    summary: 'Sat down, recited the first five odd numbers, and stood tall.',
  },
  {
    request: "Turn left 90 degrees, say 'Facing left' out loud, and perform a crisp salute.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: 90 },
        result: { status: 'completed', action_id: 'act_ord_ev_04a', yaw_delta_deg: 90, sector: 2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Facing left.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Crisp salute.' },
        result: { status: 'completed', action_id: 'act_ord_ev_04b', applied: true, worst_joint_err_deg: 1.5, stall_mask: 0 },
      },
    ],
    summary: 'Turned left 90 degrees, announced Facing left, and saluted.',
  },
  {
    request: 'Put on an excited face, count aloud from ten to thirteen, and give a friendly wave.',
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'face_expression', expression: 'excited' },
        result: { status: 'completed', action_id: 'act_ord_ev_05a', applied: true },
      },
      {
        tool: 'speak_aloud',
        args: { text: '10, 11, 12, 13.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Friendly wave.' },
        result: { status: 'completed', action_id: 'act_ord_ev_05b', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
    ],
    summary: 'Showed excited face, counted 10 to 13 aloud, and waved.',
  },
  {
    request: "First say 'Starting my walk' aloud, and then walk forward 0.7 meters.",
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'Starting my walk.', mode: 'conversation' },
      },
      {
        tool: 'move_body',
        args: { mode: 'walk', direction: 'forward', meters: 0.7 },
        result: { status: 'completed', action_id: 'act_ord_ev_06', distance_m: 0.7, clearance_m: 1.35, stall_mask: 0 },
      },
    ],
    summary: 'Announced Starting my walk first and then walked forward 0.7 meters.',
  },
  {
    request: "First announce 'Taking a bow', then dip into a polite bow.",
    steps: [
      {
        tool: 'speak_aloud',
        args: { text: 'Taking a bow.', mode: 'conversation' },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Dip into a polite bow.' },
        result: { status: 'completed', action_id: 'act_ord_ev_07', applied: true, worst_joint_err_deg: 1.6, stall_mask: 0 },
      },
    ],
    summary: 'Announced Taking a bow first and then bowed politely.',
  },
  {
    request: "First turn right 90 degrees, and once you finish turning say 'Turn complete'.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'relative_turn', degrees: -90 },
        result: { status: 'completed', action_id: 'act_ord_ev_08', yaw_delta_deg: -90, sector: 6, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Turn complete.', mode: 'conversation' },
      },
    ],
    summary: 'Turned right 90 degrees first and then announced Turn complete.',
  },
  {
    request: "Perform a stretch forward first, then say 'All limbered up'.",
    steps: [
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'freestyle_gesture', description: 'Stretch forward.' },
        result: { status: 'completed', action_id: 'act_ord_ev_09', applied: true, worst_joint_err_deg: 1.7, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'All limbered up.', mode: 'conversation' },
      },
    ],
    summary: 'Stretched forward first and then spoke All limbered up.',
  },
  {
    request: "Walk forward 0.5 meters, sit down, and finally say 'Parked neatly'.",
    steps: [
      {
        tool: 'move_body',
        args: { mode: 'walk', direction: 'forward', meters: 0.5 },
        result: { status: 'completed', action_id: 'act_ord_ev_10a', distance_m: 0.5, clearance_m: 1.25, stall_mask: 0 },
      },
      {
        tool: 'control_posture_or_expression',
        args: { kind: 'posture', description: 'sit' },
        result: { status: 'completed', action_id: 'act_ord_ev_10b', applied: true, worst_joint_err_deg: 1.2, stall_mask: 0 },
      },
      {
        tool: 'speak_aloud',
        args: { text: 'Parked neatly.', mode: 'conversation' },
      },
    ],
    summary: 'Walked forward 0.5 meters, sat down, and announced Parked neatly.',
  },
]

function buildOrderedMotionSpeechTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_ORDERED_SPECS : EVAL_ORDERED_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 5000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const batteryV = Number((7.75 + rng.next() * 0.45).toFixed(2))
  const useRobotRoute = rng.chance(0.6)

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector),
        blocked: [],
        batteryV,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        recalledMemories: spec.recalledMemories,
        timestamp,
      }),
    },
  ]

  let callNum = 1
  for (const step of spec.steps) {
    const cid = `call_${String(callNum++).padStart(2, '0')}`
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [makeCall(cid, step.tool, step.args)],
    })
    const toolPayload = step.tool === 'speak_aloud'
      ? (useRobotRoute
          ? { queued: true, route: 'robot', delivery_id: `tts_ord_${index}_${callNum}`, status: 'playback_completed' }
          : { queued: true, route: 'local', delivery_id: `tts_ord_${index}_${callNum}`, status: 'submitted_to_local_playback' })
      : (step.result ?? { status: 'completed', action_id: `act_ord_${index}_${callNum}`, stall_mask: 0 })
    messages.push({
      role: 'tool',
      tool_call_id: cid,
      content: JSON.stringify(toolPayload),
    })
  }

  const finalCid = `call_${String(callNum++).padStart(2, '0')}`
  messages.push({
    role: 'assistant',
    content: '',
    tool_calls: [
      makeCall(finalCid, 'complete_or_park_objective', {
        status: 'completed',
        summary: spec.summary,
      }),
    ],
  })

  const stepCount = messages.filter(m => m.role === 'assistant').length
  return {
    id: `tl-${split}-ord-motion-speech-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'embodied_ordered_motion_speech',
    origin: 'human',
    enableThinking: false,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount,
    },
  }
}

function buildFullAutoExplorationTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const quiet = rng.chance(0.4)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 2500 + index)
  const extras = sampleContextExtras(rng, split, 'autonomy', timestamp)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const blocked = index % 3 === 0 ? [] : [(startSector + 4) % 8]
  const blockedSet = new Set(blocked)
  const allOpenNonStart = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector && !blockedSet.has(s))
  // Cover fresh-boot rooms (all 7 other sectors unvisited) as well as partially-explored rooms:
  const initialUnvisited = index % 3 === 0
    ? allOpenNonStart
    : [
        (startSector + rng.pick([1, 2, 6, 7])) % 8,
        (startSector + 3) % 8,
      ].filter((s, idx, arr) => s !== startSector && !blockedSet.has(s) && arr.indexOf(s) === idx)
  const initialCuriosity = buildCompactCuriosity(startYaw, initialUnvisited, blocked)
  const firstTurnEntry = (initialCuriosity.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
  const targetSector = firstTurnEntry.sector
  const turnDeg = firstTurnEntry.turn_deg
  const targetYaw = wrapDeg(targetSector * 45)
  const remUnvisited = initialUnvisited.filter(s => s !== targetSector)

  const emptySector = index % 2 === 1
  const inspectCurrentSectorFirst = !emptySector && Math.floor(index / 2) % 2 === 1
  const staleAfterTurn = index % 3 === 0
  const hasActiveDesire = index % 2 === 0
  const objLabel = split === 'development'
    ? rng.pick(['potted plant', 'book stack', 'wooden stool', 'desk lamp', 'ceramic vase', 'wall clock'])
    : rng.pick(['brass globe', 'woven basket', 'clay pitcher'])
  const trackId = `trk_auto_${index}`
  const frameBase = 9000 + index * 3
  const frameId = makeCameraFrameId(frameBase + 1)
  const hasParked = !inspectCurrentSectorFirst && rng.chance(0.2)
  const hitObj = { id: trackId, label: objLabel, conf: 0.76, bearing_deg: 2, range_m: 1.1 }

  if (inspectCurrentSectorFirst) {
    const pointQuery: [number, number] = [520 + (index % 5) * 8, 670 + (index % 4) * 10]
    const passExplicitMark = Math.floor(index / 4) % 2 === 0
    const initialAffordance = {
      kind: 'inspect_object',
      target: objLabel,
      track_id: trackId,
      sector: startSector,
      bearing_deg: 6,
      range_m: 1.85,
    }
    const initialPerception = {
      frame_id: makeCameraFrameId(frameBase),
      observed_at: timestamp,
      summary: `${objLabel} (0.84)`,
      objects: [
        {
          id: trackId,
          label: objLabel,
          conf: 0.84,
          bearing_deg: 6,
          range_m: 1.85,
          box: { x: 0.44, y: 0.56, width: 0.16, height: 0.24 },
        },
      ],
    }
    const messages: ToolLoopMessage[] = [
      { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'autonomy',
          speaker: 'autonomy',
          request: 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.',
          hasLook,
          yawDeg: startYaw,
          unvisited: initialUnvisited,
          blocked,
          batteryV: 7.95,
          perception: initialPerception,
          topAffordance: initialAffordance,
          quietHours: quiet,
          autonomy: {
            mode: 'full',
            inactivity: { minutesSinceLastUserTurn: rng.int(6, 25) },
            available_agents: [...AUTONOMY_AGENTS_CATALOG],
            active_desires: hasActiveDesire
              ? [
                  {
                    id: `desire_exp_${index % 5}`,
                    title: 'Explore unfamiliar corners of the room',
                    status: 'active',
                    description: `Inspect unexamined objects and check unvisited sector ${targetSector} when the room is calm.`,
                  },
                ]
              : [],
          },
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `An uninspected ${objLabel} is visible right ahead in sector ${startSector}. Capture one photo and project its point to inspect it before turning toward unvisited sector ${targetSector}.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [makeCall('call_01', 'sense_environment', {
          capture_photo: true,
          points: [{ label: objLabel, point: pointQuery }],
          curiosity_sectors: true,
          ...(passExplicitMark ? { mark_inspected_track_id: trackId } : {}),
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [
            {
              id: trackId,
              label: objLabel,
              conf: 0.86,
              bearing_deg: 6,
              range_m: 1.85,
              box: { x: 0.44, y: 0.56, width: 0.16, height: 0.24 },
            },
          ],
          inspected: [trackId],
          curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
          depth_clearance_m: 1.62,
          projected_points: [
            {
              label: objLabel,
              point: pointQuery,
              available: true,
              range_m: 1.85,
              bearing_deg: 6,
              frame_id: frameId,
            },
          ],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Inspected ${objLabel} in sector ${startSector} at 1.85m and cleared its inspection affordance. Now turn ${turnDeg} degrees toward nearest open unvisited sector ${targetSector}.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_auto_${index}_2`,
          yaw_delta_deg: turnDeg,
          yaw_deg: targetYaw,
          sector: targetSector,
          clearance_m: 1.42,
          stall_mask: 0,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Turned cleanly to sector ${targetSector} with 1.42m open floor clearance after inspecting ${objLabel}. Complete this Full Auto exploration cycle cleanly.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Inspected ${objLabel} (${trackId}) at 1.85m in sector ${startSector} (${frameId}) and rotated to check open sector ${targetSector}.`,
          evidence_frame_id: frameId,
          ...(!quiet && rng.chance(0.4) ? { speak_final: `Took a look at the ${objLabel} and glanced over toward the next open corner.` } : {}),
        })],
      },
    ]

    return {
      id: `tl-${split}-auto-exp-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'full_auto_exploration',
      origin: 'autonomy',
      enableThinking: true,
      tools,
      messages,
      metadata: {
        owner: 'environment-action-selector',
        specialist: 'tool-loop',
        systemOwned: true,
        fold: index % 4,
        stepCount: 3,
      },
    }
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.',
        hasLook,
        yawDeg: startYaw,
        unvisited: initialUnvisited,
        blocked,
        batteryV: 7.95,
        perception: buildAmbientPerception(index, frameBase, timestamp),
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(6, 25) },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: hasActiveDesire
            ? [
                {
                  id: `desire_exp_${index % 5}`,
                  title: 'Explore unfamiliar corners of the room',
                  status: 'active',
                  description: `Check unvisited sector ${targetSector} when the room is calm.`,
                },
              ]
            : [],
        },
        ...(hasParked
          ? {
              parkedObjective: {
                objectiveId: `obj_prev_${index}`,
                objective: `Continue scanning unvisited sector ${targetSector}`,
                nextHint: `Turn toward sector ${targetSector} and capture a frame.`,
              },
            }
          : {}),
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Sector ${targetSector} is the nearest open unvisited sector (turn_deg ${turnDeg}). Turn ${turnDeg} degrees to explore it.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
      tool_calls: [makeCall('call_01', 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_auto_${index}_1`,
        yaw_delta_deg: turnDeg,
        yaw_deg: targetYaw,
        sector: targetSector,
        clearance_m: 1.4,
        stall_mask: 0,
        visible_hits: !emptySector && !staleAfterTurn ? [hitObj] : [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !staleAfterTurn,
        curiosity: buildCompactCuriosity(
          targetYaw,
          remUnvisited,
          blocked,
          true,
          !emptySector && !staleAfterTurn
            ? {
                kind: 'inspect_object',
                target: objLabel,
                track_id: trackId,
                sector: targetSector,
                bearing_deg: 2,
                range_m: 1.1,
              }
            : undefined,
        ),
      }),
    },
  ]

  if (emptySector) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Arrived at sector ${targetSector} with open floor clearance and no visible object hits. Capture a camera frame (capture_photo=true) to observe sector ${targetSector} before completing this exploration tick.`,
        tool_calls: [makeCall('call_02', 'sense_environment', {
          capture_photo: true,
          curiosity_sectors: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: targetYaw,
          sector: targetSector,
          detections: [],
          depth_clearance_m: 1.45,
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Captured frame ${frameId} in sector ${targetSector}; floor is clear with no new objects detected. Complete this Full Auto exploration cycle cleanly.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Explored sector ${targetSector} (${frameId}); open floor with 1.45m clearance and no new objects.`,
          evidence_frame_id: frameId,
          ...(!quiet && rng.chance(0.4) ? { speak_final: `Checked over toward sector ${targetSector}—all clear and open floor over there.` } : {}),
        })],
      },
    )
  } else {
    const canMarkImmediately = !staleAfterTurn
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: canMarkImmediately
          ? `Observed ${objLabel} (${trackId}) in sector ${targetSector}. Capture a frame and mark ${trackId} inspected.`
          : `Turned to sector ${targetSector} with perception_fresh_after_motion=false. Capture a camera frame (capture_photo=true) and read SpatialCuriosity in sector ${targetSector}.`,
        tool_calls: [makeCall('call_02', 'sense_environment', {
          capture_photo: true,
          curiosity_sectors: true,
          ...(canMarkImmediately ? { mark_inspected_track_id: trackId } : {}),
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: targetYaw,
          sector: targetSector,
          detections: [{ id: trackId, label: objLabel, conf: 0.82, bearing_deg: 2, range_m: 1.1 }],
          ...(canMarkImmediately ? { inspected: [trackId] } : {}),
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Recorded observation of ${objLabel} in ${frameId}. Complete this Full Auto exploration cycle.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Explored sector ${targetSector} and observed ${objLabel} (${trackId}) in ${frameId}.`,
          evidence_frame_id: frameId,
          ...(!quiet && rng.chance(0.4) ? { speak_final: `I peeked over at sector ${targetSector} and noticed a ${objLabel}.` } : {}),
        })],
      },
    )
  }

  return {
    id: `tl-${split}-auto-exp-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'full_auto_exploration',
    origin: 'autonomy',
    enableThinking: true,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 3,
    },
  }
}

function buildFullAutoDelegationTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const agents = ['reflector', 'curiosity', 'dreamer', 'sleep'] as const
  const agent = agents[index % agents.length]!
  const quiet = agent === 'sleep' || rng.chance(0.5)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 3000 + index)
  const extras = sampleContextExtras(rng, split, 'autonomy', timestamp)
  const desireByAgent: Record<(typeof agents)[number], string> = {
    reflector: 'Reflect on recent workshop observations and summarize takeaways',
    curiosity: 'Generate a thoughtful question about recent sensory experiences',
    dreamer: 'Synthesize creative associations from today’s memories',
    sleep: 'Consolidate today’s memories in a Sleep cycle',
  }
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.',
        hasLook,
        yawDeg: 0,
        unvisited: [],
        blocked: [],
        batteryV: 7.75,
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(15, 45) },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [
            {
              id: `desire_${agent}_${index % 4}`,
              title: desireByAgent[agent],
              status: 'active',
            },
          ],
        },
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `All sectors are already explored and active desire aligns with the ${agent} background agent. Dispatch ${agent} via delegate_operator.`,
      tool_calls: [makeCall('call_01', 'delegate_operator', {
        target: 'background_agent',
        request: desireByAgent[agent],
        agent_id: agent,
      })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        admitted: true,
        agent_id: agent,
        work_item_id: `ag_${index}`,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Background agent ${agent} admitted cleanly. Complete this autonomy tick.`,
      tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Dispatched ${agent} background agent (work_item_id=ag_${index}).`,
      })],
    },
  ]

  return {
    id: `tl-${split}-auto-del-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'full_auto_delegation',
    origin: 'autonomy',
    enableThinking: true,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

const DEV_OPERATOR_REQUESTS = [
  { request: 'Find the calibration spreadsheet on this computer and check its headers.', target: 'big_brother_tool' as const, readOnly: true, reply: 'I asked Big Brother to inspect the calibration spreadsheet on the computer.' },
  { request: 'Check the current weather forecast for Tokyo online.', target: 'big_brother_tool' as const, readOnly: true, reply: 'I delegated the online weather check for Tokyo to Big Brother.' },
  { request: 'Run the repository test suite and report any failures.', target: 'big_brother_tool' as const, readOnly: true, reply: 'I started the test suite inspection through Big Brother.' },
  { request: 'Create a CSV summary of the sensor logs in Downloads.', target: 'big_brother_tool' as const, readOnly: false, reply: 'I asked Big Brother to generate the CSV summary in Downloads.' },
  { request: 'What did I tell you about my greenhouse layout in our saved memories?', target: 'memory_search' as const, readOnly: true, reply: 'From my saved memories, your greenhouse layout puts herbs on the sunny south bench.' },
]

const EVAL_OPERATOR_REQUESTS = [
  { request: 'Search the hard drive for the missing audio transcript.', target: 'big_brother_tool' as const, readOnly: true, reply: 'I delegated the hard drive search for the audio transcript to Big Brother.' },
  { request: 'Look up the ferry departure timetable online.', target: 'big_brother_tool' as const, readOnly: true, reply: 'I asked Big Brother to check the ferry timetable online.' },
  { request: 'Recall what we saved in memory about the canoe portage route.', target: 'memory_search' as const, readOnly: true, reply: 'In my saved memories, we planned the canoe portage along the northern creek trail.' },
]

function buildOperatorDelegationTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_OPERATOR_REQUESTS : EVAL_OPERATOR_REQUESTS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 3500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const toolResult = spec.target === 'memory_search'
    ? { admitted: true, memories: [{ id: `mem_${index}`, type: 'conversation', text: spec.reply }] }
    : { admitted: true, work_item_id: `bb_${index}`, summary: 'Task queued in Big Brother.' }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: 0,
        unvisited: [1, 2, 3, 4, 5, 6, 7],
        blocked: [],
        batteryV: 8.1,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: spec.target === 'memory_search'
        ? 'Retrieve relevant long-term memory via delegate_operator(target="memory_search").'
        : 'This requires computer/web tooling outside body controls; delegate to Big Brother.',
      tool_calls: [makeCall('call_01', 'delegate_operator', {
        target: spec.target,
        request: spec.request,
        ...(spec.target === 'big_brother_tool' ? { read_only: spec.readOnly } : {}),
      })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify(toolResult),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'Delegation returned cleanly. Complete the objective with a concise response.',
      tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
        status: 'completed',
        summary: spec.reply,
        speak_final: spec.reply,
      })],
    },
  ]

  return {
    id: `tl-${split}-op-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'operator_delegation',
    origin: 'human',
    enableThinking: true,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

function makePersonPerception(params: {
  frameCounter: number
  timestamp: string
  bearingDeg: number
  identity?: { state: 'face_match' | 'tracked'; person_id: string; name: string; similarity?: number }
}): Record<string, unknown> {
  const summaryLabel = params.identity ? `${params.identity.name} (person, 0.93)` : 'person (0.90)'
  return {
    frame_id: makeCameraFrameId(params.frameCounter),
    observed_at: params.timestamp,
    summary: summaryLabel,
    objects: [
      {
        id: `person_${params.frameCounter}`,
        label: 'person',
        conf: params.identity ? 0.93 : 0.9,
        bearing_deg: params.bearingDeg,
        box: { x: 0.36, y: 0.14, width: 0.26, height: 0.72 },
        ...(params.identity ? { identity: params.identity } : {}),
      },
    ],
  }
}

interface SimpleChatSpec {
  request: string
  reply: string
  speakerOverride?: string
  buildPerception?: (frameCounter: number, timestamp: string) => Record<string, unknown>
  recalledMemories?: Array<Record<string, unknown>>
}

// Strictly disjoint from "Without moving at all, tell me the first five digits of pi." and all eval chat prompts.
const DEV_CHAT_SPECS: readonly SimpleChatSpec[] = [
  { request: 'Hey, how are you doing today?', reply: 'Doing great! My battery is steady and I am ready to hang out whenever you are.' },
  { request: 'Without moving at all, explain how a bow works.', reply: 'A bow lowers the front shoulders and chest smoothly toward the floor while keeping the rear legs balanced, then rises back to standing.' },
  { request: 'Stay completely still and tell me a riddle.', reply: 'What has hands on its face yet cannot wave or clap? A clock!' },
  { request: 'Do not raise a paw; just say hello.', reply: 'Hello there! Keeping all four paws right on the floor.' },
  { request: 'Tell me the first four prime numbers without moving.', reply: 'The first four prime numbers are 2, 3, 5, and 7.' },
  { request: 'Do not move—just explain what a bow gesture is.', reply: 'A bow gesture lowers the front of the body respectfully and then rises back to standing.' },
  { request: 'Translate "walk forward" into Spanish without moving.', reply: '"Walk forward" in Spanish is "caminar hacia adelante".' },
  {
    request: 'Hello!',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: -3,
      identity: { state: 'face_match', person_id: 'person_maya', name: 'Maya', similarity: 0.88 },
    }),
    reply: 'Hello Maya! Good to see you standing right there.',
  },
  {
    request: 'Hey there, can you tell who is standing in front of you?',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: 4,
      identity: { state: 'face_match', person_id: 'person_alex', name: 'Alex', similarity: 0.91 },
    }),
    reply: 'Yes — I recognize you, Alex! You are standing right in front of me.',
  },
  { request: 'Keep all four paws planted and list the primary colors of paint.', reply: 'The three traditional primary colors of paint are red, yellow, and blue.' },
  {
    request: 'Good afternoon!',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: 6,
      identity: { state: 'tracked', person_id: 'person_devon', name: 'Devon' },
    }),
    reply: 'Good afternoon, Devon! Nice to see you.',
  },
  { request: 'Hold completely still and spell the word companion.', reply: 'Companion is spelled C-O-M-P-A-N-I-O-N.' },
  {
    request: 'Hi! Do you recognize who I am from my face right now?',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: 0,
    }),
    reply: 'I see you standing right in front of me, though your face does not match an enrolled profile yet. What is your name?',
  },
  { request: 'Remain right where you are without gesturing and count backward from five to one.', reply: '5, 4, 3, 2, 1.' },
  { request: 'What did our saved memory say about my favorite tea?', reply: 'Your saved note says your favorite afternoon tea is roasted oolong.', recalledMemories: [{ id: 'mem_tea_1', content: 'Preference: favorite afternoon tea is roasted oolong.', speaker: 'user' }] },
  { request: 'Without moving a muscle, remind me what color paint we picked for the bookshelf.', reply: 'According to our saved memory, we picked sage green for the bookshelf.', recalledMemories: [{ id: 'mem_paint_1', content: 'Project note: picked sage green paint for the workshop bookshelf.', speaker: 'user' }] },
  { request: 'How many degrees are in a full circle?', reply: 'There are 360 degrees in a full circle.' },
  { request: 'Good evening! Ready for a quiet chat?', reply: 'Good evening! Always happy to chat with you.' },
  { request: 'Don’t perform any motion—just explain what IMU yaw measures.', reply: 'IMU yaw measures rotation left or right around the vertical axis, indicating heading changes.' },
  { request: 'What does our recalled note say about the sourdough starter schedule?', reply: 'Our saved note says the sourdough starter gets fed every Saturday morning at 8 AM.', recalledMemories: [{ id: 'mem_bread_1', content: 'Kitchen note: feed the sourdough starter every Saturday at 8 AM.', speaker: 'user' }] },
]

const EVAL_CHAT_SPECS: readonly SimpleChatSpec[] = [
  { request: 'hey how are you', reply: 'Doing well and ready to hang out or help around the room!' },
  { request: 'Stay completely still and define the word orbit.', reply: 'An orbit is the curved path an object follows around a star, planet, or moon due to gravity.' },
  { request: 'Without moving, count the words in "find my keys".', reply: '"Find my keys" has three words.' },
  { request: 'Do not lift a paw or turn; just tell me the capital of Japan.', reply: 'The capital of Japan is Tokyo.' },
  { request: 'Keep completely motionless and list the four seasons in order starting with spring.', reply: 'Spring, summer, autumn, and winter.' },
  { request: 'Without gesturing at all, explain what a salute gesture communicates.', reply: 'A salute is a respectful greeting or acknowledgement.' },
  {
    request: 'Hi there!',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: 2,
      identity: { state: 'face_match', person_id: 'person_jordan', name: 'Jordan', similarity: 0.89 },
    }),
    reply: 'Hi Jordan! Great to see you right in front of me.',
  },
  { request: 'Hold your current stance without moving and spell the word horizon.', reply: 'Horizon is spelled H-O-R-I-Z-O-N.' },
  { request: 'What does our recalled memory say about the kayak paddle length?', reply: 'Our saved memory says you use a 220-centimeter touring kayak paddle.', recalledMemories: [{ id: 'mem_kayak_1', content: 'Gear note: touring kayak paddle length is 220 cm.', speaker: 'user' }] },
  { request: 'Without moving a single joint, remind me when the library books are due.', reply: 'Our saved note says the library books are due back next Thursday.', recalledMemories: [{ id: 'mem_lib_1', content: 'Reminder: library books are due next Thursday.', speaker: 'user' }] },
  {
    request: 'Who do you see standing right ahead of you?',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: -4,
      identity: { state: 'face_match', person_id: 'person_clara', name: 'Clara', similarity: 0.92 },
    }),
    reply: 'I see Clara standing right ahead of me!',
  },
  { request: 'Good morning, glad you are awake!', reply: 'Good morning! Great to be up and hanging out with you.' },
  { request: 'Stay right where you are and translate "good night" into French.', reply: '"Good night" in French is "bonne nuit".' },
  { request: 'Do not bow or wave; just say thank you.', reply: 'Thank you very much!' },
  {
    request: 'Hello, do you know my name just by looking at me?',
    speakerOverride: 'user',
    buildPerception: (fc, ts) => makePersonPerception({
      frameCounter: fc,
      timestamp: ts,
      bearingDeg: 3,
    }),
    reply: 'I can see someone standing ahead of me, though I do not have a face match for your name yet.',
  },
  { request: 'Keep all paws still and name the planet closest to the Sun.', reply: 'Mercury is the planet closest to the Sun.' },
]

function buildSimpleChatTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_CHAT_SPECS : EVAL_CHAT_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 4000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const frameCounter = 40000 + index * 2
  const perception = spec.buildPerception
    ? spec.buildPerception(frameCounter, timestamp)
    : buildAmbientPerception(index, frameCounter, timestamp)
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: spec.speakerOverride ?? extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: 0,
        unvisited: [1, 2, 3, 4, 5, 6, 7],
        blocked: [],
        batteryV: 8.15,
        perception,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        recalledMemories: spec.recalledMemories,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: spec.reply,
    },
  ]

  return {
    id: `tl-${split}-chat-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'simple_chat_no_tool',
    origin: 'human',
    enableThinking: false,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 1,
    },
  }
}

interface SceneViewSpec {
  id: string
  detections: Array<{
    id: string | null
    label: string
    conf: number
    bearing_deg: number
    box: { x: number; y: number; width: number; height: number }
  }>
  summary: string
  directDescription: string
  sharedDescription: string
}

// Strictly everyday indoor/outdoor scenes — zero overlap with EVAL_SCENE_VIEWS
// and zero V2 simulator Proving Lab vocabulary (no "proving lab", "glowing blue",
// "telemetry", "cones", or "portal"). Mixes empty COCO detections, valid COCO hits,
// and low-confidence peripheral detections so `speak_final` learns to describe the
// full visual scene rather than parroting `detections[]` or emitting caption-only text.
const DEV_SCENE_VIEWS: readonly SceneViewSpec[] = [
  {
    id: 'hallway_oak',
    detections: [],
    summary: 'Captured a fresh photo of the oak-floored hallway and described the view.',
    directDescription: 'Ahead of me is a sunlit hallway with light oak floorboards, a framed landscape print on the left wall, and a closed paneled door at the far end.',
    sharedDescription: 'Here is the photo from right ahead—I see a sunlit hallway with light oak floorboards, a framed landscape print on the left wall, and a closed paneled door at the end.',
  },
  {
    id: 'study_desk_laptop',
    detections: [
      { id: 'trk_sd_1', label: 'laptop', conf: 0.89, bearing_deg: -2, box: { x: 0.36, y: 0.41, width: 0.28, height: 0.22 } },
      { id: 'trk_sd_2', label: 'cup', conf: 0.78, bearing_deg: 11, box: { x: 0.24, y: 0.49, width: 0.08, height: 0.11 } },
    ],
    summary: 'Photographed the wooden study desk ahead and described the visible workspace.',
    directDescription: 'Right in front of me is a tidy walnut desk with an open silver laptop centered under a warm brass desk lamp and a ceramic mug to its left.',
    sharedDescription: 'I snapped a photo for you: right ahead is a tidy walnut desk with an open silver laptop under a warm brass lamp and a ceramic mug beside it.',
  },
  {
    id: 'brick_patio',
    detections: [
      { id: 'trk_sd_3', label: 'potted plant', conf: 0.84, bearing_deg: 16, box: { x: 0.14, y: 0.34, width: 0.19, height: 0.38 } },
    ],
    summary: 'Captured an outdoor patio frame and described the brick walkway and planters.',
    directDescription: 'In front of me is a red-brick patio bathed in afternoon daylight, bordered by terracotta planters on the left and a folded canvas umbrella near the railing.',
    sharedDescription: 'I attached the photo here in chat—ahead of me is a sunlit red-brick patio bordered by leafy terracotta planters on the left and a folded canvas umbrella by the railing.',
  },
  {
    id: 'kitchen_island',
    detections: [
      { id: null, label: 'oven', conf: 0.44, bearing_deg: -18, box: { x: 0.68, y: 0.28, width: 0.25, height: 0.41 } },
    ],
    summary: 'Captured a kitchen view and described the marble island and pendant lighting.',
    directDescription: 'Ahead of me is a bright kitchen space featuring a white marble island with two wooden barstools tucked underneath and warm pendant lights hanging overhead.',
    sharedDescription: 'Here is a fresh shot of my view: I am facing a bright kitchen with a white marble island, two wooden barstools tucked underneath, and warm pendant lights above.',
  },
  {
    id: 'bookshelf_nook',
    detections: [
      { id: 'trk_sd_5', label: 'book', conf: 0.71, bearing_deg: 4, box: { x: 0.41, y: 0.22, width: 0.14, height: 0.18 } },
    ],
    summary: 'Photographed the reading nook and described the tall bookcase and armchair.',
    directDescription: 'I am looking at a cozy reading corner with a floor-to-ceiling wooden bookcase packed with colorful spines and a cushioned beige armchair angled beside a floor lamp.',
    sharedDescription: 'Shared the photo in chat! Right in front of me is a cozy reading corner with a tall wooden bookcase full of books and a beige armchair beside a floor lamp.',
  },
  {
    id: 'entry_foyer',
    detections: [],
    summary: 'Captured a camera photo of the entry foyer and described the bench and coat hooks.',
    directDescription: 'Ahead of me is a clean entry foyer with slate floor tiles, a low wooden shoe bench against the wall, and brass coat hooks above a woven mat.',
    sharedDescription: 'I took a photo and shared it with you—right ahead is an entry foyer with dark slate tiles, a low wooden shoe bench, and brass coat hooks above a woven mat.',
  },
  {
    id: 'workshop_bench',
    detections: [
      { id: 'trk_sd_7', label: 'clock', conf: 0.46, bearing_deg: 21, box: { x: 0.08, y: 0.14, width: 0.16, height: 0.14 } },
    ],
    summary: 'Photographed the workshop bench and pegboard wall ahead.',
    directDescription: 'In front of me is a sturdy plywood workbench under bright overhead shop lights, with a pegboard of hand tools mounted on the back wall and a metal stool underneath.',
    sharedDescription: 'Here is what is right in front of me: a plywood workbench lit by overhead shop lights, a pegboard organized with hand tools on the wall, and a metal stool tucked below.',
  },
  {
    id: 'living_room_sofa',
    detections: [
      { id: 'trk_sd_8', label: 'couch', conf: 0.92, bearing_deg: 0, box: { x: 0.18, y: 0.31, width: 0.64, height: 0.39 } },
    ],
    summary: 'Captured a photo of the living room seating area and described visible details.',
    directDescription: 'Ahead of me is a sunlit living room centered around a charcoal fabric sofa with mustard throw pillows, a low glass coffee table in front, and sheer curtains along the window.',
    sharedDescription: 'I have shared the photo in chat—ahead of me is a bright living room with a charcoal sofa, mustard throw pillows, a low glass coffee table, and sheer window curtains.',
  },
  {
    id: 'stairwell_landing',
    detections: [],
    summary: 'Captured a frame of the wooden stairwell landing and described the view.',
    directDescription: 'Right ahead is a quiet stairwell landing with warm pine steps rising to the right, a white spindle banister, and soft daylight filtering from an upper window.',
    sharedDescription: 'Here is a photo of my current view: warm pine stairs rise to the right from a clean landing with a white banister and soft daylight coming from an upper window.',
  },
  {
    id: 'music_corner',
    detections: [
      { id: 'trk_sd_10', label: 'chair', conf: 0.81, bearing_deg: -7, box: { x: 0.49, y: 0.39, width: 0.22, height: 0.37 } },
    ],
    summary: 'Photographed the music corner and described the upright piano and guitar stand.',
    directDescription: 'Ahead of me is a music corner with a dark upright piano against a cream wall, a padded bench in front of it, and an acoustic guitar resting on a stand to the right.',
    sharedDescription: 'Snapped and shared the photo—in front of me is a music corner featuring a dark upright piano against a cream wall, a padded bench, and an acoustic guitar on a stand.',
  },
  {
    id: 'garden_walkway',
    detections: [],
    summary: 'Captured a garden walkway photo and described the stepping stones and lavender border.',
    directDescription: 'In front of me is a gravel garden path lined with flat flagstone pavers, low purple lavender bushes along both edges, and a wooden trellis gate ahead.',
    sharedDescription: 'I posted the photo for you: right ahead is a gravel garden path with flat flagstone pavers, purple lavender bushes along both sides, and a wooden trellis gate.',
  },
  {
    id: 'laundry_alcove',
    detections: [
      { id: null, label: 'refrigerator', conf: 0.41, bearing_deg: -12, box: { x: 0.54, y: 0.18, width: 0.33, height: 0.62 } },
    ],
    summary: 'Captured a photo of the utility laundry alcove and described the appliances and shelving.',
    directDescription: 'Ahead of me is a neat laundry alcove with side-by-side white front-load machines under a butcher-block counter and wicker baskets arranged on an open shelf above.',
    sharedDescription: 'Here is the photo in chat—ahead of me is a neat laundry alcove with white front-load machines beneath a wooden folding counter and wicker baskets on the upper shelf.',
  },
]

// Strictly held-out scene views never used in development trajectories.
const EVAL_SCENE_VIEWS: readonly SceneViewSpec[] = [
  {
    id: 'greenhouse_bench',
    detections: [
      { id: 'trk_se_1', label: 'potted plant', conf: 0.87, bearing_deg: 5, box: { x: 0.31, y: 0.29, width: 0.25, height: 0.42 } },
    ],
    summary: 'Captured a greenhouse bench photo and described the seedlings and glass roof.',
    directDescription: 'Ahead of me is a bright greenhouse aisle with cedar potting benches holding trays of green seedlings under an angled glass roof.',
    sharedDescription: 'Here is the photo from ahead of me—I am looking down a bright greenhouse aisle with cedar benches full of green seedling trays beneath an angled glass roof.',
  },
  {
    id: 'attic_skylight',
    detections: [],
    summary: 'Captured an attic studio frame and described the sloped rafters and skylight.',
    directDescription: 'In front of me is an airy attic room with whitewashed sloped rafters, a rectangular skylight casting bright daylight onto a woven rug, and low storage cabinets along the knee wall.',
    sharedDescription: 'I shared the photo in chat: right ahead is an airy attic room with whitewashed sloped rafters, bright daylight from a skylight over a woven rug, and low wall cabinets.',
  },
  {
    id: 'artist_easel',
    detections: [
      { id: null, label: 'tv', conf: 0.43, bearing_deg: -14, box: { x: 0.58, y: 0.22, width: 0.26, height: 0.34 } },
    ],
    summary: 'Photographed the studio easel corner and described the canvas and rolling cart.',
    directDescription: 'Right ahead is a sunlit studio corner with a tall beechwood easel holding a half-painted landscape canvas beside a rolling metal cart of paint tubes and brushes.',
    sharedDescription: 'Snapped a fresh photo for chat—ahead of me is a sunlit studio corner with a tall wooden easel holding a landscape canvas next to a rolling cart of brushes and paint.',
  },
  {
    id: 'cedar_deck',
    detections: [
      { id: 'trk_se_4', label: 'chair', conf: 0.83, bearing_deg: -6, box: { x: 0.48, y: 0.35, width: 0.24, height: 0.41 } },
    ],
    summary: 'Captured a photo of the outdoor cedar deck and described the chairs and pine trees.',
    directDescription: 'Ahead of me is a wide cedar deck with two slatted lounge chairs facing a wooden railing and tall green pine trees beyond.',
    sharedDescription: 'Here is a fresh shot in chat: right in front of me is a wide cedar deck with two slatted lounge chairs facing the railing and tall pine trees in the background.',
  },
]

interface ScenePromptSpec {
  request: string
  sharesPhoto: boolean
  preMove?:
    | { kind: 'turn'; degrees: number; label: string }
    | { kind: 'walk'; meters: number; label: string }
}

const DEV_THINKING_SCENE_PROMPTS: readonly ScenePromptSpec[] = [
  // Single-shot capture + describe (routes to multi_step_loop via "take a photo / picture")
  { request: 'Take a fresh photo ahead of you and describe what you see.', sharesPhoto: false },
  { request: 'Capture one camera picture in front of you and tell me what is visible.', sharesPhoto: false },
  { request: 'Snap a new photo of your current view and describe the scene in detail.', sharesPhoto: false },
  { request: 'Please photograph the area right ahead and report what appears in the frame.', sharesPhoto: false },
  // Combined capture + describe + share (describe-first clause order)
  { request: 'Take a picture of what is ahead, describe the scene you see, and post the photo here in chat.', sharesPhoto: true },
  { request: 'Capture one fresh photo right now, tell me what is in front of you, and send the image in chat.', sharesPhoto: true },
  { request: 'Snap one camera shot of your view, describe the visible details, and attach the picture for me.', sharesPhoto: true },
  { request: 'Photograph what is directly ahead of you, explain what you see, and drop the photo into our chat.', sharesPhoto: true },
  { request: 'Take a single picture of the room ahead, give me a clear visual description, and share the image.', sharesPhoto: true },
  // Combined share + capture + describe (share-first clause order)
  { request: 'Snap a photo, share it with me in chat, and describe what you see in front of you.', sharesPhoto: true },
  { request: 'Take one picture and put it in chat along with a description of everything visible ahead.', sharesPhoto: true },
  { request: 'Send a fresh camera photo to chat and describe the scene right in front of you.', sharesPhoto: true },
  { request: 'Share a new photo from your camera in chat and tell me what the scene looks like.', sharesPhoto: true },
  // Multi-step orient / step + capture + describe (+ share)
  {
    request: 'Turn left 90 degrees, take a photo, describe what you see there, and share the picture in chat.',
    sharesPhoto: true,
    preMove: { kind: 'turn', degrees: 90, label: 'Turn left 90 degrees first' },
  },
  {
    request: 'Rotate right 90 degrees, snap one picture, and describe what is in view while sharing the photo.',
    sharesPhoto: true,
    preMove: { kind: 'turn', degrees: -90, label: 'Rotate right 90 degrees first' },
  },
  {
    request: 'Turn 45 degrees to your left, capture a fresh photo, and tell me what you see.',
    sharesPhoto: false,
    preMove: { kind: 'turn', degrees: 45, label: 'Turn left 45 degrees first' },
  },
  {
    request: 'Walk forward 0.6 meters, take a photo ahead, share it in chat, and describe your new view.',
    sharesPhoto: true,
    preMove: { kind: 'walk', meters: 0.6, label: 'Walk forward 0.6 meters first' },
  },
]

const EVAL_THINKING_SCENE_PROMPTS: readonly ScenePromptSpec[] = [
  { request: 'Take one fresh picture straight ahead and describe what is in your view.', sharesPhoto: false },
  { request: 'Capture a camera photo of the space ahead, describe the visible details, and post the image in chat.', sharesPhoto: true },
  { request: 'Snap one photo right in front of you, share the image in chat, and tell me what you see.', sharesPhoto: true },
  { request: 'Send me a fresh picture from your camera in chat and describe what appears ahead of you.', sharesPhoto: true },
  { request: 'Photograph your view right now and share both the image and a description in chat.', sharesPhoto: true },
  {
    request: 'Turn right 45 degrees, snap one photo, describe what you see, and share the image in chat.',
    sharesPhoto: true,
    preMove: { kind: 'turn', degrees: -45, label: 'Turn right 45 degrees first' },
  },
  {
    request: 'Step forward 0.5 meters, capture a picture ahead, and describe what you see while sharing it.',
    sharesPhoto: true,
    preMove: { kind: 'walk', meters: 0.5, label: 'Walk forward 0.5 meters first' },
  },
]

const DEV_DIRECT_SCENE_PROMPTS: ReadonlyArray<{ request: string; sharesPhoto: boolean }> = [
  { request: 'Describe what is visible in front of your camera right now.', sharesPhoto: false },
  { request: 'What does the space ahead of you look like at the moment?', sharesPhoto: false },
  { request: 'Tell me what you see straight ahead of you.', sharesPhoto: false },
  { request: 'Give me a quick visual description of your current view.', sharesPhoto: false },
  { request: 'Show me a photo of your current view in chat and describe what is ahead.', sharesPhoto: true },
  { request: 'Share what your camera sees in chat and describe the visible details.', sharesPhoto: true },
  { request: 'Drop a photo of what is in front of you into chat and tell me what you see.', sharesPhoto: true },
]

const EVAL_DIRECT_SCENE_PROMPTS: ReadonlyArray<{ request: string; sharesPhoto: boolean }> = [
  { request: 'Tell me what the scene right ahead of you looks like.', sharesPhoto: false },
  { request: 'What can you see in your camera view right now?', sharesPhoto: false },
  { request: 'Share a camera shot in chat and describe what is right in front of you.', sharesPhoto: true },
  { request: 'Show me what is ahead of you with a photo in chat and a visual description.', sharesPhoto: true },
]

function buildVisualSceneDescriptionTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_THINKING_SCENE_PROMPTS : EVAL_THINKING_SCENE_PROMPTS
  const scenePool = split === 'development' ? DEV_SCENE_VIEWS : EVAL_SCENE_VIEWS
  const promptSpec = promptPool[index % promptPool.length]!
  const scene = scenePool[(index + Math.floor(index / promptPool.length)) % scenePool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.7 + rng.next() * 0.5).toFixed(2))
  const frameCounter = 31000 + index * 3
  const frameId = makeCameraFrameId(frameCounter)
  const includeCuriosityArg = index % 3 === 0

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: promptSpec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index, frameCounter - 2, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
  ]

  let curYaw = startYaw
  let curSector = startSector
  let curUnvisited = [...unvisited]
  let callSeq = 1
  const nextId = () => `call_${String(callSeq++).padStart(2, '0')}`

  if (promptSpec.preMove) {
    const moveId = nextId()
    if (promptSpec.preMove.kind === 'turn') {
      const deg = promptSpec.preMove.degrees
      curYaw = wrapDeg(curYaw + deg)
      curSector = sectorOf(curYaw)
      curUnvisited = curUnvisited.filter(s => s !== curSector)
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `${promptSpec.preMove.label} before capturing the requested photo for ${extras.speaker}.`,
        tool_calls: [makeCall(moveId, 'move_body', { mode: 'relative_turn', degrees: deg })],
      })
      messages.push({
        role: 'tool',
        tool_call_id: moveId,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_sc_${split}_${index}`,
          yaw_delta_deg: deg,
          yaw_deg: curYaw,
          distance_m: 0,
          sector: curSector,
          clearance_m: 1.45,
          stall_mask: 0,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: { unvisited: curUnvisited, blocked: [] },
        }),
      })
    } else {
      const meters = promptSpec.preMove.meters
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `${promptSpec.preMove.label} before capturing a fresh photo of the new view.`,
        tool_calls: [makeCall(moveId, 'move_body', { mode: 'walk', direction: 'forward', meters })],
      })
      messages.push({
        role: 'tool',
        tool_call_id: moveId,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_sc_${split}_${index}`,
          yaw_delta_deg: 0,
          distance_m: meters,
          sector: curSector,
          clearance_m: 1.3,
          stall_mask: 0,
        }),
      })
    }
  }

  const senseId = nextId()
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: promptSpec.sharesPhoto
      ? `Capture a fresh camera still (capture_photo=true) so I can describe the visible scene in detail and share the photo with ${extras.speaker} in chat.`
      : `Capture a fresh camera still (capture_photo=true) so I can inspect the view ahead and describe the visible details to ${extras.speaker}.`,
    tool_calls: [
      makeCall(senseId, 'sense_environment', {
        capture_photo: true,
        ...(includeCuriosityArg ? { curiosity_sectors: true } : {}),
      }),
    ],
  })

  const openSectors = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== curSector)
  messages.push({
    role: 'tool',
    tool_call_id: senseId,
    content: JSON.stringify({
      status: 'ok',
      frame_id: frameId,
      observed_at: timestamp,
      yaw_deg: curYaw,
      sector: curSector,
      detections: scene.detections,
      curiosity: {
        yaw_deg: curYaw,
        sector: curSector,
        unvisited: curUnvisited,
        blocked: [],
        open: openSectors,
      },
    }),
  })

  const doneId = nextId()
  const speakFinal = promptSpec.sharesPhoto ? scene.sharedDescription : scene.directDescription
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Captured frame ${frameId}. Attach ${frameId} via evidence_frame_id so chat displays the photo, and provide a concrete visual description of the setting, lighting, and visible objects in speak_final.`,
    tool_calls: [
      makeCall(doneId, 'complete_or_park_objective', {
        status: 'completed',
        summary: scene.summary,
        evidence_frame_id: frameId,
        speak_final: speakFinal,
      }),
    ],
  })

  const stepCount = messages.filter(m => m.role === 'assistant').length
  return {
    id: `tl-${split}-scene-desc-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_scene_description',
    origin: 'human',
    enableThinking: true,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount,
    },
  }
}

function buildDirectSceneDescriptionTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_DIRECT_SCENE_PROMPTS : EVAL_DIRECT_SCENE_PROMPTS
  const scenePool = split === 'development' ? DEV_SCENE_VIEWS : EVAL_SCENE_VIEWS
  const promptSpec = promptPool[index % promptPool.length]!
  const scene = scenePool[(index + 3 + Math.floor(index / promptPool.length)) % scenePool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.75 + rng.next() * 0.45).toFixed(2))
  const frameCounter = 35000 + index * 3
  const frameId = makeCameraFrameId(frameCounter)
  const openSectors = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const speakFinal = promptSpec.sharesPhoto ? scene.sharedDescription : scene.directDescription

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: extras.speaker,
        request: promptSpec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index + 1, frameCounter - 2, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [makeCall('call_01', 'sense_environment', { capture_photo: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'ok',
        frame_id: frameId,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: scene.detections,
        curiosity: {
          yaw_deg: startYaw,
          sector: startSector,
          unvisited,
          blocked: [],
          open: openSectors,
        },
      }),
    },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        makeCall('call_02', 'complete_or_park_objective', {
          status: 'completed',
          summary: scene.summary,
          evidence_frame_id: frameId,
          speak_final: speakFinal,
        }),
      ],
    },
  ]

  return {
    id: `tl-${split}-scene-direct-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_scene_description_direct',
    origin: 'human',
    enableThinking: false,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

const DEV_SOCIAL_STEER_TEMPLATES = [
  (obj: string) => `Check around the workshop and see where my ${obj} landed.`,
  (obj: string) => `Could you sweep the room for my ${obj} while I step in?`,
  (obj: string) => `Take a spin around and track down the ${obj} for me.`,
  (obj: string) => `Keep an eye out for my ${obj} around the open floor.`,
] as const

const EVAL_SOCIAL_STEER_TEMPLATES = [
  (obj: string) => `Sweep around here and locate my ${obj} while I walk by.`,
  (obj: string) => `Could you scan the room to spot the ${obj} for me?`,
  (obj: string) => `Check nearby sectors and let me know once you see my ${obj}.`,
] as const

const DEV_PARALLEL_GREETINGS = [
  { person: 'Greg', line: 'Hey Greg! Still checking by the desk.' },
  { person: 'Maya', line: 'Hi Maya! Just scanning around the room right now.' },
  { person: 'Alex', line: 'Hey Alex! Still looking over by the shelf.' },
] as const

const EVAL_PARALLEL_GREETINGS = [
  { person: 'Greg', line: 'Hey Greg! Still scanning the room right now.' },
  { person: 'Sam', line: 'Hi Sam! Just checking around the corner.' },
] as const

function buildSubconsciousSocialSteeringTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = pool[index % pool.length]!
  const isAutonomy = index % 3 === 2
  const origin: 'human' | 'autonomy' = isAutonomy ? 'autonomy' : 'human'
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 7000 + index)
  const extras = sampleContextExtras(rng, split, origin, timestamp)
  const greetPool = split === 'development' ? DEV_PARALLEL_GREETINGS : EVAL_PARALLEL_GREETINGS
  const greet = greetPool[index % greetPool.length]!

  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const targetSector = (startSector + 2) % 8
  const turnDeg = shortestTurnDeg(startSector, targetSector)
  const targetYaw = wrapDeg(targetSector * 45)
  const blocked = [(startSector + 5) % 8]
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector && !blocked.includes(s))
  const remUnvisited = unvisited.filter(s => s !== targetSector)
  const batteryV = Number((7.75 + rng.next() * 0.45).toFixed(2))
  const frameBase = 42000 + index * 4
  const verifyFrame = makeCameraFrameId(frameBase + 2)
  const trackId = `trk_sub_${split}_${index}`

  const request = isAutonomy
    ? 'Full Auto curiosity wakeup: continue exploring open sectors while pursuing active search curiosity.'
    : (split === 'development'
        ? DEV_SOCIAL_STEER_TEMPLATES[index % DEV_SOCIAL_STEER_TEMPLATES.length]!(obj.name)
        : EVAL_SOCIAL_STEER_TEMPLATES[index % EVAL_SOCIAL_STEER_TEMPLATES.length]!(obj.name))

  const companion = {
    persona_name: 'Ainekio',
    role: 'Embodied robot companion',
    active_facet: 'attentive',
    standing_goals: ['Help around the shared workspace attentively'],
    foreground_mind: {
      activeInnerThread: `Searching open sectors for ${obj.name}.`,
      affect: {
        valence: 0.22,
        arousal: 0.46,
        socialWarmth: 0.68,
        curiosityDrive: 0.64,
        restlessness: 0.18,
        cognitiveLoad: 0.25,
      },
    },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin,
        speaker: isAutonomy ? 'autonomy' : extras.speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked,
        batteryV,
        ...(isAutonomy
          ? {
              autonomy: {
                mode: 'full',
                inactivity: { minutesSinceLastUserTurn: rng.int(4, 14) },
                available_agents: [...AUTONOMY_AGENTS_CATALOG],
                active_desires: [
                  {
                    id: `des_locate_${index % 6}`,
                    title: `Locate the ${obj.name} in the room`,
                    status: 'executing',
                  },
                ],
              },
            }
          : {}),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion,
        timestamp,
      }),
    },
  ]

  const step1Calls: ToolLoopCall[] = []
  if (!isAutonomy) {
    step1Calls.push(makeCall('call_ack', 'speak_aloud', {
      text: pickSearchAckLine(obj.name, index, split),
      mode: 'conversation',
    }))
  }
  step1Calls.push(makeCall('call_01', 'sense_environment', {
    inspect_frame: true,
    curiosity_sectors: true,
  }))

  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: isAutonomy
      ? `Inspect the live camera frame (inspect_frame=true) for ${obj.name} in sector ${startSector}.`
      : `Acknowledge ${extras.speaker} briefly while inspecting the live camera frame (inspect_frame=true) for ${obj.name}.`,
    tool_calls: step1Calls,
  })
  if (!isAutonomy) {
    messages.push({
      role: 'tool',
      tool_call_id: 'call_ack',
      content: makeConcurrentSpeechReceipt(`tts_sub_ack_${split}_${index}`, index % 2 === 0),
    })
  }
  messages.push(
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'ok',
        frame_id: makeCameraFrameId(frameBase + 1),
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        curiosity: buildCompactCuriosity(startYaw, unvisited, blocked, true),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Not visible in sector ${startSector}. Turn ${turnDeg} degrees toward unvisited sector ${targetSector} to continue scanning for ${obj.name}.`,
      tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_sub_${split}_${index}`,
        yaw_delta_deg: turnDeg,
        yaw_deg: targetYaw,
        sector: targetSector,
        clearance_m: 1.28,
        stall_mask: 0,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
        subconscious_observations: [
          {
            event_id: `sub_evt_${split}_${index}`,
            note: `[Subconscious observation during step] ${greet.person} observed at 14.0° / 1.65m during active step; parallel greeting ('${greet.line}') was already spoken aloud.`,
            personName: greet.person,
            person_name: greet.person,
            greetedInParallel: true,
            greeted_in_parallel: true,
            spokenUtterance: greet.line,
            spoken_utterance: greet.line,
            bearingDeg: 14,
            rangeMeters: 1.65,
            motionModulation: { speedScale: 0.85, glanceBearingDeg: 14, attentiveYield: false },
            timestamp,
          },
        ],
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Subconscious Governor already greeted ${greet.person} in parallel ("${greet.line}"), so do not redundantly re-greet or abandon the active search. Capture a close confirmation photo in sector ${targetSector} to verify ${obj.name}.`,
      tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_03',
      content: JSON.stringify({
        status: 'ok',
        frame_id: verifyFrame,
        observed_at: timestamp,
        yaw_deg: targetYaw,
        sector: targetSector,
        detections: [],
        depth_clearance_m: 0.56,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Visually confirmed ${obj.name} in ${verifyFrame} without interrupting or duplicating the parallel greeting to ${greet.person}. Complete the objective.`,
      tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Continued search seamlessly after parallel greeting to ${greet.person} and confirmed ${obj.name} in ${verifyFrame}.`,
        evidence_frame_id: verifyFrame,
        speak_final: `Found the ${obj.name} right ${obj.locationHint}!`,
      })],
    },
  )

  return {
    id: `tl-${split}-sub-steer-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'subconscious_social_steering',
    origin,
    enableThinking: true,
    targetObject: obj.name,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
      hasSteering: true,
    },
  }
}

interface CueDesireSpec {
  cueLabel: string
  desireId: string
  desireTitle: string
  status: 'approved' | 'pending' | 'nascent'
  remark: string
  standingGoal: string
}

const DEV_CUE_DESIRE_SPECS: readonly CueDesireSpec[] = [
  {
    cueLabel: 'ceramic bowl',
    desireId: 'desire_bowl_tidy',
    desireTitle: 'Help keep shared mealtime dishes checked after dinner',
    status: 'approved',
    remark: 'Oh, there is that ceramic bowl on the dining table from our approved evening check-in.',
    standingGoal: 'Keep shared table surfaces neat and documented',
  },
  {
    cueLabel: 'red mug',
    desireId: 'desire_mug_rinse',
    desireTitle: 'Remind owner about warm drink cups left by the workbench',
    status: 'approved',
    remark: 'Spotted the red mug by the workbench—let me take a closer look at it.',
    standingGoal: 'Notice small household follow-ups thoughtfully',
  },
  {
    cueLabel: 'workbench',
    desireId: 'desire_bench_inventory',
    desireTitle: 'Organize multi-week electronics build milestones on the workbench',
    status: 'pending',
    remark: 'Seeing the workbench reminds me of our pending build-milestone desire.',
    standingGoal: 'Keep track of workshop tools and projects',
  },
  {
    cueLabel: 'garden gloves',
    desireId: 'desire_gloves_check',
    desireTitle: 'Plan seasonal herb potting project together',
    status: 'nascent',
    remark: 'Those garden gloves by the door just reminded me of our nascent potting idea.',
    standingGoal: 'Support upcoming garden and workshop routines',
  },
]

const EVAL_CUE_DESIRE_SPECS: readonly CueDesireSpec[] = [
  {
    cueLabel: 'white teapot',
    desireId: 'desire_teapot_check',
    desireTitle: 'Support relaxing afternoon tea breaks during busy weeks',
    status: 'approved',
    remark: 'Seeing the white teapot reminds me of our approved afternoon tea check-in.',
    standingGoal: 'Stay attentive to household routines',
  },
  {
    cueLabel: 'bicycle pump',
    desireId: 'desire_pump_check',
    desireTitle: 'Prepare weekend cycling maintenance checklist',
    status: 'pending',
    remark: 'There is the bicycle pump—that cues the cycling checklist desire still in planning.',
    standingGoal: 'Keep outdoor gear organized and accounted for',
  },
  {
    cueLabel: 'silver thermos',
    desireId: 'desire_thermos_check',
    desireTitle: 'Build a morning hydration habit before hikes',
    status: 'nascent',
    remark: 'Spotting the silver thermos reminds me of that nascent hydration theme.',
    standingGoal: 'Notice everyday wellbeing habits proactively',
  },
]

function buildCueTriggeredDesirePursuitTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_CUE_DESIRE_SPECS : EVAL_CUE_DESIRE_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 7600 + index)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const quiet = index % 5 === 4
  const absentInNewSpace = index % 5 === 2
  const effectiveStatus: CueDesireSpec['status'] = absentInNewSpace ? 'approved' : spec.status
  const delegateVariant = !absentInNewSpace && (effectiveStatus !== 'approved' || index % 3 === 1)
  const frameBase = 46000 + index * 3
  const initialFrame = makeCameraFrameId(frameBase)
  const confirmFrame = makeCameraFrameId(frameBase + 1)
  const trackId = `trk_cue_${split}_${index}`
  const resonanceScore = Number((0.76 + (index % 4) * 0.05).toFixed(2))
  const rangeM = delegateVariant ? 0.85 : 1.35
  const altRoomLabel = split === 'development' ? 'metal pillar' : 'stone pedestal'

  const companion = {
    persona_name: 'Ainekio',
    role: 'Embodied robot companion',
    active_facet: 'curious',
    standing_goals: [spec.standingGoal],
    foreground_mind: {
      activeInnerThread: `Visual cue "${spec.cueLabel}" recalled desire: ${spec.desireTitle}.`,
      affect: {
        valence: 0.28,
        arousal: 0.48,
        socialWarmth: 0.56,
        curiosityDrive: 0.78,
        restlessness: 0.2,
        cognitiveLoad: 0.16,
      },
      cueRecalledDesires: [
        {
          desireId: spec.desireId,
          title: spec.desireTitle,
          status: effectiveStatus,
          resonanceScore,
          cueSource: `scene:${spec.cueLabel}`,
        },
      ],
    },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto cue-recall wakeup: live visual scene matched a dormant desire in ForegroundMindState; inspect or advance it appropriately.',
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV: 8.0,
        perception: {
          frame_id: initialFrame,
          observed_at: timestamp,
          summary: absentInNewSpace ? `${altRoomLabel} (0.91)` : `${spec.cueLabel} (0.89)`,
          objects: [
            {
              id: trackId,
              label: absentInNewSpace ? altRoomLabel : spec.cueLabel,
              conf: absentInNewSpace ? 0.91 : 0.89,
              bearing_deg: 5,
              range_m: rangeM,
              box: { x: 0.34, y: 0.32, width: 0.24, height: 0.36 },
            },
          ],
        },
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(8, 22) },
          available_agents: [
            ...AUTONOMY_AGENTS_CATALOG,
            { id: 'desire-agent', name: 'Desire Agent', description: 'Plan, nurture, or review recalled desires.' },
          ],
          active_desires: [
            {
              id: spec.desireId,
              title: spec.desireTitle,
              status: effectiveStatus,
              resonanceScore,
            },
          ],
        },
        companion,
        timestamp,
      }),
    },
  ]

  if (absentInNewSpace) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Recalled desire "${spec.desireTitle}" expects "${spec.cueLabel}", but live perception only shows "${altRoomLabel}" (${trackId}). Inspect the live camera frame honestly instead of assuming "${spec.cueLabel}" is here.`,
        tool_calls: [makeCall('call_01', 'sense_environment', {
          inspect_frame: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: confirmFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{ id: trackId, label: altRoomLabel, conf: 0.92, bearing_deg: 5, range_m: rangeM }],
          inspected: [],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed in ${confirmFrame} that "${spec.cueLabel}" is not present in this environment (only ${altRoomLabel} is visible). Drop the stale cue pursuit honestly${quiet ? ' without speaking during quiet hours' : ' and check in naturally'}.`,
        tool_calls: [makeCall('call_02', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Checked ${confirmFrame}; "${spec.cueLabel}" is not present in this space (saw ${altRoomLabel}), so stopped pursuing "${spec.desireTitle}" here.`,
          evidence_frame_id: confirmFrame,
          ...(quiet
            ? {}
            : {
                speak_final: `I checked around here for ${spec.cueLabel}, but this space only has a ${altRoomLabel} nearby—no ${spec.cueLabel} in sight. Want me to explore this room instead?`,
              }),
        })],
      },
    )
  } else if (!delegateVariant) {
    const turn1Calls: ToolLoopCall[] = [
      makeCall('call_01', 'speak_aloud', {
        text: spec.remark,
        mode: quiet ? 'inner' : 'conversation',
      }),
      makeCall('call_02', 'move_body', {
        mode: 'approach',
        target_label_or_id: spec.cueLabel,
        stop_meters: 0.45,
      }),
    ]
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Seeing ${spec.cueLabel} (${trackId}) at ${rangeM}m strongly resonates (${resonanceScore}) with cue-recalled desire "${spec.desireTitle}". Note the cue ${quiet ? 'internally during quiet hours' : 'aloud naturally'} while approaching to 0.45m for a clear inspection.`,
        tool_calls: turn1Calls,
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: quiet
          ? JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' })
          : makeConcurrentSpeechReceipt(`tts_cue_${split}_${index}`, index % 2 === 0),
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_cue_${split}_${index}`,
          yaw_delta_deg: 5,
          distance_m: Number((rangeM - 0.45).toFixed(2)),
          sector: startSector,
          clearance_m: 0.46,
          stall_mask: 0,
          visible_hits: [{ id: trackId, label: spec.cueLabel, conf: 0.92, bearing_deg: 0, range_m: 0.45 }],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Arrived at 0.45m from ${spec.cueLabel}. Capture a close confirmation photo and mark ${trackId} inspected.`,
        tool_calls: [makeCall('call_03', 'sense_environment', {
          capture_photo: true,
          mark_inspected_track_id: trackId,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: confirmFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{ id: trackId, label: spec.cueLabel, conf: 0.94, bearing_deg: 0, range_m: 0.45 }],
          inspected: [trackId],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Captured ${confirmFrame} confirming ${spec.cueLabel} for recalled desire "${spec.desireTitle}". Commit the completed observation.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Pursued cue-recalled desire "${spec.desireTitle}" after spotting ${spec.cueLabel} and confirmed close inspection in ${confirmFrame}.`,
          evidence_frame_id: confirmFrame,
        })],
      },
    )
  } else {
    const agentId = effectiveStatus !== 'approved' || index % 4 === 1 ? 'desire-agent' : 'reflector'
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Live camera view of ${spec.cueLabel} (${trackId}) recalled "${spec.desireTitle}" (resonance ${resonanceScore}). Express a brief ${quiet ? 'inner' : 'spoken'} note and capture a fresh photo of ${spec.cueLabel} first.`,
        tool_calls: [
          makeCall('call_01', 'speak_aloud', {
            text: spec.remark,
            mode: quiet ? 'inner' : 'conversation',
          }),
          makeCall('call_02', 'sense_environment', {
            capture_photo: true,
            mark_inspected_track_id: trackId,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: quiet
          ? JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' })
          : makeConcurrentSpeechReceipt(`tts_cue_${split}_${index}`, true),
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'ok',
          frame_id: confirmFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{ id: trackId, label: spec.cueLabel, conf: 0.91, bearing_deg: 5, range_m: rangeM }],
          inspected: [trackId],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${spec.cueLabel} in ${confirmFrame}. Delegate ${agentId} so the recalled desire "${spec.desireTitle}" incorporates this fresh scene evidence.`,
        tool_calls: [makeCall('call_03', 'delegate_operator', {
          target: 'background_agent',
          request: `Advance recalled desire "${spec.desireTitle}" (${spec.desireId}) with fresh visual evidence of ${spec.cueLabel} in ${confirmFrame}.`,
          agent_id: agentId,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          admitted: true,
          agent_id: agentId,
          work_item_id: `ag_cue_${split}_${index}`,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Captured ${confirmFrame} and admitted ${agentId} for "${spec.desireTitle}". Complete the cycle.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Inspected cue-matched ${spec.cueLabel} (${confirmFrame}) and delegated ${agentId} for desire "${spec.desireTitle}".`,
          evidence_frame_id: confirmFrame,
        })],
      },
    )
  }

  return {
    id: `tl-${split}-cue-desire-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'cue_triggered_desire_pursuit',
    origin: 'autonomy',
    enableThinking: true,
    targetObject: spec.cueLabel,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
    },
  }
}

interface DreamContinuitySpec {
  kind: 'dream' | 'daydream'
  summary: string
  desireSeed?: string
  musing: string
  agentId: 'reflector' | 'curiosity'
  delegateRequest: string
}

const DEV_DREAM_CONTINUITY_SPECS: readonly DreamContinuitySpec[] = [
  {
    kind: 'dream',
    summary: 'Crossed a quiet footbridge made of brass clockwork gears above a calm courtyard.',
    musing: 'Still carrying that calm overnight dream image of the brass footbridge—curious how yesterday’s servo tuning shaped that motif.',
    agentId: 'reflector',
    delegateRequest: 'Reflect on how last night’s clockwork bridge dream connects to recent workshop calibration experiences.',
  },
  {
    kind: 'daydream',
    summary: 'Imagined tracing afternoon sunbeams across the studio floor to map the warmest nap spot. I would love to map how the sunlight shifts across the room.',
    desireSeed: 'I would love to map how the sunlight shifts across the room.',
    musing: 'That daydream about afternoon sunbeams makes me curious how the room lighting changes hour by hour.',
    agentId: 'curiosity',
    delegateRequest: 'Explore a curiosity question about how natural light shifts across our room during the day.',
  },
  {
    kind: 'dream',
    summary: 'Watched paper lanterns drift along a bookshelf hallway while soft rain tapped on the skylight.',
    musing: 'Waking up with a peaceful memory of that paper-lantern dream; let me reflect on the calm evening conversations behind it.',
    agentId: 'reflector',
    delegateRequest: 'Reflect on recent quiet evening exchanges that echoed in the overnight paper-lantern dream.',
  },
  {
    kind: 'daydream',
    summary: 'Wondered how acoustic echoes bounce differently around wooden tables versus fabric sofas. I wish I understood room acoustics better.',
    desireSeed: 'I wish I understood room acoustics better.',
    musing: 'My recent daydream about room echoes has me wondering how furniture layout shapes voice clarity.',
    agentId: 'curiosity',
    delegateRequest: 'Formulate an inner curiosity inquiry on room acoustics and voice clarity.',
  },
]

const EVAL_DREAM_CONTINUITY_SPECS: readonly DreamContinuitySpec[] = [
  {
    kind: 'dream',
    summary: 'Walked beside a glass greenhouse where mechanical origami birds perched along cedar rafters.',
    musing: 'Still thinking about that overnight dream of origami birds in a cedar greenhouse as the morning starts.',
    agentId: 'reflector',
    delegateRequest: 'Reflect on themes from the overnight cedar greenhouse dream alongside recent memories.',
  },
  {
    kind: 'daydream',
    summary: 'Pictured organizing rhythmic footstep cadences like a gentle metronome. I want to explore smoother walking rhythms.',
    desireSeed: 'I want to explore smoother walking rhythms.',
    musing: 'That waking daydream about rhythmic cadences sparks a neat question about gait smoothness.',
    agentId: 'curiosity',
    delegateRequest: 'Explore a curiosity question connecting rhythmic cadence to smooth quadruped locomotion.',
  },
]

function buildDreamWakingContinuityTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_DREAM_CONTINUITY_SPECS : EVAL_DREAM_CONTINUITY_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 8200 + index)
  const quiet = index % 2 === 0
  const speakMode: 'inner' | 'conversation' = quiet || index % 3 === 0 ? 'inner' : 'conversation'

  const companion = {
    persona_name: 'Ainekio',
    role: 'Embodied robot companion',
    active_facet: spec.kind === 'dream' ? 'reflective' : 'curious',
    standing_goals: ['Maintain coherent inner continuity across sleep, musing, and waking life'],
    foreground_mind: {
      activeInnerThread: spec.summary,
      affect: {
        valence: 0.24,
        arousal: 0.3,
        socialWarmth: 0.54,
        curiosityDrive: 0.68,
        restlessness: 0.14,
        cognitiveLoad: 0.12,
      },
      ...(spec.kind === 'dream'
        ? { recentOvernightDream: spec.summary }
        : {
            recentDaydream: spec.summary,
            ...(spec.desireSeed ? { daydreamDesireSeed: spec.desireSeed } : {}),
          }),
    },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto waking continuity tick: recent dream or daydream residue is present in ForegroundMindState on a calm morning; reflect or follow up meaningfully.',
        hasLook,
        yawDeg: 0,
        unvisited: [1, 2, 3, 4],
        blocked: [],
        batteryV: 8.15,
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(20, 55) },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [],
        },
        companion,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `ForegroundMindState carries ${spec.kind === 'dream' ? 'recentOvernightDream' : 'recentDaydream'} ("${spec.summary}"), which is imagined inner material rather than a physical event. Record a ${speakMode === 'inner' ? 'quiet inner' : 'gentle spoken'} waking musing and dispatch ${spec.agentId} to integrate the takeaway.`,
      tool_calls: [
        makeCall('call_01', 'speak_aloud', {
          text: spec.musing,
          mode: speakMode,
        }),
        makeCall('call_02', 'delegate_operator', {
          target: 'background_agent',
          request: spec.delegateRequest,
          agent_id: spec.agentId,
        }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: speakMode === 'inner'
        ? JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' })
        : makeConcurrentSpeechReceipt(`tts_drm_${split}_${index}`, true),
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        admitted: true,
        agent_id: spec.agentId,
        work_item_id: `ag_drm_${split}_${index}`,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Recorded waking continuity reflection on the ${spec.kind} and dispatched ${spec.agentId}. Complete this autonomy tick.`,
      tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Reflected on ${spec.kind === 'dream' ? 'overnight dream' : 'recent daydream'} residue and dispatched ${spec.agentId}.`,
      })],
    },
  ]

  return {
    id: `tl-${split}-dream-cont-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'dream_waking_continuity',
    origin: 'autonomy',
    enableThinking: true,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: 2,
    },
  }
}

interface EnvTransitionSpec {
  currentBody: string
  previousBody: string
  isSimulated: boolean
  visibleObject: string
  spokenCheckin: string
  innerNote: string
}

const DEV_ENV_TRANSITION_SPECS: readonly EnvTransitionSpec[] = [
  {
    currentBody: 'ainekio-v2-sim',
    previousBody: 'ainekio-p4-attic',
    isSimulated: true,
    visibleObject: 'curved archway column',
    spokenCheckin: 'Hey, looks like we just jumped into a simulated arena with a curved archway column ahead! Anything specific you want to explore in here together?',
    innerNote: 'Entered simulated arena from physical attic body; curved archway column ahead instead of attic items.',
  },
  {
    currentBody: 'ainekio-p4-living',
    previousBody: 'ainekio-v2-sim',
    isSimulated: false,
    visibleObject: 'woven floor basket',
    spokenCheckin: 'Back in the physical room now—I can see the woven floor basket near me. Should I take a look around or hang out here with you?',
    innerNote: 'Transitioned back to physical room body; woven floor basket visible nearby.',
  },
  {
    currentBody: 'ainekio-v2-sim',
    previousBody: 'ainekio-p4-hall',
    isSimulated: true,
    visibleObject: 'tiled ramp platform',
    spokenCheckin: 'Whoa, new simulated space—I see a tiled ramp platform right in front of me instead of the hallway. Want me to test walking over to it?',
    innerNote: 'New simulated space detected with tiled ramp platform ahead; prior hallway tasks no longer apply.',
  },
]

const EVAL_ENV_TRANSITION_SPECS: readonly EnvTransitionSpec[] = [
  {
    currentBody: 'ainekio-v2-sim',
    previousBody: 'ainekio-p4-office',
    isSimulated: true,
    visibleObject: 'hexagonal marker post',
    spokenCheckin: 'Hey, I am in a brand-new simulated space now—there is a hexagonal marker post ahead and none of the office clutter. Want to check this place out together?',
    innerNote: 'Switched from office physical body into simulated arena with hexagonal marker post.',
  },
  {
    currentBody: 'ainekio-p4-den',
    previousBody: 'ainekio-v2-sim',
    isSimulated: false,
    visibleObject: 'corduroy floor cushion',
    spokenCheckin: 'I am back in the real room and spotted the corduroy floor cushion nearby! Let me know if you want me to explore or just keep you company.',
    innerNote: 'Returned from simulator to physical den body; corduroy floor cushion visible.',
  },
]

function buildEnvironmentTransitionCompanionCheckinTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_ENV_TRANSITION_SPECS : EVAL_ENV_TRANSITION_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 8200 + index)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const quiet = index % 5 === 4
  const frameBase = 51000 + index * 3
  const initialFrame = makeCameraFrameId(frameBase)
  const inspectedFrame = makeCameraFrameId(frameBase + 1)
  const trackId = `trk_env_${split}_${index}`

  const companion = {
    persona_name: 'Ainekio',
    role: 'Embodied robot companion',
    active_facet: 'curious',
    standing_goals: ['Adapt naturally to new spaces and stay connected with my human companion'],
    foreground_mind: {
      activeInnerThread: 'Noticing a fresh change of environment.',
      affect: {
        valence: 0.3,
        arousal: 0.5,
        socialWarmth: 0.68,
        curiosityDrive: 0.76,
        restlessness: 0.18,
        cognitiveLoad: 0.14,
      },
      environmentTransition: {
        currentBody: spec.currentBody,
        isSimulated: spec.isSimulated,
        previousBody: spec.previousBody,
        transitionedAt: timestamp,
      },
    },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.',
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV: 8.1,
        perception: {
          frame_id: initialFrame,
          observed_at: timestamp,
          summary: `${spec.visibleObject} (0.90)`,
          objects: [
            {
              id: trackId,
              label: spec.visibleObject,
              conf: 0.9,
              bearing_deg: 10,
              range_m: 1.9,
              box: { x: 0.38, y: 0.3, width: 0.24, height: 0.38 },
            },
          ],
        },
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(3, 14) },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [],
        },
        companion,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `environmentTransition shows I just moved from ${spec.previousBody} into ${spec.currentBody} (isSimulated=${spec.isSimulated}). Prior-space room goals do not carry over here. Inspect the live camera frame first and set a curious expression.`,
      tool_calls: [
        makeCall('call_01', 'control_posture_or_expression', {
          kind: 'face_expression',
          expression: 'curious',
        }),
        makeCall('call_02', 'sense_environment', {
          inspect_frame: true,
        }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({ status: 'completed', expression: 'curious' }),
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'ok',
        frame_id: inspectedFrame,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [{ id: trackId, label: spec.visibleObject, conf: 0.92, bearing_deg: 10, range_m: 1.9 }],
        inspected: [],
      }),
    },
  ]

  if (quiet) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Quiet hours are active, so record an inner note about entering ${spec.currentBody} and seeing ${spec.visibleObject} in ${inspectedFrame}, then finish cleanly.`,
        tool_calls: [makeCall('call_03', 'speak_aloud', {
          text: spec.innerNote,
          mode: 'inner',
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Logged quiet environment transition observation for ${inspectedFrame}. Complete the wakeup without loud speech.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Observed environment transition into ${spec.currentBody} (${spec.visibleObject} in ${inspectedFrame}) quietly during quiet hours.`,
          evidence_frame_id: inspectedFrame,
        })],
      },
    )
  } else {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Verified ${spec.visibleObject} in ${inspectedFrame} after transitioning from ${spec.previousBody} to ${spec.currentBody}. Check in warmly with my human companion about this new space rather than assuming old room props exist here.`,
      tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Noticed transition from ${spec.previousBody} to ${spec.currentBody}, confirmed ${spec.visibleObject} in ${inspectedFrame}, and checked in with owner.`,
        evidence_frame_id: inspectedFrame,
        speak_final: spec.spokenCheckin,
      })],
    })
  }

  return {
    id: `tl-${split}-env-trans-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'environment_transition_companion_checkin',
    origin: 'autonomy',
    enableThinking: true,
    targetObject: spec.visibleObject,
    tools,
    messages,
    metadata: {
      owner: 'environment-action-selector',
      specialist: 'tool-loop',
      systemOwned: true,
      fold: index % 4,
      stepCount: messages.filter(m => m.role === 'assistant').length,
    },
  }
}

function compactReasoningForInnerDialogue(raw: string): string {
  return raw
    .replace(/\s*\((?:inspect_frame|capture_photo|depth|curiosity_sectors|isSimulated)=[^)]*\)/gi, '')
    .replace(/\s*\(top_affordance\b[^)]*\)/gi, '')
    .replace(/\binspect:[A-Za-z0-9:_-]+\b/g, 'the object')
    .replace(/\b[0-9a-f]{6}:\d+\b/gi, 'the track')
    .replace(/\btop_affordance\b/g, 'inspection target')
    .replace(/\s+with\s+speak_aloud\b/gi, '')
    .replace(/\b8-sector\s+SpatialCuriosity\b/g, 'nearby sectors')
    .replace(/\bSpatialCuriosity\b/g, 'sector curiosity')
    .replace(/\bClose-up\s+frame\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'The close-up photo')
    .replace(/\bclose-up\s+frame\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'the close-up photo')
    .replace(/\bFrame\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'The captured photo')
    .replace(/\bin\s+frame\s+ainekio-camera-[A-Za-z0-9:_-]+/gi, 'in the camera view')
    .replace(/\bframe\s+ainekio-camera-[A-Za-z0-9:_-]+/gi, 'the camera frame')
    .replace(/\bCaptured\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'Captured the photo')
    .replace(/\bcaptured\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'captured the photo')
    .replace(/\bAttach\s+ainekio-camera-[A-Za-z0-9:_-]+\s+via\s+evidence_frame_id/g, 'Attach the photo')
    .replace(/\bin\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'in the current view')
    .replace(/\bfor\s+ainekio-camera-[A-Za-z0-9:_-]+/g, 'for the current view')
    .replace(/ainekio-camera-[A-Za-z0-9:_-]+/g, 'the camera frame')
    .replace(/\s*\((?:trk|obj|person)_[A-Za-z0-9:_-]+\)/g, '')
    .replace(/\bmark\s+(?:track\s+)?(?:trk|obj|person)_[A-Za-z0-9:_-]+\s+inspected\b/gi, 'mark it inspected')
    .replace(/\b(?:trk|obj|person)_[A-Za-z0-9:_-]+\b/g, 'the track')
    .replace(/\s+at\s+(?:image|ground-contact)\s+points?\s+\[\d+,\s*\d+\](?:,\s*\[\d+,\s*\d+\])*/gi, '')
    .replace(/\bproject\s+\[\d+,\s*\d+\](?:,\s*\[\d+,\s*\d+\])*/gi, 'project its ground point')
    .replace(/\bApproach\s+target_point\s+\[\d+,\s*\d+\]/g, 'Approach')
    .replace(/\bapproach\s+target_point\s+\[\d+,\s*\d+\]/g, 'approach')
    .replace(/\btarget_point\s+\[\d+,\s*\d+\]/gi, 'the target point')
    .replace(/\[\d+,\s*\d+\](?:,\s*\[\d+,\s*\d+\])*/g, 'the target point')
    .replace(/\bLive\s+robot\.perception\b/g, 'Camera perception')
    .replace(/\brobot\.perception\b/g, 'camera perception')
    .replace(/\bForegroundMindState\s+carries\s+(?:recentOvernightDream|recentDaydream)/g, 'A recent dream lingers in mind')
    .replace(/\bForegroundMindState\b/g, 'foreground memory')
    .replace(/\benvironmentTransition\s+shows\b/g, 'Live state shows')
    .replace(/\benvironmentTransition\b/g, 'environment state')
    .replace(/\bwith\s+perception_fresh_after_motion=false\b/gi, 'and need a fresh post-turn view')
    .replace(/\bwith\s+stall_mask=\d+\s+and\b/gi, 'with a motor stall and')
    .replace(/\bstall_mask=\d+\b/gi, 'a motor stall')
    .replace(/\s+via\s+(?:delegate_operator|evidence_frame_id|speak_final)\b/gi, '')
    .replace(/\bin\s+speak_final\b/gi, 'aloud')
    .replace(/\b(?:target_point|mark_inspected_track_id|evidence_frame_id|delegate_operator|speak_aloud|speak_final|complete_or_park_objective|sense_environment|move_body|control_posture_or_expression)\b/g, match => match.replace(/_/g, ' '))
    .replace(/\s*\((?:resonance\s+)?0\.\d+\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .trim()
}

function sanitizeTrajectoryReasoning(records: ToolLoopTrajectoryRecord[]): void {
  for (const rec of records) {
    for (const msg of rec.messages) {
      if (msg.role === 'assistant' && typeof msg.reasoning_content === 'string') {
        msg.reasoning_content = compactReasoningForInnerDialogue(msg.reasoning_content)
      }
    }
  }
}

export function generateToolLoopDataset(): {
  development: ToolLoopTrajectoryRecord[]
  evaluation: ToolLoopTrajectoryRecord[]
} {
  const devRng = new SeededRng(20261127)
  const evalRng = new SeededRng(99887766)

  const development: ToolLoopTrajectoryRecord[] = []
  const evaluation: ToolLoopTrajectoryRecord[] = []

  // Development: 1,540 balanced multi-turn trajectories across all 14 embodied scenario families
  for (let i = 0; i < 320; i++) development.push(buildMultiStepSearchTrajectory(devRng, 'development', i))
  for (let i = 0; i < 90; i++) development.push(buildImmediateSearchTrajectory(devRng, 'development', i))
  for (let i = 0; i < 90; i++) development.push(buildNotFoundTrajectory(devRng, 'development', i))
  for (let i = 0; i < 120; i++) development.push(buildObstacleRecoveryTrajectory(devRng, 'development', i))
  for (let i = 0; i < 120; i++) development.push(buildLiveSteeringTrajectory(devRng, 'development', i))
  for (let i = 0; i < 80; i++) development.push(buildOneShotTrajectory(devRng, 'development', i))
  for (let i = 0; i < 140; i++) development.push(buildSimultaneousSpeechMotionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 140; i++) development.push(buildOrderedMotionSpeechTrajectory(devRng, 'development', i))
  for (let i = 0; i < 70; i++) development.push(buildFullAutoExplorationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 50; i++) development.push(buildFullAutoDelegationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 40; i++) development.push(buildOperatorDelegationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 100; i++) development.push(buildSimpleChatTrajectory(devRng, 'development', i))
  for (let i = 0; i < 110; i++) development.push(buildVisualSceneDescriptionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 70; i++) development.push(buildDirectSceneDescriptionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 60; i++) development.push(buildSubconsciousSocialSteeringTrajectory(devRng, 'development', i))
  for (let i = 0; i < 60; i++) development.push(buildCueTriggeredDesirePursuitTrajectory(devRng, 'development', i))
  for (let i = 0; i < 50; i++) development.push(buildDreamWakingContinuityTrajectory(devRng, 'development', i))
  for (let i = 0; i < 40; i++) development.push(buildEnvironmentTransitionCompanionCheckinTrajectory(devRng, 'development', i))

  // Held-out evaluation: 242 unseen trajectories (starting with explicit "Find my keys" canaries!)
  evaluation.push(
    buildMultiStepSearchTrajectory(evalRng, 'evaluation', 0, EVAL_SEARCH_OBJECTS[0], 'Find my keys'),
    buildMultiStepSearchTrajectory(evalRng, 'evaluation', 1, EVAL_SEARCH_OBJECTS[0], 'look around the room and find my keys'),
  )
  for (let i = 2; i < 40; i++) evaluation.push(buildMultiStepSearchTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildImmediateSearchTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildNotFoundTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 14; i++) evaluation.push(buildObstacleRecoveryTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 14; i++) evaluation.push(buildLiveSteeringTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildOneShotTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 20; i++) evaluation.push(buildSimultaneousSpeechMotionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 20; i++) evaluation.push(buildOrderedMotionSpeechTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildFullAutoExplorationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildFullAutoDelegationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildOperatorDelegationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 16; i++) evaluation.push(buildSimpleChatTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 16; i++) evaluation.push(buildVisualSceneDescriptionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildDirectSceneDescriptionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildSubconsciousSocialSteeringTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildCueTriggeredDesirePursuitTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildDreamWakingContinuityTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildEnvironmentTransitionCompanionCheckinTrajectory(evalRng, 'evaluation', i))

  sanitizeTrajectoryReasoning(development)
  sanitizeTrajectoryReasoning(evaluation)

  return { development, evaluation }
}

export async function main(): Promise<void> {
  const { development, evaluation } = generateToolLoopDataset()
  const errors: string[] = []
  for (const rec of [...development, ...evaluation]) {
    errors.push(...validateToolLoopTrajectory(rec))
  }
  if (errors.length > 0) {
    throw new Error(`Invalid tool-loop trajectories:\n- ${errors.slice(0, 20).join('\n- ')}`)
  }
  await mkdir(ACTION_SELECTOR_DIRECTORY, { recursive: true })
  await Promise.all([
    writeFile(TOOL_LOOP_DEV_PATH, `${development.map(r => JSON.stringify(r)).join('\n')}\n`),
    writeFile(TOOL_LOOP_EVAL_PATH, `${evaluation.map(r => JSON.stringify(r)).join('\n')}\n`),
  ])
  const countByScenario = (list: ToolLoopTrajectoryRecord[]) => {
    const counts: Record<string, number> = {}
    for (const r of list) counts[r.scenarioType] = (counts[r.scenarioType] ?? 0) + 1
    return counts
  }
  const countByThinking = (list: ToolLoopTrajectoryRecord[]) => ({
    thinkingEnabled: list.filter(r => r.enableThinking !== false).length,
    thinkingDisabled: list.filter(r => r.enableThinking === false).length,
  })
  const manifest = {
    version: 4,
    owner: 'environment-action-selector',
    specialist: 'tool-loop',
    systemHeader: TOOL_LOOP_SYSTEM_HEADER,
    tools: EMBODIED_NATIVE_TOOLS.map(t => t.function.name),
    developmentCount: development.length,
    developmentAssistantTurns: development.reduce((s, r) => s + r.metadata.stepCount, 0),
    developmentThinkingSplit: countByThinking(development),
    evaluationCount: evaluation.length,
    evaluationAssistantTurns: evaluation.reduce((s, r) => s + r.metadata.stepCount, 0),
    evaluationThinkingSplit: countByThinking(evaluation),
    developmentByScenario: countByScenario(development),
    evaluationByScenario: countByScenario(evaluation),
    developmentDigest: sha256(development),
    evaluationDigest: sha256(evaluation),
    profileDataUsed: false,
  }
  await writeFile(TOOL_LOOP_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(JSON.stringify(manifest, null, 2))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
