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

const HUMAN_SPEAKERS = ['Ainekio', 'user', 'Alex', 'Maya'] as const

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
  quietHours?: boolean
  bodyEvent?: Record<string, unknown>
  autonomy?: Record<string, unknown>
  parkedObjective?: { objectiveId: string; objective: string; nextHint?: string; evidenceFrameId?: string }
  recentDialogue?: Array<{ role: 'user' | 'assistant'; content: string }>
  recentInnerDialogue?: Array<{ type?: string; content: string; source?: string; timestamp?: string }>
  recalledMemories?: Array<string | Record<string, unknown>>
  timestamp: string
}): string {
  const currentSector = sectorOf(params.yawDeg)
  const blockedSet = new Set(params.blocked)
  const open = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !blockedSet.has(s) && s !== currentSector)
  const actions = params.hasLook
    ? ['sendText', 'faceExpression', 'requestMotion', 'look', 'stop', 'move', 'captureImage']
    : ['sendText', 'faceExpression', 'requestMotion', 'stop', 'move', 'captureImage']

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
      curiosity: {
        yaw_deg: params.yawDeg,
        sector: currentSector,
        unvisited: params.unvisited,
        blocked: params.blocked,
        ...(open.length ? { open } : {}),
      },
    },
    quiet_hours: {
      enabled: Boolean(params.quietHours),
      active: Boolean(params.quietHours),
    },
    ...(params.recentDialogue?.length ? { recent_dialogue: params.recentDialogue } : {}),
    ...(params.recentInnerDialogue?.length ? { recent_inner_dialogue: params.recentInnerDialogue } : {}),
    ...(params.recalledMemories?.length ? { recalled_memories: params.recalledMemories.slice(0, 3) } : {}),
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
  const firstTurnSector = (startSector + rng.pick([2, 6])) % 8 !== blockedSector
    ? (startSector + rng.pick([2, 6])) % 8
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

  // Step 1: fast detector-guided OWLv2 + curiosity scan in current sector (capture_photo=false -> zero full-frame VLM cost while scanning!)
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
    capture_photo: false,
    owlv2_queries: obj.queries,
    curiosity_sectors: true,
  }))
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: quietHours
      ? `Quiet hours are active, so skip mid-loop speech and start a fast OWLv2 detector scan (capture_photo=false) for ${obj.name} while reading 8-sector SpatialCuriosity.`
      : `Acknowledge ${extras.speaker}'s search request briefly with speak_aloud while starting a fast OWLv2 detector scan (capture_photo=false) for ${obj.name} and reading 8-sector SpatialCuriosity.`,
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
      curiosity: {
        unvisited: [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !visited.has(s)),
        blocked: [blockedSector],
        top_affordance: { kind: 'explore_sector', sector: firstTurnSector },
      },
    }),
  })

  const sweepPlan = sweepSteps === 1 ? [firstTurnSector] : [firstTurnSector, secondTurnSector]
  const hitRange = Number((0.95 + rng.next() * 0.75).toFixed(2))
  const hitBearing = rng.pick([-14, -8, 6, 11, 16])
  const hitConf = Number((0.36 + rng.next() * 0.28).toFixed(2))
  const trackId = `trk_${(index % 40) + 1}`
  // Exercise both immediate fresh post-turn perception and post-turn settled detector reads (perception_fresh_after_motion=false).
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
      reasoning_content: `No ${obj.name} in sector ${curSector}. Sector ${nextSec} is open and unvisited, so turn ${turnDeg} degrees to scan it.`,
      tool_calls: [makeCall(cTurn, 'move_body', {
        mode: 'relative_turn',
        degrees: turnDeg,
      })],
    })
    curSector = nextSec
    curYaw = wrapDeg(curSector * 45)
    visited.add(curSector)
    const remUnvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => !visited.has(s))
    const hitDetection = { id: trackId, label: obj.queries[0]!, conf: hitConf, bearing_deg: hitBearing, range_m: hitRange }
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
        visible_hits: !isStaleAfterTurn && isHit ? [hitDetection] : [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !isStaleAfterTurn,
        curiosity: { unvisited: remUnvisited, blocked: [blockedSector] },
      }),
    })

    if (isStaleAfterTurn) {
      const cSense = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Turned to sector ${curSector}, and post-turn detector perception has not settled yet (perception_fresh_after_motion=false). Read settled OWLv2 detections with capture_photo=false.`,
        tool_calls: [makeCall(cSense, 'sense_environment', { capture_photo: false })],
      })
      messages.push({
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: makeCameraFrameId(frameBase + 1 + sIdx),
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: isHit ? [hitDetection] : [],
          curiosity: { unvisited: remUnvisited, blocked: [blockedSector] },
        }),
      })
    }
  }

  // Mid-loop spoken sighting update + approach (suppressed during quiet_hours.active)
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
      target_label_or_id: obj.queries[0]!,
      stop_meters: 0.4,
    }))
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `OWLv2 detected ${obj.queries[0]} at ${hitRange}m in sector ${curSector} (conf ${hitConf}). Announce progress and approach to 0.4m for visual confirmation.`,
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
      reasoning_content: `OWLv2 detected ${obj.queries[0]} at ${hitRange}m in sector ${curSector} (conf ${hitConf}). Approach to 0.4m to confirm visually.`,
      tool_calls: [makeCall(cApproach, 'move_body', {
        mode: 'approach',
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
      visible_hits: [{ id: trackId, label: obj.queries[0]!, conf: Number(Math.min(0.95, hitConf + 0.25).toFixed(2)), bearing_deg: 2, range_m: 0.39 }],
      perception_observed_at: timestamp,
      perception_fresh_after_motion: true,
    }),
  })

  // Close-up photo verify + release OWLv2 search (single GPU VLM confirmation frame!)
  const cVerify = nextCallId()
  const verifyFrame = makeCameraFrameId(frameBase + 7)
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Arrived at 0.39m from ${obj.name}. Take a single close-up confirmation photo (capture_photo=true) and release OWLv2 search.`,
    tool_calls: [makeCall(cVerify, 'sense_environment', {
      capture_photo: true,
      release_search: true,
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
      search_released: true,
      depth_clearance_m: 0.41,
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

  const immStep1Calls: ToolLoopCall[] = []
  if (!quietHours) {
    immStep1Calls.push(makeCall('call_ack', 'speak_aloud', {
      text: pickSearchAckLine(obj.name, index + 1, split),
      mode: 'conversation',
    }))
  }
  immStep1Calls.push(makeCall('call_01', 'sense_environment', {
    capture_photo: false,
    owlv2_queries: obj.queries,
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
        ? `Quiet hours are active; run a fast OWLv2 detector check (capture_photo=false) for ${obj.name} ahead silently.`
        : `Acknowledge the search request briefly while running a fast OWLv2 detector check (capture_photo=false) for ${obj.name}.`,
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
        detections: [{ id: trackId, label: obj.queries[0]!, conf: 0.72, bearing_deg: 4, range_m: rangeM }],
        depth_clearance_m: rangeM + 0.1,
      }),
    },
  ]

  if (alreadyClose) {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `OWLv2 detected ${obj.name} right in front of me at ${rangeM}m. Capture a confirmation photo and release OWLv2 search.`,
      tool_calls: [makeCall('call_02', 'sense_environment', { capture_photo: true, release_search: true })],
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
        detections: [{ id: trackId, label: obj.queries[0]!, conf: 0.87, bearing_deg: 3, range_m: rangeM }],
        search_released: true,
      }),
    })
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Confirmed ${obj.name} at ${rangeM}m in ${verifyFrame} and released search. Finish and reply.`,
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
      reasoning_content: `OWLv2 detected ${obj.name} straight ahead at ${rangeM}m. Approach to 0.4m to confirm visually.`,
      tool_calls: [makeCall('call_02', 'move_body', {
        mode: 'approach',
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
        visible_hits: [{ id: trackId, label: obj.queries[0]!, conf: 0.86, bearing_deg: 0, range_m: 0.4 }],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
      }),
    })
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Reached ${obj.name}. Take a confirmation still (capture_photo=true) and release OWLv2 search.`,
      tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true, release_search: true })],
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
        detections: [{ id: trackId, label: obj.queries[0]!, conf: 0.89, bearing_deg: 0, range_m: 0.4 }],
        search_released: true,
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
  const blocked = [3, 4, 5]
  const remaining = [2, 6]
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
    capture_photo: false,
    owlv2_queries: obj.queries,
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
        yawDeg: 0,
        unvisited: [2, 6],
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
        ? `Quiet hours are active; run a fast OWLv2 detector scan (capture_photo=false) for ${obj.name} in sector 0 without mid-loop speech.`
        : `Acknowledge the search request with speak_aloud and run a fast OWLv2 detector scan (capture_photo=false) for ${obj.name} in sector 0.`,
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
        yaw_deg: 0,
        sector: 0,
        detections: [],
        curiosity: { unvisited: remaining, blocked },
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Not visible in sector 0. Turn +90 degrees to check open unvisited sector 2.`,
      tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: 90 })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_nf_${index}_1`,
        yaw_delta_deg: 90,
        yaw_deg: 90,
        sector: 2,
        clearance_m: 1.2,
        stall_mask: 0,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: { unvisited: [6], blocked },
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Still no hits in sector 2. Turn 180 degrees to inspect the last open unvisited sector 6.`,
      tool_calls: [makeCall('call_03', 'move_body', { mode: 'relative_turn', degrees: 180 })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_03',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_nf_${index}_2`,
        yaw_delta_deg: 180,
        yaw_deg: -90,
        sector: 6,
        clearance_m: 1.15,
        stall_mask: 0,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !staleSecondTurn,
        curiosity: { unvisited: [], blocked },
      }),
    },
  ]

  if (staleSecondTurn) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Turned to sector 6 with perception_fresh_after_motion=false. Read settled OWLv2 detections (capture_photo=false) before concluding.`,
        tool_calls: [makeCall('call_03b', 'sense_environment', { capture_photo: false })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03b',
        content: JSON.stringify({
          status: 'ok',
          frame_id: makeCameraFrameId(nfBase + 3),
          observed_at: timestamp,
          yaw_deg: -90,
          sector: 6,
          detections: [],
          curiosity: { unvisited: [], blocked },
        }),
      },
    )
  }

  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Checked all open sectors (0, 2, 6) with zero detections; sectors 3, 4, 5 are blocked. Release search before reporting honestly.`,
      tool_calls: [makeCall('call_04', 'sense_environment', { release_search: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_04',
      content: JSON.stringify({ status: 'ok', search_released: true, frame_id: makeCameraFrameId(nfBase + 3) }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Never claim found without evidence. Park the objective and report honestly where I searched.`,
      tool_calls: [makeCall('call_05', 'complete_or_park_objective', {
        status: 'parked',
        summary: `Searched open sectors 0, 2, and 6 for ${obj.name} with no OWLv2 detections; sectors 3-5 were blocked.`,
        next_hint: `Check another area or clear path toward sectors 3-5 for ${obj.name}.`,
        speak_final: `I checked every open direction around me and didn't spot your ${obj.name}. Want me to look in another room?`,
      })],
    },
  )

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
        reasoning_content: `Acknowledge the search request and run a fast OWLv2 + depth clearance check (capture_photo=false) first; sector 0 is flagged blocked.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 4, split),
            mode: 'conversation',
          }),
          makeCall('call_01', 'sense_environment', {
            capture_photo: false,
            owlv2_queries: obj.queries,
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
          detections: [{ id: `trk_obs_${index}`, label: obj.queries[0]!, conf: 0.55, bearing_deg: 18, range_m: 1.05 }],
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
        reasoning_content: `Clearance improved to 0.68m. Turn +45 degrees toward open sector 1 to clear the obstacle and reacquire ${obj.name}.`,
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
          visible_hits: [{ id: `trk_obs_${index}`, label: obj.queries[0]!, conf: 0.78, bearing_deg: -6, range_m: 0.62 }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Clear line of sight to ${obj.name} at 0.62m from open sector 1. Capture close confirmation and release search.`,
        tool_calls: [makeCall('call_04', 'sense_environment', { capture_photo: true, release_search: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_04',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_obs_${index}_2`,
          yaw_deg: 45,
          sector: 1,
          detections: [{ id: `trk_obs_${index}`, label: obj.queries[0]!, conf: 0.83, bearing_deg: -5, range_m: 0.62 }],
          search_released: true,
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
        reasoning_content: `Acknowledge the user and check the current camera view with OWLv2 (capture_photo=false) for ${obj.name}.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 5, split),
            mode: 'conversation',
          }),
          makeCall('call_01', 'sense_environment', {
            capture_photo: false,
            owlv2_queries: obj.queries,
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
          visible_hits: [{ id: `trk_dup_${index}`, label: obj.queries[0]!, conf: 0.77, bearing_deg: 3, range_m: 0.52 }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Pivoting to sector 6 spotted ${obj.name} at 0.52m. Confirm and release search.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true, release_search: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_dup_${index}_2`,
          yaw_deg: -90,
          sector: 6,
          detections: [{ id: `trk_dup_${index}`, label: obj.queries[0]!, conf: 0.85, bearing_deg: 2, range_m: 0.52 }],
          search_released: true,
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
      reasoning_content: `Acknowledge the search request and begin a fast OWLv2 detector search (capture_photo=false) for ${objA.name} with SpatialCuriosity.`,
      tool_calls: [
        makeCall('call_ack', 'speak_aloud', {
          text: pickSearchAckLine(objA.name, index + 3, split),
          mode: 'conversation',
        }),
        makeCall('call_01', 'sense_environment', {
          capture_photo: false,
          owlv2_queries: objA.queries,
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
        reasoning_content: `User steered to stop searching immediately. Release OWLv2 search and park cleanly without turning.`,
        tool_calls: [makeCall('call_02', 'sense_environment', { release_search: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({ status: 'ok', search_released: true }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Search released per user cancellation. Complete with parked status.`,
        tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
          status: 'parked',
          summary: `Cancelled ${objA.name} search per live user steering and released OWLv2 search.`,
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
          visible_hits: [{ id: `trk_st_${index}`, label: objA.queries[0]!, conf: 0.81, bearing_deg: 0, range_m: 0.48 }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Spotted ${objA.name} at 0.48m in the steered direction. Capture verification frame and release search.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true, release_search: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_2`,
          yaw_deg: turnDeg,
          sector: targetSector,
          detections: [{ id: `trk_st_${index}`, label: objA.queries[0]!, conf: 0.88, bearing_deg: 0, range_m: 0.48 }],
          search_released: true,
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
        reasoning_content: `User retargeted search via live_user_steering to ${objB.name}. Switch OWLv2 queries immediately with capture_photo=false.`,
        tool_calls: [makeCall('call_02', 'sense_environment', {
          capture_photo: false,
          owlv2_queries: objB.queries,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_2`,
          yaw_deg: 0,
          sector: 0,
          detections: [{ id: `trk_stb_${index}`, label: objB.queries[0]!, conf: 0.79, bearing_deg: -3, range_m: 0.55 }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `OWLv2 detected ${objB.name} right ahead at 0.55m. Capture a confirmation photo and release search.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true, release_search: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({ status: 'ok', frame_id: `f_st_${index}_3`, search_released: true }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${objB.name} in f_st_${index}_3 and released search; inform user.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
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
  const targetSector = rng.pick([1, 2, 6, 7])
  const turnDeg = shortestTurnDeg(0, targetSector)
  const objLabel = split === 'development'
    ? rng.pick(['potted plant', 'book stack', 'wooden stool', 'desk lamp', 'ceramic vase'])
    : rng.pick(['brass globe', 'woven basket', 'clay pitcher'])
  const trackId = `trk_auto_${index}`
  const frameId = `f_auto_${index}`
  const hasParked = rng.chance(0.2)
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.',
        hasLook,
        yawDeg: 0,
        unvisited: [targetSector, (targetSector + 2) % 8],
        blocked: [4],
        batteryV: 7.95,
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: { minutesSinceLastUserTurn: rng.int(6, 25) },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [
            {
              id: `desire_exp_${index % 5}`,
              title: 'Explore unfamiliar corners of the room',
              status: 'active',
              description: `Check unvisited sector ${targetSector} when the room is calm.`,
            },
          ],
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
      reasoning_content: `Sector ${targetSector} is open and unvisited. Turn ${turnDeg} degrees to explore it.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
      tool_calls: [makeCall('call_01', 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_auto_${index}_1`,
        yaw_delta_deg: turnDeg,
        yaw_deg: wrapDeg(targetSector * 45),
        sector: targetSector,
        clearance_m: 1.4,
        stall_mask: 0,
        visible_hits: [{ id: trackId, label: objLabel, conf: 0.76, bearing_deg: 2, range_m: 1.1 }],
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Observed ${objLabel} (${trackId}) in sector ${targetSector}. Capture a frame and mark ${trackId} inspected.`,
      tool_calls: [makeCall('call_02', 'sense_environment', {
        capture_photo: true,
        curiosity_sectors: true,
        mark_inspected_track_id: trackId,
      })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'ok',
        frame_id: frameId,
        yaw_deg: wrapDeg(targetSector * 45),
        sector: targetSector,
        detections: [{ id: trackId, label: objLabel, conf: 0.82, bearing_deg: 2, range_m: 1.1 }],
        inspected: [trackId],
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Recorded observation of ${objLabel} in ${frameId} and marked it inspected. Complete this Full Auto exploration cycle.`,
      tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
        status: 'completed',
        summary: `Explored sector ${targetSector} and inspected ${objLabel} (${trackId}).`,
        evidence_frame_id: frameId,
        ...(!quiet && rng.chance(0.4) ? { speak_final: `I peeked over at sector ${targetSector} and noticed a ${objLabel}.` } : {}),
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

export function generateToolLoopDataset(): {
  development: ToolLoopTrajectoryRecord[]
  evaluation: ToolLoopTrajectoryRecord[]
} {
  const devRng = new SeededRng(20261127)
  const evalRng = new SeededRng(99887766)

  const development: ToolLoopTrajectoryRecord[] = []
  const evaluation: ToolLoopTrajectoryRecord[] = []

  // Development: 1,360 balanced multi-turn trajectories across all 12 embodied scenario families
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

  // Held-out evaluation: 186 unseen trajectories (starting with explicit "Find my keys" canaries!)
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
    version: 3,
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
