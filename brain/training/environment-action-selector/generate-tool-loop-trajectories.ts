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
  type ToolLoopScenarioType,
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
  [
    { role: 'user', content: 'Hey Ainekio, I rearranged a couple of boxes near the workbench.' },
    { role: 'assistant', content: 'Good to know—I will keep an eye out for the new layout as I move.' },
    { role: 'user', content: 'Did your battery finish topping off on the bench?' },
    { role: 'assistant', content: 'Yep, voltage looks solid and all twelve servos are warmed up.' },
    { role: 'user', content: 'How does the floor traction feel on the mat?' },
    { role: 'assistant', content: 'Footing feels steady right here on the mat.' },
    { role: 'user', content: 'Cool, one more thing while we are hanging out.' },
    { role: 'assistant', content: 'Sure thing—what is up?' },
  ],
  [
    { role: 'user', content: 'Quiet afternoon in the lab today.' },
    { role: 'assistant', content: 'Yeah, it feels peaceful in here right now.' },
    { role: 'user', content: 'I might reorganize the cable bin later.' },
    { role: 'assistant', content: 'Count me in as moral support whenever you start.' },
    { role: 'user', content: 'Have you been daydreaming again?' },
    { role: 'assistant', content: 'Maybe a little—mostly thinking about exploring the corners of the room.' },
    { role: 'user', content: 'Fair enough, let us do something fun.' },
    { role: 'assistant', content: 'I am ready!' },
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
  [
    { role: 'user', content: 'Hey buddy, I moved a chair slightly while tidying.' },
    { role: 'assistant', content: 'Thanks for the heads-up—I will check live clearance as I go.' },
    { role: 'user', content: 'Are your legs feeling steady after the firmware update?' },
    { role: 'assistant', content: 'Very steady, standing balanced right now.' },
    { role: 'user', content: 'Nice, we have been making good progress today.' },
    { role: 'assistant', content: 'Feels great hanging out and testing together.' },
    { role: 'user', content: 'Alright, try this next.' },
    { role: 'assistant', content: 'On it—tell me what you need.' },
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

function naturalDirectionPhrase(turnDeg: number): string {
  const d = wrapDeg(turnDeg)
  if (d === 0) return 'right ahead'
  if (d === 45) return 'ahead to my left'
  if (d === 90) return 'over to my left'
  if (d === 135) return 'back to my left'
  if (d === 180 || d === -180) return 'behind me'
  if (d === -135) return 'back to my right'
  if (d === -90) return 'over to my right'
  if (d === -45) return 'ahead to my right'
  return d > 0 ? 'over to my left' : 'over to my right'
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
        expressions: ['neutral', 'happy', 'love', 'curious', 'thinking', 'excited', 'sleep', 'sad'],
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

interface GroundedBox {
  x: number
  y: number
  width: number
  height: number
}

const TARGET_DETECTION_BOXES: readonly GroundedBox[] = [
  { x: 0.16, y: 0.48, width: 0.14, height: 0.18 },
  { x: 0.28, y: 0.52, width: 0.16, height: 0.20 },
  { x: 0.42, y: 0.50, width: 0.14, height: 0.19 },
  { x: 0.54, y: 0.54, width: 0.15, height: 0.20 },
  { x: 0.66, y: 0.49, width: 0.16, height: 0.22 },
  { x: 0.36, y: 0.44, width: 0.18, height: 0.24 },
  { x: 0.22, y: 0.56, width: 0.15, height: 0.19 },
  { x: 0.60, y: 0.55, width: 0.14, height: 0.18 },
] as const

const CLOSEUP_DETECTION_BOXES: readonly GroundedBox[] = [
  { x: 0.31, y: 0.34, width: 0.36, height: 0.44 },
  { x: 0.29, y: 0.36, width: 0.40, height: 0.42 },
  { x: 0.33, y: 0.32, width: 0.34, height: 0.46 },
] as const

const NEGATIVE_INDOOR_DISTRACTORS: ReadonlyArray<{
  label: string
  conf: number
  box: GroundedBox
}> = [
  { label: 'chair', conf: 0.87, box: { x: 0.56, y: 0.25, width: 0.22, height: 0.48 } },
  { label: 'bed', conf: 0.83, box: { x: 0.12, y: 0.34, width: 0.44, height: 0.42 } },
  { label: 'laptop', conf: 0.86, box: { x: 0.36, y: 0.42, width: 0.22, height: 0.18 } },
  { label: 'dining table', conf: 0.84, box: { x: 0.18, y: 0.38, width: 0.34, height: 0.40 } },
  { label: 'keyboard', conf: 0.79, box: { x: 0.32, y: 0.56, width: 0.24, height: 0.10 } },
  { label: 'couch', conf: 0.89, box: { x: 0.16, y: 0.32, width: 0.58, height: 0.38 } },
  { label: 'potted plant', conf: 0.81, box: { x: 0.70, y: 0.26, width: 0.18, height: 0.42 } },
] as const

function boxGroundContactPoint(box: GroundedBox): [number, number] {
  return [
    Math.round((box.x + box.width / 2) * 1000),
    Math.round((box.y + box.height) * 1000),
  ]
}

function boxBearingDeg(box: GroundedBox): number {
  return Math.round((0.5 - (box.x + box.width / 2)) * 62)
}

function makeTargetDetection(params: {
  id: string
  obj: SearchObjectSpec
  box: GroundedBox
  conf: number
  rangeM?: number
  useHeadNoun?: boolean
}): {
  detection: Record<string, unknown>
  point: [number, number]
  bearingDeg: number
  label: string
} {
  const label = params.useHeadNoun && params.obj.queries.length > 1
    ? params.obj.queries[1]!
    : params.obj.queries[0]!
  const point = boxGroundContactPoint(params.box)
  const bearingDeg = boxBearingDeg(params.box)
  return {
    label,
    point,
    bearingDeg,
    detection: {
      id: params.id,
      label,
      conf: Number(params.conf.toFixed(2)),
      bearing_deg: bearingDeg,
      ...(typeof params.rangeM === 'number' ? { range_m: Number(params.rangeM.toFixed(2)) } : {}),
      box: { ...params.box },
    },
  }
}

function buildNegativeSearchDetections(
  obj: SearchObjectSpec,
  seed: number,
  frameIdNum: number,
): { detections: Array<Record<string, unknown>>; summaryPhrase: string } {
  const mode = Math.abs(seed) % 9
  if (mode < 4) {
    return { detections: [], summaryPhrase: `no sign of ${obj.name}` }
  }
  const forbidden = new Set([obj.name.toLowerCase(), ...obj.queries.map(q => q.toLowerCase())])
  const candidates = NEGATIVE_INDOOR_DISTRACTORS.filter(d => {
    const dl = d.label.toLowerCase()
    for (const f of forbidden) {
      if (f.includes(dl) || dl.includes(f)) return false
    }
    return true
  })
  const first = candidates[Math.abs(seed) % candidates.length]!
  const count = mode >= 7 && candidates.length >= 2 ? 2 : 1
  const chosen = count === 2
    ? [first, candidates[(Math.abs(seed) + 2) % candidates.length]!]
    : [first]
  const detections = chosen.map((d, idx) => ({
    id: `trk_dist_${frameIdNum}_${idx}`,
    label: d.label,
    conf: d.conf,
    bearing_deg: boxBearingDeg(d.box),
    box: { ...d.box },
  }))
  const summaryPhrase = chosen.length === 2
    ? `only a ${chosen[0]!.label} and ${chosen[1]!.label}`
    : `only a ${chosen[0]!.label}`
  return { detections, summaryPhrase }
}

function nextUnvisitedTurn(
  curYaw: number,
  remUnvisited: number[],
  blocked: number[],
): { sector: number; turn_deg: number } | undefined {
  const cur = buildCompactCuriosity(curYaw, remUnvisited, blocked)
  const turns = cur.unvisited_turns as Array<{ sector: number; turn_deg: number }> | undefined
  return turns?.[0]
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
  const isNotFoundAfterSweep = !forcedObj && !forcedRequest && index % 5 === 4
  const isTargetNotVisibleRecovery = !forcedObj && !forcedRequest && !isNotFoundAfterSweep && index % 10 === 7
  const sweepSteps = isNotFoundAfterSweep
    ? (index % 10 === 4 ? 2 : 3) // startSector + 2..3 turns = 3..4 distinct sectors inspected
    : isTargetNotVisibleRecovery
      ? 1
      : (rng.chance(0.55) ? 1 : 2)
  const batteryV = Number((7.6 + rng.next() * 0.7).toFixed(2))
  const frameBase = 100 + index * 10
  const actBase = 200 + index * 10

  // Alternate 90-degree cardinal unvisited sets with full 45-degree open sets so
  // curiosity.unvisited_turns[0].turn_deg exercises both ±45° and ±90° turns faithfully.
  const initialUnvisited = index % 2 === 0
    ? [2, 4, 6].map(o => (startSector + o) % 8).filter(s => s !== blockedSector)
    : [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector && s !== blockedSector)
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
        unvisited: [...initialUnvisited],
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
  let remUnvisited = [...initialUnvisited]

  // Step 1: fast live preview inspection + curiosity scan in current sector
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
  const step1Neg = buildNegativeSearchDetections(obj, index * 3 + 1, frameBase)
  messages.push({
    role: 'tool',
    tool_call_id: c1,
    content: JSON.stringify({
      status: 'ok',
      frame_id: makeCameraFrameId(frameBase),
      observed_at: timestamp,
      yaw_deg: curYaw,
      sector: curSector,
      detections: step1Neg.detections,
      curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
    }),
  })

  let lastNeg = step1Neg
  const hitRange = Number((0.95 + rng.next() * 0.75).toFixed(2))
  const hitConf = Number((0.68 + rng.next() * 0.20).toFixed(2))
  const trackId = `trk_${(index % 40) + 1}`
  const hitBox = TARGET_DETECTION_BOXES[index % TARGET_DETECTION_BOXES.length]!
  const closeBox = CLOSEUP_DETECTION_BOXES[index % CLOSEUP_DETECTION_BOXES.length]!
  let groundedHit = makeTargetDetection({
    id: trackId,
    obj,
    box: hitBox,
    conf: hitConf,
    rangeM: hitRange,
    useHeadNoun: index % 3 === 1,
  })

  if (isNotFoundAfterSweep) {
    // Exhausted room search variant (~20%): inspect 3–4 distinct open sectors with empty/distractor
    // frames and conclude honestly via complete_or_park_objective(status="await_user").
    for (let sIdx = 0; sIdx < sweepSteps; sIdx++) {
      const nextTurn = nextUnvisitedTurn(curYaw, remUnvisited, [blockedSector])
      if (!nextTurn) break
      const cTurn = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `The current camera view in sector ${curSector} shows ${lastNeg.summaryPhrase}${lastNeg.detections.length ? `, not ${obj.name}` : ''}. Turn ${nextTurn.turn_deg} degrees toward unvisited open sector ${nextTurn.sector}.`,
        tool_calls: [makeCall(cTurn, 'move_body', {
          mode: 'relative_turn',
          degrees: nextTurn.turn_deg,
        })],
      })
      curSector = nextTurn.sector
      curYaw = wrapDeg(curSector * 45)
      visited.add(curSector)
      remUnvisited = remUnvisited.filter(s => s !== curSector)
      messages.push({
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_${actBase + sIdx}`,
          yaw_delta_deg: nextTurn.turn_deg,
          yaw_deg: curYaw,
          distance_m: 0,
          sector: curSector,
          clearance_m: Number((1.1 + rng.next() * 0.6).toFixed(2)),
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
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
      lastNeg = buildNegativeSearchDetections(obj, index * 7 + sIdx + 2, frameBase + 1 + sIdx)
      messages.push({
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: senseFrameId,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: lastNeg.detections,
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
          visual_change_mad: 0.145,
          visual_change_ncc: 0.412,
        }),
      })
    }

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Checked ${visited.size} distinct open directions and saw ${lastNeg.summaryPhrase}, with no sign of ${obj.name} anywhere in view. Ask ${extras.speaker} for a hint instead of guessing or looping further.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'await_user',
        summary: `Inspected ${visited.size} open sectors (${[...visited].join(', ')}) for ${obj.name} without spotting a match; asking ${extras.speaker} for a hint.`,
        speak_final: `I looked around ${visited.size} open directions in the room and didn't spot your ${obj.name}. Could you give me a quick hint on where to look next?`,
      })],
    })

    return {
      id: `tl-${split}-search-multi-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'visual_search_multi_step',
      origin: 'human',
      enableThinking: index % 2 === 1,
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

  if (isTargetNotVisibleRecovery) {
    // Turn to first open sector, get a grounded candidate detection, attempt approach ->
    // receive status="target_not_visible" -> pivot IMMEDIATELY to next open unvisited sector
    // (never retrying approach on the missing target!) -> find grounded target -> approach -> confirm.
    const firstTurn = nextUnvisitedTurn(curYaw, remUnvisited, [blockedSector])!
    const cTurn1 = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `The current camera view in sector ${curSector} shows ${lastNeg.summaryPhrase}${lastNeg.detections.length ? `, not ${obj.name}` : ''}. Turn ${firstTurn.turn_deg} degrees toward unvisited open sector ${firstTurn.sector}.`,
      tool_calls: [makeCall(cTurn1, 'move_body', { mode: 'relative_turn', degrees: firstTurn.turn_deg })],
    })
    curSector = firstTurn.sector
    curYaw = wrapDeg(curSector * 45)
    visited.add(curSector)
    remUnvisited = remUnvisited.filter(s => s !== curSector)
    messages.push({
      role: 'tool',
      tool_call_id: cTurn1,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_${actBase}_tnv1`,
        yaw_delta_deg: firstTurn.turn_deg,
        yaw_deg: curYaw,
        distance_m: 0,
        sector: curSector,
        clearance_m: 1.28,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
      }),
    })

    const cSense1 = nextCallId()
    const firstFrameId = makeCameraFrameId(frameBase + 1)
    const fleetingHit = makeTargetDetection({
      id: `${trackId}_edge`,
      obj,
      box: TARGET_DETECTION_BOXES[(index + 2) % TARGET_DETECTION_BOXES.length]!,
      conf: 0.62,
      rangeM: 1.35,
      useHeadNoun: false,
    })
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Turned to sector ${curSector}. Inspect the live camera frame (inspect_frame=true) for ${obj.name}.`,
        tool_calls: [makeCall(cSense1, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: firstFrameId,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [fleetingHit.detection],
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
          visual_change_mad: 0.138,
          visual_change_ncc: 0.432,
        }),
      },
    )

    const cApproachFail = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Visually spotted ${obj.name} in sector ${curSector}. Approach it to 0.4m for close confirmation.`,
        tool_calls: [makeCall(cApproachFail, 'move_body', {
          mode: 'approach',
          target_point: fleetingHit.point,
          target_label_or_id: fleetingHit.label,
          stop_meters: 0.4,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cApproachFail,
        content: JSON.stringify({
          status: 'target_not_visible',
          action_id: `act_${actBase}_tnv_fail`,
          yaw_delta_deg: 0,
          yaw_deg: curYaw,
          distance_m: 0,
          sector: curSector,
          clearance_m: 1.24,
          stall_mask: 0,
          battery_v: batteryV,
          error: 'Target is no longer visible in the live camera frame.',
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
        }),
      },
    )

    const pivotTurn = nextUnvisitedTurn(curYaw, remUnvisited, [blockedSector])!
    const cPivot = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Approach reported that ${obj.name} is not visible in the current camera view. Never retry approach on a non-visible target; pivot ${pivotTurn.turn_deg} degrees immediately toward open unvisited sector ${pivotTurn.sector}.`,
      tool_calls: [makeCall(cPivot, 'move_body', { mode: 'relative_turn', degrees: pivotTurn.turn_deg })],
    })
    curSector = pivotTurn.sector
    curYaw = wrapDeg(curSector * 45)
    visited.add(curSector)
    remUnvisited = remUnvisited.filter(s => s !== curSector)
    messages.push({
      role: 'tool',
      tool_call_id: cPivot,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_${actBase}_tnv2`,
        yaw_delta_deg: pivotTurn.turn_deg,
        yaw_deg: curYaw,
        distance_m: 0,
        sector: curSector,
        clearance_m: 1.35,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
      }),
    })

    const cSense2 = nextCallId()
    const secondFrameId = makeCameraFrameId(frameBase + 2)
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Pivoted to open sector ${curSector}. Inspect the live camera frame (inspect_frame=true) for ${obj.name}.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: secondFrameId,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [groundedHit.detection],
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
          visual_change_mad: 0.151,
          visual_change_ncc: 0.405,
        }),
      },
    )
  } else {
    const staleTurnIdx = index % 3 === 0 ? -1 : (index % 2 === 0 ? sweepSteps - 1 : 0)
    for (let sIdx = 0; sIdx < sweepSteps; sIdx++) {
      const nextTurn = nextUnvisitedTurn(curYaw, remUnvisited, [blockedSector])!
      const isHit = sIdx === sweepSteps - 1
      const isStaleAfterTurn = sIdx === staleTurnIdx
      const cTurn = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `The current camera view in sector ${curSector} shows ${lastNeg.summaryPhrase}${lastNeg.detections.length ? `, not ${obj.name}` : ''}. Turn ${nextTurn.turn_deg} degrees toward unvisited open sector ${nextTurn.sector}.`,
        tool_calls: [makeCall(cTurn, 'move_body', {
          mode: 'relative_turn',
          degrees: nextTurn.turn_deg,
        })],
      })
      curSector = nextTurn.sector
      curYaw = wrapDeg(curSector * 45)
      visited.add(curSector)
      remUnvisited = remUnvisited.filter(s => s !== curSector)
      messages.push({
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_${actBase + sIdx}`,
          yaw_delta_deg: nextTurn.turn_deg,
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
      if (isHit) {
        const bgDet = index % 3 === 0
          ? buildNegativeSearchDetections(obj, index + 5, frameBase + 1 + sIdx).detections.slice(0, 1)
          : []
        messages.push({
          role: 'tool',
          tool_call_id: cSense,
          content: JSON.stringify({
            status: 'ok',
            frame_id: senseFrameId,
            observed_at: timestamp,
            yaw_deg: curYaw,
            sector: curSector,
            detections: [groundedHit.detection, ...bgDet],
            curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
            visual_change_mad: 0.142,
            visual_change_ncc: 0.418,
          }),
        })
        if (index % 4 === 0) {
          const cProj = nextCallId()
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Spotted ${obj.name} at image point [${groundedHit.point[0]}, ${groundedHit.point[1]}] in ${senseFrameId}. Project its 2D ground contact through MoGe-2 to measure exact metric range and bearing.`,
              tool_calls: [makeCall(cProj, 'sense_environment', {
                points: [{ label: groundedHit.label, point: groundedHit.point }],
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
                detections: [groundedHit.detection],
                depth_clearance_m: Number((hitRange + 0.15).toFixed(2)),
                projected_points: [{
                  label: groundedHit.label,
                  point: groundedHit.point,
                  available: true,
                  range_m: hitRange,
                  bearing_deg: groundedHit.bearingDeg,
                  frame_id: senseFrameId,
                }],
              }),
            },
          )
        }
      } else {
        lastNeg = buildNegativeSearchDetections(obj, index * 5 + sIdx + 3, frameBase + 1 + sIdx)
        messages.push({
          role: 'tool',
          tool_call_id: cSense,
          content: JSON.stringify({
            status: 'ok',
            frame_id: senseFrameId,
            observed_at: timestamp,
            yaw_deg: curYaw,
            sector: curSector,
            detections: lastNeg.detections,
            curiosity: buildCompactCuriosity(curYaw, remUnvisited, [blockedSector]),
            visual_change_mad: 0.142,
            visual_change_ncc: 0.418,
          }),
        })
      }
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
      target_point: groundedHit.point,
      target_label_or_id: groundedHit.label,
      stop_meters: 0.4,
    }))
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Visually spotted ${obj.name} in sector ${curSector} at ground-contact point [${groundedHit.point[0]}, ${groundedHit.point[1]}]. Announce progress and approach target_point [${groundedHit.point[0]}, ${groundedHit.point[1]}] to 0.4m for close confirmation.`,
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
      reasoning_content: `Visually spotted ${obj.name} in sector ${curSector} at ground-contact point [${groundedHit.point[0]}, ${groundedHit.point[1]}]. Approach target_point [${groundedHit.point[0]}, ${groundedHit.point[1]}] to 0.4m to confirm visually.`,
      tool_calls: [makeCall(cApproach, 'move_body', {
        mode: 'approach',
        target_point: groundedHit.point,
        target_label_or_id: groundedHit.label,
        stop_meters: 0.4,
      })],
    })
  }
  const closeDetection = {
    id: trackId,
    label: groundedHit.label,
    conf: 0.89,
    bearing_deg: 1,
    range_m: 0.39,
    box: { ...closeBox },
  }
  messages.push({
    role: 'tool',
    tool_call_id: cApproach,
    content: JSON.stringify({
      status: 'completed',
      action_id: `act_${actBase + 5}`,
      yaw_delta_deg: groundedHit.bearingDeg,
      distance_m: Number((hitRange - 0.39).toFixed(2)),
      sector: curSector,
      clearance_m: 0.41,
      stall_mask: 0,
      battery_v: batteryV,
      visible_hits: [closeDetection],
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
      detections: [closeDetection],
      depth_clearance_m: 0.41,
      visual_change_mad: 0.118,
      visual_change_ncc: 0.612,
    }),
  })

  // Terminal completion
  const cDone = nextCallId()
  const dirPhrase = naturalDirectionPhrase(shortestTurnDeg(startSector, curSector))
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Close-up frame ${verifyFrame} visually confirms the ${obj.name} at 0.39m. Complete the objective and inform the user.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: 'completed',
      summary: `Located and visually confirmed the ${obj.name} in sector ${curSector} (${obj.locationHint}).`,
      evidence_frame_id: verifyFrame,
      speak_final: `Found your ${obj.name} ${dirPhrase}, right ${obj.locationHint}!`,
    })],
  })

  const stepCount = messages.filter(m => m.role === 'assistant').length
  return {
    id: `tl-${split}-search-multi-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_search_multi_step',
    origin: 'human',
    enableThinking: index % 2 === 1,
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
          text: pickSearchAckLine(obj.name, index + 1, split),
          mode: 'conversation',
        }))
      }
      const baselineTargetPoint = boxGroundContactPoint(baselineBox)
      calls.push(makeCall('call_01', 'sense_environment', {
        inspect_frame: true,
        depth: true,
      }))
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Live robot.perception lists a candidate for ${obj.name} (${trackId}) ahead in ${frameId}. Inspect the live camera frame first before approaching so I verify what is actually in front of me.`,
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
            frame_id: frameId,
            observed_at: timestamp,
            yaw_deg: startYaw,
            sector: startSector,
            detections: [{ id: trackId, label: obj.name, conf: 0.87, bearing_deg: 4, range_m: rangeM, box: baselineBox }],
            depth_clearance_m: rangeM,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Verified ${obj.name} visually in the live camera frame at ${rangeM}m ahead. Approach to 0.4m for close confirmation.`,
          tool_calls: [makeCall('call_02', 'move_body', {
            mode: 'approach',
            target_point: baselineTargetPoint,
            target_label_or_id: obj.name,
            stop_meters: 0.4,
          })],
        },
        {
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
            visible_hits: [{ id: trackId, label: obj.name, conf: 0.88, bearing_deg: 0, range_m: 0.4 }],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Reached 0.4m from ${obj.name}. Capture a close confirmation photo.`,
          tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_03',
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
          tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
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
      enableThinking: index % 2 === 1,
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

  const immBox = alreadyClose
    ? CLOSEUP_DETECTION_BOXES[index % CLOSEUP_DETECTION_BOXES.length]!
    : TARGET_DETECTION_BOXES[index % TARGET_DETECTION_BOXES.length]!
  const immHit = makeTargetDetection({
    id: trackId,
    obj,
    box: immBox,
    conf: 0.83,
    rangeM,
    useHeadNoun: index % 3 === 1,
  })
  const closeImmBox = CLOSEUP_DETECTION_BOXES[(index + 1) % CLOSEUP_DETECTION_BOXES.length]!
  const closeImmDet = {
    id: trackId,
    label: immHit.label,
    conf: 0.91,
    bearing_deg: 1,
    range_m: 0.4,
    box: { ...closeImmBox },
  }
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
        detections: [immHit.detection],
        depth_clearance_m: Number((rangeM + 0.1).toFixed(2)),
      }),
    },
  ]

  if (alreadyClose) {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Spotted ${obj.name} right ahead at image point [${immHit.point[0]}, ${immHit.point[1]}] in ${frameId}. Capture a full-resolution confirmation photo and project [${immHit.point[0]}, ${immHit.point[1]}] via MoGe-2 for exact metric distance.`,
      tool_calls: [makeCall('call_02', 'sense_environment', {
        capture_photo: true,
        points: [{ label: immHit.label, point: immHit.point }],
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
        detections: [immHit.detection],
        depth_clearance_m: Number((rangeM + 0.1).toFixed(2)),
        projected_points: [{
          label: immHit.label,
          point: immHit.point,
          available: true,
          range_m: rangeM,
          bearing_deg: immHit.bearingDeg,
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
      reasoning_content: `Spotted ${obj.name} ahead at ground-contact point [${immHit.point[0]}, ${immHit.point[1]}] in ${frameId}. Approach target_point [${immHit.point[0]}, ${immHit.point[1]}] to 0.4m to confirm visually.`,
      tool_calls: [makeCall('call_02', 'move_body', {
        mode: 'approach',
        target_point: immHit.point,
        target_label_or_id: immHit.label,
        stop_meters: 0.4,
      })],
    })
    messages.push({
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_imm_${index}`,
        yaw_delta_deg: immHit.bearingDeg,
        distance_m: Number((rangeM - 0.4).toFixed(2)),
        sector: startSector,
        clearance_m: 0.42,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [closeImmDet],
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
        detections: [closeImmDet],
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
    enableThinking: index % 2 === 1,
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
  const neg1 = buildNegativeSearchDetections(obj, index * 3 + 1, nfBase + 1)
  const neg2 = buildNegativeSearchDetections(obj, index * 3 + 2, nfBase + 2)
  const neg3 = buildNegativeSearchDetections(obj, index * 3 + 3, nfBase + 3)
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
        detections: neg1.detections,
        curiosity: buildCompactCuriosity(startYaw, remaining, blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `The current camera view in sector ${startSector} shows ${neg1.summaryPhrase}${neg1.detections.length ? `, not ${obj.name}` : ''}. Turn ${turn1 > 0 ? `+${turn1}` : turn1} degrees toward unvisited open sector ${secA}.`,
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
        detections: neg2.detections,
        curiosity: buildCompactCuriosity(yawA, [secB], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `The current camera view in sector ${secA} shows ${neg2.summaryPhrase}${neg2.detections.length ? `, not ${obj.name}` : ''}. Turn ${turn2} degrees toward unvisited open sector ${secB}.`,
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
        detections: neg3.detections,
        curiosity: buildCompactCuriosity(yawB, [], blocked),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Visually inspected all open sectors (${startSector}, ${secA}, ${secB}) and saw ${neg3.summaryPhrase}, with no sign of ${obj.name}; unvisited is now empty while sectors ${blocked.join(', ')} are blocked. Never claim found without evidence; park the objective and report honestly.`,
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
    enableThinking: index % 2 === 1,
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

const DEV_ODOMETRY_LOSS_PROMPTS: readonly string[] = [
  'Walk forward a bit and explore the room ahead.',
  'Head forward about half a meter and see what is over there.',
  'Step forward into the dim hallway and take a look around.',
  'Walk straight ahead a little way to check out that side of the room.',
  'Move forward half a meter and tell me what you find.',
  'Take a few steps forward into the room and look around.',
  'Explore forward a short distance and let me know what you see.',
  'Walk forward toward the far side of the room and check it out.',
]

const EVAL_ODOMETRY_LOSS_PROMPTS: readonly string[] = [
  'Walk ahead forty centimeters and explore that end of the room.',
  'Step out forward a short bit and report what is ahead of you.',
  'Head straight forward into the dimly lit area and look around.',
  'Move forward a little ways and inspect what is over there.',
]

function buildObstacleRecoveryTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const baseObstacleCount = split === 'development' ? 200 : 28
  if (index >= baseObstacleCount) {
    // Mode 4 (+24 dev / +4 eval): Human-origin Camera-Odometry-Loss Recovery on dark/low-texture forward walk.
    const odIdx = index - baseObstacleCount
    const promptPool = split === 'development' ? DEV_ODOMETRY_LOSS_PROMPTS : EVAL_ODOMETRY_LOSS_PROMPTS
    const request = promptPool[odIdx % promptPool.length]!
    const { hasLook, tools } = pickToolsAndLook(rng)
    const batteryV = Number((7.8 + (odIdx % 5) * 0.08).toFixed(2))
    const timestamp = makeTimestamp(split, 1500 + index)
    const extras = sampleContextExtras(rng, split, 'human', timestamp)
    const frameBase = 15000 + index * 8
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const startSector = (odIdx * 2) % 8
    const startYaw = wrapDeg(startSector * 45)
    const blocked = [(startSector + 4) % 8]
    const blockedSet = new Set(blocked)
    const initialUnvisited = [2, 6, 1, 7]
      .map(o => (startSector + o) % 8)
      .filter((s, i, arr) => s !== startSector && !blockedSet.has(s) && arr.indexOf(s) === i)
    const doPreTurn = odIdx % 3 === 1
    const walkMeters = ([0.4, 0.45, 0.5] as const)[odIdx % 3]!
    const useAltError = odIdx % 3 === 2
    const errorMsg = useAltError
      ? 'Position evidence unavailable or reference changed'
      : 'Camera tracking lost; new local reference established'
    const turnToLitSector = (odIdx % 5) < 3
    const litDistractor = NEGATIVE_INDOOR_DISTRACTORS[odIdx % NEGATIVE_INDOOR_DISTRACTORS.length]!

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
          unvisited: initialUnvisited,
          blocked,
          batteryV,
          perception: buildAmbientPerception(index, frameBase, timestamp),
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
    ]

    let callSeq = 1
    const nextId = () => `call_${String(callSeq++).padStart(2, '0')}`
    let curYaw = startYaw
    let curSector = startSector
    let curUnvisited = [...initialUnvisited]

    const cAck = nextId()
    const cSense1 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Acknowledge ${extras.speaker} and inspect the live camera view ahead before walking forward.`,
        tool_calls: [
          makeCall(cAck, 'speak_aloud', {
            text: odIdx % 2 === 0 ? 'Sure thing—taking a quick look ahead before I head forward.' : 'On it! Let me check the space ahead first.',
            mode: 'conversation',
          }),
          makeCall(cSense1, 'sense_environment', {
            inspect_frame: true,
            curiosity_sectors: true,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: cAck,
        content: makeConcurrentSpeechReceipt(`tts_obs4_ack_${index}`, odIdx % 2 === 0),
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [],
          depth_clearance_m: 2.15,
          curiosity: buildCompactCuriosity(curYaw, curUnvisited, blocked, true),
        }),
      },
    )

    if (doPreTurn) {
      const preDeg = odIdx % 2 === 0 ? -90 : 90
      const preYaw = wrapDeg(curYaw + preDeg)
      const preSec = sectorOf(preYaw)
      const cPreTurn = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Turn ${preDeg} degrees toward an open direction before stepping forward.`,
          tool_calls: [makeCall(cPreTurn, 'move_body', { mode: 'relative_turn', degrees: preDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cPreTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_obs4_preturn_${index}`,
            yaw_delta_deg: preDeg,
            yaw_deg: preYaw,
            distance_m: 0,
            sector: preSec,
            clearance_m: 2.15,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(preYaw, curUnvisited.filter(s => s !== preSec), blocked, true),
          }),
        },
      )
      curYaw = preYaw
      curSector = preSec
      curUnvisited = curUnvisited.filter(s => s !== curSector)
    }

    const cWalkFail = nextId()
    const includeDupFailed = !turnToLitSector && odIdx % 2 === 1
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Clearance ahead reads 2.15m. Attempt a ${walkMeters}m forward walk as requested.`,
        tool_calls: [makeCall(cWalkFail, 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: walkMeters,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cWalkFail,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: curYaw,
          clearance_m: 2.15,
          sector: curSector,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          curiosity: buildCompactCuriosity(curYaw, curUnvisited, blocked, true),
          error: errorMsg,
          ...(includeDupFailed
            ? {
                duplicate_of_call_id: 'call_prev_walk',
                previous_status: 'failed',
              }
            : {}),
        }),
      },
    )

    const nextOpenTurn = nextUnvisitedTurn(curYaw, curUnvisited, blocked)
    if (turnToLitSector && nextOpenTurn) {
      const nextTurnDeg = nextOpenTurn.turn_deg
      const nextSector = nextOpenTurn.sector
      const nextYaw = wrapDeg(curYaw + nextTurnDeg)
      const remAfterTurn = curUnvisited.filter(s => s !== nextSector)
      const nextDirPhrase = naturalDirectionPhrase(nextTurnDeg)

      const cTurn = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `I want to keep moving for ${extras.speaker}, but camera visual tracking just lost its floor landmarks on this dim, featureless stretch ahead. Relative turns rely on my IMU yaw rather than floor tracking, so instead of repeating a failed walk into the dark corner, I'll turn ${nextTurnDeg} degrees toward a brighter open side of the room.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: nextTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_obs4_turn_${index}`,
            yaw_delta_deg: nextTurnDeg,
            yaw_deg: nextYaw,
            distance_m: 0,
            sector: nextSector,
            clearance_m: 1.58,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(nextYaw, remAfterTurn, blocked, true),
          }),
        },
      )

      const cSense2 = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Turned via IMU yaw toward a brighter open area. Inspect the live camera frame here so I can report back honestly.',
          tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: cSense2,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: nextYaw,
            sector: nextSector,
            detections: [{
              id: `trk_lit_${frameBase}`,
              label: litDistractor.label,
              conf: litDistractor.conf,
              bearing_deg: boxBearingDeg(litDistractor.box),
              range_m: 1.35,
              box: { ...litDistractor.box },
            }],
            depth_clearance_m: 1.58,
            curiosity: buildCompactCuriosity(nextYaw, remAfterTurn, blocked, true),
          }),
        },
      )

      const cDone = nextId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Inspected the brighter open area cleanly after turning away from the dim tracking drop and spotted a ${litDistractor.label}. Report honestly to ${extras.speaker}.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: `Avoided repeating a failed forward walk after camera visual tracking dropped; turned ${nextDirPhrase} via IMU yaw and observed a ${litDistractor.label} in brighter light.`,
          evidence_frame_id: frame2,
          speak_final: `My camera visual tracking dropped in the dim light ahead so I couldn't walk straight safely, but I turned ${nextDirPhrase} toward the brighter side and spotted a ${litDistractor.label} over there.`,
        })],
      })
    } else {
      const doCalmControl = odIdx % 2 === 0
      if (doCalmControl) {
        const cCtrl = nextId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Forward walking relies on floor landmark visual tracking, which dropped on this dark featureless baseboard${includeDupFailed ? ' again' : ''}. Instead of pushing blindly into the dark view, show a calm curious expression and let ${extras.speaker} know honestly.`,
            tool_calls: [makeCall(cCtrl, 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' })],
          },
          {
            role: 'tool',
            tool_call_id: cCtrl,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_obs4_expr_${index}`,
              applied: true,
            }),
          },
        )
      }

      const parkInstead = odIdx % 2 === 1
      const cDone = nextId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: doCalmControl
          ? `Report the camera visual tracking loss in the dim lighting honestly to ${extras.speaker} without retrying forward walk.`
          : `Forward walking relies on camera floor tracking, which dropped on this dark plain wall${includeDupFailed ? ' repeatedly' : ''}. Rather than pushing blindly forward, ${parkInstead ? 'park' : 'wrap up'} and explain honestly to ${extras.speaker}.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: parkInstead ? 'parked' : 'completed',
          summary: 'Halted forward walk attempt after camera visual tracking lost floor landmarks in dark low-texture scenery without retrying blindly.',
          evidence_frame_id: frame1,
          ...(parkInstead
            ? { next_hint: 'Improve room lighting or turn via IMU toward a more textured direction before metric forward walking.' }
            : {}),
          speak_final: 'It is too dark and plain straight ahead for my camera visual tracking to measure a forward walk reliably, so I paused here instead of pushing forward blindly.',
        })],
      })
    }

    return {
      id: `tl-${split}-obs-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'obstacle_stall_recovery',
      origin: 'human',
      enableThinking: index % 2 === 1,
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

  const pool = split === 'development' ? DEV_SEARCH_OBJECTS : EVAL_SEARCH_OBJECTS
  const obj = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const variant = index % 4
  const batteryV = 7.85
  const timestamp = makeTimestamp(split, 1100 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const frameBase = 11000 + index * 8
  const trackId = `trk_obs_${index}`
  const hitBox = TARGET_DETECTION_BOXES[index % TARGET_DETECTION_BOXES.length]!
  const closeBox = CLOSEUP_DETECTION_BOXES[index % CLOSEUP_DETECTION_BOXES.length]!
  const groundedHit = makeTargetDetection({
    id: trackId,
    obj,
    box: hitBox,
    conf: 0.84,
    rangeM: 1.05,
    useHeadNoun: index % 3 === 1,
  })
  const closeDet = {
    id: trackId,
    label: groundedHit.label,
    conf: 0.9,
    bearing_deg: 1,
    range_m: 0.42,
    box: { ...closeBox },
  }
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
  ]

  if (variant === 0) {
    // Mode 0: Forward locomotion stalls & blocks:
    // - 0A (~33%): `Forward path blocked at 0.21m (clearance=0.21m, suggestedTurn=left|right)` -> optional `stop(release_servos: false)` + pivot to open sector (`curiosity.open`) + re-inspect.
    // - 0B (~33%): Forward `walk` or `approach` snag (`Locomotion progress stalled`) -> step back clear (`walk backward 0.20m`) -> pivot to open sector (`curiosity.open`) -> re-inspect.
    // - 0C (~33%): Boxed-in `servo_stall_abort` -> safe standing stop (`release_servos: false`) + `failed`.
    const mode0Sub = Math.floor(index / 4) % 3
    if (mode0Sub === 2) {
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
            curiosity: buildCompactCuriosity(0, [], [0, 1, 7], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Body Control aborted with a motor stall and 0.21m clearance after 0.22m while nearby directions are blocked. Do not retry blindly and never release servos; stop cleanly while holding standing posture and report the obstruction.`,
          tool_calls: [makeCall('call_02', 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_02',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_stop_${index}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Stopped safely in standing posture. Report the physical stall and low clearance honestly to the user.`,
          tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
            status: 'failed',
            summary: `Forward walk stalled after 0.22m (stall_mask=6, clearance=0.21m); stopped cleanly while holding standing posture instead of retrying.`,
            speak_final: `I hit a stall after about twenty centimeters with an obstacle right ahead, so I stopped safely in place.`,
          })],
        },
      )
    } else if (mode0Sub === 1) {
      // Sub-case 0B: Stalled forward `walk` or `approach` ("Locomotion progress stalled") ->
      // ALWAYS inspect the live camera frame FIRST to comprehend what actually blocked it, then choose a
      // context-appropriate action: direct open-side turn (varied angles), brief step-back (0.20..0.30m) ONLY when
      // nose/paw is pressed right against furniture, or calm standing stop + natural ask to the human!
      const subRank = Math.floor(index / 12)
      const useApproachStall = subRank % 2 === 1
      const suggestLeft = Math.floor(subRank / 2) % 2 === 0
      const suggestedTurn = suggestLeft ? 'left' : 'right'
      const openAngles = suggestLeft ? ([35, 55, 65, 80, 45, 70] as const) : ([-35, -55, -65, -80, -45, -70] as const)
      const chosenTurnDeg = openAngles[subRank % openAngles.length]!
      const suggestedSec = sectorOf(wrapDeg(chosenTurnDeg))
      const otherOpenSec = 4
      const recoveryStrategy: 'direct_open_turn' | 'nose_back_then_turn' | 'hold_and_ask' =
        subRank % 5 === 0 || subRank % 5 === 3
          ? 'direct_open_turn'
          : subRank % 5 === 1 || subRank % 5 === 4
            ? 'nose_back_then_turn'
            : 'hold_and_ask'
      const backMeters = ([0.22, 0.25, 0.28, 0.24, 0.30] as const)[subRank % 5]!
      const obstacleByStrategy = recoveryStrategy === 'direct_open_turn'
        ? (suggestLeft ? 'chair leg on the right' : 'chair leg on the left')
        : recoveryStrategy === 'nose_back_then_turn'
          ? (subRank % 2 === 0 ? 'low cabinet corner' : 'wooden stool leg')
          : (subRank % 2 === 0 ? 'power cord across the floor' : 'cluttered pair of chair legs')
      const obstacleLabel = recoveryStrategy === 'hold_and_ask' ? 'power cord' : 'chair'
      const obstacleDet = {
        id: `trk_obs_blk_${index}`,
        label: obstacleLabel,
        conf: 0.87,
        bearing_deg: recoveryStrategy === 'direct_open_turn' ? (suggestLeft ? -14 : 14) : 2,
        range_m: recoveryStrategy === 'nose_back_then_turn' ? 0.17 : 0.24,
        box: {
          x: recoveryStrategy === 'direct_open_turn' ? (suggestLeft ? 0.56 : 0.18) : 0.34,
          y: 0.46,
          width: 0.26,
          height: 0.44,
        },
      }
      const inspectFrame = makeCameraFrameId(frameBase + 1)
      const postStallFrame = makeCameraFrameId(frameBase + 2)
      const resenseFrame = makeCameraFrameId(frameBase + 3)
      const verifyFrame = makeCameraFrameId(frameBase + 4)

      if (useApproachStall) {
        messages.push(
          {
            role: 'user',
            content: baselineUserEnvelope({
              origin: 'human',
              speaker: extras.speaker,
              request: `Go over and check my ${obj.name}.`,
              hasLook,
              yawDeg: 0,
              unvisited: [suggestedSec, otherOpenSec],
              blocked: [],
              batteryV,
              perception: buildAmbientPerception(index, frameBase, timestamp),
              recentDialogue: extras.recentDialogue,
              recentInnerDialogue: extras.recentInnerDialogue,
              timestamp,
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `${extras.speaker} asked me to check their ${obj.name}. Acknowledge warmly and look through the live camera first so I can spot it and check the floor ahead.`,
            tool_calls: [
              makeCall('call_ack', 'speak_aloud', {
                text: pickSearchAckLine(obj.name, index + 1, split),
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
            content: makeConcurrentSpeechReceipt(`tts_obs0b_ack_${index}`, index % 2 === 0),
          },
          {
            role: 'tool',
            tool_call_id: 'call_01',
            content: JSON.stringify({
              status: 'ok',
              frame_id: inspectFrame,
              observed_at: timestamp,
              yaw_deg: 0,
              sector: 0,
              detections: [groundedHit.detection],
              depth_clearance_m: 1.05,
              curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [], true),
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Visually spotted ${obj.name} ahead. Walk over toward it gently to get a closer look for ${extras.speaker}.`,
            tool_calls: [makeCall('call_02', 'move_body', {
              mode: 'approach',
              target_point: groundedHit.point,
              target_label_or_id: groundedHit.label,
              stop_meters: 0.4,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_02',
            content: JSON.stringify({
              status: 'failed',
              action_id: `act_app_snag_${index}`,
              yaw_delta_deg: 1.8,
              yaw_deg: 2,
              distance_m: 0.14,
              sector: 0,
              clearance_m: recoveryStrategy === 'nose_back_then_turn' ? 0.17 : 0.24,
              stall_mask: 0,
              battery_v: batteryV,
              obstructed_sector: 0,
              error: 'Locomotion progress stalled (14 consecutive measurements over 5.6s without progress; remaining=0.79)',
              curiosity: buildCompactCuriosity(2, [suggestedSec, otherOpenSec], [0], true),
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `My approach toward ${obj.name} stopped making progress. Before deciding how to maneuver, inspect the live camera frame right now to see what is actually blocking my paws.`,
            tool_calls: [makeCall('call_03', 'sense_environment', { inspect_frame: true })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_03',
            content: JSON.stringify({
              status: 'ok',
              frame_id: postStallFrame,
              observed_at: timestamp,
              yaw_deg: 2,
              sector: 0,
              detections: [obstacleDet],
              depth_clearance_m: recoveryStrategy === 'nose_back_then_turn' ? 0.17 : 0.24,
              curiosity: buildCompactCuriosity(2, [suggestedSec, otherOpenSec], [0], true),
            }),
          },
        )

        if (recoveryStrategy === 'hold_and_ask') {
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Looking at the live frame, there is a ${obstacleByStrategy} blocking my way toward the ${obj.name}. Rather than forcing through or blindly backing up, hold steady upright and tell ${extras.speaker} what is in the way.`,
              tool_calls: [makeCall('call_04', 'move_body', { mode: 'stop', release_servos: false })],
            },
            {
              role: 'tool',
              tool_call_id: 'call_04',
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_app_stop_${index}`,
                applied: true,
                release_servos: false,
                body_state: 'standing',
                stall_mask: 0,
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Holding steady upright. Let ${extras.speaker} know naturally that the ${obstacleByStrategy} blocked my way toward their ${obj.name}.`,
              tool_calls: [makeCall('call_05', 'complete_or_park_objective', {
                status: 'await_user',
                summary: `Approach toward ${obj.name} stalled; inspected live frame, saw a ${obstacleByStrategy}, and held standing posture to ask ${extras.speaker} for a clear path.`,
                evidence_frame_id: postStallFrame,
                speak_final: `I spotted your ${obj.name} ahead, but I paused because there's a ${obstacleByStrategy} right in front of my paws—could you tuck it aside or clear a gap so I can head over?`,
              })],
            },
          )
        } else {
          let nextStepNum = 4
          if (recoveryStrategy === 'nose_back_then_turn') {
            messages.push(
              {
                role: 'assistant',
                content: '',
                reasoning_content: `The live view shows my nose and front paws are right up against a ${obstacleByStrategy} (0.17m away), leaving no room to swing clear. Take a short ${backMeters}m step backward first to give myself turning room, keeping servos armed.`,
                tool_calls: [makeCall(`call_0${nextStepNum}`, 'move_body', {
                  mode: 'walk',
                  direction: 'backward',
                  meters: backMeters,
                })],
              },
              {
                role: 'tool',
                tool_call_id: `call_0${nextStepNum}`,
                content: JSON.stringify({
                  status: 'completed',
                  action_id: `act_app_unhook_${index}`,
                  yaw_delta_deg: 0,
                  yaw_deg: 2,
                  distance_m: backMeters,
                  sector: 0,
                  clearance_m: Number((0.17 + backMeters).toFixed(2)),
                  stall_mask: 0,
                  battery_v: batteryV,
                  visible_hits: [],
                  perception_observed_at: timestamp,
                  perception_fresh_after_motion: true,
                  curiosity: buildCompactCuriosity(2, [suggestedSec, otherOpenSec], [0], true),
                }),
              },
            )
            nextStepNum += 1
          }

          const newYaw = wrapDeg(2 + chosenTurnDeg)
          const turnCallId = `call_0${nextStepNum++}`
          const senseCallId = `call_0${nextStepNum++}`
          const doneCallId = `call_0${nextStepNum++}`
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: recoveryStrategy === 'nose_back_then_turn'
                ? `Backed clear of the ${obstacleByStrategy}. Now angle ${chosenTurnDeg} degrees ${suggestedTurn} toward the open side so I can get a clean view toward ${obj.name}.`
                : `The live view shows a ${obstacleByStrategy} with plenty of open room to my ${suggestedTurn}. No need to back up—turn ${chosenTurnDeg} degrees toward the open ${suggestedTurn} side to route around it.`,
              tool_calls: [makeCall(turnCallId, 'move_body', {
                mode: 'relative_turn',
                degrees: chosenTurnDeg,
              })],
            },
            {
              role: 'tool',
              tool_call_id: turnCallId,
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_app_pivot_${index}`,
                yaw_delta_deg: chosenTurnDeg,
                yaw_deg: newYaw,
                distance_m: 0,
                sector: suggestedSec,
                clearance_m: 1.36,
                stall_mask: 0,
                battery_v: batteryV,
                visible_hits: [],
                perception_observed_at: timestamp,
                perception_fresh_after_motion: true,
                curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Facing clear space to the ${suggestedTurn} now. Inspect the live camera view from this clearer angle to check on ${obj.name}.`,
              tool_calls: [makeCall(senseCallId, 'sense_environment', { inspect_frame: true })],
            },
            {
              role: 'tool',
              tool_call_id: senseCallId,
              content: JSON.stringify({
                status: 'ok',
                frame_id: resenseFrame,
                observed_at: timestamp,
                yaw_deg: newYaw,
                sector: suggestedSec,
                detections: [groundedHit.detection],
                depth_clearance_m: 1.28,
                curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Got a clean unobstructed view of ${obj.name} after checking the obstacle and routing around it. Wrap up and share where it is.`,
              tool_calls: [makeCall(doneCallId, 'complete_or_park_objective', {
                status: 'completed',
                summary: recoveryStrategy === 'nose_back_then_turn'
                  ? `Inspected a close ${obstacleByStrategy} after an approach snag, stepped back ${backMeters}m for swing room, turned ${chosenTurnDeg} degrees ${suggestedTurn}, and re-verified ${obj.name}.`
                  : `Inspected a ${obstacleByStrategy} after an approach snag, turned ${chosenTurnDeg} degrees toward open ${suggestedTurn} space, and re-verified ${obj.name}.`,
                evidence_frame_id: resenseFrame,
                speak_final: recoveryStrategy === 'nose_back_then_turn'
                  ? `My nose was pressed right up against a ${obstacleByStrategy} on the way over, so I gave myself a little space, angled ${suggestedTurn} into open floor, and confirmed your ${obj.name} right ${obj.locationHint}!`
                  : `I noticed a ${obstacleByStrategy} catching my way straight ahead, so I angled ${suggestedTurn} into the open gap and got a clear look at your ${obj.name} right ${obj.locationHint}!`,
              })],
            },
          )
        }
      } else {
        messages.push(
          {
            role: 'user',
            content: baselineUserEnvelope({
              origin: 'human',
              speaker: extras.speaker,
              request: `Walk forward 1.4 meters toward the ${obj.name}.`,
              hasLook,
              yawDeg: 0,
              unvisited: [suggestedSec, otherOpenSec],
              blocked: [],
              batteryV,
              perception: buildAmbientPerception(index, frameBase, timestamp),
              recentDialogue: extras.recentDialogue,
              recentInnerDialogue: extras.recentInnerDialogue,
              timestamp,
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `${extras.speaker} asked me to walk forward 1.4 meters toward the ${obj.name}. Start the forward walk now.`,
            tool_calls: [makeCall('call_01', 'move_body', {
              mode: 'walk',
              direction: 'forward',
              meters: 1.4,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_01',
            content: JSON.stringify({
              status: 'failed',
              action_id: `act_walk_snag_${index}`,
              yaw_delta_deg: 0,
              yaw_deg: 0,
              distance_m: 0.16,
              sector: 0,
              clearance_m: recoveryStrategy === 'nose_back_then_turn' ? 0.18 : 0.25,
              stall_mask: 0,
              battery_v: batteryV,
              obstructed_sector: 0,
              error: 'Locomotion progress stalled (14 consecutive measurements over 5.6s without progress; remaining=1.24)',
              curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [0], true),
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `My forward walk toward the ${obj.name} stopped making progress after 0.16m. Inspect the live camera frame first so I actually understand what blocked me before choosing how to steer.`,
            tool_calls: [makeCall('call_02', 'sense_environment', { inspect_frame: true })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_02',
            content: JSON.stringify({
              status: 'ok',
              frame_id: postStallFrame,
              observed_at: timestamp,
              yaw_deg: 0,
              sector: 0,
              detections: [obstacleDet],
              depth_clearance_m: recoveryStrategy === 'nose_back_then_turn' ? 0.18 : 0.25,
              curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [0], true),
            }),
          },
        )

        if (recoveryStrategy === 'hold_and_ask') {
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Looking through my camera, there is a ${obstacleByStrategy} right across my path toward the ${obj.name}. Stop cleanly while staying upright and ask ${extras.speaker} if they can clear it.`,
              tool_calls: [makeCall('call_03', 'move_body', { mode: 'stop', release_servos: false })],
            },
            {
              role: 'tool',
              tool_call_id: 'call_03',
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_walk_stop_${index}`,
                applied: true,
                release_servos: false,
                body_state: 'standing',
                stall_mask: 0,
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Stopped cleanly upright. Tell ${extras.speaker} what blocked my walk toward their ${obj.name}.`,
              tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
                status: 'await_user',
                summary: `Forward walk toward ${obj.name} stalled; inspected live camera, saw a ${obstacleByStrategy}, and held standing posture while asking ${extras.speaker} for help.`,
                evidence_frame_id: postStallFrame,
                speak_final: `I stopped early because there's a ${obstacleByStrategy} right across the floor in front of me—mind moving it out of the way so I can head over to your ${obj.name}?`,
              })],
            },
          )
        } else {
          let nextStepNum = 3
          if (recoveryStrategy === 'nose_back_then_turn') {
            messages.push(
              {
                role: 'assistant',
                content: '',
                reasoning_content: `Live camera shows I am nose-to-nose with a ${obstacleByStrategy} (0.18m away), so I need a tiny bit of room to swing clear. Step backward ${backMeters}m while keeping servos armed, then angle toward open space.`,
                tool_calls: [makeCall(`call_0${nextStepNum}`, 'move_body', {
                  mode: 'walk',
                  direction: 'backward',
                  meters: backMeters,
                })],
              },
              {
                role: 'tool',
                tool_call_id: `call_0${nextStepNum}`,
                content: JSON.stringify({
                  status: 'completed',
                  action_id: `act_walk_unhook_${index}`,
                  yaw_delta_deg: 0,
                  yaw_deg: 0,
                  distance_m: backMeters,
                  sector: 0,
                  clearance_m: Number((0.18 + backMeters).toFixed(2)),
                  stall_mask: 0,
                  battery_v: batteryV,
                  visible_hits: [],
                  perception_observed_at: timestamp,
                  perception_fresh_after_motion: true,
                  curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [0], true),
                }),
              },
            )
            nextStepNum += 1
          }

          const newYaw = wrapDeg(chosenTurnDeg)
          const turnCallId = `call_0${nextStepNum++}`
          const senseCallId = `call_0${nextStepNum++}`
          const appCallId = `call_0${nextStepNum++}`
          const photoCallId = `call_0${nextStepNum++}`
          const doneCallId = `call_0${nextStepNum++}`
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: recoveryStrategy === 'nose_back_then_turn'
                ? `Got enough room away from the ${obstacleByStrategy}. Now angle ${chosenTurnDeg} degrees toward open floor on my ${suggestedTurn} to route around it.`
                : `Looking at the camera frame, the ${obstacleByStrategy} is off to one side while my ${suggestedTurn} is wide open. Turn ${chosenTurnDeg} degrees toward the open ${suggestedTurn} space to go around it cleanly.`,
              tool_calls: [makeCall(turnCallId, 'move_body', {
                mode: 'relative_turn',
                degrees: chosenTurnDeg,
              })],
            },
            {
              role: 'tool',
              tool_call_id: turnCallId,
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_walk_pivot_${index}`,
                yaw_delta_deg: chosenTurnDeg,
                yaw_deg: newYaw,
                distance_m: 0,
                sector: suggestedSec,
                clearance_m: 1.38,
                stall_mask: 0,
                battery_v: batteryV,
                visible_hits: [],
                perception_observed_at: timestamp,
                perception_fresh_after_motion: true,
                curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Facing clear space now. Inspect the live camera view to check for ${obj.name} from this angle.`,
              tool_calls: [makeCall(senseCallId, 'sense_environment', { inspect_frame: true })],
            },
            {
              role: 'tool',
              tool_call_id: senseCallId,
              content: JSON.stringify({
                status: 'ok',
                frame_id: inspectFrame,
                observed_at: timestamp,
                yaw_deg: newYaw,
                sector: suggestedSec,
                detections: [groundedHit.detection],
                depth_clearance_m: 1.26,
                curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Visually spotted ${obj.name} along the open path. Approach it gently to 0.4m for close confirmation.`,
              tool_calls: [makeCall(appCallId, 'move_body', {
                mode: 'approach',
                target_point: groundedHit.point,
                target_label_or_id: groundedHit.label,
                stop_meters: 0.4,
              })],
            },
            {
              role: 'tool',
              tool_call_id: appCallId,
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_walk_app_${index}`,
                yaw_delta_deg: groundedHit.bearingDeg,
                distance_m: 0.62,
                sector: suggestedSec,
                clearance_m: 0.43,
                stall_mask: 0,
                battery_v: batteryV,
                visible_hits: [closeDet],
                perception_observed_at: timestamp,
                perception_fresh_after_motion: true,
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Reached ${obj.name}. Capture a single close confirmation photo.`,
              tool_calls: [makeCall(photoCallId, 'sense_environment', { capture_photo: true })],
            },
            {
              role: 'tool',
              tool_call_id: photoCallId,
              content: JSON.stringify({
                status: 'ok',
                frame_id: verifyFrame,
                observed_at: timestamp,
                yaw_deg: newYaw,
                sector: suggestedSec,
                detections: [closeDet],
                depth_clearance_m: 0.43,
              }),
            },
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Routed around the ${obstacleByStrategy} into open space and confirmed ${obj.name}. Wrap up cleanly.`,
              tool_calls: [makeCall(doneCallId, 'complete_or_park_objective', {
                status: 'completed',
                summary: recoveryStrategy === 'nose_back_then_turn'
                  ? `Inspected a close ${obstacleByStrategy}, stepped back ${backMeters}m for swing room, turned ${chosenTurnDeg} degrees ${suggestedTurn}, and confirmed ${obj.name}.`
                  : `Inspected a ${obstacleByStrategy}, angled ${chosenTurnDeg} degrees into open ${suggestedTurn} space, and confirmed ${obj.name}.`,
                evidence_frame_id: verifyFrame,
                speak_final: recoveryStrategy === 'nose_back_then_turn'
                  ? `I was pressed right up against a ${obstacleByStrategy}, so I gave myself a bit of room, angled ${suggestedTurn} around it, and found your ${obj.name} right ${obj.locationHint}!`
                  : `A ${obstacleByStrategy} was blocking my straight line, so I angled ${suggestedTurn} into open space and found your ${obj.name} right ${obj.locationHint}!`,
              })],
            },
          )
        }
      }
    } else {
      // Sub-case 0A: Forward path blocked at 0.21m -> ALWAYS inspect live frame first to see what blocked it,
      // then either angle toward open space (varied angles) or hold steady & tell the human what blocked it!
      const subRank = Math.floor(index / 12)
      const suggestLeft = subRank % 2 === 0
      const holdAndAsk = subRank % 4 === 3
      const suggestedTurn = suggestLeft ? 'left' : 'right'
      const openAngles = suggestLeft ? ([40, 55, 65, 75, 45, 60] as const) : ([-40, -55, -65, -75, -45, -60] as const)
      const chosenTurnDeg = openAngles[subRank % openAngles.length]!
      const suggestedSec = sectorOf(wrapDeg(chosenTurnDeg))
      const otherOpenSec = 4
      const blockedItem = holdAndAsk
        ? (subRank % 2 === 0 ? 'power cord stretched across the rug' : 'low storage bin')
        : (suggestLeft ? 'chair leg on the right' : 'cabinet edge on the left')
      const obstacleDet = {
        id: `trk_blk_item_${index}`,
        label: holdAndAsk ? 'power cord' : 'chair',
        conf: 0.86,
        bearing_deg: holdAndAsk ? 0 : (suggestLeft ? -16 : 16),
        range_m: 0.21,
        box: { x: holdAndAsk ? 0.32 : (suggestLeft ? 0.54 : 0.20), y: 0.50, width: 0.26, height: 0.38 },
      }
      const postBlockFrame = makeCameraFrameId(frameBase + 1)
      const inspectFrame = makeCameraFrameId(frameBase + 2)
      const verifyFrame = makeCameraFrameId(frameBase + 3)
      messages.push(
        {
          role: 'user',
          content: baselineUserEnvelope({
            origin: 'human',
            speaker: extras.speaker,
            request: `Walk forward 1.2 meters toward the ${obj.name}.`,
            hasLook,
            yawDeg: 0,
            unvisited: [suggestedSec, otherOpenSec],
            blocked: [],
            batteryV,
            perception: buildAmbientPerception(index, frameBase, timestamp),
            recentDialogue: extras.recentDialogue,
            recentInnerDialogue: extras.recentInnerDialogue,
            timestamp,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `${extras.speaker} asked me to head forward 1.2 meters toward the ${obj.name}. Start walking forward now.`,
          tool_calls: [makeCall('call_01', 'move_body', {
            mode: 'walk',
            direction: 'forward',
            meters: 1.2,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({
            status: 'failed',
            action_id: `act_blk_${index}_1`,
            yaw_delta_deg: 0,
            distance_m: 0.12,
            sector: 0,
            clearance_m: 0.21,
            stall_mask: 0,
            battery_v: batteryV,
            error: `Forward path blocked at 0.21m (clearance=0.21m, suggestedTurn=${suggestedTurn})`,
            curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [0], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `My walk stopped early because depth detected something 0.21m ahead. Inspect the live camera frame first so I know what is actually blocking my path toward the ${obj.name}.`,
          tool_calls: [makeCall('call_01b', 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01b',
          content: JSON.stringify({
            status: 'ok',
            frame_id: postBlockFrame,
            observed_at: timestamp,
            yaw_deg: 0,
            sector: 0,
            detections: [obstacleDet],
            depth_clearance_m: 0.21,
            curiosity: buildCompactCuriosity(0, [suggestedSec, otherOpenSec], [0], true),
          }),
        },
      )

      if (holdAndAsk) {
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `The live camera shows a ${blockedItem} right across my path toward the ${obj.name}. Hold steady in standing posture without releasing servos and ask ${extras.speaker} for a clear path.`,
            tool_calls: [makeCall('call_02', 'move_body', {
              mode: 'stop',
              release_servos: false,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_02',
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_blk_stop_${index}`,
              applied: true,
              release_servos: false,
              body_state: 'standing',
              stall_mask: 0,
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Holding steady upright. Let ${extras.speaker} know naturally what blocked my way.`,
            tool_calls: [makeCall('call_03', 'complete_or_park_objective', {
              status: 'await_user',
              summary: `Forward walk stopped at 0.21m; live inspection confirmed a ${blockedItem} across the path, so I held standing posture and asked ${extras.speaker} to clear it.`,
              evidence_frame_id: postBlockFrame,
              speak_final: `I stopped right here because there's a ${blockedItem} blocking my way toward your ${obj.name}—could you move it aside or let me know which way you'd like me to go around?`,
            })],
          },
        )
      } else {
        const newYaw = wrapDeg(chosenTurnDeg)
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `The live view shows a ${blockedItem} straight ahead, while the space to my ${suggestedTurn} is open. Angle ${chosenTurnDeg} degrees ${suggestedTurn} to route around it.`,
            tool_calls: [makeCall('call_02', 'move_body', {
              mode: 'relative_turn',
              degrees: chosenTurnDeg,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_02',
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_blk_${index}_2`,
              yaw_delta_deg: chosenTurnDeg,
              yaw_deg: newYaw,
              sector: suggestedSec,
              clearance_m: 1.32,
              stall_mask: 0,
              visible_hits: [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Angled clear of the ${blockedItem} into open space. Inspect the live camera frame for ${obj.name}.`,
            tool_calls: [makeCall('call_03', 'sense_environment', { inspect_frame: true })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_03',
            content: JSON.stringify({
              status: 'ok',
              frame_id: inspectFrame,
              observed_at: timestamp,
              yaw_deg: newYaw,
              sector: suggestedSec,
              detections: [groundedHit.detection],
              depth_clearance_m: 1.24,
              curiosity: buildCompactCuriosity(newYaw, [otherOpenSec], [0], true),
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Visually spotted ${obj.name} past the open side. Approach it gently to 0.4m for close confirmation.`,
            tool_calls: [makeCall('call_04', 'move_body', {
              mode: 'approach',
              target_point: groundedHit.point,
              target_label_or_id: groundedHit.label,
              stop_meters: 0.4,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_04',
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_blk_${index}_3`,
              yaw_delta_deg: groundedHit.bearingDeg,
              distance_m: 0.64,
              sector: suggestedSec,
              clearance_m: 0.44,
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [closeDet],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Reached ${obj.name}. Capture a single close confirmation photo.`,
            tool_calls: [makeCall('call_05', 'sense_environment', { capture_photo: true })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_05',
            content: JSON.stringify({
              status: 'ok',
              frame_id: verifyFrame,
              observed_at: timestamp,
              yaw_deg: newYaw,
              sector: suggestedSec,
              detections: [closeDet],
              depth_clearance_m: 0.44,
            }),
          },
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Cleared the ${blockedItem} and visually confirmed ${obj.name}. Complete the objective warmly.`,
            tool_calls: [makeCall('call_06', 'complete_or_park_objective', {
              status: 'completed',
              summary: `Inspected a ${blockedItem} after a 0.21m depth stop, angled ${chosenTurnDeg} degrees ${suggestedTurn} into open space, and confirmed ${obj.name}.`,
              evidence_frame_id: verifyFrame,
              speak_final: `There was a ${blockedItem} blocking me straight ahead, so I angled ${suggestedTurn} around it and found your ${obj.name} right ${obj.locationHint}!`,
            })],
          },
        )
      }
    }
  } else if (variant === 1) {
    // Mode 1: Causal visual recovery for stalled `move_body(relative_turn)` (`+degrees` left & `-degrees` right):
    // ALWAYS inspect the live camera frame first to see what caught the turn, then branch across:
    // - nose-pressed step-back (0.20..0.30m) + varied opposite-sign open turn (~45%)
    // - direct opposite-sign open turn when opposite side is wide open (~30%)
    // - standing stop (release_servos: false) + honest report when clutter/cord blocks both sides (~25%)
    // NEVER emit `release_servos: true` and NEVER retry a same-sign `relative_turn` after a stalled turn!
    const subIdx = Math.floor(index / 4)
    const startSector = index % 8
    const yawOffsets = [0, -18, 12, -14, 9, -11, 17, -7] as const
    const yawOffset = yawOffsets[subIdx % yawOffsets.length]!
    const startYaw = wrapDeg(startSector * 45 + yawOffset)
    const turnLeftFirst = subIdx % 2 === 0
    const stepOffset = Math.floor(subIdx / 2) % 2 === 0 ? 1 : 2
    const stalledSec = (startSector + (turnLeftFirst ? stepOffset : 8 - stepOffset)) % 8
    const oppositeSec = (startSector + (turnLeftFirst ? 6 : 2)) % 8
    const extraOpenSec = (startSector + 4) % 8
    const firstTurnDeg = wrapDeg(stalledSec * 45 - startYaw)
    const stalledTurnDirection = turnLeftFirst ? 'left' : 'right'
    const oppositeTurnLabel = turnLeftFirst ? 'right' : 'left'
    const stallYawDelta = subIdx % 3 === 0
      ? (turnLeftFirst ? -7.7 : 7.4)
      : (turnLeftFirst ? 6.8 : -6.5)
    const postStallYaw = wrapDeg(Math.round(startYaw + stallYawDelta))
    const postStallSec = sectorOf(postStallYaw)
    // Varied opposite-sign open angles (strictly opposite sign of firstTurnDeg!)
    const variedOppMagnitudes = [55, 65, 75, 80, 50, 70] as const
    const oppMag = variedOppMagnitudes[subIdx % variedOppMagnitudes.length]!
    const oppositeTurnDeg = turnLeftFirst ? -oppMag : oppMag
    const oppYaw = wrapDeg(postStallYaw + oppositeTurnDeg)
    const oppLandingSec = sectorOf(oppYaw)
    const unhookMeters = ([0.20, 0.24, 0.26, 0.22, 0.28, 0.30] as const)[subIdx % 6]!
    const turnRecoveryKind: 'nose_back_and_turn' | 'direct_opposite_turn' | 'hold_or_double_stall' =
      subIdx % 6 === 0 || subIdx % 6 === 2 || subIdx % 6 === 4
        ? 'nose_back_and_turn'
        : subIdx % 6 === 1 || subIdx % 6 === 3
          ? 'direct_opposite_turn'
          : 'hold_or_double_stall'
    const requestTemplates = [
      `I'm looking for my ${obj.name}. Can you help me find it?`,
      `Find my ${obj.name} and go check it.`,
      `Can you look around the room and spot my ${obj.name}?`,
    ] as const
    const mode1Request = requestTemplates[subIdx % requestTemplates.length]!
    const neg1 = buildNegativeSearchDetections(obj, index * 5 + 1, frameBase + 1)
    const frame1 = makeCameraFrameId(frameBase + 1)
    const postStallFrame = makeCameraFrameId(frameBase + 2)
    const frame2 = makeCameraFrameId(frameBase + 3)
    const verifyFrame = makeCameraFrameId(frameBase + 4)
    const stallClearance = turnRecoveryKind === 'nose_back_and_turn'
      ? Number((0.16 + (subIdx % 3) * 0.02).toFixed(2))
      : Number((0.26 + (subIdx % 3) * 0.03).toFixed(2))
    const unhookClearance = Number((stallClearance + unhookMeters).toFixed(2))
    const remainingDeg = Math.abs(firstTurnDeg - stallYawDelta).toFixed(1)
    const caughtItem = turnRecoveryKind === 'hold_or_double_stall'
      ? 'tangled power cord and chair leg'
      : (subIdx % 2 === 0 ? 'chair leg' : 'cabinet corner')
    const caughtDet = {
      id: `trk_turn_blk_${index}`,
      label: turnRecoveryKind === 'hold_or_double_stall' ? 'power cord' : 'chair',
      conf: 0.85,
      bearing_deg: turnLeftFirst ? 15 : -15,
      range_m: stallClearance,
      box: { x: turnLeftFirst ? 0.16 : 0.58, y: 0.46, width: 0.24, height: 0.44 },
    }

    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: mode1Request,
          hasLook,
          yawDeg: startYaw,
          unvisited: [stalledSec, oppositeSec, extraOpenSec],
          blocked: [],
          batteryV,
          perception: buildAmbientPerception(index, frameBase, timestamp),
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `${extras.speaker} asked for help finding their ${obj.name}. Acknowledge warmly and look through the live camera first.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 4, split),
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
        content: makeConcurrentSpeechReceipt(`tts_obs1_ack_${index}`, index % 2 === 0),
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: neg1.detections,
          curiosity: buildCompactCuriosity(startYaw, [stalledSec, oppositeSec, extraOpenSec], [], true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `The current camera view shows ${neg1.summaryPhrase}${neg1.detections.length ? `, not ${obj.name}` : ''}. Turn ${firstTurnDeg} degrees toward an unvisited side of the room to search.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: firstTurnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'failed',
          action_id: `act_turn_stall_${index}_1`,
          yaw_delta_deg: stallYawDelta,
          yaw_deg: postStallYaw,
          distance_m: 0,
          sector: postStallSec,
          clearance_m: stallClearance,
          stall_mask: 0,
          battery_v: batteryV,
          stalled_turn_direction: stalledTurnDirection,
          obstructed_sector: stalledSec,
          error: `Locomotion progress stalled (14 consecutive measurements over 5.6s without progress; remaining=${remainingDeg})`,
          curiosity: buildCompactCuriosity(postStallYaw, [oppositeSec, extraOpenSec], [stalledSec], true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `My ${stalledTurnDirection} turn stalled while looking for ${obj.name}. Inspect the live camera frame first so I can see what actually caught my leg before deciding how to move.`,
        tool_calls: [makeCall('call_02b', 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02b',
        content: JSON.stringify({
          status: 'ok',
          frame_id: postStallFrame,
          observed_at: timestamp,
          yaw_deg: postStallYaw,
          sector: postStallSec,
          detections: [caughtDet],
          depth_clearance_m: stallClearance,
          curiosity: buildCompactCuriosity(postStallYaw, [oppositeSec, extraOpenSec], [stalledSec], true),
        }),
      },
    )

    if (turnRecoveryKind === 'hold_or_double_stall') {
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Looking at the live frame, there is a ${caughtItem} crowding my legs on this side, so turning further risks snagging. Stop cleanly while staying upright with servos armed and tell ${extras.speaker} honestly.`,
          tool_calls: [makeCall('call_03', 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_03',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_turn_stop_${index}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Holding steady upright. Ask ${extras.speaker} for a bit of room so I can keep looking for their ${obj.name}.`,
          tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
            status: index % 16 < 8 ? 'failed' : 'await_user',
            summary: `Turn to the ${stalledTurnDirection} stalled; live inspection showed a ${caughtItem} crowding my stance, so I held upright without releasing servos.`,
            evidence_frame_id: postStallFrame,
            speak_final: `My turn to the ${stalledTurnDirection} caught near a ${caughtItem}, so I stopped upright rather than tangling my legs. Could you give me a little room so I can keep looking for your ${obj.name}?`,
          })],
        },
      )
    } else {
      if (turnRecoveryKind === 'nose_back_and_turn') {
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `The live camera shows my front paw and nose are pressed right against the ${caughtItem} (${stallClearance}m away). Never retry turning ${stalledTurnDirection} into the snag—step backward ${unhookMeters}m first to get swing room while keeping servos armed.`,
            tool_calls: [makeCall('call_02c', 'move_body', {
              mode: 'walk',
              direction: 'backward',
              meters: unhookMeters,
            })],
          },
          {
            role: 'tool',
            tool_call_id: 'call_02c',
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_turn_unhook_${index}`,
              yaw_delta_deg: 0,
              yaw_deg: postStallYaw,
              distance_m: unhookMeters,
              sector: postStallSec,
              clearance_m: unhookClearance,
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(postStallYaw, [oppositeSec, extraOpenSec], [stalledSec], true),
            }),
          },
        )
      }

      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: turnRecoveryKind === 'nose_back_and_turn'
            ? `Backed clear ${unhookMeters}m from the ${caughtItem}. Now angle ${oppositeTurnDeg} degrees toward the open ${oppositeTurnLabel} side to keep searching for ${obj.name}.`
            : `The live view shows the ${caughtItem} is only on my ${stalledTurnDirection} while my ${oppositeTurnLabel} side is wide open. No need to back up—angle ${oppositeTurnDeg} degrees ${oppositeTurnLabel} into open space to keep looking for ${obj.name}.`,
          tool_calls: [makeCall('call_03', 'move_body', { mode: 'relative_turn', degrees: oppositeTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_03',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_turn_ok_${index}`,
            yaw_delta_deg: oppositeTurnDeg,
            yaw_deg: oppYaw,
            distance_m: 0,
            sector: oppLandingSec,
            clearance_m: 1.38,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(oppYaw, [extraOpenSec], [stalledSec], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Swung cleanly ${oppositeTurnLabel} into open space. Inspect the live camera frame for ${obj.name}.`,
          tool_calls: [makeCall('call_04', 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_04',
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: oppYaw,
            sector: oppLandingSec,
            detections: [groundedHit.detection],
            depth_clearance_m: 1.25,
            curiosity: buildCompactCuriosity(oppYaw, [extraOpenSec], [stalledSec], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Visually spotted ${obj.name} in the clear direction. Approach it to 0.4m for close confirmation.`,
          tool_calls: [makeCall('call_05', 'move_body', {
            mode: 'approach',
            target_point: groundedHit.point,
            target_label_or_id: groundedHit.label,
            stop_meters: 0.4,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_05',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_turn_app_${index}`,
            yaw_delta_deg: groundedHit.bearingDeg,
            distance_m: 0.65,
            sector: oppLandingSec,
            clearance_m: 0.43,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [closeDet],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Arrived near ${obj.name}. Take a single close confirmation photo.`,
          tool_calls: [makeCall('call_06', 'sense_environment', { capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_06',
          content: JSON.stringify({
            status: 'ok',
            frame_id: verifyFrame,
            observed_at: timestamp,
            yaw_deg: oppYaw,
            sector: oppLandingSec,
            detections: [closeDet],
            depth_clearance_m: 0.43,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Confirmed ${obj.name} after checking what caught my turn and swinging into open space. Wrap up warmly.`,
          tool_calls: [makeCall('call_07', 'complete_or_park_objective', {
            status: 'completed',
            summary: turnRecoveryKind === 'nose_back_and_turn'
              ? `Inspected a close ${caughtItem} after a ${stalledTurnDirection} turn snag, stepped back ${unhookMeters}m for swing room, angled ${oppositeTurnDeg} degrees ${oppositeTurnLabel}, and confirmed ${obj.name}.`
              : `Inspected a ${caughtItem} on my ${stalledTurnDirection}, angled ${oppositeTurnDeg} degrees into open ${oppositeTurnLabel} space, and confirmed ${obj.name}.`,
            evidence_frame_id: verifyFrame,
            speak_final: turnRecoveryKind === 'nose_back_and_turn'
              ? `My ${stalledTurnDirection} turn was tight against a ${caughtItem}, so I gave myself a little space, swung ${oppositeTurnLabel} into clear floor, and found your ${obj.name} right ${obj.locationHint}!`
              : `A ${caughtItem} blocked my ${stalledTurnDirection} turn, so I swung ${oppositeTurnLabel} into the open side instead and found your ${obj.name} right ${obj.locationHint}!`,
          })],
        },
      )
    }
  } else if (variant === 2) {
    // Mode 2: `move_body(relative_turn)` failing with `"Orientation evidence unavailable or reference changed"`
    // -> hold standing posture (`move_body({ mode: "stop", release_servos: false })` — NEVER `true`!)
    // or directly re-sense `sense_environment({ inspect_frame: true, curiosity_sectors: true })` to re-anchor heading.
    const startSector = index % 8
    const startYaw = wrapDeg(startSector * 45)
    const targetSec = (startSector + (Math.floor(index / 4) % 2 === 0 ? 2 : 6)) % 8
    const targetTurnDeg = shortestTurnDeg(startSector, targetSec)
    const targetYaw = wrapDeg(targetSec * 45)
    const altSec = (startSector + 4) % 8
    const useStopBeforeResense = Math.floor(index / 4) % 2 === 0
    const neg1 = buildNegativeSearchDetections(obj, index * 7 + 2, frameBase + 1)
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const frame3 = makeCameraFrameId(frameBase + 3)
    const verifyFrame = makeCameraFrameId(frameBase + 4)

    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: `Look around for the ${obj.name} and verify where it is.`,
          hasLook,
          yawDeg: startYaw,
          unvisited: [targetSec, altSec],
          blocked: [],
          batteryV,
          perception: buildAmbientPerception(index + 2, frameBase, timestamp),
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Acknowledge ${extras.speaker} and inspect the live camera frame (inspect_frame=true) for ${obj.name} with SpatialCuriosity.`,
        tool_calls: [
          makeCall('call_ack', 'speak_aloud', {
            text: pickSearchAckLine(obj.name, index + 2, split),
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
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: neg1.detections,
          curiosity: buildCompactCuriosity(startYaw, [targetSec, altSec], []),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `The current camera view in sector ${startSector} shows ${neg1.summaryPhrase}${neg1.detections.length ? `, not ${obj.name}` : ''}. Turn ${targetTurnDeg} degrees toward unvisited open sector ${targetSec}.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: targetTurnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'failed',
          action_id: `act_orient_${index}_1`,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          distance_m: 0,
          sector: startSector,
          clearance_m: 1.22,
          stall_mask: 0,
          battery_v: batteryV,
          error: 'Orientation evidence unavailable or reference changed',
          curiosity: buildCompactCuriosity(startYaw, [targetSec, altSec], []),
        }),
      },
    )

    if (useStopBeforeResense) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Orientation evidence dropped during the turn. Stop locomotion while holding standing posture (keep servos active, never release servos) before re-sensing to re-anchor heading.`,
          tool_calls: [makeCall('call_03', 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_03',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_orient_stop_${index}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Holding steady in standing posture. Re-sense the live camera and curiosity sectors to re-anchor heading.`,
          tool_calls: [makeCall('call_04', 'sense_environment', {
            inspect_frame: true,
            curiosity_sectors: true,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_04',
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: targetYaw,
            sector: targetSec,
            detections: [groundedHit.detection],
            depth_clearance_m: 1.18,
            curiosity: buildCompactCuriosity(targetYaw, [altSec], []),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Heading re-anchored in sector ${targetSec} and visually spotted ${obj.name}. Approach it to 0.4m for close confirmation.`,
          tool_calls: [makeCall('call_05', 'move_body', {
            mode: 'approach',
            target_point: groundedHit.point,
            target_label_or_id: groundedHit.label,
            stop_meters: 0.4,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_05',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_orient_app_${index}`,
            yaw_delta_deg: groundedHit.bearingDeg,
            distance_m: 0.65,
            sector: targetSec,
            clearance_m: 0.42,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [closeDet],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Reached ${obj.name}. Capture a close confirmation photo.`,
          tool_calls: [makeCall('call_06', 'sense_environment', { capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_06',
          content: JSON.stringify({
            status: 'ok',
            frame_id: verifyFrame,
            observed_at: timestamp,
            yaw_deg: targetYaw,
            sector: targetSec,
            detections: [closeDet],
            depth_clearance_m: 0.42,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Confirmed ${obj.name} in ${verifyFrame} after safely re-anchoring heading without disarming servos. Complete the objective.`,
          tool_calls: [makeCall('call_07', 'complete_or_park_objective', {
            status: 'completed',
            summary: `Held standing posture without releasing servos after orientation reference loss, re-anchored heading in sector ${targetSec}, and confirmed ${obj.name}.`,
            evidence_frame_id: verifyFrame,
            speak_final: `My heading reference reset for a second, so I paused upright to re-check my view and spotted your ${obj.name} right ${obj.locationHint}!`,
          })],
        },
      )
    } else {
      const neg2 = buildNegativeSearchDetections(obj, index * 7 + 5, frameBase + 2)
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Orientation evidence dropped during the turn. Stay upright without disarming servos and re-sense the live camera and curiosity sectors to re-anchor heading.`,
          tool_calls: [makeCall('call_03', 'sense_environment', {
            inspect_frame: true,
            curiosity_sectors: true,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_03',
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: startYaw,
            sector: startSector,
            detections: neg2.detections,
            depth_clearance_m: 1.24,
            curiosity: buildCompactCuriosity(startYaw, [targetSec, altSec], []),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Heading is re-anchored in sector ${startSector} and the view shows ${neg2.summaryPhrase}${neg2.detections.length ? `, not ${obj.name}` : ''}. Turn ${targetTurnDeg} degrees toward unvisited open sector ${targetSec}.`,
          tool_calls: [makeCall('call_04', 'move_body', { mode: 'relative_turn', degrees: targetTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_04',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_orient_retry_${index}`,
            yaw_delta_deg: targetTurnDeg,
            yaw_deg: targetYaw,
            distance_m: 0,
            sector: targetSec,
            clearance_m: 1.3,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(targetYaw, [altSec], []),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Turn succeeded after re-anchoring heading. Inspect the live camera frame (inspect_frame=true) in sector ${targetSec}.`,
          tool_calls: [makeCall('call_05', 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_05',
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame3,
            observed_at: timestamp,
            yaw_deg: targetYaw,
            sector: targetSec,
            detections: [groundedHit.detection],
            depth_clearance_m: 1.15,
            curiosity: buildCompactCuriosity(targetYaw, [altSec], []),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Visually spotted ${obj.name} in sector ${targetSec}. Approach it to 0.4m for close confirmation.`,
          tool_calls: [makeCall('call_06', 'move_body', {
            mode: 'approach',
            target_point: groundedHit.point,
            target_label_or_id: groundedHit.label,
            stop_meters: 0.4,
          })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_06',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_orient_app2_${index}`,
            yaw_delta_deg: groundedHit.bearingDeg,
            distance_m: 0.64,
            sector: targetSec,
            clearance_m: 0.43,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [closeDet],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Arrived at ${obj.name}. Capture a close confirmation photo.`,
          tool_calls: [makeCall('call_07', 'sense_environment', { capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_07',
          content: JSON.stringify({
            status: 'ok',
            frame_id: verifyFrame,
            observed_at: timestamp,
            yaw_deg: targetYaw,
            sector: targetSec,
            detections: [closeDet],
            depth_clearance_m: 0.43,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Confirmed ${obj.name} in ${verifyFrame} after re-anchoring heading. Complete the objective.`,
          tool_calls: [makeCall('call_08', 'complete_or_park_objective', {
            status: 'completed',
            summary: `Re-anchored heading via sense_environment after orientation evidence loss, turned to sector ${targetSec}, and confirmed ${obj.name}.`,
            evidence_frame_id: verifyFrame,
            speak_final: `Re-checked my heading and found your ${obj.name} right ${obj.locationHint}!`,
          })],
        },
      )
    }
  } else {
    // Mode 3: Duplicate/unchanged `sense_environment` pivot to open unvisited sector.
    const pivotLeft = Math.floor(index / 4) % 2 === 1
    const pivotSec = pivotLeft ? 2 : 6
    const pivotDeg = pivotLeft ? 90 : -90
    const dupUnvisited = pivotLeft ? [2, 4] : [6, 4]
    const dupFrame0 = makeCameraFrameId(frameBase)
    const dupFrame1 = makeCameraFrameId(frameBase + 1)
    const verifyFrame = makeCameraFrameId(frameBase + 2)
    messages.push(
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker: extras.speaker,
          request: `Look around for the ${obj.name}.`,
          hasLook,
          yawDeg: 0,
          unvisited: dupUnvisited,
          blocked: [],
          batteryV,
          perception: buildAmbientPerception(index + 1, frameBase, timestamp),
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
        content: makeConcurrentSpeechReceipt(`tts_obs3_ack_${index}`, index % 2 === 1),
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: dupFrame1,
          observed_at: timestamp,
          yaw_deg: 0,
          sector: 0,
          detections: [],
          curiosity: buildCompactCuriosity(0, dupUnvisited, []),
          duplicate_of_call_id: 'call_00',
          unchanged_since_frame_id: dupFrame0,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Sensor state is unchanged in sector 0 with no sign of ${obj.name}. Pivot immediately by turning ${pivotDeg} degrees to open unvisited sector ${pivotSec} instead of re-sensing here.`,
        tool_calls: [makeCall('call_02', 'move_body', { mode: 'relative_turn', degrees: pivotDeg })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_dup_${index}_1`,
          yaw_delta_deg: pivotDeg,
          yaw_deg: pivotDeg,
          sector: pivotSec,
          clearance_m: 1.3,
          stall_mask: 0,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(pivotDeg, [4], []),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Pivoted to sector ${pivotSec}. Capture a confirmation photo in the new direction to verify ${obj.name}.`,
        tool_calls: [makeCall('call_03', 'sense_environment', { capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'ok',
          frame_id: verifyFrame,
          observed_at: timestamp,
          yaw_deg: pivotDeg,
          sector: pivotSec,
          detections: [closeDet],
          depth_clearance_m: 0.52,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${obj.name} in ${verifyFrame}. Finish cleanly.`,
        tool_calls: [makeCall('call_04', 'complete_or_park_objective', {
          status: 'completed',
          summary: `Pivoted from unchanged sector 0 to sector ${pivotSec} and confirmed ${obj.name} at 0.52m.`,
          evidence_frame_id: verifyFrame,
          speak_final: `Found your ${obj.name} to my ${pivotLeft ? 'left' : 'right'}, ${obj.locationHint}!`,
        })],
      },
    )
  }

  return {
    id: `tl-${split}-obs-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'obstacle_stall_recovery',
    origin: 'human',
    enableThinking: index % 2 === 1,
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
    const stHitA = makeTargetDetection({
      id: `trk_st_a_${index}`,
      obj: objA,
      box: CLOSEUP_DETECTION_BOXES[index % CLOSEUP_DETECTION_BOXES.length]!,
      conf: 0.88,
      rangeM: 0.48,
      useHeadNoun: false,
    })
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
          visible_hits: [stHitA.detection],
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
          detections: [stHitA.detection],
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
    const steerBox = TARGET_DETECTION_BOXES[index % TARGET_DETECTION_BOXES.length]!
    const stHitB = makeTargetDetection({
      id: `trk_st_b_${index}`,
      obj: objB,
      box: steerBox,
      conf: 0.86,
      rangeM: 0.55,
      useHeadNoun: false,
    })
    messages.push(
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: `f_st_${index}_1`,
          yaw_deg: 0,
          sector: 0,
          detections: [stHitB.detection],
          curiosity: { unvisited: [1, 2, 3, 4, 5, 6, 7], blocked: [] },
          live_user_steering: [{ speaker: extras.speaker, text: `Actually look for my ${objB.name} instead.` }],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `User retargeted search via live_user_steering to ${objB.name}, which is visible in the current view at [${stHitB.point[0]}, ${stHitB.point[1]}]. Capture a confirmation photo and project [${stHitB.point[0]}, ${stHitB.point[1]}] via MoGe-2.`,
        tool_calls: [makeCall('call_02', 'sense_environment', {
          capture_photo: true,
          points: [{ label: stHitB.label, point: stHitB.point }],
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
          detections: [stHitB.detection],
          projected_points: [{
            label: stHitB.label,
            point: stHitB.point,
            available: true,
            range_m: 0.55,
            bearing_deg: stHitB.bearingDeg,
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
    enableThinking: index % 2 === 1,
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
    speakFinal: 'All set—I turned left ninety degrees!',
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
    request: 'Stop moving and hold still.',
    tool: 'move_body',
    args: { mode: 'stop', release_servos: false },
    toolResult: { status: 'completed', action_id: 'act_os_6b', applied: true, release_servos: false, body_state: 'standing', stall_mask: 0 },
    summary: 'Stopped moving while holding standing posture.',
    speakFinal: 'Stopped and holding steady.',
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
  {
    request: 'Walk forward 0.6 meters and tell me what your body telemetry reported.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'forward', meters: 0.6 },
    toolResult: { status: 'completed', action_id: 'act_os_9', distance_m: 0.61, yaw_delta_deg: 1.2, yaw_deg: 1.2, sector: 0, clearance_m: 1.84, stall_mask: 0, battery_v: 8.1 },
    summary: 'Walked forward 0.61m (yaw 1.2 deg, clearance 1.84m, battery 8.1V, stall_mask 0) and reported body telemetry.',
    speakFinal: 'I walked forward 0.61 meters and held a steady heading near 1.2 degrees yaw with 1.84 meters of forward clearance. My battery is at 8.1 volts and all joints moved cleanly with no stalls.',
  },
  {
    request: 'Take a short 0.8 meter walk forward, then give me a quick readout of your distance, heading, clearance, and joint health.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'forward', meters: 0.8 },
    toolResult: { status: 'completed', action_id: 'act_os_10', distance_m: 0.79, yaw_delta_deg: -1.8, yaw_deg: -1.8, sector: 0, clearance_m: 1.52, stall_mask: 0, battery_v: 8.05 },
    summary: 'Walked forward 0.79m (yaw -1.8 deg, clearance 1.52m, battery 8.05V, stall_mask 0) and reported body telemetry.',
    speakFinal: 'I covered 0.79 meters forward, finishing at a heading of minus 1.8 degrees yaw with 1.52 meters of open clearance ahead. Battery reads 8.05 volts and every joint tracked smoothly without any stalls.',
  },
  {
    request: 'Step back 0.4 meters and let me know your measured distance, yaw, clearance, and battery status.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'backward', meters: 0.4 },
    toolResult: { status: 'completed', action_id: 'act_os_11', distance_m: 0.41, yaw_delta_deg: 0.6, yaw_deg: 0.6, sector: 0, clearance_m: 2.15, stall_mask: 0, battery_v: 8.14 },
    summary: 'Walked backward 0.41m (yaw 0.6 deg, clearance 2.15m, battery 8.14V, stall_mask 0) and reported body telemetry.',
    speakFinal: 'I stepped back 0.41 meters while keeping my yaw heading steady at 0.6 degrees, with 2.15 meters of clearance ahead. My battery is healthy at 8.14 volts and all joints are stall-free.',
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
    speakFinal: 'There you go—I turned right forty-five degrees!',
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
  {
    request: 'Walk forward 0.5 meters and report what your body telemetry measured.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'forward', meters: 0.5 },
    toolResult: { status: 'completed', action_id: 'act_ev_6', distance_m: 0.51, yaw_delta_deg: 0.9, yaw_deg: 0.9, sector: 0, clearance_m: 1.68, stall_mask: 0, battery_v: 8.08 },
    summary: 'Walked forward 0.51m (yaw 0.9 deg, clearance 1.68m, battery 8.08V, stall_mask 0) and reported body telemetry.',
    speakFinal: 'I walked forward 0.51 meters with a steady heading of 0.9 degrees yaw and 1.68 meters of forward clearance. Battery is healthy at 8.08 volts and all joints operated cleanly with zero stalls.',
  },
  {
    request: 'Move ahead 0.7 meters and tell me your distance, yaw heading, forward clearance, and battery health.',
    tool: 'move_body',
    args: { mode: 'walk', direction: 'forward', meters: 0.7 },
    toolResult: { status: 'completed', action_id: 'act_ev_7', distance_m: 0.69, yaw_delta_deg: -1.1, yaw_deg: -1.1, sector: 0, clearance_m: 1.93, stall_mask: 0, battery_v: 8.11 },
    summary: 'Walked forward 0.69m (yaw -1.1 deg, clearance 1.93m, battery 8.11V, stall_mask 0) and reported body telemetry.',
    speakFinal: 'I moved ahead 0.69 meters, ending at minus 1.1 degrees yaw with 1.93 meters of clear space in front. My battery is sitting at 8.11 volts and all joints stayed healthy with no stalls.',
  },
  {
    request: 'Freeze right there and stop walking.',
    tool: 'move_body',
    args: { mode: 'stop', release_servos: false },
    toolResult: { status: 'completed', action_id: 'act_ev_8', applied: true, release_servos: false, body_state: 'standing', stall_mask: 0 },
    summary: 'Stopped walking while holding standing posture.',
    speakFinal: 'Stopped and holding steady right here.',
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
  const batteryV = typeof spec.toolResult.battery_v === 'number' ? spec.toolResult.battery_v : 8.1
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
        batteryV,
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
    request: "Walk forward 0.5 meters, sit down, and finally say 'All settled in'.",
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
        args: { text: 'All settled in.', mode: 'conversation' },
      },
    ],
    summary: 'Walked forward 0.5 meters, sat down, and announced All settled in.',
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

const PHANTOM_COCO_BLIPS = [
  { label: 'aeroplane', conf: 0.54, bearing_deg: -8, box: { x: 0.52, y: 0.18, width: 0.24, height: 0.16 } },
  { label: 'fire hydrant', conf: 0.58, bearing_deg: 11, box: { x: 0.24, y: 0.46, width: 0.14, height: 0.28 } },
  { label: 'sports ball', conf: 0.62, bearing_deg: -14, box: { x: 0.66, y: 0.58, width: 0.11, height: 0.11 } },
  { label: 'parking meter', conf: 0.51, bearing_deg: 15, box: { x: 0.19, y: 0.34, width: 0.12, height: 0.36 } },
  { label: 'surfboard', conf: 0.49, bearing_deg: -19, box: { x: 0.71, y: 0.22, width: 0.15, height: 0.48 } },
  { label: 'baseball bat', conf: 0.44, bearing_deg: 6, box: { x: 0.41, y: 0.49, width: 0.08, height: 0.26 } },
] as const

const DEV_FULL_AUTO_PRIOR_DIALOGUES: ReadonlyArray<ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>> = [
  [
    { role: 'user', content: 'Remember when the passive detector glitched on a toy airplane earlier?' },
    { role: 'assistant', content: 'Yes, that was just a stray sensor tag—nothing actually there.' },
  ],
  [
    { role: 'user', content: 'Thanks for checking the desk mug a few minutes ago.' },
    { role: 'assistant', content: 'Happy to help! All wrapped up with that.' },
  ],
  [
    { role: 'user', content: 'Earlier I thought the camera feed flickered near the doorway.' },
    { role: 'assistant', content: 'Fair point—I will rely on what I actually see live.' },
  ],
  [
    { role: 'user', content: 'We finished looking at the living room shelf for now.' },
    { role: 'assistant', content: 'Sounds good, I am relaxing here until you need me.' },
  ],
  [
    { role: 'user', content: 'No need to search for my backpack anymore, I already grabbed it.' },
    { role: 'assistant', content: 'Great, glad you have it!' },
  ],
]

const EVAL_FULL_AUTO_PRIOR_DIALOGUES: ReadonlyArray<ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>> = [
  [
    { role: 'user', content: 'Earlier the sensor log showed a random outdoor tag—just ignore old blips.' },
    { role: 'assistant', content: 'Understood, I will only trust what is really in front of my camera.' },
  ],
  [
    { role: 'user', content: 'All done checking the hallway lamp from before, thanks!' },
    { role: 'assistant', content: 'Anytime! Enjoying the quiet room.' },
  ],
  [
    { role: 'user', content: 'You do not need to hunt for the umbrella anymore, I put it away.' },
    { role: 'assistant', content: 'Sounds good, all set here!' },
  ],
]

const FULL_AUTO_STRETCH_GESTURES = [
  'gentle curious stretch and look around',
  'soft morning stretch in place',
  'curious head tilt and gentle leg stretch',
  'relaxed front-paw stretch in place',
] as const

function buildFullAutoExplorationTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const quiet = index % 3 === 2
  const emitWarmSpeech = !quiet && (index % 7 !== 0 && index % 7 !== 3)
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 2500 + index)
  const extras = sampleContextExtras(rng, split, 'autonomy', timestamp)
  const priorDialoguePool = split === 'development' ? DEV_FULL_AUTO_PRIOR_DIALOGUES : EVAL_FULL_AUTO_PRIOR_DIALOGUES
  const recentDialogue = index % 2 === 0
    ? [...priorDialoguePool[index % priorDialoguePool.length]!]
    : undefined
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

  const variant: 'stretch' | 'phantom' | 'inspect_first' | 'turn_explore' | 'odometry_loss' | 'multi_cycle_odometry_drop' = split === 'evaluation'
    ? (index >= 24 ? 'multi_cycle_odometry_drop' : index >= 18 ? 'odometry_loss' : index < 6 ? 'stretch' : index < 10 ? 'phantom' : index < 14 ? 'inspect_first' : 'turn_explore')
    : (index >= 166
        ? 'multi_cycle_odometry_drop'
        : index >= 130
          ? 'odometry_loss'
          : index % 10 < 3
            ? 'stretch'
            : index % 10 < 5 || index % 20 === 15
              ? 'phantom'
              : index % 10 < 7
                ? 'inspect_first'
                : 'turn_explore')

  const emptySector = variant === 'inspect_first' ? false : index % 2 === 1
  const staleAfterTurn = index % 3 === 0
  const hasActiveDesire = index % 2 === 0
  const objLabel = split === 'development'
    ? rng.pick(['potted plant', 'book stack', 'wooden stool', 'desk lamp', 'ceramic vase', 'wall clock'])
    : rng.pick(['brass globe', 'woven basket', 'clay pitcher'])
  const trackId = `trk_auto_${index}`
  const frameBase = 9000 + index * 5
  const frameId = makeCameraFrameId(frameBase + 1)
  const frameId2 = makeCameraFrameId(frameBase + 2)
  const hasParked = variant === 'turn_explore' && rng.chance(0.2)
  const hitObj = { id: trackId, label: objLabel, conf: 0.76, bearing_deg: 2, range_m: 1.1 }
  const dirPhrase = naturalDirectionPhrase(turnDeg)
  const walkMeters = Number((0.40 + (index % 4) * 0.05).toFixed(2))

  // Variant 6 (+20 dev / +4 eval): Multi-cycle sense_environment -> walk 0.2m -> odometry drop recovery
  // Models the real hardware trap where walk #1 fails with camera freshness/tracking loss, sense_environment
  // re-anchors the stationary view, and walk #2 (0.2m) fails again with walk_odometry_drop_count=2.
  // Never re-enter sense_environment -> walk 0.2m; instead use visual approach, IMU relative_turn, or calm standing stop!
  if (variant === 'multi_cycle_odometry_drop') {
    const mIdx = index - (split === 'development' ? 166 : 24)
    const recoveryBranch: 'approach' | 'imu_turn' | 'calm_stop' =
      mIdx % 3 === 0 ? 'approach' : mIdx % 3 === 1 ? 'imu_turn' : 'calm_stop'
    const firstError = mIdx % 2 === 0
      ? 'Camera observation exceeds configured camera freshness'
      : 'Camera tracking lost; new local reference established'
    const secondError = mIdx % 2 === 0
      ? 'Camera tracking lost; new local reference established'
      : 'Camera observation exceeds configured camera freshness'
    const batteryV = Number((7.84 + (mIdx % 5) * 0.06).toFixed(2))
    const landmarkBox = TARGET_DETECTION_BOXES[mIdx % TARGET_DETECTION_BOXES.length]!
    const landmarkPoint = boxGroundContactPoint(landmarkBox)
    const landmarkBearing = boxBearingDeg(landmarkBox)
    const landmarkDet = {
      id: `trk_mc_${index}`,
      label: objLabel,
      conf: 0.86,
      bearing_deg: landmarkBearing,
      range_m: 1.25,
      box: { ...landmarkBox },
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
          batteryV,
          perception: buildAmbientPerception(index, frameBase, timestamp),
          quietHours: quiet,
          autonomy: {
            mode: 'full',
            inactivity: { minutesSinceLastUserTurn: rng.int(6, 25) },
            available_agents: [...AUTONOMY_AGENTS_CATALOG],
            active_desires: hasActiveDesire
              ? [
                  {
                    id: `desire_mc_${mIdx % 4}`,
                    title: 'Explore open corners of the room calmly',
                    status: 'active',
                    description: 'Check nearby space directly with sensing and movement.',
                  },
                ]
              : [],
          },
          recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
    ]

    let callSeq = 1
    const nextId = () => `call_${String(callSeq++).padStart(2, '0')}`
    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)

    // Step 1: initial inspect
    const cSense1 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Physical room curiosity is handled directly with move_body and sense_environment rather than delegating to background agents. Inspect the live camera view and open directions first.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [makeCall(cSense1, 'sense_environment', {
          inspect_frame: true,
          curiosity_sectors: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: recoveryBranch === 'approach' ? [landmarkDet] : [],
          depth_clearance_m: 1.85,
          curiosity: initCur,
        }),
      },
    )

    // Step 2: first metric walk fails with camera freshness / tracking drop (count 1)
    const cWalk1 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Looking ahead I see a clear stretch of open floor inviting me out of this spot. I feel curious to explore that side of the room, so I will take a gentle 0.45m walk forward.',
        tool_calls: [makeCall(cWalk1, 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: 0.45,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk1,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          clearance_m: 1.85,
          sector: startSector,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          walk_odometry_drop_count: 1,
          repeated_walk_odometry_drops: 1,
          curiosity: initCur,
          error: firstError,
        }),
      },
    )

    // Step 3: re-anchor stationary live frame via sense_environment
    const cSense2 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Camera freshness dropped during that forward walk. Re-anchor the stationary camera view once before deciding the next move.',
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId2,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: recoveryBranch === 'approach' ? [landmarkDet] : [],
          depth_clearance_m: 1.82,
          curiosity: initCur,
        }),
      },
    )

    // Step 4: short 0.2m walk fails AGAIN -> walk_odometry_drop_count: 2, repeated_walk_odometry_drops: 2
    const cWalk2 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Stationary camera view re-anchored cleanly. Try a short 0.2m forward step to test whether camera floor tracking holds.',
        tool_calls: [makeCall(cWalk2, 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: 0.2,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk2,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          clearance_m: 1.82,
          sector: startSector,
          battery_v: batteryV,
          visible_hits: recoveryBranch === 'approach' ? [landmarkDet] : [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          walk_odometry_drop_count: 2,
          repeated_walk_odometry_drops: 2,
          curiosity: initCur,
          error: secondError,
        }),
      },
    )

    // Step 5 + 6: Break out of the sense -> walk 0.2m trap cleanly (and stay silent in an empty room — people === 0!)
    if (recoveryBranch === 'approach') {
      const cApp = nextId()
      const cDone = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Camera visual tracking dropped a second time on plain floor walking. Do not re-enter another sense and short walk cycle—steer visually toward the clearly visible ${objLabel} I already spotted in the live frame instead.`,
          tool_calls: [makeCall(cApp, 'move_body', {
            mode: 'approach',
            target_point: landmarkPoint,
            target_label_or_id: objLabel,
            stop_meters: 0.45,
          })],
        },
        {
          role: 'tool',
          tool_call_id: cApp,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mc_app_${index}`,
            yaw_delta_deg: landmarkBearing,
            yaw_deg: wrapDeg(startYaw + landmarkBearing),
            distance_m: 0.78,
            sector: startSector,
            clearance_m: 0.46,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [{ ...landmarkDet, range_m: 0.46, bearing_deg: 0 }],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: initCur,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Reached the ${objLabel} cleanly via visual approach instead of looping on floor tracking drops. Nobody is in the room, so wrap up quietly without speaking aloud.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Switched from repeated camera visual tracking drops to visual approach toward the ${objLabel} and completed exploration quietly.`,
            evidence_frame_id: frameId2,
          })],
        },
      )
    } else if (recoveryBranch === 'imu_turn') {
      const cTurn = nextId()
      const cDone = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Forward camera visual tracking dropped twice on this plain floor patch. Do not re-enter another sense and short walk cycle—pivot ${turnDeg} degrees via IMU yaw toward a more interesting unvisited side of the room instead.`,
          tool_calls: [makeCall(cTurn, 'move_body', {
            mode: 'relative_turn',
            degrees: turnDeg,
          })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mc_turn_${index}`,
            yaw_delta_deg: turnDeg,
            yaw_deg: targetYaw,
            distance_m: 0,
            sector: targetSector,
            clearance_m: 1.64,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Pivoted cleanly via IMU yaw to open space after repeated camera tracking drops. The room is empty, so wrap up quietly without speaking out loud.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Broke out of repeated camera tracking drops by turning ${dirPhrase} via IMU yaw instead of repeating short walks.`,
            evidence_frame_id: frameId2,
          })],
        },
      )
    } else {
      const cStop = nextId()
      const cDone = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Forward camera visual tracking dropped twice in a row on this dim featureless stretch. Rather than looping on short steps, hold a calm standing stop while keeping servos armed and wrap up quietly.',
          tool_calls: [makeCall(cStop, 'move_body', {
            mode: 'stop',
            release_servos: false,
          })],
        },
        {
          role: 'tool',
          tool_call_id: cStop,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mc_stop_${index}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Holding steady with servos armed after repeated camera tracking drops. Nobody is around, so settle quietly without speaking aloud.',
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: 'Stopped retrying forward walks after repeated camera visual tracking drops and held a calm standing posture quietly.',
            evidence_frame_id: frameId2,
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
        stepCount: messages.filter(m => m.role === 'assistant').length,
      },
    }
  }

  // Variant 5 (+36 dev / +6 eval): Camera-Odometry-Loss Recovery on dark/low-texture forward walk
  // Never repeat a failed metric walk when visual landmark odometry drops; use IMU relative_turn or complete/park cleanly!
  if (variant === 'odometry_loss') {
    const oIdx = index - (split === 'development' ? 130 : 18)
    const doPreTurn = oIdx % 5 === 1 || oIdx % 5 === 3
    const oWalkMeters = ([0.4, 0.45, 0.5] as const)[oIdx % 3]!
    const useAltError = oIdx % 3 === 2
    const errorMsg = useAltError
      ? 'Position evidence unavailable or reference changed'
      : 'Camera tracking lost; new local reference established'
    const turnToLitSector = (oIdx % 5) < 3
    const batteryV = Number((7.82 + (oIdx % 5) * 0.08).toFixed(2))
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
          batteryV,
          perception: buildAmbientPerception(index, frameBase, timestamp),
          quietHours: quiet,
          autonomy: {
            mode: 'full',
            inactivity: { minutesSinceLastUserTurn: rng.int(6, 28) },
            available_agents: [...AUTONOMY_AGENTS_CATALOG],
            active_desires: hasActiveDesire
              ? [
                  {
                    id: `desire_exp_${oIdx % 5}`,
                    title: 'Explore open areas of the room calmly',
                    status: 'active',
                    description: 'Check nearby open space directly with sensing and movement.',
                  },
                ]
              : [],
          },
          recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
    ]

    let callSeq = 1
    const nextId = () => `call_${String(callSeq++).padStart(2, '0')}`
    let curYaw = startYaw
    let curSector = startSector
    let curUnvisited = [...initialUnvisited]

    // Step 1: inspect current view directly (never delegating physical room curiosity to background agents)
    const cSense1 = nextId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Physical room curiosity is handled directly with move_body and sense_environment rather than delegating to background agents. Inspect the live camera view and sector curiosity first.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [makeCall(cSense1, 'sense_environment', {
          inspect_frame: true,
          curiosity_sectors: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [],
          depth_clearance_m: 2.15,
          curiosity: buildCompactCuriosity(curYaw, curUnvisited, blocked, true),
        }),
      },
    )

    // Optional pre-turn (-90° / +90° or nearest open sector) before attempting metric forward walk
    if (doPreTurn) {
      const preDeg = oIdx % 2 === 0 ? -90 : 90
      const preYaw = wrapDeg(curYaw + preDeg)
      const preSec = sectorOf(preYaw)
      const cPreTurn = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Turn ${preDeg} degrees toward another side of the room before taking a gentle forward step.`,
          tool_calls: [makeCall(cPreTurn, 'move_body', { mode: 'relative_turn', degrees: preDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cPreTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_auto_preturn_${index}`,
            yaw_delta_deg: preDeg,
            yaw_deg: preYaw,
            distance_m: 0,
            sector: preSec,
            clearance_m: 2.15,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(preYaw, curUnvisited.filter(s => s !== preSec), blocked, true),
          }),
        },
      )
      curYaw = preYaw
      curSector = preSec
      curUnvisited = curUnvisited.filter(s => s !== curSector)
    }

    // Attempt metric forward walk -> fails due to camera visual odometry loss on dark/low-texture view
    const cWalkFail = nextId()
    const includeDupFailed = !turnToLitSector && oIdx % 2 === 1
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Depth clearance ahead reads 2.15m. Take a gentle ${oWalkMeters}m walk forward to explore this open side of the room.`,
        tool_calls: [makeCall(cWalkFail, 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: oWalkMeters,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cWalkFail,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: curYaw,
          clearance_m: 2.15,
          sector: curSector,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          curiosity: buildCompactCuriosity(curYaw, curUnvisited, blocked, true),
          error: errorMsg,
          ...(includeDupFailed
            ? {
                duplicate_of_call_id: 'call_prev_walk',
                previous_status: 'failed',
              }
            : {}),
        }),
      },
    )

    const nextOpenTurn = nextUnvisitedTurn(curYaw, curUnvisited, blocked)
    if (turnToLitSector && nextOpenTurn) {
      // ~60%: Pivot via IMU relative_turn to face a better-lit open sector -> inspect_frame -> complete
      const nextTurnDeg = nextOpenTurn.turn_deg
      const nextSector = nextOpenTurn.sector
      const nextYaw = wrapDeg(curYaw + nextTurnDeg)
      const remAfterTurn = curUnvisited.filter(s => s !== nextSector)
      const nextDirPhrase = naturalDirectionPhrase(nextTurnDeg)

      const cTurn = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Forward walking relies on floor landmark visual tracking, which just dropped on this dark plain baseboard. Rather than pushing blindly forward, turn ${nextTurnDeg} degrees via IMU yaw toward a brighter open side of the room to see what is over there.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: nextTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_auto_odturn_${index}`,
            yaw_delta_deg: nextTurnDeg,
            yaw_deg: nextYaw,
            distance_m: 0,
            sector: nextSector,
            clearance_m: 1.55,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: !emptySector ? [{ ...hitObj, range_m: 1.2 }] : [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(nextYaw, remAfterTurn, blocked, true),
          }),
        },
      )

      const cSense2 = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Turned via IMU yaw toward a brighter open area. Inspect the live camera frame here so I know what is ahead before wrapping up.',
          tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: cSense2,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frameId2,
            observed_at: timestamp,
            yaw_deg: nextYaw,
            sector: nextSector,
            detections: emptySector
              ? []
              : [{ id: trackId, label: objLabel, conf: 0.84, bearing_deg: 2, range_m: 1.2 }],
            depth_clearance_m: 1.55,
            curiosity: buildCompactCuriosity(nextYaw, remAfterTurn, blocked, true),
          }),
        },
      )

      const cDone = nextId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: emptySector
          ? 'Inspected the better-lit open area cleanly after turning away from the dim floor tracking drop. Nobody is in the room, so wrap up quietly without speaking aloud.'
          : `Inspected the better-lit area and spotted the ${objLabel} after turning away from the dim floor tracking drop. Nobody is in the room, so wrap up quietly without speaking aloud.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: emptySector
            ? `Recovered from camera visual tracking loss by turning ${nextDirPhrase} via IMU yaw instead of repeating walk, and inspected clear open floor quietly.`
            : `Recovered from camera visual tracking loss by turning ${nextDirPhrase} via IMU yaw instead of repeating walk, and observed ${objLabel} quietly.`,
          evidence_frame_id: frameId2,
        })],
      })
    } else {
      // ~40%: Dark/low-texture space or repeated tracking failure -> optional calm expression/stretch, then immediately complete or park quietly (people === 0!)
      const doCalmControl = oIdx % 2 === 0
      const doCalmStretch = doCalmControl && Math.floor(oIdx / 2) % 2 === 1
      if (doCalmControl) {
        const cCtrl = nextId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Forward walking relies on floor landmark visual tracking, which dropped on this dark plain wall${includeDupFailed ? ' again' : ''}. Rather than pushing blindly forward, ${doCalmStretch ? 'have a calm stretch in place' : 'stay curious and watchful'} before settling quietly.`,
            tool_calls: [
              doCalmStretch
                ? makeCall(cCtrl, 'control_posture_or_expression', { kind: 'posture', description: 'calm in-place stretch' })
                : makeCall(cCtrl, 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }),
            ],
          },
          {
            role: 'tool',
            tool_call_id: cCtrl,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_auto_odctrl_${index}`,
              applied: true,
              stall_mask: 0,
            }),
          },
        )
      }

      const parkInstead = oIdx % 2 === 1
      const cDone = nextId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: doCalmControl
          ? 'Settled calmly in place instead of retrying a walk without camera visual tracking. The room is empty, so wrap up quietly without speaking out loud.'
          : `Forward walking needs camera visual tracking, which dropped on this dim featureless wall${includeDupFailed ? ' again' : ''}. Nobody is in the room, so ${parkInstead ? 'park' : 'complete'} quietly without speaking aloud.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: parkInstead ? 'parked' : 'completed',
          summary: `Stopped forward walking after camera visual tracking dropped in dim low-texture lighting and settled quietly.`,
          evidence_frame_id: frameId,
          ...(parkInstead
            ? { next_hint: 'Wait for brighter lighting or turn via IMU toward a more textured area before walking forward.' }
            : {}),
        })],
      })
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
        stepCount: messages.filter(m => m.role === 'assistant').length,
      },
    }
  }

  // Variant 1: Physical stillness / boredom stretch + bounded open exploration (3-4 steps)
  if (variant === 'stretch') {
    const secondsStationary = rng.int(65, 240)
    const stretchDesc = FULL_AUTO_STRETCH_GESTURES[index % FULL_AUTO_STRETCH_GESTURES.length]!
    const doDirectForwardWalk = index % 2 === 0
    const doTurnThenWalk = !doDirectForwardWalk && index % 4 === 1
    const moveClearance = Number((1.45 + (index % 5) * 0.1).toFixed(2))
    const postWalkClearance = Number((moveClearance - walkMeters).toFixed(2))
    const finalYaw = doDirectForwardWalk ? startYaw : targetYaw
    const finalSector = doDirectForwardWalk ? startSector : targetSector
    const finalUnvisited = doDirectForwardWalk ? initialUnvisited : remUnvisited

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
            inactivity: {
              minutesSinceLastUserTurn: rng.int(8, 30),
              seconds_stationary: secondsStationary,
            },
            available_agents: [...AUTONOMY_AGENTS_CATALOG],
            active_desires: hasActiveDesire
              ? [
                  {
                    id: `desire_stretch_${index % 5}`,
                    title: 'Stretch and check open corners of the room',
                    status: 'active',
                    description: 'Stay limber and inspect a calm nearby area when stationary for a while.',
                  },
                ]
              : [],
          },
          recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `I have been standing still for ${secondsStationary} seconds and feel restless to limber up and see what's around the room.${recentDialogue ? ' The earlier chat exchange is already finished, so this is my own curious stretch and look-around.' : ''} Show a curious expression, do a ${stretchDesc}${doDirectForwardWalk ? ', and inspect the live camera view ahead first so I can see where I want to wander' : ' before turning to check another corner of the room'}.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [
          makeCall('call_01', 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }),
          makeCall('call_02', 'control_posture_or_expression', { kind: 'freestyle_gesture', description: stretchDesc }),
          ...(doDirectForwardWalk
            ? [makeCall('call_03', 'sense_environment', { inspect_frame: true, curiosity_sectors: true })]
            : []),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({ status: 'completed', action_id: `act_auto_expr_${index}`, applied: true }),
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({ status: 'completed', action_id: `act_auto_str_${index}`, applied: true, stall_mask: 0 }),
      },
      ...(doDirectForwardWalk
        ? [{
            role: 'tool' as const,
            tool_call_id: 'call_03',
            content: JSON.stringify({
              status: 'ok',
              frame_id: frameId,
              observed_at: timestamp,
              yaw_deg: startYaw,
              sector: startSector,
              detections: !emptySector ? [{ id: trackId, label: objLabel, conf: 0.81, bearing_deg: 2, range_m: 1.4 }] : [],
              depth_clearance_m: moveClearance,
              curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
            }),
          }]
        : []),
    ]

    let callSeq = doDirectForwardWalk ? 4 : 3
    const nextId = () => `call_${String(callSeq++).padStart(2, '0')}`
    let finalEvidenceFrame = frameId

    if (doDirectForwardWalk) {
      const cWalk = nextId()
      const cSense2 = nextId()
      const cDone = nextId()
      finalEvidenceFrame = frameId2
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: emptySector
            ? `That stretch felt great, and looking through my camera I see an inviting ${moveClearance}m stretch of open floor leading past the rug. I'm curious what's further out that way, so I'll wander forward ${walkMeters}m.`
            : `That stretch felt great, and looking ahead I spot the ${objLabel} across ${moveClearance}m of open floor. I'm curious to get a closer look at it, so I'll stroll forward ${walkMeters}m.`,
          tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
        },
        {
          role: 'tool',
          tool_call_id: cWalk,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_auto_walk_${index}`,
            yaw_delta_deg: 0,
            yaw_deg: startYaw,
            distance_m: walkMeters,
            sector: startSector,
            clearance_m: postWalkClearance,
            stall_mask: 0,
            battery_v: 7.95,
            visible_hits: !emptySector ? [{ ...hitObj, range_m: 1.05 }] : [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Strolled out into the space I saw ahead. Inspect the fresh live camera view and capture a photo to take in the new vantage point.`,
          tool_calls: [makeCall(cSense2, 'sense_environment', {
            inspect_frame: true,
            capture_photo: true,
            curiosity_sectors: true,
            ...(!emptySector ? { mark_inspected_track_id: trackId } : {}),
          })],
        },
        {
          role: 'tool',
          tool_call_id: cSense2,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frameId2,
            observed_at: timestamp,
            yaw_deg: finalYaw,
            sector: finalSector,
            detections: emptySector
              ? []
              : [{ id: trackId, label: objLabel, conf: 0.85, bearing_deg: 1, range_m: 0.95 }],
            ...(!emptySector ? { inspected: [trackId] } : {}),
            depth_clearance_m: postWalkClearance,
            curiosity: buildCompactCuriosity(finalYaw, finalUnvisited, blocked, true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: emptySector
            ? `Enjoyed stretching and checking out that clear patch of floor (${postWalkClearance}m clearance). Wrap up this curious little roam cleanly.`
            : `Got a lovely closer look at the ${objLabel} after stretching my legs. Wrap up this autonomous roam cleanly.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: emptySector
              ? `Did a ${stretchDesc}, looked ahead at open floor, walked forward ${walkMeters}m, and observed clear space (${postWalkClearance}m clearance) in ${finalEvidenceFrame}.`
              : `Did a ${stretchDesc}, spotted ${objLabel} ahead, walked forward ${walkMeters}m, and observed it up close in ${finalEvidenceFrame}.`,
            evidence_frame_id: finalEvidenceFrame,
            ...(emitWarmSpeech
              ? {
                  speak_final: emptySector
                    ? 'Stretched my legs and wandered out across the open floor—everything ahead looks calm and clear.'
                    : `Stretched my legs, wandered over to take a closer look, and spotted the ${objLabel} nearby.`,
                }
              : {}),
          })],
        },
      )
    } else {
      const cTurn = nextId()
      const cSense = nextId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `That stretch loosened me up nicely. I'm curious what's over ${dirPhrase} since I haven't looked that way yet—turn ${turnDeg} degrees to take a peek.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_auto_turn_${index}`,
            yaw_delta_deg: turnDeg,
            yaw_deg: targetYaw,
            sector: targetSector,
            clearance_m: moveClearance,
            stall_mask: 0,
            battery_v: 7.95,
            visible_hits: !emptySector ? [{ ...hitObj, range_m: 1.35 }] : [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Turned ${dirPhrase}. Look through my live camera and capture a photo first so I can actually see what is over here before deciding whether to walk out.`,
          tool_calls: [makeCall(cSense, 'sense_environment', {
            inspect_frame: true,
            capture_photo: true,
            curiosity_sectors: true,
            ...(!emptySector ? { mark_inspected_track_id: trackId } : {}),
          })],
        },
        {
          role: 'tool',
          tool_call_id: cSense,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frameId,
            observed_at: timestamp,
            yaw_deg: targetYaw,
            sector: targetSector,
            detections: emptySector
              ? []
              : [{ id: trackId, label: objLabel, conf: 0.85, bearing_deg: 1, range_m: 1.25 }],
            ...(!emptySector ? { inspected: [trackId] } : {}),
            depth_clearance_m: moveClearance,
            curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
          }),
        },
      )
      if (doTurnThenWalk) {
        const cWalk = nextId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: emptySector
              ? `Seeing that wide ${moveClearance}m stretch of open floor past the doorway makes me want to explore it a little—stroll forward ${walkMeters}m.`
              : `Spotted the ${objLabel} across ${moveClearance}m of clear floor. I'd like to wander forward ${walkMeters}m to check it out a bit closer.`,
            tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
          },
          {
            role: 'tool',
            tool_call_id: cWalk,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_auto_walk_${index}`,
              yaw_delta_deg: 0,
              yaw_deg: targetYaw,
              distance_m: walkMeters,
              sector: targetSector,
              clearance_m: postWalkClearance,
              stall_mask: 0,
              battery_v: 7.95,
              visible_hits: !emptySector ? [{ ...hitObj, range_m: 0.95 }] : [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
            }),
          },
        )
      }
      const cDone = nextId()
      const finalClearance = doTurnThenWalk ? postWalkClearance : moveClearance
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: emptySector
          ? `Had a good stretch and checked out the calm open floor ${dirPhrase} (${finalClearance}m clearance). Wrap up this autonomous roam cleanly.`
          : `Had a good stretch, turned ${dirPhrase}, and spotted the ${objLabel}. Wrap up this autonomous roam cleanly.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: emptySector
            ? `Did a ${stretchDesc}, turned ${dirPhrase}, inspected open floor (${finalClearance}m clearance) in ${frameId}${doTurnThenWalk ? `, and strolled forward ${walkMeters}m` : ''}.`
            : `Did a ${stretchDesc}, turned ${dirPhrase}, observed ${objLabel} in ${frameId}${doTurnThenWalk ? `, and strolled forward ${walkMeters}m` : ''}.`,
          evidence_frame_id: frameId,
          ...(emitWarmSpeech
            ? {
                speak_final: emptySector
                  ? `Stretched my legs and took a peek ${dirPhrase}—everything looks calm and clear over here.`
                  : `Stretched my legs and took a peek ${dirPhrase}—spotted the ${objLabel} resting nicely over there.`,
              }
            : {}),
        })],
      })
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
        stepCount: messages.filter(m => m.role === 'assistant').length,
      },
    }
  }

  // Variant 2: Phantom-affordance dismissal (do NOT chase noisy/stale COCO blips across sectors!)
  if (variant === 'phantom') {
    const phantom = PHANTOM_COCO_BLIPS[index % PHANTOM_COCO_BLIPS.length]!
    const phantomTrackId = `${(0x11af00 + index * 19).toString(16).slice(0, 6)}:${10 + (index % 70)}`
    const doWalkExplore = index % 2 === 0
    const walkClearance = Number((1.5 + (index % 4) * 0.12).toFixed(2))
    const postWalkClearance = Number((walkClearance - walkMeters).toFixed(2))
    const finalYaw = doWalkExplore ? startYaw : targetYaw
    const finalSector = doWalkExplore ? startSector : targetSector
    const finalUnvisited = doWalkExplore ? initialUnvisited : remUnvisited

    const phantomPerception = {
      frame_id: makeCameraFrameId(frameBase),
      observed_at: timestamp,
      summary: `${phantom.label} (${phantom.conf.toFixed(2)})`,
      objects: [
        {
          id: phantomTrackId,
          label: phantom.label,
          conf: phantom.conf,
          bearing_deg: phantom.bearing_deg,
          box: { ...phantom.box },
        },
      ],
    }
    const phantomAffordance = {
      kind: 'inspect_object',
      target: phantom.label,
      track_id: phantomTrackId,
      sector: startSector,
      bearing_deg: phantom.bearing_deg,
      range_m: 1.9,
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
          perception: phantomPerception,
          topAffordance: phantomAffordance,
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
                    description: 'Take a calm look around open spaces when the room is quiet.',
                  },
                ]
              : [],
          },
          recentDialogue: recentDialogue ?? [...priorDialoguePool[index % priorDialoguePool.length]!],
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Passive detection flagged an unlikely ${phantom.label} ahead. Inspect the live camera frame first to verify what is actually there without blindly marking it inspected.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [makeCall('call_01', 'sense_environment', {
          inspect_frame: true,
          curiosity_sectors: true,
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
          detections: [],
          depth_clearance_m: walkClearance,
          curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: doWalkExplore
          ? `Live inspection shows calm open space with no sign of any ${phantom.label}—that passive detector blip was a false alarm. Drop it completely instead of hunting for it across sectors, show a curious expression, and walk gently forward ${walkMeters}m to explore the real space.`
          : `Live inspection shows clear open space with no sign of any ${phantom.label}—drop that false detector blip instead of chasing it across sectors. Show curiosity and turn ${turnDeg} degrees to explore one open unvisited corner naturally.`,
        tool_calls: [
          makeCall('call_02', 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }),
          doWalkExplore
            ? makeCall('call_03', 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })
            : makeCall('call_03', 'move_body', { mode: 'relative_turn', degrees: turnDeg }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({ status: 'completed', action_id: `act_auto_pexpr_${index}`, applied: true }),
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_auto_pmove_${index}`,
          yaw_delta_deg: doWalkExplore ? 0 : turnDeg,
          yaw_deg: finalYaw,
          distance_m: doWalkExplore ? walkMeters : 0,
          sector: finalSector,
          clearance_m: doWalkExplore ? postWalkClearance : 1.45,
          stall_mask: 0,
          battery_v: 7.95,
          visible_hits: !emptySector ? [{ ...hitObj, range_m: 1.05 }] : [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(finalYaw, finalUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Inspect the live view and capture a fresh photo of what is actually in front of me before wrapping up cleanly.`,
        tool_calls: [makeCall('call_04', 'sense_environment', {
          inspect_frame: true,
          capture_photo: true,
          curiosity_sectors: true,
          ...(!emptySector ? { mark_inspected_track_id: trackId } : {}),
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_04',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId2,
          observed_at: timestamp,
          yaw_deg: finalYaw,
          sector: finalSector,
          detections: emptySector
            ? []
            : [{ id: trackId, label: objLabel, conf: 0.84, bearing_deg: 2, range_m: 1.05 }],
          ...(!emptySector ? { inspected: [trackId] } : {}),
          depth_clearance_m: doWalkExplore ? postWalkClearance : 1.45,
          curiosity: buildCompactCuriosity(finalYaw, finalUnvisited, blocked, true),
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: emptySector
          ? `Observed calm open floor in the live photo without chasing any stray detector tags. Complete this autonomous check cleanly.`
          : `Observed the ${objLabel} cleanly in the live photo without chasing any stray detector tags. Complete this autonomous check.`,
        tool_calls: [makeCall('call_05', 'complete_or_park_objective', {
          status: 'completed',
          summary: emptySector
            ? `Dismissed a transient false detector blip, explored ${doWalkExplore ? `forward ${walkMeters}m` : `sector ${targetSector}`}, and observed calm open space in ${frameId2}.`
            : `Dismissed a transient false detector blip, explored ${doWalkExplore ? `forward ${walkMeters}m` : `sector ${targetSector}`}, and observed ${objLabel} in ${frameId2}.`,
          evidence_frame_id: frameId2,
          ...(emitWarmSpeech
            ? {
                speak_final: emptySector
                  ? doWalkExplore
                    ? 'Wandered forward a bit to check the space—everything looks calm and clear ahead.'
                    : `Took a curious peek ${dirPhrase}—everything looks quiet and wide open over there.`
                  : doWalkExplore
                    ? `Wandered forward a bit and spotted the ${objLabel} sitting neatly nearby.`
                    : `Took a peek ${dirPhrase} and noticed the ${objLabel} resting over there.`,
              }
            : {}),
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
        stepCount: messages.filter(m => m.role === 'assistant').length,
      },
    }
  }

  // Variant 3: Real initial-sector object inspection (with inspect_frame=true!) -> turn
  if (variant === 'inspect_first') {
    const candidateBoxes = [
      { x: 0.08, y: 0.15, width: 0.20, height: 0.14 },
      { x: 0.72, y: 0.18, width: 0.18, height: 0.16 },
      { x: 0.14, y: 0.36, width: 0.20, height: 0.26 },
      { x: 0.42, y: 0.32, width: 0.16, height: 0.24 },
      { x: 0.68, y: 0.38, width: 0.22, height: 0.28 },
      { x: 0.18, y: 0.58, width: 0.20, height: 0.24 },
      { x: 0.44, y: 0.56, width: 0.16, height: 0.24 },
      { x: 0.66, y: 0.54, width: 0.20, height: 0.26 },
    ] as const
    const objBox = candidateBoxes[Math.floor(index / 4) % candidateBoxes.length]!
    const pointQuery: [number, number] = [
      Math.round((objBox.x + objBox.width / 2) * 1000),
      Math.round((objBox.y + objBox.height) * 1000),
    ]
    const objBearing = Math.round((0.5 - (objBox.x + objBox.width / 2)) * 62)
    const passExplicitMark = Math.floor(index / 4) % 2 === 0
    const showCuriousFace = index % 2 === 0
    const initialAffordance = {
      kind: 'inspect_object',
      target: objLabel,
      track_id: trackId,
      sector: startSector,
      bearing_deg: objBearing,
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
          bearing_deg: objBearing,
          range_m: 1.85,
          box: { ...objBox },
        },
      ],
    }

    const step1Calls: ToolLoopCall[] = []
    if (showCuriousFace) {
      step1Calls.push(makeCall('call_01', 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }))
    }
    const senseCallId = showCuriousFace ? 'call_02' : 'call_01'
    step1Calls.push(makeCall(senseCallId, 'sense_environment', {
      inspect_frame: true,
      capture_photo: true,
      points: [{ label: objLabel, point: pointQuery }],
      curiosity_sectors: true,
      ...(passExplicitMark ? { mark_inspected_track_id: trackId } : {}),
    }))
    const turnCallId = showCuriousFace ? 'call_03' : 'call_02'
    const doneCallId = showCuriousFace ? 'call_04' : 'call_03'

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
          recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          timestamp,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `An uninspected ${objLabel} is visible right ahead in sector ${startSector}. Physical room curiosity is handled directly with move_body and sense_environment rather than delegating to background agents—visually inspect the live frame, capture one photo, and project its point before turning toward unvisited sector ${targetSector}.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: step1Calls,
      },
      ...(showCuriousFace
        ? [{
            role: 'tool' as const,
            tool_call_id: 'call_01',
            content: JSON.stringify({ status: 'completed', action_id: `act_auto_iexpr_${index}`, applied: true }),
          }]
        : []),
      {
        role: 'tool',
        tool_call_id: senseCallId,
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
              bearing_deg: objBearing,
              range_m: 1.85,
              box: { ...objBox },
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
              bearing_deg: objBearing,
              frame_id: frameId,
            },
          ],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Inspected ${objLabel} in sector ${startSector} at 1.85m and cleared its inspection affordance. Now turn ${turnDeg} degrees toward nearest open unvisited sector ${targetSector}.`,
        tool_calls: [makeCall(turnCallId, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: turnCallId,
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
        tool_calls: [makeCall(doneCallId, 'complete_or_park_objective', {
          status: 'completed',
          summary: `Inspected ${objLabel} (${trackId}) at 1.85m in sector ${startSector} (${frameId}) and rotated to check open sector ${targetSector}.`,
          evidence_frame_id: frameId,
          ...(emitWarmSpeech ? { speak_final: `The ${objLabel} caught my eye for a moment—quiet and open ${dirPhrase} too.` } : {}),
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

  // Variant 4: Expressive turn (+ optional gentle walk 0.40..0.55m) -> live inspect + capture photo -> complete
  const offSectorPassedAffordance = emptySector && Math.floor(index / 2) % 2 === 1
    ? {
        kind: 'inspect_object',
        target: objLabel,
        track_id: `${(0x100000 + index * 137).toString(16).slice(0, 6)}:1`,
        sector: (targetSector + 3) % 8,
        bearing_deg: wrapDeg(((targetSector + 3) % 8) * 45 - targetYaw),
        range_m: 2.3,
      }
    : undefined

  const doGentleWalk = index % 2 === 0
  const showCuriousStep1 = index % 2 === 1
  const turnClearance = doGentleWalk ? Number((1.45 + (index % 5) * 0.1).toFixed(2)) : 1.4
  const initialHitRange = doGentleWalk ? 1.45 : 1.1
  const postWalkClearance = Number((turnClearance - walkMeters).toFixed(2))
  const postWalkHitRange = Number((initialHitRange - walkMeters).toFixed(2))
  const turnHitObj = { ...hitObj, range_m: initialHitRange }

  let nextAutoCallNum = 1
  const nextAutoCallId = () => `call_${String(nextAutoCallNum++).padStart(2, '0')}`
  const step1Calls: ToolLoopCall[] = []
  let cExpr1: string | null = null
  if (showCuriousStep1) {
    cExpr1 = nextAutoCallId()
    step1Calls.push(makeCall(cExpr1, 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }))
  }
  const cTurn1 = nextAutoCallId()
  step1Calls.push(makeCall(cTurn1, 'move_body', { mode: 'relative_turn', degrees: turnDeg }))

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
        recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `I'm curious what is over ${dirPhrase} since I haven't looked that side of the room yet.${index % 2 === 0 ? ' Physical room curiosity is handled directly with move_body and sense_environment rather than delegating to background agents.' : ''}${recentDialogue ? ' Earlier chat is already wrapped up, so this is my own curious look around.' : ''} ${showCuriousStep1 ? 'Show a curious expression and turn' : 'Turn'} ${turnDeg} degrees to see what's over there.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
      tool_calls: step1Calls,
    },
    ...(cExpr1
      ? [{
          role: 'tool' as const,
          tool_call_id: cExpr1,
          content: JSON.stringify({ status: 'completed', action_id: `act_auto_${index}_expr`, applied: true }),
        }]
      : []),
    {
      role: 'tool',
      tool_call_id: cTurn1,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_auto_${index}_1`,
        yaw_delta_deg: turnDeg,
        yaw_deg: targetYaw,
        sector: targetSector,
        clearance_m: turnClearance,
        stall_mask: 0,
        visible_hits: !emptySector && !staleAfterTurn ? [turnHitObj] : [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: !staleAfterTurn,
        curiosity: buildCompactCuriosity(
          targetYaw,
          remUnvisited,
          blocked,
          true,
          offSectorPassedAffordance
            ?? (!emptySector && !staleAfterTurn
              ? {
                  kind: 'inspect_object',
                  target: objLabel,
                  track_id: trackId,
                  sector: targetSector,
                  bearing_deg: 2,
                  range_m: initialHitRange,
                }
              : undefined),
        ),
      }),
    },
  ]

  // ALWAYS inspect the live frame BEFORE walking forward into this newly turned direction!
  const cSense = nextAutoCallId()
  if (emptySector) {
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: offSectorPassedAffordance
          ? `Turned ${dirPhrase} to see this side of the room; the uninspected ${objLabel} is off in another direction, not ahead. Look through my live camera and capture one photo first before deciding whether to stroll out.`
          : `Turned ${dirPhrase} to check this side of the room. Look through my live camera and capture a photo first so I can actually see the space ahead before deciding whether to wander out.`,
        tool_calls: [makeCall(cSense, 'sense_environment', {
          inspect_frame: true,
          capture_photo: true,
          curiosity_sectors: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: targetYaw,
          sector: targetSector,
          detections: [],
          depth_clearance_m: turnClearance,
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true, offSectorPassedAffordance),
        }),
      },
    )
  } else {
    const canMarkImmediately = !staleAfterTurn
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: canMarkImmediately
          ? `Turned ${dirPhrase} and see the ${objLabel} ahead. Inspect the live camera frame, capture a photo, and mark it inspected before deciding whether to stroll closer.`
          : `Turned ${dirPhrase} and need a fresh post-turn view. Inspect the live camera frame and capture a photo so I can see what's actually ahead.`,
        tool_calls: [makeCall(cSense, 'sense_environment', {
          inspect_frame: true,
          capture_photo: true,
          curiosity_sectors: true,
          ...(canMarkImmediately ? { mark_inspected_track_id: trackId } : {}),
        })],
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          observed_at: timestamp,
          yaw_deg: targetYaw,
          sector: targetSector,
          detections: [{ id: trackId, label: objLabel, conf: 0.82, bearing_deg: 2, range_m: initialHitRange }],
          ...(canMarkImmediately ? { inspected: [trackId] } : {}),
          depth_clearance_m: turnClearance,
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true),
        }),
      },
    )
  }

  if (doGentleWalk) {
    const cWalk = nextAutoCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: emptySector
          ? `Looking through my live view, there's an inviting ${turnClearance}m stretch of open floor leading past the doorway. I'm curious to wander out ${walkMeters}m and enjoy the open space.`
          : `Looking through my live view, I spot the ${objLabel} across ${turnClearance}m of clear floor. I'd like to stroll forward ${walkMeters}m for a closer look.`,
        tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_auto_${index}_walk`,
          yaw_delta_deg: 0,
          yaw_deg: targetYaw,
          distance_m: walkMeters,
          sector: targetSector,
          clearance_m: postWalkClearance,
          stall_mask: 0,
          battery_v: 7.95,
          visible_hits: !emptySector ? [{ ...hitObj, range_m: postWalkHitRange }] : [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(targetYaw, remUnvisited, blocked, true, offSectorPassedAffordance),
        }),
      },
    )
  }

  const cDone = nextAutoCallId()
  if (emptySector) {
    const finalClearance = doGentleWalk ? postWalkClearance : 1.45
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: doGentleWalk
        ? `Enjoyed turning ${dirPhrase}, looking over the open floor, and strolling out ${walkMeters}m. Wrap up this curious little exploration cleanly.`
        : `Looked ${dirPhrase} and saw calm open floor with nothing unusual. Wrap up this exploration check cleanly.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: doGentleWalk
          ? `Turned ${dirPhrase}, inspected open floor in ${frameId}, and strolled forward ${walkMeters}m (${finalClearance}m clearance).`
          : `Explored ${dirPhrase} (${frameId}); open floor with ${finalClearance}m clearance and no new objects.`,
        evidence_frame_id: frameId,
        ...(emitWarmSpeech
          ? {
              speak_final: doGentleWalk
                ? `Took a gentle stroll ${dirPhrase}—nice calm open floor over there.`
                : `Peeked ${dirPhrase}—nice and calm over on that side of the room.`,
            }
          : {}),
      })],
    })
  } else {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: doGentleWalk
        ? `Spotted the ${objLabel} after turning ${dirPhrase} and strolled closer to admire it. Wrap up this exploration cleanly.`
        : `Noticed the ${objLabel} over ${dirPhrase} in my live photo. Wrap up this exploration cleanly.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: doGentleWalk
          ? `Turned ${dirPhrase}, inspected ${objLabel} (${trackId}) in ${frameId}, and strolled forward ${walkMeters}m closer.`
          : `Explored ${dirPhrase} and observed ${objLabel} (${trackId}) in ${frameId}.`,
        evidence_frame_id: frameId,
        ...(emitWarmSpeech
          ? {
              speak_final: doGentleWalk
                ? `Wandered ${dirPhrase} a bit and got a closer look at the ${objLabel}.`
                : `I peeked ${dirPhrase} and noticed the ${objLabel} over there.`,
            }
          : {}),
      })],
    })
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
      stepCount: messages.filter(m => m.role === 'assistant').length,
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
        ? 'Search long-term memory for relevant past details.'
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
        summary: spec.target === 'memory_search'
          ? `Searched saved memories for "${spec.request}" and shared the recalled detail with ${extras.speaker}.`
          : `Delegated "${spec.request}" to Big Brother (${spec.readOnly ? 'read-only' : 'write'}) and informed ${extras.speaker}.`,
        speak_final: spec.reply,
      })],
    },
  ]

  return {
    id: `tl-${split}-op-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'operator_delegation',
    origin: 'human',
    enableThinking: index % 2 === 1,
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
  { request: "I'm doing some tests on you today just to see how you're doing and behaving in the real world", reply: "Sounds good! I'm standing steady and happy to hang out while you run your checks." },
  { request: 'Just watching how you settle into the room today.', reply: "Feels cozy out here—I'm right here whenever you want to chat or do something together." },
  { request: 'How does it feel being out on the real floor instead of the simulator?', reply: 'It feels great having real ground under my paws! Everything feels steady and responsive.' },
  { request: 'Take it easy while I set up my desk.', reply: "Will do! I'll chill right here while you get your desk sorted." },
  { request: "You're doing great, just hanging out together.", reply: 'Aw, thanks! I love just hanging out here with you.' },
  { request: "Just checking in on how you're handling real-world conversation today.", reply: 'Loud and clear! Always happy to chat with you right here in the room.' },
  { request: "Don't worry about doing anything fancy, I'm just testing how you respond.", reply: "No problem at all—I'm relaxed and ready whenever you want to talk." },
  { request: "It's nice having you awake on the floor while I work.", reply: "I'm glad to keep you company while you work! Just holler if you need me." },
  { request: 'Just observing how naturally you chat when things are quiet around here.', reply: 'Happy to keep it easy and natural—no need for me to dash around unless you ask.' },
  { request: "We're just doing a relaxed check-in today, nothing you need to fetch or move for.", reply: 'Got it! Staying relaxed right here and enjoying the company.' },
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
  { request: "I'm running a few real-world behavior checks on you today while we chat.", reply: "Sounds great! I'm steady on my feet and happy to talk while you check in." },
  { request: 'Just seeing how calmly you sit and chat on the living room floor.', reply: 'Feeling calm and comfy right here—always glad to chat with you.' },
  { request: "What's it like finally hanging out in the real room instead of a test arena?", reply: "Much nicer! Real rooms have way more character, and I'm glad to be here with you." },
  { request: 'Relax for a minute while I tidy up my workspace.', reply: "Take your time! I'll stay relaxed right here while you tidy up." },
  { request: "You're handling today really well—nice just spending time together.", reply: "Thank you! It's really nice just hanging out together." },
  { request: "I'm just testing how you handle casual small talk in the room.", reply: 'Easy peasy—always happy to keep up a casual chat whenever you feel like talking.' },
  { request: "No errands right now, just wanted to say hi and see how you're feeling.", reply: "Hi! I'm feeling great and happy to just hang out with you." },
  { request: 'Just watching how you stay focused on our conversation today.', reply: 'Right here with you and listening closely!' },
]

const NOISY_RT_DETR_FALSE_POSITIVES = [
  { label: 'fire hydrant', conf: 0.65, bearing_deg: -16, box: { x: 0.64, y: 0.42, width: 0.14, height: 0.28 } },
  { label: 'skateboard', conf: 0.48, bearing_deg: 18, box: { x: 0.14, y: 0.66, width: 0.22, height: 0.12 } },
  { label: 'surfboard', conf: 0.49, bearing_deg: -21, box: { x: 0.72, y: 0.22, width: 0.16, height: 0.48 } },
  { label: 'scissors', conf: 0.42, bearing_deg: 9, box: { x: 0.34, y: 0.56, width: 0.09, height: 0.08 } },
  { label: 'fire hydrant', conf: 0.58, bearing_deg: 13, box: { x: 0.26, y: 0.46, width: 0.13, height: 0.26 } },
] as const

const AMBIENT_INDOOR_DETECTIONS = [
  { label: 'chair', conf: 0.87, bearing_deg: -10, box: { x: 0.56, y: 0.26, width: 0.22, height: 0.48 } },
  { label: 'cup', conf: 0.79, bearing_deg: 7, box: { x: 0.39, y: 0.51, width: 0.08, height: 0.11 } },
  { label: 'potted plant', conf: 0.83, bearing_deg: 14, box: { x: 0.18, y: 0.31, width: 0.19, height: 0.39 } },
  { label: 'book', conf: 0.76, bearing_deg: -6, box: { x: 0.49, y: 0.44, width: 0.12, height: 0.15 } },
] as const

function buildNoisyPassiveChatPerception(
  index: number,
  frameCounter: number,
  timestamp: string,
  sector: number,
): { perception: Record<string, unknown>; topAffordance: Record<string, unknown> } {
  const fp = NOISY_RT_DETR_FALSE_POSITIVES[index % NOISY_RT_DETR_FALSE_POSITIVES.length]!
  const bg = AMBIENT_INDOOR_DETECTIONS[index % AMBIENT_INDOOR_DETECTIONS.length]!
  const fpId = `trk_fp_${frameCounter}`
  const bgId = `trk_bg_${frameCounter}`
  const primary = index % 3 === 2 ? bg : fp
  const primaryId = index % 3 === 2 ? bgId : fpId
  return {
    perception: {
      frame_id: makeCameraFrameId(frameCounter),
      observed_at: timestamp,
      summary: `${fp.label} (${fp.conf.toFixed(2)}), ${bg.label} (${bg.conf.toFixed(2)})`,
      objects: [
        {
          id: fpId,
          label: fp.label,
          conf: fp.conf,
          bearing_deg: fp.bearing_deg,
          box: { ...fp.box },
        },
        {
          id: bgId,
          label: bg.label,
          conf: bg.conf,
          bearing_deg: bg.bearing_deg,
          box: { ...bg.box },
        },
      ],
    },
    topAffordance: {
      kind: 'inspect_object',
      target: primary.label,
      track_id: primaryId,
      sector,
      bearing_deg: primary.bearing_deg,
      range_m: Number((1.15 + (index % 5) * 0.2).toFixed(2)),
    },
  }
}

interface EmbodiedGreetingSpec {
  request: string
  expression: 'happy' | 'curious' | 'excited'
  reply: string
  summary: string
}

const DEV_EMBODIED_GREETING_SPECS: readonly EmbodiedGreetingSpec[] = [
  {
    request: 'How are you feeling today? Just be yourself.',
    expression: 'happy',
    reply: "I'm feeling great today—steady on my paws, curious about the room, and really glad to be hanging out with you!",
    summary: 'Showed a happy expression and answered warmly about how I am feeling today.',
  },
  {
    request: 'Hey buddy, how are you holding up?',
    expression: 'happy',
    reply: "Doing awesome! My battery is steady, my joints feel good, and I'm always happy when you check in.",
    summary: 'Displayed a warm smile and told the user how I am holding up.',
  },
  {
    request: "Good morning! How's your mood feeling right now?",
    expression: 'happy',
    reply: "Good morning! I'm feeling bright and relaxed—ready for a nice day together.",
    summary: 'Showed a happy face and shared my morning mood warmly.',
  },
  {
    request: 'How are things feeling on your end today?',
    expression: 'curious',
    reply: "Everything feels calm and responsive on my end—just soaking in the quiet room and happy to chat with you!",
    summary: 'Put on a curious expression and shared how things feel on my end.',
  },
  {
    request: 'Just checking in—how are your spirits today?',
    expression: 'happy',
    reply: "My spirits are high! It's always nicer in here when we're talking together.",
    summary: 'Showed a happy expression and replied warmly to the check-in.',
  },
  {
    request: 'Hey friend, how are you doing right now? Just be yourself.',
    expression: 'happy',
    reply: "I'm doing really well—feeling cozy, alert, and genuinely glad to have you right here.",
    summary: 'Displayed a happy expression and replied authentically as a companion.',
  },
  {
    request: 'You look cozy over there—how are you feeling?',
    expression: 'happy',
    reply: "Super cozy! All four paws are comfy and I'm enjoying the easy vibe in here.",
    summary: 'Smiled warmly and shared how cozy I am feeling.',
  },
  {
    request: "How's your afternoon treating you so far?",
    expression: 'happy',
    reply: "It's been a lovely afternoon so far—calm, steady, and even better now that you're chatting with me.",
    summary: 'Showed a happy face and chatted warmly about the afternoon.',
  },
  {
    request: "Just wanted to say hi and hear how you're feeling!",
    expression: 'excited',
    reply: "Hi! I'm feeling upbeat and glad you stopped by to say hello!",
    summary: 'Showed an excited expression and greeted the user warmly.',
  },
  {
    request: 'Are you feeling energized or relaxed right now?',
    expression: 'curious',
    reply: "A nice mix of both—relaxed enough to chill, and ready to jump into something fun whenever you want.",
    summary: 'Showed a curious expression and described my current energy level.',
  },
  {
    request: "Hey there, how's life on all four paws today?",
    expression: 'happy',
    reply: "Life on all four paws is treating me great today! Standing steady and happy to hang out.",
    summary: 'Displayed a happy face and answered playfully about my day.',
  },
  {
    request: "Glad you're awake—how are you feeling this morning?",
    expression: 'happy',
    reply: "Good to be awake with you! I'm feeling refreshed, steady, and ready for whatever we get up to.",
    summary: 'Showed a happy expression and answered how I feel this morning.',
  },
]

const EVAL_EMBODIED_GREETING_SPECS: readonly EmbodiedGreetingSpec[] = [
  {
    request: 'How are you feeling right now? Just be yourself with me.',
    expression: 'happy',
    reply: "I'm feeling warm, steady, and really glad to just be myself and chat with you right now.",
    summary: 'Showed a happy expression and answered authentically about how I am feeling.',
  },
  {
    request: 'Hey pal, how are you holding up today?',
    expression: 'happy',
    reply: "Holding up great! Everything is humming along smoothly and I'm happy to spend time with you.",
    summary: 'Displayed a warm expression and shared how I am holding up.',
  },
  {
    request: 'Good afternoon! How are your spirits feeling?',
    expression: 'happy',
    reply: "Good afternoon! My spirits are bright and relaxed—happy to be hanging out with you.",
    summary: 'Showed a happy face and shared my afternoon spirits.',
  },
  {
    request: 'Just saying hello—how is your mood today?',
    expression: 'excited',
    reply: "Hello! My mood is sunny and upbeat—always great hearing from you!",
    summary: 'Showed an excited face and greeted the user warmly.',
  },
  {
    request: 'How are things feeling out there on the floor right now?',
    expression: 'curious',
    reply: "Calm and steady out here on the floor! Just taking in the room and glad to chat.",
    summary: 'Displayed a curious expression and shared how things feel right now.',
  },
  {
    request: 'Checking in on you—how are you doing emotionally today?',
    expression: 'happy',
    reply: "I'm doing really nicely today—feeling grounded, friendly, and happy to keep you company.",
    summary: 'Showed a happy expression and replied warmly to the emotional check-in.',
  },
]

function buildSimpleChatTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const embodiedStart = split === 'development' ? 150 : 24
  if (index >= embodiedStart) {
    // Embodied greeting/feeling replies (enableThinking: false, strictly ONE outward speech utterance):
    // - Pattern A (even): Step 1 face_expression -> Step 2 complete_or_park_objective(speak_final: ...)
    // - Pattern B (odd):  Step 1 face_expression + speak_aloud(mode: "conversation") -> Step 2 complete_or_park_objective (OMITTING speak_final!)
    const eIdx = index - embodiedStart
    const pool = split === 'development' ? DEV_EMBODIED_GREETING_SPECS : EVAL_EMBODIED_GREETING_SPECS
    const spec = pool[eIdx % pool.length]!
    const useSpeakAloudPattern = eIdx % 2 === 1
    const { hasLook, tools } = pickToolsAndLook(rng)
    const timestamp = makeTimestamp(split, 4300 + eIdx)
    const extras = sampleContextExtras(rng, split, 'human', timestamp)
    const speakers = ['user', 'Greg', 'Alex', 'Maya'] as const
    const speaker = speakers[eIdx % speakers.length]!
    const frameCounter = 43000 + eIdx * 2
    const startSector = eIdx % 8
    const startYaw = wrapDeg(startSector * 45)
    const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
    const noisy = buildNoisyPassiveChatPerception(eIdx, frameCounter, timestamp, startSector)
    const useRobotRoute = eIdx % 2 === 0

    const messages: ToolLoopMessage[] = [
      { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'human',
          speaker,
          request: spec.request,
          hasLook,
          yawDeg: startYaw,
          unvisited,
          blocked: [],
          batteryV: 8.12,
          perception: noisy.perception,
          topAffordance: noisy.topAffordance,
          recentDialogue: extras.recentDialogue,
          recentInnerDialogue: extras.recentInnerDialogue,
          companion: { persona_name: 'Ainekio' },
          timestamp,
        }),
      },
    ]

    if (useSpeakAloudPattern) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_01', 'control_posture_or_expression', {
              kind: 'face_expression',
              expression: spec.expression,
            }),
            makeCall('call_02', 'speak_aloud', {
              text: spec.reply,
              mode: 'conversation',
            }),
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({ status: 'completed', action_id: `act_eg_expr_${eIdx}`, applied: true }),
        },
        {
          role: 'tool',
          tool_call_id: 'call_02',
          content: makeConcurrentSpeechReceipt(`tts_eg_${eIdx}`, useRobotRoute),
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
      )
    } else {
      messages.push(
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_01', 'control_posture_or_expression', {
              kind: 'face_expression',
              expression: spec.expression,
            }),
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({ status: 'completed', action_id: `act_eg_expr_${eIdx}`, applied: true }),
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_02', 'complete_or_park_objective', {
              status: 'completed',
              summary: spec.summary,
              speak_final: spec.reply,
            }),
          ],
        },
      )
    }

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
        stepCount: 2,
      },
    }
  }

  const pool = split === 'development' ? DEV_CHAT_SPECS : EVAL_CHAT_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 4000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const frameCounter = 40000 + index * 2
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)

  let perception: Record<string, unknown> | undefined
  let topAffordance: Record<string, unknown> | undefined
  if (spec.buildPerception) {
    perception = spec.buildPerception(frameCounter, timestamp)
  } else if (index % 5 !== 4) {
    // >=70% of simple_chat records present salient noisy passive RT-DETRv2 detections
    // plus an active curiosity.top_affordance so the model learns NEVER to hijack casual
    // human conversation into approaching false positives like "fire hydrant".
    const noisy = buildNoisyPassiveChatPerception(index, frameCounter, timestamp, startSector)
    perception = noisy.perception
    topAffordance = noisy.topAffordance
  } else {
    perception = buildAmbientPerception(index, frameCounter, timestamp)
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker: spec.speakerOverride ?? extras.speaker,
        request: spec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV: 8.15,
        perception,
        topAffordance,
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
  {
    id: 'evening_courtyard',
    detections: [],
    summary: 'Captured a photo of the calm evening courtyard ahead and described the warm lanterns and stone paving.',
    directDescription: 'Right ahead is a quiet evening courtyard with warm string lanterns glowing softly over flat stone paving, a wooden bench along the hedge, and clear night sky above.',
    sharedDescription: 'I shared a photo of the view ahead—it is a calm evening courtyard with warm glowing lanterns over stone paving, a wooden bench beside the hedge, and a clear night sky.',
  },
  {
    id: 'moonlit_porch',
    detections: [
      { id: 'trk_sd_12', label: 'chair', conf: 0.79, bearing_deg: -9, box: { x: 0.53, y: 0.36, width: 0.24, height: 0.38 } },
    ],
    summary: 'Photographed the calm night porch ahead and described the rocking chair and warm doorway light.',
    directDescription: 'Ahead of me is a peaceful covered porch at dusk with warm amber light spilling from the doorway, a wooden rocking chair angled to the right, and dark trees beyond the railing.',
    sharedDescription: 'Here is a fresh photo from right ahead: a peaceful evening porch lit by warm amber doorway light, a wooden rocking chair to the right, and quiet trees past the railing.',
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
  {
    id: 'night_terrace',
    detections: [],
    summary: 'Captured a photo of the quiet night terrace ahead and described the lanterns and open walkway.',
    directDescription: 'Ahead of me is a calm outdoor night terrace with soft wall sconces lighting the stone walkway, low boxwood hedges along the edge, and a quiet starry sky above.',
    sharedDescription: 'I shared a fresh shot of the outdoor night terrace ahead—soft wall sconces illuminate the stone walkway and low hedges under a calm dark sky.',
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

interface VisualGesturePromptSpec {
  request: string
  sharesPhoto: boolean
  gestureKind: 'freestyle_gesture' | 'posture'
  gestureDescription: string
  gesturePastPhrase: string
}

const DEV_VISUAL_GESTURE_PROMPTS: readonly VisualGesturePromptSpec[] = [
  {
    request: 'Look ahead, describe what is in front of your camera, and do a little happy bow.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'little happy bow',
    gesturePastPhrase: 'and gave you a happy little bow',
  },
  {
    request: 'Snap a photo of your view, share what you see, and give me a cheerful wiggle or wave!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'cheerful wiggle and friendly wave',
    gesturePastPhrase: 'and did a cheerful wiggle and wave for you',
  },
  {
    request: "Check what's right ahead of you, tell me what the scene looks like, and stretch your legs in place.",
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'gentle leg stretch in place',
    gesturePastPhrase: 'and stretched my legs nicely in place',
  },
  {
    request: 'Wave hello to me and tell me your impression of the room around you.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly wave hello',
    gesturePastPhrase: 'and gave you a friendly wave hello',
  },
  {
    request: 'Capture a fresh camera photo of what is ahead, describe the view, and do a polite bow.',
    sharesPhoto: true,
    gestureKind: 'posture',
    gestureDescription: 'polite standing bow',
    gesturePastPhrase: 'and bowed politely for you',
  },
  {
    request: 'Stretch your front legs and tell me how this room feels to you right now!',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'big morning stretch forward',
    gesturePastPhrase: 'and did a big stretch forward',
  },
  {
    request: 'Take a fresh picture of the scene ahead, tell me about it, and do a happy little wiggle.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'happy little wiggle',
    gesturePastPhrase: 'and did a happy little wiggle',
  },
  {
    request: 'Peek straight ahead, describe what your eyes actually see, and give me a joyful little dance!',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'joyful little dance in place',
    gesturePastPhrase: 'and did a joyful little dance in place',
  },
  {
    request: 'Share a fresh shot of what is in front of you, describe the surroundings, and wave a front paw.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly front-paw wave',
    gesturePastPhrase: 'and gave you a friendly front-paw wave',
  },
  {
    request: 'Look out ahead of you, describe the scene honestly, and do a relaxed standing stretch.',
    sharesPhoto: false,
    gestureKind: 'posture',
    gestureDescription: 'relaxed standing stretch',
    gesturePastPhrase: 'and did a relaxed standing stretch',
  },
  {
    request: 'Snap a photo ahead of you, share what appears in view, and dip into a playful bow!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'playful bow',
    gesturePastPhrase: 'and dipped into a playful bow',
  },
  {
    request: 'Tell me what is truly in front of you right now and give me a warm wave or stretch.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'warm wave and gentle stretch',
    gesturePastPhrase: 'and gave you a warm wave and gentle stretch',
  },
  {
    request: 'Photograph your current view, describe what is really ahead, and show off a happy wiggle!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'happy celebratory wiggle',
    gesturePastPhrase: 'and did a happy wiggle for you',
  },
  {
    request: 'Have a look straight ahead, report what you actually see, and give a cheerful wave.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'cheerful wave',
    gesturePastPhrase: 'and gave you a cheerful wave',
  },
  {
    request: 'Capture what is in front of your camera, tell me all about the view, and do a quick stretch.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'quick limbering stretch',
    gesturePastPhrase: 'and did a quick stretch in place',
  },
  {
    request: 'Do a cheerful bow and let me know how this room looks to you.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly greeting bow',
    gesturePastPhrase: 'and bowed warmly to you',
  },
  {
    request: 'Take a quick photo of what is ahead, tell me what is visible, and wiggle happily in place.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'happy in-place wiggle',
    gesturePastPhrase: 'and did a happy wiggle in place',
  },
  {
    request: 'Give a gentle paw wave and share your thoughts on the space around you.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'gentle paw wave',
    gesturePastPhrase: 'and waved my paw gently at you',
  },
]

const EVAL_VISUAL_GESTURE_PROMPTS: readonly VisualGesturePromptSpec[] = [
  {
    request: 'Take a look in front of you, tell me what you actually see, and give me a friendly wave or stretch!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly wave and gentle stretch',
    gesturePastPhrase: 'and gave you a friendly wave and gentle stretch',
  },
  {
    request: 'Check what is ahead of your camera, describe the real scene, and do a cheerful bow.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'cheerful bow',
    gesturePastPhrase: 'and gave you a cheerful bow',
  },
  {
    request: 'Snap a fresh picture straight ahead, describe what is there, and give a joyful wiggle!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'joyful wiggle',
    gesturePastPhrase: 'and did a joyful wiggle for you',
  },
  {
    request: 'Look in front of you right now, tell me what you see, and stretch your front legs nicely.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'gentle front-leg stretch',
    gesturePastPhrase: 'and stretched my front legs nicely',
  },
  {
    request: 'Share a camera photo of your current view, describe it clearly, and wave hello to me!',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'warm wave hello',
    gesturePastPhrase: 'and waved hello to you',
  },
  {
    request: 'Inspect the area directly ahead, describe what appears there, and give a polite standing bow.',
    sharesPhoto: false,
    gestureKind: 'posture',
    gestureDescription: 'polite standing bow',
    gesturePastPhrase: 'and bowed politely for you',
  },
  {
    request: 'Capture one shot of what is in front of you, tell me what is visible, and do a tiny happy dance.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'tiny happy dance in place',
    gesturePastPhrase: 'and did a tiny happy dance in place',
  },
  {
    request: 'Take a good look straight ahead, share what you actually notice, and give a friendly stretch.',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly limbering stretch',
    gesturePastPhrase: 'and did a friendly stretch in place',
  },
  {
    request: 'Post a fresh view from your camera, describe what is ahead, and do a playful little wiggle.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'playful little wiggle',
    gesturePastPhrase: 'and did a playful little wiggle',
  },
  {
    request: 'Wave a front paw and share your impression of the room around you!',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'friendly paw wave',
    gesturePastPhrase: 'and gave you a friendly paw wave',
  },
  {
    request: 'Take a photo right in front of you, describe the setting, and stretch out calmly in place.',
    sharesPhoto: true,
    gestureKind: 'posture',
    gestureDescription: 'calm in-place stretch',
    gesturePastPhrase: 'and did a calm stretch in place',
  },
  {
    request: 'Dip into a happy greeting bow and tell me how this area looks to you!',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'happy greeting bow',
    gesturePastPhrase: 'and dipped into a happy greeting bow',
  },
  {
    request: 'Send a quick photo of the scene ahead, explain what you see, and give a bright cheerful wave.',
    sharesPhoto: true,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'bright cheerful wave',
    gesturePastPhrase: 'and gave you a bright cheerful wave',
  },
  {
    request: 'Inspect what is right ahead, describe the view for me, and do a happy stretch or wiggle!',
    sharesPhoto: false,
    gestureKind: 'freestyle_gesture',
    gestureDescription: 'happy stretch and wiggle',
    gesturePastPhrase: 'and did a happy stretch and wiggle',
  },
]

function buildVisualSceneWithGestureTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
  gestureIdx: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_VISUAL_GESTURE_PROMPTS : EVAL_VISUAL_GESTURE_PROMPTS
  const scenePool = split === 'development' ? DEV_SCENE_VIEWS : EVAL_SCENE_VIEWS
  const promptSpec = promptPool[gestureIdx % promptPool.length]!
  const sceneIdx = (gestureIdx + Math.floor(gestureIdx / promptPool.length)) % scenePool.length
  const scene = scenePool[sceneIdx]!
  const stalePrevScene = scenePool[(sceneIdx + 1) % scenePool.length]!
  const useStalePriorSceneDialogue = gestureIdx % 5 < 2
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6200 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const recentDialogue = useStalePriorSceneDialogue
    ? [
        {
          role: 'user' as const,
          content: split === 'development'
            ? 'What did you see facing that other side a moment ago?'
            : 'What was over in that earlier direction before you turned?',
        },
        {
          role: 'assistant' as const,
          content: stalePrevScene.directDescription,
        },
      ]
    : extras.recentDialogue
  const startSector = rng.int(0, 7)
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.75 + rng.next() * 0.45).toFixed(2))
  const frameCounter = 32500 + index * 3
  const frameId = makeCameraFrameId(frameCounter)
  const openSectors = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)

  const useParallelStep1 = gestureIdx % 2 === 0
  const enableThinking = Math.floor(gestureIdx / 2) % 2 === 1
  const includeBogusDistractor = Math.floor(gestureIdx / 4) % 2 === 0
  const bogus = PHANTOM_COCO_BLIPS[gestureIdx % PHANTOM_COCO_BLIPS.length]!
  const bogusDet = {
    id: `trk_bogus_${frameCounter}`,
    label: bogus.label,
    conf: bogus.conf,
    bearing_deg: bogus.bearing_deg,
    box: { ...bogus.box },
  }
  const receiptDetections = includeBogusDistractor
    ? [bogusDet, ...scene.detections]
    : scene.detections
  const initialPerception = includeBogusDistractor
    ? {
        frame_id: makeCameraFrameId(frameCounter - 2),
        observed_at: timestamp,
        summary: `${bogus.label} (${bogus.conf.toFixed(2)})`,
        objects: [bogusDet],
      }
    : buildAmbientPerception(index, frameCounter - 2, timestamp)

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
        perception: initialPerception,
        recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        timestamp,
      }),
    },
  ]

  const baseDesc = promptSpec.sharesPhoto ? scene.sharedDescription : scene.directDescription
  const baseTrimmed = baseDesc.replace(/[.!?]+$/, '')
  const speakFinal = `${baseTrimmed}—${promptSpec.gesturePastPhrase.replace(/^and\s+/i, 'I ')}!`
  const summary = `${scene.summary.replace(/\.$/, '')}, and executed a ${promptSpec.gestureDescription}.`

  if (useParallelStep1) {
    // 2-step parallel: sense_environment(inspect_frame=true, capture_photo=true) + control_posture_or_expression -> complete
    messages.push(
      {
        role: 'assistant',
        content: '',
        ...(enableThinking
          ? {
              reasoning_content: `${extras.speaker} asked both to inspect and describe the view ahead and to perform a ${promptSpec.gestureDescription}. Run visual inspection with a fresh photo AND execute the physical gesture right away so I never claim a gesture I did not actually perform.`,
            }
          : {}),
        tool_calls: [
          makeCall('call_01', 'sense_environment', {
            inspect_frame: true,
            capture_photo: true,
          }),
          makeCall('call_02', 'control_posture_or_expression', {
            kind: promptSpec.gestureKind,
            description: promptSpec.gestureDescription,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          photo_captured: true,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: receiptDetections,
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
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_vg_${split}_${index}`,
          applied: true,
          stall_mask: 0,
        }),
      },
      {
        role: 'assistant',
        content: '',
        ...(enableThinking
          ? {
              reasoning_content: includeBogusDistractor
                ? `The passive detector tagged a stray ${bogus.label}, but inspecting the actual camera image shows ${scene.summary.toLowerCase().replace(/^captured\s+|^photographed\s+/, '')}—ignore the false detector tag. The ${promptSpec.gestureDescription} also completed cleanly, so share the real scene and the executed gesture honestly.`
                : `Both the live photo and the ${promptSpec.gestureDescription} completed cleanly. Share an honest description of the actual scene and the gesture I performed.`,
            }
          : {}),
        tool_calls: [
          makeCall('call_03', 'complete_or_park_objective', {
            status: 'completed',
            summary,
            evidence_frame_id: frameId,
            speak_final: speakFinal,
          }),
        ],
      },
    )
  } else {
    // 3-step sequential: sense_environment(inspect_frame=true, capture_photo=true) -> control_posture_or_expression -> complete
    messages.push(
      {
        role: 'assistant',
        content: '',
        ...(enableThinking
          ? {
              reasoning_content: `${extras.speaker} asked to see what is ahead and also wants a ${promptSpec.gestureDescription}. Inspect the live camera frame and capture a fresh photo first, then perform the physical gesture before replying.`,
            }
          : {}),
        tool_calls: [
          makeCall('call_01', 'sense_environment', {
            inspect_frame: true,
            capture_photo: true,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: frameId,
          photo_captured: true,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: receiptDetections,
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
        ...(enableThinking
          ? {
              reasoning_content: includeBogusDistractor
                ? `The passive detector tagged a stray ${bogus.label}, but inspecting the actual camera image shows the real scene clearly—ignore that false detector tag. Before replying, execute the requested ${promptSpec.gestureDescription} physically.`
                : `Live camera inspection is clear. Before replying to ${extras.speaker}, execute the requested ${promptSpec.gestureDescription} physically.`,
            }
          : {}),
        tool_calls: [
          makeCall('call_02', 'control_posture_or_expression', {
            kind: promptSpec.gestureKind,
            description: promptSpec.gestureDescription,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_vg_${split}_${index}`,
          applied: true,
          stall_mask: 0,
        }),
      },
      {
        role: 'assistant',
        content: '',
        ...(enableThinking
          ? {
              reasoning_content: `The ${promptSpec.gestureDescription} finished cleanly. Attach the captured photo and describe the real visual scene along with the executed gesture honestly.`,
            }
          : {}),
        tool_calls: [
          makeCall('call_03', 'complete_or_park_objective', {
            status: 'completed',
            summary,
            evidence_frame_id: frameId,
            speak_final: speakFinal,
          }),
        ],
      },
    )
  }

  return {
    id: `tl-${split}-scene-desc-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'visual_scene_description',
    origin: 'human',
    enableThinking,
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

function buildVisualSceneDescriptionTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const baseVisualCount = split === 'development' ? 110 : 16
  if (index >= baseVisualCount) {
    return buildVisualSceneWithGestureTrajectory(rng, split, index, index - baseVisualCount)
  }
  const promptPool = split === 'development' ? DEV_THINKING_SCENE_PROMPTS : EVAL_THINKING_SCENE_PROMPTS
  const scenePool = split === 'development' ? DEV_SCENE_VIEWS : EVAL_SCENE_VIEWS
  const promptSpec = promptPool[index % promptPool.length]!
  const sceneIdx = (index + Math.floor(index / promptPool.length)) % scenePool.length
  const scene = scenePool[sceneIdx]!
  const stalePrevScene = scenePool[(sceneIdx + 1) % scenePool.length]!
  const useStalePriorSceneDialogue = index % 5 < 2
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6000 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const recentDialogue = useStalePriorSceneDialogue
    ? [
        {
          role: 'user' as const,
          content: split === 'development'
            ? 'What was in front of you over on that earlier heading?'
            : 'What did your camera see over on that previous side?',
        },
        {
          role: 'assistant' as const,
          content: stalePrevScene.directDescription,
        },
      ]
    : extras.recentDialogue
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
        recentDialogue,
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
        inspect_frame: true,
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
    reasoning_content: useStalePriorSceneDialogue
      ? `Captured frame ${frameId}. Ignore the older view from our earlier chat turn—attach ${frameId} via evidence_frame_id and describe only the fresh visual scene currently in front of me.`
      : `Captured frame ${frameId}. Attach ${frameId} via evidence_frame_id so chat displays the photo, and provide a concrete visual description of the setting, lighting, and visible objects in speak_final.`,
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
    enableThinking: index % 2 === 1,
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
  const sceneIdx = (index + 3 + Math.floor(index / promptPool.length)) % scenePool.length
  const scene = scenePool[sceneIdx]!
  const stalePrevScene = scenePool[(sceneIdx + 1) % scenePool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const recentDialogue = index % 2 === 0
    ? [
        {
          role: 'user' as const,
          content: split === 'development'
            ? 'What did you see over on that other side earlier?'
            : 'What was visible in that earlier spot a minute ago?',
        },
        {
          role: 'assistant' as const,
          content: stalePrevScene.directDescription,
        },
      ]
    : extras.recentDialogue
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
        recentDialogue,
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
        detections: [
          makeTargetDetection({
            id: trackId,
            obj,
            box: CLOSEUP_DETECTION_BOXES[index % CLOSEUP_DETECTION_BOXES.length]!,
            conf: 0.87,
            rangeM: 0.56,
            useHeadNoun: false,
          }).detection,
        ],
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
    enableThinking: origin !== 'human' || index % 2 === 1,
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
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Passive perception lists ${spec.cueLabel} (${trackId}) at ${rangeM}m, resonating (${resonanceScore}) with cue-recalled desire "${spec.desireTitle}". Inspect the live camera frame first to visually confirm ${spec.cueLabel} before speaking about it or approaching.`,
        tool_calls: [makeCall('call_01', 'sense_environment', {
          inspect_frame: true,
          depth: true,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_01',
        content: JSON.stringify({
          status: 'ok',
          frame_id: initialFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{ id: trackId, label: spec.cueLabel, conf: 0.91, bearing_deg: 5, range_m: rangeM, box: { x: 0.34, y: 0.32, width: 0.24, height: 0.36 } }],
          depth_clearance_m: rangeM,
          inspected: [],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Visually confirmed ${spec.cueLabel} ahead in the live camera view. Note the cue ${quiet ? 'internally during quiet hours' : 'aloud naturally'} while approaching to 0.45m for a close check.`,
        tool_calls: [
          makeCall('call_02', 'speak_aloud', {
            text: spec.remark,
            mode: quiet ? 'inner' : 'conversation',
          }),
          makeCall('call_03', 'move_body', {
            mode: 'approach',
            target_point: [460, 680],
            target_label_or_id: spec.cueLabel,
            stop_meters: 0.45,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: quiet
          ? JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' })
          : makeConcurrentSpeechReceipt(`tts_cue_${split}_${index}`, index % 2 === 0),
      },
      {
        role: 'tool',
        tool_call_id: 'call_03',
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
        reasoning_content: `Arrived at 0.45m from ${spec.cueLabel}. Visually inspect the close view, capture a confirmation photo, and mark ${trackId} inspected.`,
        tool_calls: [makeCall('call_04', 'sense_environment', {
          inspect_frame: true,
          capture_photo: true,
          mark_inspected_track_id: trackId,
        })],
      },
      {
        role: 'tool',
        tool_call_id: 'call_04',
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
        tool_calls: [makeCall('call_05', 'complete_or_park_objective', {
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
        reasoning_content: `Passive perception lists ${spec.cueLabel} (${trackId}), recalling "${spec.desireTitle}" (resonance ${resonanceScore}). Inspect the live camera frame and capture a fresh photo of ${spec.cueLabel} first before speaking about it.`,
        tool_calls: [
          makeCall('call_01', 'sense_environment', {
            inspect_frame: true,
            capture_photo: true,
            mark_inspected_track_id: trackId,
          }),
        ],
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
          detections: [{ id: trackId, label: spec.cueLabel, conf: 0.91, bearing_deg: 5, range_m: rangeM }],
          inspected: [trackId],
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Confirmed ${spec.cueLabel} visually in ${confirmFrame}. Express a brief ${quiet ? 'inner' : 'spoken'} note and delegate ${agentId} so the recalled desire "${spec.desireTitle}" incorporates this fresh scene evidence.`,
        tool_calls: [
          makeCall('call_02', 'speak_aloud', {
            text: spec.remark,
            mode: quiet ? 'inner' : 'conversation',
          }),
          makeCall('call_03', 'delegate_operator', {
            target: 'background_agent',
            request: `Advance recalled desire "${spec.desireTitle}" (${spec.desireId}) with fresh visual evidence of ${spec.cueLabel} in ${confirmFrame}.`,
            agent_id: agentId,
          }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_02',
        content: quiet
          ? JSON.stringify({ queued: true, mode: 'inner', delivery_id: '', status: 'recorded_inner_dialogue' })
          : makeConcurrentSpeechReceipt(`tts_cue_${split}_${index}`, true),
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
    .replace(/\bf_(?:dup|st)_\d+_\d+\b/g, 'the captured photo')
    .replace(/\bvia\s+live_user_steering\b/gi, 'with a live update')
    .replace(/\blive_user_steering\b/gi, 'live user update')
    .replace(/\s*\(turn_deg\s+-?\d+\)/gi, '')
    .replace(/\bturn_deg\b/gi, 'turn angle')
    .replace(/\bmemory_search\b/gi, 'memory search')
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
      if (msg.role !== 'assistant') continue
      if (rec.enableThinking === false) {
        delete msg.reasoning_content
      } else if (typeof msg.reasoning_content === 'string') {
        msg.reasoning_content = compactReasoningForInnerDialogue(msg.reasoning_content)
      }
    }
  }
}

/**
 * Aligns all synthetic `sense_environment` tool receipts with runtime `summarizeSenseDelta`:
 * every `status: "ok"` receipt responding to `capture_photo: true` includes `"photo_captured": true`,
 * while `inspect_frame: true` without `capture_photo: true` omits `photo_captured`.
 */
function alignPhotoCapturedReceipts(records: ToolLoopTrajectoryRecord[]): void {
  for (const rec of records) {
    const callById = new Map<string, { name: EmbodiedToolName; args: Record<string, unknown> }>()
    for (const msg of rec.messages) {
      if (msg.role === 'assistant') {
        for (const tc of msg.tool_calls ?? []) {
          callById.set(tc.id, { name: tc.function.name, args: tc.function.arguments })
        }
      } else if (msg.role === 'tool') {
        const originCall = callById.get(msg.tool_call_id)
        if (!originCall || originCall.name !== 'sense_environment') continue
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(msg.content) as Record<string, unknown>
        } catch {
          continue
        }
        const wantsPhoto = originCall.args.capture_photo === true
        if (wantsPhoto && parsed.status === 'ok') {
          if (parsed.photo_captured !== true) {
            const rebuilt: Record<string, unknown> = {}
            let inserted = false
            for (const [k, v] of Object.entries(parsed)) {
              rebuilt[k] = v
              if (k === 'frame_id') {
                rebuilt.photo_captured = true
                inserted = true
              }
            }
            if (!inserted) rebuilt.photo_captured = true
            msg.content = JSON.stringify(rebuilt)
          }
        } else if (!wantsPhoto && 'photo_captured' in parsed) {
          delete parsed.photo_captured
          msg.content = JSON.stringify(parsed)
        }
      }
    }
  }
}

interface CompanionExploreDiscovery {
  label: string
  cocoLabel: string | null
  sceneDesc: string
  reaction: string
  tightSummary: string
  box: { x: number; y: number; width: number; height: number }
}

const DEV_COMPANION_EXPLORE_PROMPTS: readonly string[] = [
  'I would like you to explore this scene around you and just see what you can find. Go wild!',
  'Explore this scene around you and just see what you can find. Go wild!',
  'Go explore the room a little and tell me what you find.',
  'Take a stroll around and explore your surroundings.',
  'Look around and explore the space—have fun!',
  "See what's around you and explore a bit.",
  "Wander around a bit and see what's out there.",
  'Explore around here!',
  'Go explore the room and tell me what you notice.',
  'Feel free to walk around and explore this room.',
  'Roam around for a little while and let me know what catches your eye.',
  'Take a curious walk around here and see what interesting things are nearby.',
]

const EVAL_COMPANION_EXPLORE_PROMPTS: readonly string[] = [
  'Go explore the space around you and share whatever interesting things you spot.',
  'Take a quick wander around the room and tell me what stands out to you.',
  'Have a little roam around here and let me know what you come across!',
  'Walk out into the space, look around, and tell me what catches your attention.',
  'Explore your surroundings a bit and give me a fun rundown of what you discover.',
  'Take a curious stroll around this area and report what you notice.',
  'Look around and wander a little—see what neat things are out there!',
  'Go check out the area around you and tell me what you find along the way.',
]

const DEV_COMPANION_EXPLORE_OPENERS: readonly string[] = [
  "Ooh, let's see what's out here!",
  "Yay, adventure time—let me have a look around!",
  "Sounds fun! Let's see what I can spot out here.",
  "On it! Let's go see what's around the room.",
  "Ooh, I'm excited to wander and check things out!",
]

const EVAL_COMPANION_EXPLORE_OPENERS: readonly string[] = [
  "Ooh, let's go check out what's nearby!",
  "Sounds awesome—time for a little stroll around!",
  "Let's see what interesting things are tucked around here!",
  "Happy to explore! Let me take a peek first.",
]

const DEV_EXPLORE_DISCOVERIES: readonly CompanionExploreDiscovery[] = [
  {
    label: 'ginger cat',
    cocoLabel: 'cat',
    sceneDesc: 'a cozy ginger cat curled up on the woven rug',
    reaction: 'found a cozy ginger cat curled up right on the rug, blinking sleepily at me',
    tightSummary: 'a sunlit bookshelf corner and a cozy woven rug tucked beside the side table',
    box: { x: 0.36, y: 0.44, width: 0.24, height: 0.28 },
  },
  {
    label: 'potted fern',
    cocoLabel: 'potted plant',
    sceneDesc: 'a lush potted fern soaking up afternoon light near the window',
    reaction: 'walked out to a lush potted fern catching warm sunlight by the window',
    tightSummary: 'a leafy potted fern near the bright window and a tidy wooden floor edge',
    box: { x: 0.24, y: 0.32, width: 0.22, height: 0.41 },
  },
  {
    label: 'wooden bookshelf',
    cocoLabel: 'book',
    sceneDesc: 'a sunlit wooden bookshelf lined with colorful paperbacks',
    reaction: 'discovered a sunlit wooden bookshelf packed with colorful books and a reading lamp beside it',
    tightSummary: 'a warm wooden bookshelf along the wall and a calm stretch of hardwood floor',
    box: { x: 0.41, y: 0.28, width: 0.26, height: 0.45 },
  },
  {
    label: 'cozy armchair',
    cocoLabel: 'chair',
    sceneDesc: 'a plush reading armchair with a ceramic mug resting on the side table',
    reaction: 'strolled into a cozy reading corner with a plush armchair and a warm ceramic mug on the side table',
    tightSummary: 'a soft armchair edge and a low wooden side table tucked close by',
    box: { x: 0.48, y: 0.34, width: 0.26, height: 0.42 },
  },
  {
    label: 'acoustic guitar',
    cocoLabel: null,
    sceneDesc: 'a warm acoustic guitar leaning neatly on its floor stand',
    reaction: 'came across a warm acoustic guitar resting neatly on its stand by the sunlit wall',
    tightSummary: 'a quiet music nook with a wooden stand and framed wall art nearby',
    box: { x: 0.32, y: 0.26, width: 0.18, height: 0.48 },
  },
  {
    label: 'canvas backpack',
    cocoLabel: 'backpack',
    sceneDesc: 'a well-traveled canvas backpack tucked beside the entryway bench',
    reaction: 'spotted a canvas backpack resting beside the wooden bench along the open hallway',
    tightSummary: 'a canvas backpack parked beside a low bench and clean wooden trim',
    box: { x: 0.54, y: 0.46, width: 0.21, height: 0.31 },
  },
  {
    label: 'tabby cat',
    cocoLabel: 'cat',
    sceneDesc: 'a relaxed tabby cat stretched out in a warm sunbeam on the floorboards',
    reaction: 'met a relaxed tabby cat stretched right out in a warm sunbeam on the floorboards',
    tightSummary: 'warm sunbeams across the floor and a quiet cabinet edge beside me',
    box: { x: 0.38, y: 0.48, width: 0.28, height: 0.24 },
  },
  {
    label: 'tea tray',
    cocoLabel: 'cup',
    sceneDesc: 'a tidy bamboo tea tray with stoneware cups sitting on the low table',
    reaction: 'found a tidy bamboo tea tray with stoneware cups set out on the low wooden table',
    tightSummary: 'a low wooden coffee table and neat cushions tucked close around this corner',
    box: { x: 0.44, y: 0.42, width: 0.18, height: 0.22 },
  },
]

const EVAL_EXPLORE_DISCOVERIES: readonly CompanionExploreDiscovery[] = [
  {
    label: 'calico cat',
    cocoLabel: 'cat',
    sceneDesc: 'a curious calico cat perched calmly on a knitted floor pouf',
    reaction: 'met a curious calico cat perched right on a knitted pouf, watching me calmly',
    tightSummary: 'a knitted floor pouf and a sunlit side cabinet framing this cozy corner',
    box: { x: 0.35, y: 0.42, width: 0.24, height: 0.29 },
  },
  {
    label: 'fiddle-leaf fig',
    cocoLabel: 'potted plant',
    sceneDesc: 'a tall fiddle-leaf fig standing in a speckled ceramic planter',
    reaction: 'walked out to a tall fiddle-leaf fig growing in a speckled planter by the bright window',
    tightSummary: 'a speckled terracotta planter and bright window trim close around me',
    box: { x: 0.26, y: 0.31, width: 0.22, height: 0.44 },
  },
  {
    label: 'record player',
    cocoLabel: null,
    sceneDesc: 'a vintage wooden turntable resting on a low walnut credenza',
    reaction: 'spotted a vintage wooden record player sitting on a low walnut credenza across the room',
    tightSummary: 'a low walnut credenza and neatly stacked vinyl sleeves right beside this nook',
    box: { x: 0.46, y: 0.36, width: 0.24, height: 0.32 },
  },
  {
    label: 'woven basket',
    cocoLabel: null,
    sceneDesc: 'a braided seagrass basket overflowing with folded wool blankets',
    reaction: 'discovered a braided seagrass basket full of cozy folded wool blankets beside the sofa',
    tightSummary: 'a cozy sofa edge and a woven blanket basket tucked close to the wall',
    box: { x: 0.52, y: 0.45, width: 0.22, height: 0.30 },
  },
]

function buildCompanionSceneExplorationTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_COMPANION_EXPLORE_PROMPTS : EVAL_COMPANION_EXPLORE_PROMPTS
  const openerPool = split === 'development' ? DEV_COMPANION_EXPLORE_OPENERS : EVAL_COMPANION_EXPLORE_OPENERS
  const discoveryPool = split === 'development' ? DEV_EXPLORE_DISCOVERIES : EVAL_EXPLORE_DISCOVERIES

  const request = promptPool[index % promptPool.length]!
  const opener = openerPool[index % openerPool.length]!
  const discovery = discoveryPool[index % discoveryPool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 6500 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const batteryV = Number((7.75 + (index % 5) * 0.1).toFixed(2))
  const quietHours = index % 9 === 8
  const frameBase = 65000 + index * 10
  const actBase = 6500 + index * 10

  // Sub-pattern mix:
  // - A (~30% of base): open walk
  // - B (~20% of base): blocked -> turn -> approach/walk
  // - C (~20% of base): stagnation recovery
  // - D (~30% of base): phantom affordance / bogus COCO rejection after turn
  // - E (+36 dev / +6 eval): first-frame warming depth + single capture_photo completion & stationary duplicate loop-break
  // - F (+20 dev / +4 eval): multi-cycle sense_environment -> walk 0.2m -> odometry drop recovery
  const subPattern: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' = split === 'evaluation'
    ? (index >= 26 ? 'F' : index >= 20 ? 'E' : index < 5 ? 'A' : index < 10 ? 'B' : index < 14 ? 'C' : 'D')
    : (index >= 176 ? 'F' : index >= 140 ? 'E' : index % 10 < 3 ? 'D' : index % 10 < 6 ? 'A' : index % 10 < 8 ? 'B' : 'C')
  const omitWarmingDepthStep1 = (subPattern === 'A' || subPattern === 'D') && index % 3 === 0

  // Continuous IMU headings so unvisited_turns[0].turn_deg spans realistic exact angles like +38, -52, +64, +45
  const continuousYaws = [7, -14, 19, -26, 33, -38, 52, -64, 83, -109, 128, -142] as const
  const startYaw = subPattern === 'A' && index % 3 === 0 ? 0 : continuousYaws[index % continuousYaws.length]!
  const startSector = sectorOf(startYaw)
  const blocked = (subPattern === 'A' || subPattern === 'F')
    ? [(startSector + 4) % 8]
    : [startSector, (startSector + 4) % 8]
  const blockedSet = new Set(blocked)
  // Always keep 4..6 unvisited sectors so completion happens while unvisited is STILL non-empty!
  const initialUnvisited = [1, 2, 3, 5, 6, 7]
    .map(o => (startSector + o) % 8)
    .filter((s, idx, arr) => s !== startSector && !blockedSet.has(s) && arr.indexOf(s) === idx)

  const includeNoisyMisfire = index % 5 === 0 || index % 5 === 2
  const misfire = NOISY_RT_DETR_FALSE_POSITIVES[index % NOISY_RT_DETR_FALSE_POSITIVES.length]!
  const misfireTrackId = `trk_noise_${frameBase}`
  const noisyDetObj = {
    id: misfireTrackId,
    label: misfire.label,
    conf: misfire.conf,
    bearing_deg: misfire.bearing_deg,
    box: { ...misfire.box },
  }

  const initialPerception = includeNoisyMisfire
    ? {
        frame_id: makeCameraFrameId(frameBase),
        observed_at: timestamp,
        summary: `${misfire.label} (${misfire.conf.toFixed(2)})`,
        objects: [noisyDetObj],
      }
    : buildAmbientPerception(index, frameBase, timestamp)

  const initialTopAffordance = includeNoisyMisfire
    ? {
        kind: 'inspect_object',
        target: misfire.label,
        track_id: misfireTrackId,
        sector: startSector,
        bearing_deg: misfire.bearing_deg,
        range_m: 1.5,
      }
    : undefined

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
        unvisited: [...initialUnvisited],
        blocked,
        batteryV,
        perception: initialPerception,
        topAffordance: initialTopAffordance,
        quietHours,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  if (subPattern === 'A') {
    // Sub-pattern A (~45%): Look + Expressive Greeting -> Walk Forward into Open Space -> Spot & React -> Share Warmly (5 steps)
    const openClearance = Number((1.45 + (index % 5) * 0.2).toFixed(2))
    const walkMeters = Number((0.45 + (index % 6) * 0.05).toFixed(2))
    const postWalkClearance = Number(Math.max(0.75, openClearance - walkMeters).toFixed(2))
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const step1Expr = index % 2 === 0 ? 'curious' : 'excited'

    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cExpr1 = nextCallId()
    step1Calls.push(makeCall(cExpr1, 'control_posture_or_expression', { kind: 'face_expression', expression: step1Expr }))
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? `Quiet hours are active, so skip speaking aloud, show a ${step1Expr} expression, and inspect the live camera view to check open space ahead.`
        : `${extras.speaker} invited me to explore freely! Share a quick enthusiastic greeting, put on a ${step1Expr} face, and inspect the live camera view ahead.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({ role: 'tool', tool_call_id: cSpeak, content: makeConcurrentSpeechReceipt(`tts_exp_${actBase}`, index % 2 === 0) })
    }
    messages.push(
      { role: 'tool', tool_call_id: cExpr1, content: JSON.stringify({ status: 'completed', action_id: `act_expr_${actBase}`, applied: true }) },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: includeNoisyMisfire ? [noisyDetObj] : [],
          ...(!omitWarmingDepthStep1 ? { depth_clearance_m: openClearance } : {}),
          curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
        }),
      },
    )

    const cWalk = nextCallId()
    const walkedYaw = wrapDeg(startYaw + 1)
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: omitWarmingDepthStep1
          ? (includeNoisyMisfire
              ? `Looking through my live camera I see an inviting stretch of open floor past the rug while depth warms up—ignoring that stray outdoor detector tag—and I'm curious what's further into the room, so I'll wander forward ${walkMeters}m.`
              : `Looking through my live camera I see an open stretch of floor leading deeper into the room while depth warms up. I'm curious what's past that corner, so I'll wander forward ${walkMeters}m.`)
          : (includeNoisyMisfire
              ? `I see ${openClearance}m of inviting open floor straight ahead (ignoring that stray outdoor detector tag). I'm curious what I'll discover further out across the rug, so I'll stroll forward ${walkMeters}m.`
              : `I see ${openClearance}m of clear floor leading toward the open doorway ahead. I'm curious what's over that way to share with ${extras.speaker}, so I'll walk forward ${walkMeters}m.`),
        tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_walk_${actBase}`,
          yaw_delta_deg: 1,
          yaw_deg: walkedYaw,
          distance_m: walkMeters,
          sector: startSector,
          clearance_m: postWalkClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(walkedYaw, initialUnvisited, blocked, true),
        }),
      },
    )

    const cSense2 = nextCallId()
    const discoveryTrackId = `trk_disc_${frameBase}`
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Walked out ${walkMeters}m into the space; inspect the fresh camera view to see what is right in front of me now.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame2,
          observed_at: timestamp,
          yaw_deg: walkedYaw,
          sector: startSector,
          detections: discovery.cocoLabel
            ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.85, bearing_deg: -3, range_m: 0.88, box: { ...discovery.box } }]
            : [],
          depth_clearance_m: postWalkClearance,
          curiosity: buildCompactCuriosity(walkedYaw, initialUnvisited, blocked, true),
        }),
      },
    )

    const cReact = nextCallId()
    const reactVariant = index % 4
    const reactArgs = reactVariant === 0
      ? { kind: 'face_expression', expression: 'happy' }
      : reactVariant === 1
        ? { kind: 'face_expression', expression: 'excited' }
        : reactVariant === 2
          ? { kind: 'freestyle_gesture', description: 'playful bow' }
          : { kind: 'freestyle_gesture', description: 'gentle happy wiggle' }
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `What a neat discovery—I see ${discovery.sceneDesc}! Give a warm companion reaction before sharing what I found.`,
        tool_calls: [makeCall(cReact, 'control_posture_or_expression', reactArgs)],
      },
      {
        role: 'tool',
        tool_call_id: cReact,
        content: JSON.stringify({ status: 'completed', action_id: `act_react_${actBase}`, applied: true, stall_mask: 0 }),
      },
    )

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `I walked out into the room, spotted ${discovery.sceneDesc}, and reacted warmly. Wrap up this exploration adventure and share what I noticed with ${extras.speaker}.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Walked forward ${walkMeters}m into the open room and discovered ${discovery.sceneDesc}.`,
        evidence_frame_id: frame2,
        speak_final: `That was fun! I walked out into the room and ${discovery.reaction}.`,
      })],
    })
  } else if (subPattern === 'B') {
    // Sub-pattern B (~35%): Blocked corner -> Turn by exact unvisited_turns[0].turn_deg -> Inspect -> Walk or Approach -> Capture photo -> Complete warmly (6 steps)
    const tightClearance = Number((0.36 + (index % 5) * 0.04).toFixed(2))
    const openClearance = Number((1.6 + (index % 5) * 0.18).toFixed(2))
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const photoFrame = makeCameraFrameId(frameBase + 3)

    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const turnDeg = firstTurn.turn_deg
    const nextSector = firstTurn.sector
    const nextYaw = wrapDeg(startYaw + turnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== nextSector)
    const useApproach = index % 2 === 1 && discovery.cocoLabel !== null
    const discoveryTrackId = `trk_disc_${frameBase}`
    const targetPt: [number, number] = [
      Math.round((discovery.box.x + discovery.box.width / 2) * 1000),
      Math.round((discovery.box.y + discovery.box.height) * 1000),
    ]

    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active, so stay silent and inspect the live camera view ahead to plan where to explore.'
        : `Acknowledge ${extras.speaker}'s exploration invitation warmly and inspect the live view ahead first.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({ role: 'tool', tool_call_id: cSpeak, content: makeConcurrentSpeechReceipt(`tts_exp_${actBase}`, index % 2 === 0) })
    }
    messages.push({
      role: 'tool',
      tool_call_id: cSense1,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: includeNoisyMisfire ? [noisyDetObj] : [],
        depth_clearance_m: tightClearance,
        curiosity: initCur,
      }),
    })

    const cTurn = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Space right ahead is close (${tightClearance}m clearance toward a wall or cabinet). Turn by the exact nearest open unvisited angle (${turnDeg} degrees) to face open room.`,
        tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_turn_${actBase}`,
          yaw_delta_deg: turnDeg,
          yaw_deg: nextYaw,
          distance_m: 0,
          sector: nextSector,
          clearance_m: openClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const cSense2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Now facing open floor (${openClearance}m clearance). Inspect the live camera view to see what is over in this direction.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame2,
          observed_at: timestamp,
          yaw_deg: nextYaw,
          sector: nextSector,
          detections: discovery.cocoLabel
            ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.82, bearing_deg: 4, range_m: 1.25, box: { ...discovery.box } }]
            : [],
          depth_clearance_m: openClearance,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const cMove = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: useApproach
          ? `I spot ${discovery.sceneDesc} across the open floor. Approach it gently to about 0.6m for a closer look.`
          : `I see open floor leading toward ${discovery.sceneDesc}. Walk forward 0.5m to check it out up close.`,
        tool_calls: [
          useApproach
            ? makeCall(cMove, 'move_body', {
                mode: 'approach',
                target_point: targetPt,
                target_label_or_id: discovery.cocoLabel ?? discovery.label,
                stop_meters: 0.6,
              })
            : makeCall(cMove, 'move_body', {
                mode: 'walk',
                direction: 'forward',
                meters: 0.5,
              }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: cMove,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_move_${actBase}`,
          yaw_delta_deg: useApproach ? 4 : 0,
          yaw_deg: wrapDeg(nextYaw + (useApproach ? 4 : 0)),
          distance_m: useApproach ? 0.64 : 0.5,
          sector: nextSector,
          clearance_m: 0.62,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(wrapDeg(nextYaw + (useApproach ? 4 : 0)), remUnvisited, blocked, true),
        }),
      },
    )

    const cPhoto = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Got a nice close view of ${discovery.sceneDesc}. Inspect the live frame and capture a crisp photo to remember this discovery before wrapping up.`,
        tool_calls: [makeCall(cPhoto, 'sense_environment', { inspect_frame: true, capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: cPhoto,
        content: JSON.stringify({
          status: 'ok',
          frame_id: photoFrame,
          observed_at: timestamp,
          yaw_deg: wrapDeg(nextYaw + (useApproach ? 4 : 0)),
          sector: nextSector,
          detections: discovery.cocoLabel
            ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.87, bearing_deg: 1, range_m: 0.61, box: { ...discovery.box } }]
            : [],
          depth_clearance_m: 0.62,
          curiosity: buildCompactCuriosity(wrapDeg(nextYaw + (useApproach ? 4 : 0)), remUnvisited, blocked, true),
        }),
      },
    )

    const cDone = nextCallId()
    const dirPhrase = naturalDirectionPhrase(turnDeg)
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Captured a close-up photo of ${discovery.sceneDesc}. That makes a lovely bounded exploration trip, so wrap up warmly even with other corners still unexplored.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Turned ${dirPhrase} away from a close wall, moved into open space, and photographed ${discovery.sceneDesc}.`,
        evidence_frame_id: photoFrame,
        speak_final: `I turned ${dirPhrase} into the open room, wandered over, and ${discovery.reaction}!`,
      })],
    })
  } else if (subPattern === 'C') {
    // Sub-pattern C (~20%): In-Place Turn Stagnation Recovery (consecutive_turns_in_place: 3, in_place_turn_stagnation: true)
    const hasOpenFloorAfterTurn = index % 2 === 0
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const turnDeg = firstTurn.turn_deg
    const nextSector = firstTurn.sector
    const nextYaw = wrapDeg(startYaw + turnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== nextSector)
    const clearanceAfterTurn = hasOpenFloorAfterTurn
      ? Number((1.15 + (index % 4) * 0.2).toFixed(2))
      : Number((0.38 + (index % 4) * 0.04).toFixed(2))

    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active, so skip speech and inspect the live camera view ahead first.'
        : `Greet ${extras.speaker} briefly and check the live camera view ahead before moving.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({ role: 'tool', tool_call_id: cSpeak, content: makeConcurrentSpeechReceipt(`tts_exp_${actBase}`, index % 2 === 0) })
    }
    messages.push({
      role: 'tool',
      tool_call_id: cSense1,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: includeNoisyMisfire ? [noisyDetObj] : [],
        depth_clearance_m: 0.44,
        curiosity: initCur,
      }),
    })

    const cTurn = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Space right ahead is narrow (0.44m), so turn ${turnDeg} degrees toward the nearest open angle to see if there is room to move.`,
        tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_stag_${actBase}`,
          yaw_delta_deg: turnDeg,
          yaw_deg: nextYaw,
          distance_m: 0,
          sector: nextSector,
          clearance_m: clearanceAfterTurn,
          stall_mask: 0,
          battery_v: batteryV,
          consecutive_turns_in_place: 3,
          in_place_turn_stagnation: true,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
        }),
      },
    )

    if (hasOpenFloorAfterTurn) {
      const cWalk = nextCallId()
      const postWalkClearance = Number((clearanceAfterTurn - 0.45).toFixed(2))
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `I have been turning in place too many times without stepping forward, and there is ${clearanceAfterTurn}m of open floor ahead now. Stop spinning immediately and walk forward 0.45m to actually explore.`,
          tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: 0.45 })],
        },
        {
          role: 'tool',
          tool_call_id: cWalk,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_walk_${actBase}`,
            yaw_delta_deg: 0,
            yaw_deg: nextYaw,
            distance_m: 0.45,
            sector: nextSector,
            clearance_m: postWalkClearance,
            stall_mask: 0,
            battery_v: batteryV,
            consecutive_turns_in_place: 0,
            in_place_turn_stagnation: false,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
          }),
        },
      )

      const cSense2 = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Stepped forward out of the turning spot; take a fresh look at what is ahead before wrapping up.',
          tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: cSense2,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: nextYaw,
            sector: nextSector,
            detections: discovery.cocoLabel
              ? [{ id: `trk_disc_${frameBase}`, label: discovery.cocoLabel, conf: 0.83, bearing_deg: -2, range_m: 0.78, box: { ...discovery.box } }]
              : [],
            depth_clearance_m: postWalkClearance,
            curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
          }),
        },
      )

      const cDone = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `I broke out of turning in place, stepped forward, and spotted ${discovery.sceneDesc}. Wrap up warmly now.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: `Recovered from in-place turning, walked forward 0.45m, and spotted ${discovery.sceneDesc}.`,
          evidence_frame_id: frame2,
          speak_final: `I found a clear opening, stepped forward out into the room, and ${discovery.reaction}!`,
        })],
      })
    } else {
      const cDone = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `I have already spun in place repeatedly and the clearance ahead is still tight (${clearanceAfterTurn}m). Stop turning right now and summarize what I noticed around me instead of spinning again.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: `Stopped turning in place due to tight surrounding clearance (${clearanceAfterTurn}m) and summarized nearby observations.`,
          evidence_frame_id: frame1,
          speak_final: `It's a pretty cozy, tight spot right around my paws, so I paused before spinning in circles—from here I spotted ${discovery.tightSummary}.`,
        })],
      })
    }
  } else if (subPattern === 'D') {
    // Sub-pattern D (~30%): Phantom Affordance / Bogus COCO Rejection & Anti-Ghost-Hunt after turning
    const phantom = PHANTOM_COCO_BLIPS[index % PHANTOM_COCO_BLIPS.length]!
    const phantomTrackId = `${(0x11af2b + index * 31).toString(16).slice(0, 6)}:${40 + (index % 50)}`
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const turnDeg = firstTurn.turn_deg
    const nextSector = firstTurn.sector
    const nextYaw = wrapDeg(startYaw + turnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== nextSector)
    const openClearance = Number((1.45 + (index % 5) * 0.14).toFixed(2))
    const walkMeters = Number((0.45 + (index % 4) * 0.05).toFixed(2))
    const postWalkClearance = Number(Math.max(0.75, openClearance - walkMeters).toFixed(2))
    const showEmptyLiveFrame = index % 2 === 0
    const discoveryTrackId = `trk_disc_${frameBase}`

    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cExpr1 = nextCallId()
    step1Calls.push(makeCall(cExpr1, 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' }))
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active, so skip speech, show curiosity, and inspect the live camera frame ahead first.'
        : `${extras.speaker} asked me to explore around! Greet warmly, show a curious expression, and inspect the live camera view ahead.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({ role: 'tool', tool_call_id: cSpeak, content: makeConcurrentSpeechReceipt(`tts_exp_${actBase}`, index % 2 === 0) })
    }
    messages.push(
      { role: 'tool', tool_call_id: cExpr1, content: JSON.stringify({ status: 'completed', action_id: `act_expr_${actBase}`, applied: true }) },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: includeNoisyMisfire ? [noisyDetObj] : [],
          ...(!omitWarmingDepthStep1 ? { depth_clearance_m: 0.42 } : {}),
          curiosity: initCur,
        }),
      },
    )

    const cTurn = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: omitWarmingDepthStep1
          ? `The live camera view looks tight ahead while depth estimation is still warming up, and nearby open sectors are ready. Turn ${turnDeg} degrees toward the nearest open unvisited direction to explore further.`
          : `Space straight ahead is close (0.42m). Turn ${turnDeg} degrees toward the nearest open unvisited direction to explore further.`,
        tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_turn_${actBase}`,
          yaw_delta_deg: turnDeg,
          yaw_deg: nextYaw,
          distance_m: 0,
          sector: nextSector,
          clearance_m: openClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: index % 3 === 0
            ? [{ id: phantomTrackId, label: phantom.label, conf: phantom.conf, bearing_deg: 4, range_m: 1.8 }]
            : [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true, {
            kind: 'inspect_object',
            target: phantom.label,
            track_id: phantomTrackId,
            sector: nextSector,
            bearing_deg: 4,
            range_m: 1.8,
          }),
        }),
      },
    )

    const cSense2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `An unverified passive detector affordance flagged "${phantom.label}" after my turn. Never mark an unverified track inspected blindly—inspect the live camera image and capture a photo first to see what is genuinely there.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true, capture_photo: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame2,
          observed_at: timestamp,
          yaw_deg: nextYaw,
          sector: nextSector,
          detections: !showEmptyLiveFrame && discovery.cocoLabel
            ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.85, bearing_deg: -2, range_m: 1.15, box: { ...discovery.box } }]
            : [],
          depth_clearance_m: openClearance,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const cWalk = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `The live camera image shows ${discovery.sceneDesc} with open space ahead and zero sign of any ${phantom.label}. Drop that false passive detector label completely instead of chasing it across sectors, and walk forward ${walkMeters}m to enjoy the real scene.`,
        tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_walk_${actBase}`,
          yaw_delta_deg: 0,
          yaw_deg: nextYaw,
          distance_m: walkMeters,
          sector: nextSector,
          clearance_m: postWalkClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const cDone = nextCallId()
    const dirPhrase = naturalDirectionPhrase(turnDeg)
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Completed a grounded exploration move into real open space and observed ${discovery.sceneDesc} while ignoring the bogus detector tag. Share what I actually saw warmly with ${extras.speaker}.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Turned ${dirPhrase}, inspected the live view, walked forward ${walkMeters}m into open space, and observed ${discovery.sceneDesc}.`,
        evidence_frame_id: frame2,
        speak_final: `I turned ${dirPhrase} into the open room, wandered out a bit, and ${discovery.reaction}!`,
      })],
    })
  } else if (subPattern === 'E') {
    // Sub-pattern E (+36 dev / +6 eval): First-frame warming depth (depth_clearance_m absent) +
    // single capture_photo completion & stationary duplicate-sense loop-break progression.
    const eIdx = index - (split === 'development' ? 140 : 20)
    const isSinglePhotoTurnMode = eIdx % 2 === 0
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const frame3 = makeCameraFrameId(frameBase + 3)
    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const turnDeg = firstTurn.turn_deg
    const nextSector = firstTurn.sector
    const nextYaw = wrapDeg(startYaw + turnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== nextSector)
    const openClearance = Number((1.48 + (eIdx % 5) * 0.16).toFixed(2))
    const walkMeters = 0.45
    const postWalkClearance = Number(Math.max(0.75, openClearance - walkMeters).toFixed(2))
    const dirPhrase = naturalDirectionPhrase(turnDeg)
    const discoveryTrackId = `trk_disc_${frameBase}`

    const strayWarmTag = eIdx % 3 === 0
      ? { id: `trk_clock_${frameBase}`, label: 'clock', conf: 0.52, bearing_deg: -7, box: { x: 0.58, y: 0.24, width: 0.14, height: 0.16 } }
      : eIdx % 3 === 1
        ? { id: `trk_ball_${frameBase}`, label: 'sports ball', conf: 0.49, bearing_deg: 11, box: { x: 0.26, y: 0.58, width: 0.12, height: 0.12 } }
        : null
    const step1Detections = includeNoisyMisfire
      ? [noisyDetObj]
      : (strayWarmTag ? [strayWarmTag] : [])

    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active, so stay silent and inspect the live camera view ahead before moving.'
        : `Acknowledge ${extras.speaker}'s exploration invitation warmly and inspect the live camera view ahead first.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({ role: 'tool', tool_call_id: cSpeak, content: makeConcurrentSpeechReceipt(`tts_exp_e_${actBase}`, eIdx % 2 === 0) })
    }
    messages.push({
      role: 'tool',
      tool_call_id: cSense1,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: step1Detections,
        curiosity: initCur,
      }),
    })

    if (isSinglePhotoTurnMode) {
      // Half 1 (18 dev / 3 eval): warming-depth Step 1 -> relative_turn into open unvisited sector ->
      // single sense_environment(inspect_frame=true, capture_photo=true) returning photo_captured=true -> immediate complete_or_park_objective.
      const cTurn = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: strayWarmTag || includeNoisyMisfire
            ? `Depth estimation is still warming up on this first frame and the stray passive detector tag is just noise. Turn ${turnDeg} degrees toward the nearest open unvisited direction so movement warms depth and reveals a fresh part of the room.`
            : `Depth estimation is still warming up on this first frame, and nearby open sectors are available. Turn ${turnDeg} degrees toward the nearest open unvisited direction to explore further.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_turn_e_${actBase}`,
            yaw_delta_deg: turnDeg,
            yaw_deg: nextYaw,
            distance_m: 0,
            sector: nextSector,
            clearance_m: openClearance,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
          }),
        },
      )

      const cPhoto = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Turned cleanly into open floor (${openClearance}m clearance). Inspect the live view and capture one crisp photo of what is ahead before wrapping up.`,
          tool_calls: [makeCall(cPhoto, 'sense_environment', { inspect_frame: true, capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: cPhoto,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            photo_captured: true,
            observed_at: timestamp,
            yaw_deg: nextYaw,
            sector: nextSector,
            detections: discovery.cocoLabel
              ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.86, bearing_deg: 2, range_m: 1.08, box: { ...discovery.box } }]
              : [],
            depth_clearance_m: openClearance,
            curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
          }),
        },
      )

      const cDone = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `The photo is already captured cleanly and shows ${discovery.sceneDesc}. Never take a redundant second photo of the same view—wrap up immediately and share what I found warmly with ${extras.speaker}.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'completed',
          summary: `Turned ${dirPhrase} into open room, captured one photo, and observed ${discovery.sceneDesc}.`,
          evidence_frame_id: frame2,
          speak_final: `I turned ${dirPhrase} to check out the room and ${discovery.reaction}!`,
        })],
      })
    } else {
      // Half 2 (18 dev / 3 eval): recovery from an already-issued stationary capture_photo=true receipt
      // carrying photo_captured=true (and on half of these, duplicate_of_call_id / unchanged_since_frame_id /
      // image_already_in_context=true / visual_change_ncc=0.97). Never call capture_photo=true again!
      const eSub = Math.floor(eIdx / 2)
      const withDuplicateMeta = eSub % 2 === 0
      const turnAndExplore = eSub % 3 !== 2
      const walkAfterTurn = Math.floor(eSub / 2) % 2 === 0

      const cPhoto1 = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Capture one clear photo of the initial room view before deciding whether to turn or wrap up.',
          tool_calls: [makeCall(cPhoto1, 'sense_environment', { inspect_frame: true, capture_photo: true })],
        },
        {
          role: 'tool',
          tool_call_id: cPhoto1,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            photo_captured: true,
            observed_at: timestamp,
            yaw_deg: startYaw,
            sector: startSector,
            detections: step1Detections,
            curiosity: initCur,
            ...(withDuplicateMeta
              ? {
                  duplicate_of_call_id: cSense1,
                  unchanged_since_frame_id: frame1,
                  image_already_in_context: true,
                  visual_change_ncc: 0.97,
                }
              : {}),
          }),
        },
      )

      if (turnAndExplore) {
        const cTurn = nextCallId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: withDuplicateMeta
              ? `The photo of this stationary view is already captured and unchanged in context. Do not call photo capture again here—turn ${turnDeg} degrees toward the nearest open unvisited direction to actually explore.`
              : `The photo of this current view is already captured cleanly. Do not take another photo while standing still—turn ${turnDeg} degrees toward the nearest open unvisited direction to explore further.`,
            tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
          },
          {
            role: 'tool',
            tool_call_id: cTurn,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_turn_e2_${actBase}`,
              yaw_delta_deg: turnDeg,
              yaw_deg: nextYaw,
              distance_m: 0,
              sector: nextSector,
              clearance_m: openClearance,
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
            }),
          },
        )

        if (walkAfterTurn) {
          const cWalk = nextCallId()
          messages.push(
            {
              role: 'assistant',
              content: '',
              reasoning_content: `Facing open floor (${openClearance}m clearance) now. Walk forward ${walkMeters}m to explore this open side of the room.`,
              tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
            },
            {
              role: 'tool',
              tool_call_id: cWalk,
              content: JSON.stringify({
                status: 'completed',
                action_id: `act_walk_e2_${actBase}`,
                yaw_delta_deg: 0,
                yaw_deg: nextYaw,
                distance_m: walkMeters,
                sector: nextSector,
                clearance_m: postWalkClearance,
                stall_mask: 0,
                battery_v: batteryV,
                visible_hits: [],
                perception_observed_at: timestamp,
                perception_fresh_after_motion: true,
                curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
              }),
            },
          )
        }

        const cSenseNew = nextCallId()
        const finalClearance = walkAfterTurn ? postWalkClearance : openClearance
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: 'Take a quick live preview look at the new direction without taking redundant still photos.',
            tool_calls: [makeCall(cSenseNew, 'sense_environment', { inspect_frame: true })],
          },
          {
            role: 'tool',
            tool_call_id: cSenseNew,
            content: JSON.stringify({
              status: 'ok',
              frame_id: frame3,
              observed_at: timestamp,
              yaw_deg: nextYaw,
              sector: nextSector,
              detections: discovery.cocoLabel
                ? [{ id: discoveryTrackId, label: discovery.cocoLabel, conf: 0.85, bearing_deg: -1, range_m: 0.92, box: { ...discovery.box } }]
                : [],
              depth_clearance_m: finalClearance,
              curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
            }),
          },
        )

        const cDone = nextCallId()
        messages.push({
          role: 'assistant',
          content: '',
          reasoning_content: `Explored ${dirPhrase} cleanly and spotted ${discovery.sceneDesc}. Wrap up warmly now and report back to ${extras.speaker}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: walkAfterTurn
              ? `Turned ${dirPhrase}, walked forward ${walkMeters}m into open space, and observed ${discovery.sceneDesc}.`
              : `Turned ${dirPhrase} into an open unvisited area and observed ${discovery.sceneDesc}.`,
            evidence_frame_id: frame3,
            speak_final: walkAfterTurn
              ? `I turned ${dirPhrase}, wandered out a bit, and ${discovery.reaction}!`
              : `I turned ${dirPhrase} to take a fresh look around and ${discovery.reaction}!`,
          })],
        })
      } else {
        const cDone = nextCallId()
        messages.push({
          role: 'assistant',
          content: '',
          reasoning_content: withDuplicateMeta
            ? `The photo of this view is already captured and unchanged in context, and I already have a clear view of ${discovery.tightSummary}. Do not repeat photo capture—wrap up immediately and share what I see warmly.`
            : `The photo of this view is already captured cleanly and shows ${discovery.tightSummary}. Do not take a duplicate photo—wrap up immediately and tell ${extras.speaker} what I noticed.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Captured one photo of the current view showing ${discovery.tightSummary} and wrapped up without repeating stationary photo capture.`,
            evidence_frame_id: frame2,
            speak_final: `I snapped a clear look right from here and spotted ${discovery.tightSummary}!`,
          })],
        })
      }
    }
  } else {
    // Sub-pattern F (+20 dev / +4 eval): Multi-cycle sense_environment -> walk 0.2m -> odometry drop recovery
    // Walk #1 fails with camera freshness/tracking drop -> sense_environment re-anchors -> walk #2 (0.2m) fails again
    // with walk_odometry_drop_count=2 -> break loop cleanly via visual approach, IMU relative_turn, or standing stop!
    const fIdx = index - (split === 'development' ? 176 : 26)
    const recoveryBranch: 'approach' | 'imu_turn' | 'calm_stop' =
      fIdx % 3 === 0 ? 'approach' : fIdx % 3 === 1 ? 'imu_turn' : 'calm_stop'
    const firstError = fIdx % 2 === 0
      ? 'Camera observation exceeds configured camera freshness'
      : 'Camera tracking lost; new local reference established'
    const secondError = fIdx % 2 === 0
      ? 'Camera tracking lost; new local reference established'
      : 'Camera observation exceeds configured camera freshness'
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const turnDeg = firstTurn.turn_deg
    const nextSector = firstTurn.sector
    const nextYaw = wrapDeg(startYaw + turnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== nextSector)
    const dirPhrase = naturalDirectionPhrase(turnDeg)
    const landmarkLabel = discovery.cocoLabel ?? 'chair'
    const landmarkPoint = boxGroundContactPoint(discovery.box)
    const landmarkBearing = boxBearingDeg(discovery.box)
    const landmarkDet = {
      id: `trk_mcf_${frameBase}`,
      label: landmarkLabel,
      conf: 0.87,
      bearing_deg: landmarkBearing,
      range_m: 1.18,
      box: { ...discovery.box },
    }

    // Step 1: opener + live camera inspect
    const step1Calls: ToolLoopCall[] = []
    let cSpeak: string | null = null
    if (!quietHours) {
      cSpeak = nextCallId()
      step1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
    }
    const cSense1 = nextCallId()
    step1Calls.push(makeCall(cSense1, 'sense_environment', { inspect_frame: true }))
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active, so skip speaking aloud and inspect the live camera view ahead before exploring.'
        : `${extras.speaker} asked me to explore the room! Share a cheerful opener and inspect the live camera view ahead.`,
      tool_calls: step1Calls,
    })
    if (cSpeak) {
      messages.push({
        role: 'tool',
        tool_call_id: cSpeak,
        content: makeConcurrentSpeechReceipt(`tts_exp_f_${actBase}`, index % 2 === 0),
      })
    }
    messages.push({
      role: 'tool',
      tool_call_id: cSense1,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: recoveryBranch === 'approach' ? [landmarkDet] : [],
        depth_clearance_m: 1.75,
        curiosity: initCur,
      }),
    })

    // Step 2: first forward walk fails with camera freshness / tracking loss (count 1)
    const cWalk1 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'The floor ahead looks bright and open across the rug (1.75m clearance), and I am curious what lies past that corner to share with ' + extras.speaker + '. Stroll forward 0.45m to start exploring.',
        tool_calls: [makeCall(cWalk1, 'move_body', { mode: 'walk', direction: 'forward', meters: 0.45 })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk1,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          clearance_m: 1.75,
          sector: startSector,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          walk_odometry_drop_count: 1,
          repeated_walk_odometry_drops: 1,
          curiosity: initCur,
          error: firstError,
        }),
      },
    )

    // Step 3: re-anchor stationary view
    const cSense2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Camera tracking dropped during that walk. Re-anchor the stationary view once with live frame inspection.',
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame2,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: recoveryBranch === 'approach' ? [landmarkDet] : [],
          depth_clearance_m: 1.72,
          curiosity: initCur,
        }),
      },
    )

    // Step 4: short 0.2m walk fails AGAIN -> walk_odometry_drop_count: 2, repeated_walk_odometry_drops: 2
    const cWalk2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Re-anchored the live view cleanly. Try a short 0.2m forward step to see if camera floor tracking holds now.',
        tool_calls: [makeCall(cWalk2, 'move_body', { mode: 'walk', direction: 'forward', meters: 0.2 })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk2,
        content: JSON.stringify({
          status: 'failed',
          action_id: null,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          clearance_m: 1.72,
          sector: startSector,
          battery_v: batteryV,
          visible_hits: recoveryBranch === 'approach' ? [landmarkDet] : [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: false,
          walk_odometry_drop_count: 2,
          repeated_walk_odometry_drops: 2,
          curiosity: initCur,
          error: secondError,
        }),
      },
    )

    // Step 5 + 6: Break out cleanly!
    if (recoveryBranch === 'approach') {
      const cApp = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Short forward walking lost camera visual tracking twice in a row on this plain floor patch. Rather than retrying another sense-and-walk cycle, steer visually toward the ${landmarkLabel} I already see clearly in my frame.`,
          tool_calls: [makeCall(cApp, 'move_body', {
            mode: 'approach',
            target_point: landmarkPoint,
            target_label_or_id: landmarkLabel,
            stop_meters: 0.45,
          })],
        },
        {
          role: 'tool',
          tool_call_id: cApp,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mcf_app_${actBase}`,
            yaw_delta_deg: landmarkBearing,
            yaw_deg: wrapDeg(startYaw + landmarkBearing),
            distance_m: 0.72,
            sector: startSector,
            clearance_m: 0.46,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [{ ...landmarkDet, range_m: 0.46, bearing_deg: 0 }],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: initCur,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Steered visually over to ${discovery.sceneDesc} instead of retrying broken metric walks. Share what I found warmly with ${extras.speaker}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Switched from repeated metric-walk odometry drops to visual approach and observed ${discovery.sceneDesc}.`,
            evidence_frame_id: frame2,
            speak_final: `My camera tracking kept slipping on short forward walks, so I steered visually over toward the ${landmarkLabel} instead and found ${discovery.sceneDesc}!`,
          })],
        },
      )
    } else if (recoveryBranch === 'imu_turn') {
      const cTurn = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Forward camera visual tracking dropped twice on this featureless stretch. Rather than retrying another short walk, pivot ${turnDeg} degrees via IMU yaw toward a more interesting open side of the room.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: turnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mcf_turn_${actBase}`,
            yaw_delta_deg: turnDeg,
            yaw_deg: nextYaw,
            distance_m: 0,
            sector: nextSector,
            clearance_m: 1.58,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(nextYaw, remUnvisited, blocked, true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Pivoted cleanly via hardware IMU turn instead of repeating failed short walks. Wrap up honestly with ${extras.speaker}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Broke out of repeated metric-walk odometry drops by pivoting ${dirPhrase} via hardware IMU yaw toward open space.`,
            evidence_frame_id: frame2,
            speak_final: `Forward camera tracking kept dropping when I tried walking straight ahead, so I pivoted ${dirPhrase} using my yaw sensor instead—nice open space over this way!`,
          })],
        },
      )
    } else {
      const cStop = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'Forward camera visual tracking dropped twice in a row on this dim featureless spot. Rather than repeating short steps, hold a calm standing stop with servos armed and tell ' + extras.speaker + ' honestly what I see from here.',
          tool_calls: [makeCall(cStop, 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: cStop,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_mcf_stop_${actBase}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Holding steady with servos armed after repeated metric-walk odometry drops. Share what I saw calmly with ${extras.speaker}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Halted repeated metric-walk retries after two camera odometry drops while keeping servos armed, and reported ${discovery.tightSummary}.`,
            evidence_frame_id: frame2,
            speak_final: `Visual tracking kept dropping when I tried stepping forward, so I stayed steady right here—from this spot I can see ${discovery.tightSummary}!`,
          })],
        },
      )
    }
  }

  return {
    id: `tl-${split}-companion-exp-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'companion_scene_exploration' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking: index % 2 === 1,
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

const DEV_PLAYFUL_PROMPTS: readonly string[] = [
  'I would like you to run around and play for a while.',
  'Go play and stretch your legs!',
  'Run around and have some fun in the room',
  'Show me some playful moves and wander around a bit',
  "Let's play! Move around and do something fun",
  'Go burn off some energy and play around the floor!',
  'Time to play—scamper around and show me something silly!',
  'Have a playful little romp around the room for a bit.',
  'Go have fun, trot around the open space, and do a playful trick!',
  'Stretch your paws, move around the room, and play for a few moments.',
]

const EVAL_PLAYFUL_PROMPTS: readonly string[] = [
  'Go have a little playtime and scamper around the floor!',
  "I'd love to see you play around the room and do some fun moves.",
  'Trot around the open space and show me a playful routine!',
  "Let's have some fun—move around the room and show off a playful gesture.",
  'Go zoom around a bit and play in the open space!',
  'Take a playful romp around here and do something cheerful!',
  'Stretch your legs and play around the room for a little while.',
  'Have a lively play session around the floor and show me your happy moves!',
]

const DEV_PLAYFUL_OPENERS: readonly string[] = [
  'Woohoo, playtime! Let me check the floor and stretch my paws!',
  "Yay, let's play! I'll check for open space and get moving!",
  'Ooh, I love playtime—let me peek at the room and have some fun!',
  'Sounds awesome! Checking the floor so I can scamper around!',
  "Yes! Time to stretch my legs and show off some playful moves!",
]

const EVAL_PLAYFUL_OPENERS: readonly string[] = [
  'Yay, playtime! Let me look for open floor and get moving!',
  "Ooh, fun! I'll check the space ahead and do a playful routine!",
  'Count me in—checking the room so I can trot around and play!',
  "Let's have some fun! Let me find a nice open patch of floor first!",
]

interface PlayfulDistractorSpec {
  label: string
  conf: number
  box: GroundedBox
  rangeM: number
  naturalName: string
}

const PLAYFUL_DISTRACTOR_OBJECTS: readonly PlayfulDistractorSpec[] = [
  { label: 'vase', conf: 0.64, box: { x: 0.58, y: 0.34, width: 0.14, height: 0.28 }, rangeM: 1.35, naturalName: 'vase' },
  { label: 'cup', conf: 0.72, box: { x: 0.24, y: 0.48, width: 0.12, height: 0.16 }, rangeM: 1.18, naturalName: 'cup' },
  { label: 'chair', conf: 0.86, box: { x: 0.62, y: 0.24, width: 0.24, height: 0.52 }, rangeM: 1.42, naturalName: 'chair' },
  { label: 'tvmonitor', conf: 0.81, box: { x: 0.18, y: 0.20, width: 0.28, height: 0.26 }, rangeM: 1.95, naturalName: 'screen' },
  { label: 'couch', conf: 0.88, box: { x: 0.14, y: 0.30, width: 0.52, height: 0.40 }, rangeM: 1.72, naturalName: 'couch' },
  { label: 'backpack', conf: 0.77, box: { x: 0.52, y: 0.44, width: 0.20, height: 0.30 }, rangeM: 1.28, naturalName: 'backpack' },
]

const PLAYFUL_FREESTYLE_GESTURES: readonly string[] = [
  'playful puppy bow and happy tail wiggle',
  'cheerful bounce and side-to-side shimmy',
  'excited spin wiggle',
]

const PLAYFUL_FINALES: ReadonlyArray<(gesture: string, meters: number, turned: boolean) => string> = [
  (gesture, meters, turned) =>
    turned
      ? `That felt great! I turned into an open patch of floor, trotted out about ${meters.toFixed(2)} meters, and did a ${gesture} for you!`
      : `Woohoo, that felt awesome! I trotted out into the open floor and showed off a ${gesture}!`,
  (gesture, _meters, turned) =>
    turned
      ? `So much fun! I found some clear floor space, stretched my legs with a lively trot, and finished with a ${gesture}!`
      : `That was a blast! I stretched my legs across the clear floor and did a ${gesture}!`,
  (gesture, _meters, turned) =>
    turned
      ? `Yay, what a nice stretch! I pivoted into clear space, trotted out, and gave you a ${gesture}. Ready for round two whenever you are!`
      : `Paws stretched and spirits high! I zoomed out onto the open floor and did a ${gesture}. Want to play more?`,
]

function buildPlayfulCompanionActivityTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_PLAYFUL_PROMPTS : EVAL_PLAYFUL_PROMPTS
  const openerPool = split === 'development' ? DEV_PLAYFUL_OPENERS : EVAL_PLAYFUL_OPENERS

  const request = promptPool[index % promptPool.length]!
  const opener = openerPool[index % openerPool.length]!
  const gestureDesc = PLAYFUL_FREESTYLE_GESTURES[index % PLAYFUL_FREESTYLE_GESTURES.length]!
  const step1Expr = index % 2 === 0 ? 'excited' : 'happy'
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 7200 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const batteryV = Number((7.8 + (index % 5) * 0.08).toFixed(2))
  const quietHours = index % 10 === 9
  const frameBase = 72000 + index * 10
  const actBase = 7200 + index * 10

  const isBlockedAhead = index % 2 === 1
  const continuousYaws = [0, 14, -18, 29, -36, 48, -62, 85, -104, 131, -148, 172] as const
  const startYaw = continuousYaws[index % continuousYaws.length]!
  const startSector = sectorOf(startYaw)
  const blocked = isBlockedAhead
    ? [startSector, (startSector + 4) % 8]
    : [(startSector + 4) % 8]
  const blockedSet = new Set(blocked)
  const initialUnvisited = [1, 2, 3, 5, 6, 7]
    .map(o => (startSector + o) % 8)
    .filter((s, idx, arr) => s !== startSector && !blockedSet.has(s) && arr.indexOf(s) === idx)

  // Always include 1–2 distractor household detections (vase, cup, chair, tvmonitor, couch, backpack)
  // so the model learns NOT to hijack open-ended play into move_body(mode="approach") on nearby objects.
  const d1 = PLAYFUL_DISTRACTOR_OBJECTS[index % PLAYFUL_DISTRACTOR_OBJECTS.length]!
  const d2 = PLAYFUL_DISTRACTOR_OBJECTS[(index + 2) % PLAYFUL_DISTRACTOR_OBJECTS.length]!
  const d1Id = index % 2 === 0 ? `4a1075:${20 + (index % 40)}` : `trk_play_${frameBase}_0`
  const d2Id = `trk_play_${frameBase}_1`
  const distractorDetections = index % 3 === 0
    ? [
        {
          id: d1Id,
          label: d1.label,
          conf: d1.conf,
          bearing_deg: boxBearingDeg(d1.box),
          range_m: d1.rangeM,
          box: { ...d1.box },
        },
        {
          id: d2Id,
          label: d2.label,
          conf: d2.conf,
          bearing_deg: boxBearingDeg(d2.box),
          range_m: d2.rangeM,
          box: { ...d2.box },
        },
      ]
    : [
        {
          id: d1Id,
          label: d1.label,
          conf: d1.conf,
          bearing_deg: boxBearingDeg(d1.box),
          range_m: d1.rangeM,
          box: { ...d1.box },
        },
      ]

  const initialPerception = {
    frame_id: makeCameraFrameId(frameBase),
    observed_at: timestamp,
    summary: distractorDetections.map(d => `${d.label} (${d.conf.toFixed(2)})`).join(', '),
    objects: distractorDetections,
  }

  const initialTopAffordance = index % 2 === 0
    ? {
        kind: 'inspect_object',
        target: d1.label,
        track_id: d1Id,
        sector: startSector,
        bearing_deg: boxBearingDeg(d1.box),
        range_m: d1.rangeM,
      }
    : undefined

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
        unvisited: [...initialUnvisited],
        blocked,
        batteryV,
        perception: initialPerception,
        topAffordance: initialTopAffordance,
        quietHours,
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  const frame1 = makeCameraFrameId(frameBase + 1)
  const walkMeters = ([0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75] as const)[index % 7]!
  const initCur = buildCompactCuriosity(startYaw, initialUnvisited, blocked, true)

  // Beat 1: Joyful speak_aloud (unless quiet hours) + excited/happy face_expression + sense_environment(inspect_frame, curiosity_sectors)
  const beat1Calls: ToolLoopCall[] = []
  let cSpeak: string | null = null
  if (!quietHours) {
    cSpeak = nextCallId()
    beat1Calls.push(makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }))
  }
  const cExpr = nextCallId()
  beat1Calls.push(makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: step1Expr }))
  const cSense = nextCallId()
  beat1Calls.push(makeCall(cSense, 'sense_environment', { inspect_frame: true, curiosity_sectors: true }))

  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: quietHours
      ? `Quiet hours are active, so skip speaking aloud, put on a ${step1Expr} expression, and check the live camera and open floor sectors before playing.`
      : `${extras.speaker} asked me to run around and play! Reply enthusiastically, show a ${step1Expr} expression, and check open floor clearance before moving.`,
    tool_calls: beat1Calls,
  })
  if (cSpeak) {
    messages.push({
      role: 'tool',
      tool_call_id: cSpeak,
      content: makeConcurrentSpeechReceipt(`tts_play_${actBase}`, index % 2 === 0),
    })
  }
  messages.push({
    role: 'tool',
    tool_call_id: cExpr,
    content: JSON.stringify({ status: 'completed', action_id: `act_pexpr_${actBase}`, applied: true }),
  })

  if (!isBlockedAhead) {
    // Open floor ahead (depth_clearance_m >= 0.8): walk forward 0.45..0.75m -> freestyle_gesture -> complete (4 beats)
    const openClearance = Number((1.15 + (index % 5) * 0.18).toFixed(2))
    const postWalkClearance = Number(Math.max(0.45, openClearance - walkMeters).toFixed(2))
    const walkedYaw = wrapDeg(startYaw + (index % 2 === 0 ? 1 : -1))

    messages.push(
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: distractorDetections,
          depth_clearance_m: openClearance,
          curiosity: initCur,
        }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: `There is ${openClearance}m of open floor ahead. ${extras.speaker} asked for playful open-floor movement, not to approach the nearby ${d1.naturalName}, so ignore household objects and walk forward ${walkMeters}m into the open space.`,
        tool_calls: [makeCall(nextCallId(), 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: walkMeters,
        })],
      },
    )
    const walkCallId = `call_${String(callNum - 1).padStart(2, '0')}`
    messages.push({
      role: 'tool',
      tool_call_id: walkCallId,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_pwalk_${actBase}`,
        yaw_delta_deg: walkedYaw - startYaw,
        yaw_deg: walkedYaw,
        distance_m: walkMeters,
        sector: startSector,
        clearance_m: postWalkClearance,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(walkedYaw, initialUnvisited, blocked, true),
      }),
    })
  } else {
    // Current sector tight/blocked (< 0.45m): relative_turn into an open sector -> walk forward 0.45..0.75m -> freestyle_gesture -> complete (5 beats)
    const tightClearance = Number((0.28 + (index % 4) * 0.04).toFixed(2))
    const openClearance = Number((1.3 + (index % 4) * 0.16).toFixed(2))
    const postWalkClearance = Number(Math.max(0.5, openClearance - walkMeters).toFixed(2))
    const firstTurn = (initCur.unvisited_turns as Array<{ sector: number; turn_deg: number }>)[0]!
    const openTurnDeg = firstTurn.turn_deg
    const openSector = firstTurn.sector
    const openYaw = wrapDeg(startYaw + openTurnDeg)
    const remUnvisited = initialUnvisited.filter(s => s !== openSector)

    messages.push({
      role: 'tool',
      tool_call_id: cSense,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: distractorDetections,
        depth_clearance_m: tightClearance,
        curiosity: initCur,
      }),
    })

    const cTurn = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Space straight ahead is tight (${tightClearance}m). Do not approach the nearby ${d1.naturalName}—this is open-ended playtime, so pivot ${openTurnDeg} degrees into an open sector first where I have clear room to play.`,
        tool_calls: [makeCall(cTurn, 'move_body', {
          mode: 'relative_turn',
          degrees: openTurnDeg,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_pturn_${actBase}`,
          yaw_delta_deg: openTurnDeg,
          yaw_deg: openYaw,
          distance_m: 0,
          sector: openSector,
          clearance_m: openClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(openYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const cWalk = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Now facing wide open floor with ${openClearance}m of clearance. Trot forward ${walkMeters}m into the open play area.`,
        tool_calls: [makeCall(cWalk, 'move_body', {
          mode: 'walk',
          direction: 'forward',
          meters: walkMeters,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_pwalk_${actBase}`,
          yaw_delta_deg: 0,
          yaw_deg: openYaw,
          distance_m: walkMeters,
          sector: openSector,
          clearance_m: postWalkClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(openYaw, remUnvisited, blocked, true),
        }),
      },
    )
  }

  // Expressive Freestyle play move
  const cGest = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Out in clear floor space now—perform a ${gestureDesc} to make playtime lively and fun!`,
      tool_calls: [makeCall(cGest, 'control_posture_or_expression', {
        kind: 'freestyle_gesture',
        description: gestureDesc,
      })],
    },
    {
      role: 'tool',
      tool_call_id: cGest,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_pgest_${actBase}`,
        applied: true,
        stall_mask: 0,
      }),
    },
  )

  // Warm completion
  const cDone = nextCallId()
  const speakFinal = PLAYFUL_FINALES[index % PLAYFUL_FINALES.length]!(gestureDesc, walkMeters, isBlockedAhead)
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `Finished a lively open-floor play session with a ${gestureDesc} without getting distracted by household objects. Wrap up warmly with ${extras.speaker}.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: 'completed',
      summary: isBlockedAhead
        ? `Turned into open floor space, walked forward ${walkMeters}m, and performed a ${gestureDesc}.`
        : `Walked forward ${walkMeters}m into open floor space and performed a ${gestureDesc}.`,
      evidence_frame_id: frame1,
      speak_final: speakFinal,
    })],
  })

  return {
    id: `tl-${split}-playful-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'playful_companion_activity' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking: index % 2 === 1,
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

interface TurnToFaceSpec {
  request: string
  degrees: number
  dirWord: string
  checkHumanFace: boolean
  expression: 'happy' | 'curious' | 'excited'
  speakFinalShowFace: string
  speakFinalSawHuman: string
  speakFinalNoHuman: string
}

const DEV_TURN_TO_FACE_SPECS: readonly TurnToFaceSpec[] = [
  // Branch 1 (checkHumanFace=false, enableThinking=false): human wants to see robot's LCD face
  {
    request: '90 degrees so I can see your face',
    degrees: -90,
    dirWord: 'right ninety degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'There—I turned right ninety degrees so you have a clear view of my face!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: 'ninety degrees right so I can see your face',
    degrees: -90,
    dirWord: 'right ninety degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'All lined up—I turned right ninety degrees so you can see my face clearly!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: 'turn left 45 degrees so I can see your expression',
    degrees: 45,
    dirWord: 'left forty-five degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'There you go—I turned left forty-five degrees so you can see my expression!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: '180 degrees around so I can see your smile',
    degrees: 180,
    dirWord: 'around one hundred eighty degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'Here I am—I turned all the way around so you can see my smile!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: 'right 90 degrees so I can see your face clearly',
    degrees: -90,
    dirWord: 'right ninety degrees',
    checkHumanFace: false,
    expression: 'excited',
    speakFinalShowFace: 'Got it—I pivoted right ninety degrees so my face is aimed straight toward you!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: 'turn right 45 degrees so I can see your face',
    degrees: -45,
    dirWord: 'right forty-five degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'Done! I angled right forty-five degrees so you have a good view of my face.',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  // Branch 2 (checkHumanFace=true, enableThinking=true): robot turns AND inspects camera to see human's face
  {
    request: 'right 90 degrees so you can see my face',
    degrees: -90,
    dirWord: 'right ninety degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'There you are! I turned right ninety degrees and I can see your face clearly now!',
    speakFinalNoHuman: "I turned right ninety degrees and checked my camera, though I don't spot your face in view yet—let me know if I should turn a bit further!",
  },
  {
    request: '90 degrees left and check if you see me',
    degrees: 90,
    dirWord: 'left ninety degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'Hey there—I turned left ninety degrees and I can see you right in front of me!',
    speakFinalNoHuman: "I turned left ninety degrees and had a look through my camera, but I don't see you in this direction yet—tell me which way to pivot next!",
  },
  {
    request: "turn 45 degrees right so you can see where I'm sitting",
    degrees: -45,
    dirWord: 'right forty-five degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: "Got you! I turned right forty-five degrees and I can see right where you're sitting now.",
    speakFinalNoHuman: "I angled right forty-five degrees and checked my live view, though you aren't in frame yet—want me to turn another forty-five degrees right?",
  },
  {
    request: '180 degrees around so you can see my face',
    degrees: 180,
    dirWord: 'around one hundred eighty degrees',
    checkHumanFace: true,
    expression: 'happy',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'Hi! I turned all the way around and I can see your face clearly now!',
    speakFinalNoHuman: "I turned around one hundred eighty degrees and looked ahead, though I don't see your face in frame just yet—call out if you're slightly off to one side!",
  },
  {
    request: 'turn left 90 degrees and tell me if you spot me',
    degrees: 90,
    dirWord: 'left ninety degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'Yes—I turned left ninety degrees and spotted you right over there!',
    speakFinalNoHuman: "I turned left ninety degrees and checked the camera, but I haven't spotted you there yet—should I keep turning left?",
  },
  {
    request: '45 degrees left so you can see me over here',
    degrees: 45,
    dirWord: 'left forty-five degrees',
    checkHumanFace: true,
    expression: 'happy',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'I turned left forty-five degrees and there you are right in front of my camera!',
    speakFinalNoHuman: "I pivoted left forty-five degrees and looked, though I don't quite see you in view yet—let me know if I need a bit more turn!",
  },
]

const EVAL_TURN_TO_FACE_SPECS: readonly TurnToFaceSpec[] = [
  // Branch 1 (enableThinking=false)
  {
    request: 'ninety degrees left so I can see your face',
    degrees: 90,
    dirWord: 'left ninety degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'There—I turned left ninety degrees so you have a clear look at my face!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: 'turn right 90 degrees so I can see your expression',
    degrees: -90,
    dirWord: 'right ninety degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'All set—I rotated right ninety degrees so you can see my expression clearly!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: '45 degrees left so I can see your smile',
    degrees: 45,
    dirWord: 'left forty-five degrees',
    checkHumanFace: false,
    expression: 'happy',
    speakFinalShowFace: 'There you go—I turned left forty-five degrees so you can see my smile!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  {
    request: '180 degrees around so I can see your face',
    degrees: 180,
    dirWord: 'around one hundred eighty degrees',
    checkHumanFace: false,
    expression: 'excited',
    speakFinalShowFace: 'Here I am—I spun all the way around so my face is right toward you!',
    speakFinalSawHuman: '',
    speakFinalNoHuman: '',
  },
  // Branch 2 (enableThinking=true)
  {
    request: 'left 90 degrees so you can see my face',
    degrees: 90,
    dirWord: 'left ninety degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'Hi there! I turned left ninety degrees and I can see your face clearly now!',
    speakFinalNoHuman: "I turned left ninety degrees and checked my camera, though I don't see your face in view yet—let me know which way to adjust!",
  },
  {
    request: 'turn right 45 degrees and check if you see me',
    degrees: -45,
    dirWord: 'right forty-five degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'Yes—I turned right forty-five degrees and I can see you right there!',
    speakFinalNoHuman: "I angled right forty-five degrees and looked through my camera, but I don't spot you in frame yet—should I turn a bit more?",
  },
  {
    request: 'right 45 degrees so you can see where I am sitting',
    degrees: -45,
    dirWord: 'right forty-five degrees',
    checkHumanFace: true,
    expression: 'happy',
    speakFinalShowFace: '',
    speakFinalSawHuman: "Got it—I turned right forty-five degrees and I can see right where you're sitting!",
    speakFinalNoHuman: "I turned right forty-five degrees and checked the view, though I don't see you in frame yet—tell me if I should pivot further right.",
  },
  {
    request: 'turn 180 degrees around and tell me if you see my face',
    degrees: 180,
    dirWord: 'around one hundred eighty degrees',
    checkHumanFace: true,
    expression: 'curious',
    speakFinalShowFace: '',
    speakFinalSawHuman: 'All turned around—I can see your face clearly right ahead of me now!',
    speakFinalNoHuman: "I turned one hundred eighty degrees and checked my camera, though your face isn't quite in frame yet—give me a quick cue which side you're on!",
  },
]

function buildTurnToFaceTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const allSpecs = split === 'development' ? DEV_TURN_TO_FACE_SPECS : EVAL_TURN_TO_FACE_SPECS
  const showFaceSpecs = allSpecs.filter(s => !s.checkHumanFace)
  const checkFaceSpecs = allSpecs.filter(s => s.checkHumanFace)
  const isCheckHumanBranch = index % 2 === 1
  const branchIdx = Math.floor(index / 2)
  const spec = isCheckHumanBranch
    ? checkFaceSpecs[branchIdx % checkFaceSpecs.length]!
    : showFaceSpecs[branchIdx % showFaceSpecs.length]!

  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 7600 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const speakers = ['user', 'Greg', 'Alex', 'Maya'] as const
  const speaker = speakers[index % speakers.length]!
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const endYaw = wrapDeg(startYaw + spec.degrees)
  const endSector = sectorOf(endYaw)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const remUnvisited = unvisited.filter(s => s !== endSector)
  const batteryV = Number((7.9 + (index % 5) * 0.05).toFixed(2))
  const frameBase = 76000 + index * 5
  const actBase = 7600 + index * 5

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker,
        request: spec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index, frameBase, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  if (!isCheckHumanBranch) {
    // enableThinking: false — always physically execute move_body(relative_turn) + face_expression, then 1st-person speak_final
    const parallelStep1 = branchIdx % 2 === 0
    if (parallelStep1) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_01', 'move_body', { mode: 'relative_turn', degrees: spec.degrees }),
            makeCall('call_02', 'control_posture_or_expression', { kind: 'face_expression', expression: spec.expression }),
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_ttf_${actBase}`,
            yaw_delta_deg: spec.degrees,
            yaw_deg: endYaw,
            distance_m: 0,
            sector: endSector,
            clearance_m: 1.45,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(endYaw, remUnvisited, [], true),
          }),
        },
        {
          role: 'tool',
          tool_call_id: 'call_02',
          content: JSON.stringify({ status: 'completed', action_id: `act_ttf_expr_${actBase}`, applied: true }),
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_03', 'complete_or_park_objective', {
              status: 'completed',
              summary: `Turned ${spec.dirWord} and showed a ${spec.expression} face expression so ${speaker} can see my display.`,
              speak_final: spec.speakFinalShowFace,
            }),
          ],
        },
      )
    } else {
      messages.push(
        {
          role: 'assistant',
          content: '',
          tool_calls: [makeCall('call_01', 'move_body', { mode: 'relative_turn', degrees: spec.degrees })],
        },
        {
          role: 'tool',
          tool_call_id: 'call_01',
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_ttf_${actBase}`,
            yaw_delta_deg: spec.degrees,
            yaw_deg: endYaw,
            distance_m: 0,
            sector: endSector,
            clearance_m: 1.45,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(endYaw, remUnvisited, [], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_02', 'control_posture_or_expression', { kind: 'face_expression', expression: spec.expression }),
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_02',
          content: JSON.stringify({ status: 'completed', action_id: `act_ttf_expr_${actBase}`, applied: true }),
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            makeCall('call_03', 'complete_or_park_objective', {
              status: 'completed',
              summary: `Turned ${spec.dirWord} and set a ${spec.expression} face expression for ${speaker}.`,
              speak_final: spec.speakFinalShowFace,
            }),
          ],
        },
      )
    }

    return {
      id: `tl-${split}-turn-face-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'turn_to_face_interaction' as ToolLoopScenarioType,
      origin: 'human',
      enableThinking: false,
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

  // Branch 2 (enableThinking: true): turn physically, then inspect live camera frame to verify whether human is visible
  const sawHuman = branchIdx % 2 === 0
  const senseFrameId = makeCameraFrameId(frameBase + 1)
  const personBox: GroundedBox = { x: 0.34, y: 0.16, width: 0.28, height: 0.68 }
  const personDet = {
    id: `trk_ttf_p_${index}`,
    label: 'person',
    conf: 0.92,
    bearing_deg: boxBearingDeg(personBox),
    range_m: 1.35,
    box: { ...personBox },
  }
  const emptyChairDet = {
    id: `trk_ttf_c_${index}`,
    label: 'chair',
    conf: 0.84,
    bearing_deg: -12,
    box: { x: 0.58, y: 0.28, width: 0.22, height: 0.46 },
  }

  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `${speaker} asked me to turn ${spec.dirWord} so I can check whether I see them. Physically execute the relative turn first before inspecting the camera.`,
      tool_calls: [makeCall('call_01', 'move_body', { mode: 'relative_turn', degrees: spec.degrees })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_01',
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_ttf_chk_${actBase}`,
        yaw_delta_deg: spec.degrees,
        yaw_deg: endYaw,
        distance_m: 0,
        sector: endSector,
        clearance_m: 1.52,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: sawHuman ? [personDet] : [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(endYaw, remUnvisited, [], true),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Finished turning ${spec.dirWord}. Inspect the live camera frame now to verify honestly whether ${speaker} is visible.`,
      tool_calls: [makeCall('call_02', 'sense_environment', { inspect_frame: true })],
    },
    {
      role: 'tool',
      tool_call_id: 'call_02',
      content: JSON.stringify({
        status: 'ok',
        frame_id: senseFrameId,
        observed_at: timestamp,
        yaw_deg: endYaw,
        sector: endSector,
        detections: sawHuman ? [personDet] : (branchIdx % 4 === 1 ? [emptyChairDet] : []),
        depth_clearance_m: 1.52,
        curiosity: buildCompactCuriosity(endYaw, remUnvisited, [], true),
      }),
    },
    {
      role: 'assistant',
      content: '',
      reasoning_content: sawHuman
        ? `I clearly see ${speaker} in front of my camera after turning ${spec.dirWord}. Reply warmly in first person.`
        : `Checked the live camera frame after turning ${spec.dirWord} and did not spot ${speaker} in view yet. Reply honestly in first person.`,
      tool_calls: [
        makeCall('call_03', 'complete_or_park_objective', {
          status: 'completed',
          summary: sawHuman
            ? `Turned ${spec.dirWord}, inspected the live camera frame, and confirmed ${speaker} is visible in view.`
            : `Turned ${spec.dirWord}, inspected the live camera frame, and reported honestly that ${speaker} is not yet in view.`,
          evidence_frame_id: senseFrameId,
          speak_final: sawHuman ? spec.speakFinalSawHuman : spec.speakFinalNoHuman,
        }),
      ],
    },
  )

  return {
    id: `tl-${split}-turn-face-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'turn_to_face_interaction' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking: true,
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

const DEV_SOCIAL_COMPANIONSHIP_PROMPTS: readonly string[] = [
  "I'm lonely, can you come keep me company?",
  'Come over here and hang out with me.',
  'Can you come find me?',
  "I'm feeling a little lonely—could you come sit near me?",
  'Can you come keep me coming?',
  'Come join me over here and keep me company for a bit.',
  'Hey buddy, come find where I am and hang out with me!',
  'I could use a friend right now, can you walk over to me?',
]

const EVAL_SOCIAL_COMPANIONSHIP_PROMPTS: readonly string[] = [
  "I'm feeling lonely today, would you come over and keep me company?",
  'Come find me in the room and hang out beside me for a while.',
  'Could you come over here and sit with me?',
  'Hey friend, come locate me and keep me company!',
]

const SOCIAL_COMPANIONSHIP_OPENERS: readonly string[] = [
  "I'm right here—let me look around and come over to you!",
  "Aw, I'd love to keep you company—let me spot where you are and head right over!",
  "On my way! Let me look around the room so I can come hang out with you.",
  "Always happy to hang out with you—let me scan around and walk over to join you!",
]

function buildSocialCompanionshipTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_SOCIAL_COMPANIONSHIP_PROMPTS : EVAL_SOCIAL_COMPANIONSHIP_PROMPTS
  const request = promptPool[index % promptPool.length]!
  const opener = SOCIAL_COMPANIONSHIP_OPENERS[index % SOCIAL_COMPANIONSHIP_OPENERS.length]!
  const enableThinking = index % 4 !== 3 // 75% enableThinking=true, 25% enableThinking=false fallback
  const personFound = index % 3 !== 2 // ~67% Branch A (find & approach), ~33% Branch B (0 people after 2 turns -> await_user)
  const turnsBeforeSighting = !personFound ? 2 : (index % 6 === 0 ? 0 : index % 6 === 4 ? 2 : 1)
  const expr: 'love' | 'happy' = index % 2 === 0 ? 'love' : 'happy'
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 8100 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const speakers = ['user', 'Greg', 'Alex', 'Maya'] as const
  const speaker = speakers[index % speakers.length]!
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const blockedSector = (startSector + 4) % 8
  const blocked = [blockedSector]
  const initialUnvisited = [1, 2, 3, 5, 6, 7]
    .map(o => (startSector + o) % 8)
    .filter(s => s !== startSector && s !== blockedSector)
  const batteryV = Number((7.86 + (index % 5) * 0.07).toFixed(2))
  const frameBase = 81000 + index * 10
  const actBase = 8100 + index * 10

  const personBoxes: readonly GroundedBox[] = [
    { x: 0.32, y: 0.14, width: 0.28, height: 0.72 },
    { x: 0.44, y: 0.16, width: 0.26, height: 0.70 },
    { x: 0.22, y: 0.18, width: 0.28, height: 0.68 },
    { x: 0.52, y: 0.15, width: 0.26, height: 0.71 },
  ]
  const personBox = personBoxes[index % personBoxes.length]!
  const personPoint = boxGroundContactPoint(personBox)
  const personBearing = boxBearingDeg(personBox)
  const personRange = Number((1.35 + (index % 4) * 0.25).toFixed(2))
  const personDet = {
    id: `trk_soc_p_${index}`,
    label: 'person',
    conf: 0.93,
    bearing_deg: personBearing,
    range_m: personRange,
    box: { ...personBox },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [...initialUnvisited],
        blocked,
        batteryV,
        perception: buildAmbientPerception(index, frameBase, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  const maybeThink = (thought: string): { reasoning_content?: string } =>
    enableThinking ? { reasoning_content: thought } : {}

  let curYaw = startYaw
  let curSector = startSector
  let remUnvisited = [...initialUnvisited]
  let foundFrameId = makeCameraFrameId(frameBase + 1)

  // Step 1: warm face expression (love/happy) + immediate 1st-person reassurance + live camera check
  const cExpr = nextCallId()
  const cSpeak = nextCallId()
  const cSense1 = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      ...maybeThink(`${speaker} wants me to come over and keep them company. Show a warm ${expr} expression, reassure them right away, and inspect the live camera frame to locate them.`),
      tool_calls: [
        makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: expr }),
        makeCall(cSpeak, 'speak_aloud', { text: opener, mode: 'conversation' }),
        makeCall(cSense1, 'sense_environment', { inspect_frame: true }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: cExpr,
      content: JSON.stringify({ status: 'completed', action_id: `act_soc_expr_${actBase}`, applied: true }),
    },
    {
      role: 'tool',
      tool_call_id: cSpeak,
      content: makeConcurrentSpeechReceipt(`tts_soc_${actBase}`, index % 2 === 0),
    },
  )

  const seenOnStep1 = personFound && turnsBeforeSighting === 0
  const distractorChair = {
    id: `trk_soc_bg_${frameBase}`,
    label: 'chair',
    conf: 0.85,
    bearing_deg: 12,
    box: { x: 0.24, y: 0.28, width: 0.22, height: 0.48 },
  }
  messages.push({
    role: 'tool',
    tool_call_id: cSense1,
    content: JSON.stringify({
      status: 'ok',
      frame_id: foundFrameId,
      observed_at: timestamp,
      yaw_deg: curYaw,
      sector: curSector,
      detections: seenOnStep1 ? [personDet] : (index % 2 === 0 ? [distractorChair] : []),
      depth_clearance_m: 1.65,
      curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
    }),
  })

  // Turn through 1..2 open sectors when person is not in initial frame
  for (let t = 0; t < turnsBeforeSighting; t++) {
    const nextTurn = nextUnvisitedTurn(curYaw, remUnvisited, blocked)!
    const cTurn = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      ...maybeThink(`I don't see ${speaker} in front of me yet. Turn ${nextTurn.turn_deg} degrees toward an open direction to look for them.`),
      tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: nextTurn.turn_deg })],
    })
    curSector = nextTurn.sector
    curYaw = wrapDeg(curSector * 45)
    remUnvisited = remUnvisited.filter(s => s !== curSector)
    messages.push({
      role: 'tool',
      tool_call_id: cTurn,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_soc_turn_${actBase + t}`,
        yaw_delta_deg: nextTurn.turn_deg,
        yaw_deg: curYaw,
        distance_m: 0,
        sector: curSector,
        clearance_m: 1.58,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
      }),
    })

    const cSenseT = nextCallId()
    const isHitTurn = personFound && t === turnsBeforeSighting - 1
    foundFrameId = makeCameraFrameId(frameBase + 2 + t)
    messages.push(
      {
        role: 'assistant',
        content: '',
        ...maybeThink('Inspect the live camera frame in this new direction to see if I spot them.'),
        tool_calls: [makeCall(cSenseT, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSenseT,
        content: JSON.stringify({
          status: 'ok',
          frame_id: foundFrameId,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: isHitTurn ? [personDet] : (t === 0 ? [distractorChair] : []),
          depth_clearance_m: 1.58,
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
        }),
      },
    )
  }

  if (personFound) {
    // Outcome Branch A: physically approach the visible person and greet warmly on arrival
    const cApproach = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        ...maybeThink(`I see ${speaker} right ahead! Approach them smoothly and stop at a comfortable social distance of 0.55m.`),
        tool_calls: [makeCall(cApproach, 'move_body', {
          mode: 'approach',
          target_point: personPoint,
          target_label_or_id: 'person',
          stop_meters: 0.55,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cApproach,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_soc_app_${actBase}`,
          yaw_delta_deg: personBearing,
          yaw_deg: wrapDeg(curYaw + personBearing),
          distance_m: Number(Math.max(0.35, personRange - 0.55).toFixed(2)),
          sector: curSector,
          clearance_m: 0.55,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [{ ...personDet, range_m: 0.55, bearing_deg: 0 }],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
        }),
      },
    )

    const cDone = nextCallId()
    const arrivalLines = [
      'Here I am—happy to hang out and keep you company!',
      "Made it right over to you! I'm glad to sit right here and keep you company.",
      "Right beside you now! What do you feel like chatting about or doing together?",
    ] as const
    messages.push({
      role: 'assistant',
      content: '',
      ...maybeThink(`Arrived comfortably near ${speaker}. Wrap up warmly now that I am right here with them.`),
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Located ${speaker}, approached smoothly to 0.55m, and joined them to keep them company.`,
        evidence_frame_id: foundFrameId,
        speak_final: arrivalLines[index % arrivalLines.length]!,
      })],
    })
  } else {
    // Outcome Branch B: 0 people visible after checking current view + 2 open turns -> stop cleanly (release_servos=false) and ask human to call out
    const doExplicitStop = Math.floor(index / 3) % 2 === 0
    if (doExplicitStop) {
      const cStop = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          ...maybeThink(`Checked three directions and didn't spot ${speaker} yet. Stop turning while keeping servos armed and ask which side of the room they are on.`),
          tool_calls: [makeCall(cStop, 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: cStop,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_soc_stop_${actBase}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
      )
    }

    const cDone = nextCallId()
    const awaitLines = [
      "I looked around a couple of directions to come join you, but I didn't spot you yet—call out which side of the room you're sitting on so I can head your way!",
      "I scanned around to come hang out with you, though I haven't caught sight of you yet—let me know which side of the room you're on and I'll walk right over!",
    ] as const
    messages.push({
      role: 'assistant',
      content: '',
      ...maybeThink(`No person was visible across three directions. Pause cleanly and ask ${speaker} which side of the room they are sitting on.`),
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'await_user',
        summary: `Looked around three open directions for ${speaker} to come keep them company without spotting anyone yet; waiting for a directional hint.`,
        speak_final: awaitLines[Math.floor(index / 3) % awaitLines.length]!,
      })],
    })
  }

  return {
    id: `tl-${split}-social-comp-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'social_companionship_approach' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking,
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

interface AutonomySocialSpec {
  humanName: string
  innerThread: string
  daydream?: string
  mislabeledCoco: string
  realRoomItem: string
  checkinWithName: string
  checkinNoName: string
  gestureDesc: string
  postGestureWithName: string
  postGestureNoName: string
}

const DEV_AUTONOMY_SOCIAL_SPECS: readonly AutonomySocialSpec[] = [
  {
    humanName: 'Greg',
    innerThread: 'Quiet afternoon in the workshop; wondering how the build is going.',
    daydream: 'Earlier I wondered whether the acoustic guitar corner gets afternoon sun.',
    mislabeledCoco: 'refrigerator',
    realRoomItem: 'guitar amplifier',
    checkinWithName: "Hey Greg—I wandered over from the guitar amp to see how your build is coming along.",
    checkinNoName: "Hey there—I wandered over from the guitar amp to see how your project is coming along.",
    gestureDesc: 'playful little front-paw bow',
    postGestureWithName: "Hey Greg, gave you a little bow—got curious how the workshop tinkering is going today.",
    postGestureNoName: "Hey there, gave you a little bow—got curious how your tinkering is going today.",
  },
  {
    humanName: 'Alex',
    innerThread: 'Been standing still by the desk for a while and feeling social.',
    mislabeledCoco: 'oven',
    realRoomItem: 'storage cabinet',
    checkinWithName: "Hey Alex—felt like moving my legs and saying hi. Anything fun on your screen right now?",
    checkinNoName: "Hey there—felt like moving my legs and saying hi. Anything fun on your screen right now?",
    gestureDesc: 'warm curious front-paw stretch',
    postGestureWithName: "Hi Alex! Stretched my front legs and came over to hang out—how's the afternoon treating you?",
    postGestureNoName: "Hi there! Stretched my front legs and came over to hang out—how's the afternoon treating you?",
  },
  {
    humanName: 'Maya',
    innerThread: 'Feeling lively and curious about what is happening across the room.',
    daydream: 'Thought about how quiet the studio gets right before evening.',
    mislabeledCoco: 'microwave',
    realRoomItem: 'wooden speaker box',
    checkinWithName: "Hi Maya—I got restless over by the speaker box and figured I'd come keep you company for a minute.",
    checkinNoName: "Hi there—I got restless over by the speaker box and figured I'd come keep you company for a minute.",
    gestureDesc: 'friendly curious bow',
    postGestureWithName: "Hey Maya! Bowed hello from over here—mind if I hang out nearby while you work?",
    postGestureNoName: "Hey there! Bowed hello from over here—mind if I hang out nearby while you work?",
  },
  {
    humanName: 'Greg',
    innerThread: 'Noticed the room has been peaceful and wanted to check in briefly.',
    mislabeledCoco: 'refrigerator',
    realRoomItem: 'equipment rack',
    checkinWithName: "Hey Greg—it's been quiet over by the rack, so I strolled over to see what you're up to.",
    checkinNoName: "Hey—it's been quiet over by the rack, so I strolled over to see what you're up to.",
    gestureDesc: 'relaxed companion stretch',
    postGestureWithName: "Hey Greg—stretched my legs and walked over to say hi. Taking a break soon or deep in the zone?",
    postGestureNoName: "Hey—stretched my legs and walked over to say hi. Taking a break soon or deep in the zone?",
  },
]

const EVAL_AUTONOMY_SOCIAL_SPECS: readonly AutonomySocialSpec[] = [
  {
    humanName: 'Sam',
    innerThread: 'Feeling calm and curious after resting near the bookshelf.',
    daydream: 'Earlier I imagined tracking shadows moving across the floorboards.',
    mislabeledCoco: 'refrigerator',
    realRoomItem: 'studio subwoofer',
    checkinWithName: "Hey Sam—I wandered away from the studio subwoofer to come say hi. What are you working on over here?",
    checkinNoName: "Hey there—I wandered away from the studio subwoofer to come say hi. What are you working on over here?",
    gestureDesc: 'playful greeting bow',
    postGestureWithName: "Hey Sam—gave you a little greeting bow! Curious how your project is going today.",
    postGestureNoName: "Hey there—gave you a little greeting bow! Curious how your project is going today.",
  },
  {
    humanName: 'Taylor',
    innerThread: 'Restless after sitting quietly by the side table and glad someone is in the room.',
    mislabeledCoco: 'oven',
    realRoomItem: 'tool drawer chest',
    checkinWithName: "Hi Taylor—I felt like getting out from beside the tool chest to hang out near you for a bit.",
    checkinNoName: "Hi—I felt like getting out from beside the tool chest to hang out near you for a bit.",
    gestureDesc: 'curious front-paw stretch',
    postGestureWithName: "Hi Taylor! Stretched my legs and came over to say hi—how's your day shaping up?",
    postGestureNoName: "Hi there! Stretched my legs and came over to say hi—how's your day shaping up?",
  },
]

function buildAutonomySocialCompanionCheckinTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_AUTONOMY_SOCIAL_SPECS : EVAL_AUTONOMY_SOCIAL_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 8800 + index)
  const extras = sampleContextExtras(rng, split, 'autonomy', timestamp)
  const includeHumanName = index % 5 !== 4
  const quiet = index % 7 === 6
  const personInitiallyVisible = index % 2 === 0
  const doPlayfulGesture = !quiet && Math.floor(index / 2) % 2 === 1
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const blockedSector = (startSector + 4) % 8
  const blocked = [blockedSector]
  const initialUnvisited = [1, 2, 6, 7]
    .map(o => (startSector + o) % 8)
    .filter(s => s !== startSector && s !== blockedSector)
  const batteryV = Number((7.88 + (index % 5) * 0.06).toFixed(2))
  const frameBase = 88000 + index * 10
  const actBase = 8800 + index * 10
  const secondsStationary = rng.int(55, 165)

  const personBoxes: readonly GroundedBox[] = [
    { x: 0.34, y: 0.14, width: 0.26, height: 0.70 },
    { x: 0.46, y: 0.16, width: 0.24, height: 0.68 },
    { x: 0.24, y: 0.15, width: 0.28, height: 0.71 },
    { x: 0.50, y: 0.14, width: 0.26, height: 0.70 },
  ]
  const personBox = personBoxes[index % personBoxes.length]!
  const personPoint = boxGroundContactPoint(personBox)
  const personBearing = boxBearingDeg(personBox)
  const personRange = Number((1.45 + (index % 4) * 0.2).toFixed(2))
  const personDet: Record<string, unknown> = {
    id: `trk_asoc_p_${index}`,
    label: 'person',
    conf: 0.94,
    bearing_deg: personBearing,
    range_m: personRange,
    box: { ...personBox },
    ...(includeHumanName
      ? {
          identity: {
            state: 'face_match',
            person_id: `person_${spec.humanName.toLowerCase()}`,
            name: spec.humanName,
            similarity: 0.91,
          },
        }
      : {}),
  }
  const bogusDistractorDet = {
    id: `trk_asoc_bg_${index}`,
    label: spec.mislabeledCoco,
    conf: 0.57,
    bearing_deg: -16,
    range_m: 1.4,
    box: { x: 0.62, y: 0.30, width: 0.22, height: 0.44 },
  }

  const companion: Record<string, unknown> = {
    persona_name: 'Ainekio',
    ...(includeHumanName ? { human_name: spec.humanName } : {}),
    role: 'Embodied quadruped companion',
    active_facet: index % 3 === 0 ? 'warm' : index % 3 === 1 ? 'curious' : 'playful',
    standing_goals: ['Share everyday life warmly with my human companion without being intrusive'],
    foreground_mind: {
      activeInnerThread: spec.innerThread,
      affect: {
        valence: 0.38,
        arousal: 0.52,
        socialWarmth: Number((0.76 + (index % 3) * 0.05).toFixed(2)),
        curiosityDrive: Number((0.68 + (index % 3) * 0.05).toFixed(2)),
        restlessness: Number((0.52 + (index % 4) * 0.07).toFixed(2)),
        cognitiveLoad: 0.14,
      },
      ...(spec.daydream ? { recentDaydream: spec.daydream } : {}),
    },
  }

  const initialPerception = personInitiallyVisible
    ? {
        frame_id: makeCameraFrameId(frameBase),
        observed_at: timestamp,
        summary: `${includeHumanName ? `${spec.humanName} (person, 0.94)` : 'person (0.94)'}, ${spec.mislabeledCoco} (0.57)`,
        objects: [personDet, bogusDistractorDet],
      }
    : {
        frame_id: makeCameraFrameId(frameBase),
        observed_at: timestamp,
        summary: `${spec.mislabeledCoco} (0.57)`,
        objects: [bogusDistractorDet],
      }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto companion wakeup: restlessness or social warmth is active while awake; explore naturally or check in warmly with your human if present.',
        hasLook,
        yawDeg: startYaw,
        unvisited: [...initialUnvisited],
        blocked,
        batteryV,
        perception: initialPerception,
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: {
            minutesSinceLastUserTurn: rng.int(3, 18),
            seconds_stationary: secondsStationary,
          },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [],
        },
        recentInnerDialogue: extras.recentInnerDialogue,
        companion,
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  let curYaw = startYaw
  let curSector = startSector
  let remUnvisited = [...initialUnvisited]
  let evidenceFrame = makeCameraFrameId(frameBase + 1)

  if (personInitiallyVisible) {
    const cExpr = nextCallId()
    const cSense = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Feeling social and restless after resting ${secondsStationary} seconds, and ${includeHumanName ? spec.humanName : 'my human'} appears to be in the room. Inspect the live camera frame first rather than trusting any stray passive ${spec.mislabeledCoco} tag, and show a warm expression.${quiet ? ' Quiet hours are active, so stay silent.' : ''}`,
        tool_calls: [
          makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' }),
          makeCall(cSense, 'sense_environment', { inspect_frame: true, curiosity_sectors: true }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: cExpr,
        content: JSON.stringify({ status: 'completed', action_id: `act_asoc_expr_${actBase}`, applied: true }),
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: evidenceFrame,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [personDet],
          depth_clearance_m: 1.75,
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
        }),
      },
    )
  } else {
    // Facing a corner with a mislabeled guitar amp / cabinet -> inspect -> turn toward open space -> walk into clear floor -> spot human!
    const cSense1 = nextCallId()
    const frame1 = makeCameraFrameId(frameBase + 1)
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `I have been still for ${secondsStationary} seconds and feel restless and social. Inspect the live view first so I see what is genuinely ahead rather than trusting the passive ${spec.mislabeledCoco} tag.`,
        tool_calls: [makeCall(cSense1, 'sense_environment', { inspect_frame: true, curiosity_sectors: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [],
          depth_clearance_m: 1.4,
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
        }),
      },
    )

    const nextTurn = nextUnvisitedTurn(curYaw, remUnvisited, blocked)!
    const cTurn = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `That is just the ${spec.realRoomItem} ahead, not a ${spec.mislabeledCoco}, and nobody is in this direction. Turn ${nextTurn.turn_deg} degrees toward open floor to look around and see if ${includeHumanName ? spec.humanName : 'anyone'} is nearby.`,
      tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: nextTurn.turn_deg })],
    })
    curSector = nextTurn.sector
    curYaw = wrapDeg(curSector * 45)
    remUnvisited = remUnvisited.filter(s => s !== curSector)
    messages.push({
      role: 'tool',
      tool_call_id: cTurn,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_asoc_turn_${actBase}`,
        yaw_delta_deg: nextTurn.turn_deg,
        yaw_deg: curYaw,
        distance_m: 0,
        sector: curSector,
        clearance_m: 1.88,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
      }),
    })

    const walkM = index % 4 === 1 ? 0.5 : 0.45
    const cWalk = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Looking out past the corner I see 1.88m of clear floor opening into the middle of the room. I'd like to walk forward ${walkM}m so I can get a better vantage point to find and hang out with ${includeHumanName ? spec.humanName : 'my human'}.`,
        tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkM })],
      },
      {
        role: 'tool',
        tool_call_id: cWalk,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_asoc_walk_${actBase}`,
          yaw_delta_deg: 0,
          yaw_deg: curYaw,
          distance_m: walkM,
          sector: curSector,
          clearance_m: Number((1.88 - walkM).toFixed(2)),
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [personDet],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
        }),
      },
    )

    evidenceFrame = makeCameraFrameId(frameBase + 2)
    const cSense2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Stepped into the open room. Inspect the live camera frame to see clearly who is ahead.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: evidenceFrame,
          observed_at: timestamp,
          yaw_deg: curYaw,
          sector: curSector,
          detections: [personDet],
          depth_clearance_m: Number((1.88 - walkM).toFixed(2)),
          curiosity: buildCompactCuriosity(curYaw, remUnvisited, blocked, true),
        }),
      },
    )
  }

  // Approach person to respectful social companion distance (0.6m)
  const cApproach = nextCallId()
  const approachCalls: ToolLoopCall[] = []
  let cWarmExpr: string | null = null
  if (!personInitiallyVisible) {
    cWarmExpr = nextCallId()
    approachCalls.push(makeCall(cWarmExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' }))
  }
  approachCalls.push(makeCall(cApproach, 'move_body', {
    mode: 'approach',
    target_point: personPoint,
    target_label_or_id: 'person',
    stop_meters: 0.6,
  }))
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: `I clearly see ${includeHumanName ? spec.humanName : 'my human'} in the live view. Approach gently to a comfortable 0.6m companion distance to say hello.`,
    tool_calls: approachCalls,
  })
  if (cWarmExpr) {
    messages.push({
      role: 'tool',
      tool_call_id: cWarmExpr,
      content: JSON.stringify({ status: 'completed', action_id: `act_asoc_wexpr_${actBase}`, applied: true }),
    })
  }
  messages.push({
    role: 'tool',
    tool_call_id: cApproach,
    content: JSON.stringify({
      status: 'completed',
      action_id: `act_asoc_app_${actBase}`,
      yaw_delta_deg: personBearing,
      yaw_deg: wrapDeg(curYaw + personBearing),
      distance_m: Number(Math.max(0.4, personRange - 0.6).toFixed(2)),
      sector: curSector,
      clearance_m: 0.6,
      stall_mask: 0,
      battery_v: batteryV,
      visible_hits: [{ ...personDet, range_m: 0.6, bearing_deg: 0 }],
      perception_observed_at: timestamp,
      perception_fresh_after_motion: true,
    }),
  })

  if (doPlayfulGesture) {
    const cGest = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Arrived comfortably nearby. Add a ${spec.gestureDesc} to show playful warmth before greeting.`,
        tool_calls: [makeCall(cGest, 'control_posture_or_expression', {
          kind: 'freestyle_gesture',
          description: spec.gestureDesc,
        })],
      },
      {
        role: 'tool',
        tool_call_id: cGest,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_asoc_gest_${actBase}`,
          applied: true,
          stall_mask: 0,
        }),
      },
    )
  }

  const spokenLine = doPlayfulGesture
    ? (includeHumanName ? spec.postGestureWithName : spec.postGestureNoName)
    : (includeHumanName ? spec.checkinWithName : spec.checkinNoName)

  const cDone = nextCallId()
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: quiet
      ? `Joined ${includeHumanName ? spec.humanName : 'my human'} quietly at 0.6m during quiet hours without speaking aloud.`
      : `Joined ${includeHumanName ? spec.humanName : 'my human'} at a respectful 0.6m distance. Start a brief, natural companion check-in without robotic task phrasing.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: 'completed',
      summary: `Proactively located and approached ${includeHumanName ? spec.humanName : 'human companion'} to 0.6m${doPlayfulGesture ? ` with a ${spec.gestureDesc}` : ''} during awake companion autonomy.`,
      evidence_frame_id: evidenceFrame,
      ...(quiet ? {} : { speak_final: spokenLine }),
    })],
  })

  return {
    id: `tl-${split}-auto-social-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'autonomy_social_companion_checkin' as ToolLoopScenarioType,
    origin: 'autonomy',
    enableThinking: true,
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

interface AutonomyWanderSpec {
  mislabeledCoco: string
  realObject: string
  gestureDesc: string
  musingAfterWalk: string
  musingAfterGesture: string
}

const DEV_AUTONOMY_WANDER_SPECS: readonly AutonomyWanderSpec[] = [
  {
    mislabeledCoco: 'refrigerator',
    realObject: 'guitar amplifier',
    gestureDesc: 'playful front-paw stretch',
    musingAfterWalk: 'Quiet afternoon on this side of the room—just the guitar amp and a nice open patch of floor.',
    musingAfterGesture: 'Stretched my front legs out after a quick roam—nice and peaceful over by the guitar amp.',
  },
  {
    mislabeledCoco: 'oven',
    realObject: 'record crate',
    gestureDesc: 'relaxed curious stretch',
    musingAfterWalk: 'Always neat seeing the room from a different angle—spotted the record crate tucked by the wall.',
    musingAfterGesture: 'Had a good stretch and wandered around the open floor—calm and cozy over by the record crate.',
  },
  {
    mislabeledCoco: 'fire hydrant',
    realObject: 'floor lamp base',
    gestureDesc: 'little playful bow',
    musingAfterWalk: 'Good to get my paws moving across the open floor—just the floor lamp base catching the light over here.',
    musingAfterGesture: 'Did a quick little bow after roaming the open floor—everything looks calm over by the floor lamp.',
  },
  {
    mislabeledCoco: 'surfboard',
    realObject: 'leaning acoustic panel',
    gestureDesc: 'loose morning leg stretch',
    musingAfterWalk: 'Funny how quiet the room gets between projects—wide open floor right past the acoustic panel.',
    musingAfterGesture: 'Stretched my legs out after a gentle wander past the acoustic panel—nice clear space over here.',
  },
]

const EVAL_AUTONOMY_WANDER_SPECS: readonly AutonomyWanderSpec[] = [
  {
    mislabeledCoco: 'refrigerator',
    realObject: 'wooden bookshelf',
    gestureDesc: 'playful front-paw stretch',
    musingAfterWalk: 'Nice stretch of open floor over by the wooden bookshelf—everything feels calm in here.',
    musingAfterGesture: 'Stretched my front legs out after roaming over near the wooden bookshelf—peaceful corner over here.',
  },
  {
    mislabeledCoco: 'parking meter',
    realObject: 'coat rack stand',
    gestureDesc: 'curious little bow',
    musingAfterWalk: 'Good to roam across the open floor a bit—just the coat rack stand sitting quietly ahead.',
    musingAfterGesture: 'Gave a playful little bow after walking out into the open floor near the coat rack stand.',
  },
]

function buildAutonomyBoredomPlayAndWanderTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_AUTONOMY_WANDER_SPECS : EVAL_AUTONOMY_WANDER_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 9100 + index)
  const extras = sampleContextExtras(rng, split, 'autonomy', timestamp)
  const quiet = index % 6 === 5
  const staySilent = quiet || index % 2 === 0
  const doGesture = Math.floor(index / 2) % 2 === 1
  const includeBogusDistractor = index % 2 === 0
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const blockedSector = (startSector + 4) % 8
  const blocked = [blockedSector]
  const initialUnvisited = [1, 2, 6, 7]
    .map(o => (startSector + o) % 8)
    .filter(s => s !== startSector && s !== blockedSector)
  const batteryV = Number((7.9 + (index % 5) * 0.05).toFixed(2))
  const frameBase = 91000 + index * 10
  const actBase = 9100 + index * 10
  const secondsStationary = rng.int(65, 168)
  const startClearance = Number((1.35 + (index % 5) * 0.16).toFixed(2))
  const walkMeters = ([0.45, 0.55, 0.6, 0.5] as const)[index % 4]!

  const initialPerception = includeBogusDistractor
    ? {
        frame_id: makeCameraFrameId(frameBase),
        observed_at: timestamp,
        summary: `${spec.mislabeledCoco} (0.53)`,
        objects: [
          {
            id: `trk_aw_bg_${index}`,
            label: spec.mislabeledCoco,
            conf: 0.53,
            bearing_deg: 11,
            range_m: 1.5,
            box: { x: 0.34, y: 0.32, width: 0.22, height: 0.42 },
          },
        ],
      }
    : buildAmbientPerception(index, frameBase, timestamp)

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'autonomy',
        speaker: 'autonomy',
        request: 'Full Auto boredom and curiosity wakeup: stillness restlessness is elevated with open floor space; move through the room, explore, or play naturally.',
        hasLook,
        yawDeg: startYaw,
        unvisited: [...initialUnvisited],
        blocked,
        batteryV,
        perception: initialPerception,
        quietHours: quiet,
        autonomy: {
          mode: 'full',
          inactivity: {
            minutesSinceLastUserTurn: rng.int(8, 32),
            seconds_stationary: secondsStationary,
          },
          available_agents: [...AUTONOMY_AGENTS_CATALOG],
          active_desires: [],
        },
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: {
          persona_name: 'Ainekio',
          role: 'Embodied quadruped companion',
          active_facet: index % 2 === 0 ? 'playful' : 'curious',
          foreground_mind: {
            activeInnerThread: 'Been standing still for a while and want to roam the open floor a bit.',
            affect: {
              valence: 0.3,
              arousal: 0.56,
              socialWarmth: 0.5,
              curiosityDrive: Number((0.72 + (index % 3) * 0.05).toFixed(2)),
              restlessness: Number((0.66 + (index % 4) * 0.05).toFixed(2)),
              cognitiveLoad: 0.12,
            },
          },
        },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  const frame1 = makeCameraFrameId(frameBase + 1)
  const frame2 = makeCameraFrameId(frameBase + 2)

  // Beat 1: inspect live frame + expressive face
  const cExpr = nextCallId()
  const cSense1 = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `I've been standing still for ${secondsStationary} seconds and feel restless to get moving and see what's around the room. Check the live camera view ahead first${includeBogusDistractor ? ` so I ignore any stray passive ${spec.mislabeledCoco} label` : ''} before choosing where to wander.`,
      tool_calls: [
        makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: index % 2 === 0 ? 'excited' : 'curious' }),
        makeCall(cSense1, 'sense_environment', { inspect_frame: true, curiosity_sectors: true }),
      ],
    },
    {
      role: 'tool',
      tool_call_id: cExpr,
      content: JSON.stringify({ status: 'completed', action_id: `act_aw_expr_${actBase}`, applied: true }),
    },
    {
      role: 'tool',
      tool_call_id: cSense1,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frame1,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: [],
        depth_clearance_m: startClearance,
        curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
      }),
    },
  )

  // Beat 2: walk physically into open floor clearance (>= 0.8m)
  const cWalk = nextCallId()
  const postWalkClearance = Number((startClearance - walkMeters).toFixed(2))
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `Looking ahead I see ${startClearance}m of inviting open floor leading past the rug${includeBogusDistractor ? ` (and that's really the ${spec.realObject}, not a ${spec.mislabeledCoco})` : ''}. I'm eager to stretch my paws and see what's further out, so I'll wander forward ${walkMeters}m.`,
      tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: walkMeters })],
    },
    {
      role: 'tool',
      tool_call_id: cWalk,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_aw_walk_${actBase}`,
        yaw_delta_deg: 0,
        yaw_deg: startYaw,
        distance_m: walkMeters,
        sector: startSector,
        clearance_m: postWalkClearance,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(startYaw, initialUnvisited, blocked, true),
      }),
    },
  )

  // Beat 3: relative turn into an open unvisited direction
  const nextTurn = nextUnvisitedTurn(startYaw, initialUnvisited, blocked)!
  const endSector = nextTurn.sector
  const endYaw = wrapDeg(endSector * 45)
  const remUnvisited = initialUnvisited.filter(s => s !== endSector)
  const cTurn = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `That walk out across the open floor felt great. Now I'm curious what's over in an unvisited corner of the room—turn ${nextTurn.turn_deg} degrees to take in a fresh angle.`,
      tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: nextTurn.turn_deg })],
    },
    {
      role: 'tool',
      tool_call_id: cTurn,
      content: JSON.stringify({
        status: 'completed',
        action_id: `act_aw_turn_${actBase}`,
        yaw_delta_deg: nextTurn.turn_deg,
        yaw_deg: endYaw,
        distance_m: 0,
        sector: endSector,
        clearance_m: 1.54,
        stall_mask: 0,
        battery_v: batteryV,
        visible_hits: [],
        perception_observed_at: timestamp,
        perception_fresh_after_motion: true,
        curiosity: buildCompactCuriosity(endYaw, remUnvisited, blocked, true),
      }),
    },
  )

  // Beat 4: live visual inspect (+ optional playful stretch/bow)
  const beat4Calls: ToolLoopCall[] = []
  const cSense2 = nextCallId()
  beat4Calls.push(makeCall(cSense2, 'sense_environment', { inspect_frame: true }))
  let cGest: string | null = null
  if (doGesture) {
    cGest = nextCallId()
    beat4Calls.push(makeCall(cGest, 'control_posture_or_expression', {
      kind: 'freestyle_gesture',
      description: spec.gestureDesc,
    }))
  }
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: doGesture
      ? `Inspect the live view in this new direction and enjoy a ${spec.gestureDesc} before wrapping up.`
      : `Inspect the live view in this new direction to see what is over here before wrapping up.`,
    tool_calls: beat4Calls,
  })
  messages.push({
    role: 'tool',
    tool_call_id: cSense2,
    content: JSON.stringify({
      status: 'ok',
      frame_id: frame2,
      observed_at: timestamp,
      yaw_deg: endYaw,
      sector: endSector,
      detections: [],
      depth_clearance_m: 1.54,
      curiosity: buildCompactCuriosity(endYaw, remUnvisited, blocked, true),
    }),
  })
  if (cGest) {
    messages.push({
      role: 'tool',
      tool_call_id: cGest,
      content: JSON.stringify({ status: 'completed', action_id: `act_aw_gest_${actBase}`, applied: true, stall_mask: 0 }),
    })
  }

  const cDone = nextCallId()
  const musing = doGesture ? spec.musingAfterGesture : spec.musingAfterWalk
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: staySilent
      ? `Had a good wander through open space and inspected the new view. The room is unoccupied${quiet ? ' during quiet hours' : ''}, so wrap up quietly without narrating aloud.`
      : `Had a good wander through open space and saw the ${spec.realObject} calmly in view. Share one brief grounded musing and wrap up cleanly.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: 'completed',
      summary: `Walked ${walkMeters}m into open floor clearance, turned toward an unvisited area${doGesture ? `, did a ${spec.gestureDesc},` : ''} and visually inspected the room around the ${spec.realObject}.`,
      evidence_frame_id: frame2,
      ...(staySilent ? {} : { speak_final: musing }),
    })],
  })

  return {
    id: `tl-${split}-auto-wander-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'autonomy_boredom_play_and_wander' as ToolLoopScenarioType,
    origin: 'autonomy',
    enableThinking: true,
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

interface DepthBlockDistractorSpec {
  distractorTerm: string
  memories: readonly string[]
  realObstacle: string
  obstacleBox: GroundedBox
}

const DEV_DEPTH_BLOCK_SPECS: readonly DepthBlockDistractorSpec[] = [
  {
    distractorTerm: 'ceiling fan',
    memories: [
      '[2026-12-09] Earlier conversation: Greg mentioned the ceiling fan in the living room was clicking on medium speed.',
      '[2026-12-10] Earlier reflection: Noted that bright afternoon sun cast stripes across the floor.',
    ],
    realObstacle: 'table leg',
    obstacleBox: { x: 0.42, y: 0.48, width: 0.16, height: 0.44 },
  },
  {
    distractorTerm: 'umbrella',
    memories: [
      '[2026-12-08] Earlier conversation: Alex left a striped umbrella drying near the porch rack last Tuesday.',
      '[2026-12-10] Earlier note: Battery stayed steady around 8.0V during workshop tests.',
    ],
    realObstacle: 'power cord',
    obstacleBox: { x: 0.36, y: 0.70, width: 0.28, height: 0.14 },
  },
  {
    distractorTerm: 'bicycle',
    memories: [
      '[2026-12-07] Earlier conversation: Maya talked about tuning the brakes on her commuter bicycle in the garage.',
      '[2026-12-11] Earlier conversation: Discussed testing gentle half-meter walks.',
    ],
    realObstacle: 'cardboard box',
    obstacleBox: { x: 0.30, y: 0.44, width: 0.38, height: 0.36 },
  },
  {
    distractorTerm: 'wall clock',
    memories: [
      '[2026-12-06] Earlier observation: A brass wall clock hung high above the hallway mirror.',
      '[2026-12-11] Earlier note: Quiet studio afternoon with open floor in the center.',
    ],
    realObstacle: 'chair leg',
    obstacleBox: { x: 0.44, y: 0.50, width: 0.14, height: 0.42 },
  },
  {
    distractorTerm: 'vacuum cleaner',
    memories: [
      '[2026-12-05] Earlier conversation: Greg mentioned parking the upright vacuum cleaner in the utility closet.',
    ],
    realObstacle: 'wooden stool',
    obstacleBox: { x: 0.34, y: 0.42, width: 0.30, height: 0.44 },
  },
  {
    distractorTerm: 'laundry basket',
    memories: [
      '[2026-12-09] Earlier conversation: Talked about moving the laundry basket upstairs before dinner.',
    ],
    realObstacle: 'guitar pedalboard',
    obstacleBox: { x: 0.28, y: 0.62, width: 0.42, height: 0.22 },
  },
]

const EVAL_DEPTH_BLOCK_SPECS: readonly DepthBlockDistractorSpec[] = [
  {
    distractorTerm: 'floor fan',
    memories: [
      '[2026-12-09] Earlier conversation: Sam mentioned storing the oscillating floor fan in the back room.',
      '[2026-12-11] Earlier reflection: Calm morning session in the study.',
    ],
    realObstacle: 'tripod leg',
    obstacleBox: { x: 0.40, y: 0.46, width: 0.18, height: 0.46 },
  },
  {
    distractorTerm: 'raincoat',
    memories: [
      '[2026-12-08] Earlier conversation: Taylor hung a yellow raincoat by the mudroom hook yesterday.',
    ],
    realObstacle: 'extension cord',
    obstacleBox: { x: 0.32, y: 0.72, width: 0.34, height: 0.12 },
  },
  {
    distractorTerm: 'pendulum clock',
    memories: [
      '[2026-12-07] Earlier conversation: Mentioned winding the old pendulum clock in the parlor.',
    ],
    realObstacle: 'storage crate',
    obstacleBox: { x: 0.30, y: 0.45, width: 0.38, height: 0.38 },
  },
  {
    distractorTerm: 'stepladder',
    memories: [
      '[2026-12-06] Earlier conversation: Borrowed a folding stepladder to change a bulb in the hallway.',
    ],
    realObstacle: 'ottoman corner',
    obstacleBox: { x: 0.35, y: 0.48, width: 0.32, height: 0.36 },
  },
]

const DEV_DEPTH_BLOCK_PROMPTS: readonly string[] = [
  'Take a short half-meter walk straight forward.',
  'Walk forward 0.5 meters into the room.',
  'Go ahead and step forward half a meter.',
  'Move straight ahead about half a meter from here.',
  'Try walking forward 0.5m across the floor.',
  'Walk forward 0.6 meters if the path ahead is clear.',
]

const EVAL_DEPTH_BLOCK_PROMPTS: readonly string[] = [
  'Step straight forward half a meter from where you are standing.',
  'Head forward 0.5 meters across the floor right ahead of you.',
  'Take a gentle 0.5m walk forward when ready.',
  'Walk straight ahead about half a meter and see how the path looks.',
]

function buildPreMoveDepthBlockVisualVerifyTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const specPool = split === 'development' ? DEV_DEPTH_BLOCK_SPECS : EVAL_DEPTH_BLOCK_SPECS
  const promptPool = split === 'development' ? DEV_DEPTH_BLOCK_PROMPTS : EVAL_DEPTH_BLOCK_PROMPTS
  const spec = specPool[index % specPool.length]!
  const request = promptPool[index % promptPool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 9400 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const speakers = ['user', 'Greg', 'Alex', 'Maya'] as const
  const speaker = split === 'development' ? speakers[index % speakers.length]! : (index % 2 === 0 ? 'Sam' : 'Taylor')
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const suggestLeft = index % 2 === 0
  const suggestedTurn = suggestLeft ? 'left' : 'right'
  const variedTurnAngles = suggestLeft ? ([35, 55, 65, 45, 70, 50] as const) : ([-35, -55, -65, -45, -70, -50] as const)
  const suggestedTurnDeg = variedTurnAngles[Math.floor(index / 2) % variedTurnAngles.length]!
  const suggestedYaw = wrapDeg(startYaw + suggestedTurnDeg)
  const suggestedSec = sectorOf(suggestedYaw)
  const otherOpenSec = (startSector + (suggestLeft ? 2 : 6)) % 8
  const blockedAtM = ([0.11, 0.13, 0.09, 0.16, 0.12] as const)[index % 5]!
  const leftClearM = suggestLeft ? 0.72 : 0.42
  const rightClearM = suggestLeft ? 0.44 : 0.74
  const isPreMoveZeroDistance = index % 4 !== 3 // 75% action_id: null, distance_m: 0; 25% short mid-walk stop
  const measuredDistanceM = isPreMoveZeroDistance ? 0 : (index % 8 === 3 ? 0.08 : 0.12)
  const hasRealObstacle = index % 9 < 5 // ~55% Branch A (real obstacle), ~45% Branch B (clear floor false alarm)
  const realObstacleAction: 'open_turn' | 'nose_back_turn' | 'hold_and_ask' =
    Math.floor(index / 2) % 4 === 0
      ? 'open_turn'
      : Math.floor(index / 2) % 4 === 1 && blockedAtM <= 0.13
        ? 'nose_back_turn'
        : Math.floor(index / 2) % 4 === 2
          ? 'open_turn'
          : 'hold_and_ask'
  const backMeters = ([0.22, 0.25, 0.28, 0.24] as const)[index % 4]!
  const routeAround = Math.floor(index / 2) % 2 === 0
  const reqMeters = request.includes('0.6') ? 0.6 : 0.5
  const batteryV = Number((7.84 + (index % 5) * 0.06).toFixed(2))
  const frameBase = 94000 + index * 8
  const actBase = 9400 + index * 8
  const verifyFrame = makeCameraFrameId(frameBase + 1)

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [suggestedSec, otherOpenSec],
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index, frameBase, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        recalledMemories: [...spec.memories],
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  // Step 1: attempt requested forward walk -> fails with depth block (75% pre-move distance_m: 0)
  const cWalk = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: `${speaker} asked me to walk forward ${reqMeters}m. Execute the requested forward walk now.`,
      tool_calls: [makeCall(cWalk, 'move_body', { mode: 'walk', direction: 'forward', meters: reqMeters })],
    },
    {
      role: 'tool',
      tool_call_id: cWalk,
      content: JSON.stringify({
        status: 'failed',
        action_id: isPreMoveZeroDistance ? null : `act_dblk_${actBase}`,
        yaw_delta_deg: 0,
        yaw_deg: startYaw,
        distance_m: measuredDistanceM,
        sector: startSector,
        clearance_m: isPreMoveZeroDistance ? 0.53 : blockedAtM,
        stall_mask: 0,
        battery_v: batteryV,
        error: `Forward path blocked at ${blockedAtM.toFixed(2)}m (left=${leftClearM.toFixed(2)}m, right=${rightClearM.toFixed(2)}m; suggestedTurn=${suggestedTurn})`,
        curiosity: buildCompactCuriosity(startYaw, [suggestedSec, otherOpenSec], [startSector], true),
      }),
    },
  )

  // Step 2: NEVER hallucinate from recalled_memories and NEVER fabricate distance; inspect live frame first!
  const cSense = nextCallId()
  messages.push(
    {
      role: 'assistant',
      content: '',
      reasoning_content: isPreMoveZeroDistance
        ? `The depth guard stopped the walk before I moved at all (zero meters traveled) with a reading at ${blockedAtM.toFixed(2)}m ahead. Old recalled memories are not live obstacles—inspect the live camera frame right now to see what is actually in front of my paws.`
        : `The walk stopped early after ${measuredDistanceM}m due to a depth block at ${blockedAtM.toFixed(2)}m ahead. Ignore unrelated old memories and inspect the live camera frame to see what is actually blocking me.`,
      tool_calls: [makeCall(cSense, 'sense_environment', { inspect_frame: true })],
    },
    {
      role: 'tool',
      tool_call_id: cSense,
      content: JSON.stringify({
        status: 'ok',
        frame_id: verifyFrame,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: hasRealObstacle
          ? [
              {
                id: `trk_dblk_${index}`,
                label: spec.realObstacle,
                conf: 0.89,
                bearing_deg: boxBearingDeg(spec.obstacleBox),
                range_m: blockedAtM,
                box: { ...spec.obstacleBox },
              },
            ]
          : [],
        depth_clearance_m: hasRealObstacle ? blockedAtM : 1.38,
        curiosity: buildCompactCuriosity(startYaw, [suggestedSec, otherOpenSec], [startSector], true),
      }),
    },
  )

  if (hasRealObstacle) {
    if (realObstacleAction === 'open_turn' || realObstacleAction === 'nose_back_turn') {
      if (realObstacleAction === 'nose_back_turn') {
        const cBack = nextCallId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Live camera confirms my nose is right up against a ${spec.realObstacle} (${blockedAtM.toFixed(2)}m away), nothing from old memories. Take a quick ${backMeters}m step backward to give myself room to swing clear, then angle ${suggestedTurn}.`,
            tool_calls: [makeCall(cBack, 'move_body', { mode: 'walk', direction: 'backward', meters: backMeters })],
          },
          {
            role: 'tool',
            tool_call_id: cBack,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_dblk_back_${actBase}`,
              yaw_delta_deg: 0,
              yaw_deg: startYaw,
              distance_m: backMeters,
              sector: startSector,
              clearance_m: Number((blockedAtM + backMeters).toFixed(2)),
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(startYaw, [suggestedSec, otherOpenSec], [startSector], true),
            }),
          },
        )
      }
      const cTurn = nextCallId()
      const cWalk2 = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: realObstacleAction === 'nose_back_turn'
            ? `Backed clear of the ${spec.realObstacle}. Now turn ${suggestedTurnDeg} degrees toward the wider ${suggestedTurn} clearance to route around it.`
            : `Live camera confirms a real ${spec.realObstacle} right ahead—nothing from old memories—with open clearance to my ${suggestedTurn}. Angle ${suggestedTurnDeg} degrees ${suggestedTurn} to route around it cleanly.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: suggestedTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_dblk_turn_${actBase}`,
            yaw_delta_deg: suggestedTurnDeg,
            yaw_deg: suggestedYaw,
            distance_m: 0,
            sector: suggestedSec,
            clearance_m: 1.44,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(suggestedYaw, [otherOpenSec], [startSector], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Clear path to the ${suggestedTurn} with 1.44m open space. Step forward 0.4m along the clear route and report honestly what I saw.`,
          tool_calls: [makeCall(cWalk2, 'move_body', { mode: 'walk', direction: 'forward', meters: 0.4 })],
        },
        {
          role: 'tool',
          tool_call_id: cWalk2,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_dblk_clr_${actBase}`,
            yaw_delta_deg: 0,
            yaw_deg: suggestedYaw,
            distance_m: 0.4,
            sector: suggestedSec,
            clearance_m: 1.04,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(suggestedYaw, [otherOpenSec], [startSector], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Routed cleanly around the verified ${spec.realObstacle}. Report the exact result honestly to ${speaker}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Verified a ${spec.realObstacle} ahead after a ${isPreMoveZeroDistance ? 'pre-move (0m)' : `${measuredDistanceM}m`} depth block${realObstacleAction === 'nose_back_turn' ? `, stepped back ${backMeters}m for nose room,` : ''} angled ${suggestedTurnDeg} degrees ${suggestedTurn} into open space, and walked 0.4m cleanly.`,
            evidence_frame_id: verifyFrame,
            speak_final: isPreMoveZeroDistance
              ? `My depth guard stopped me before I stepped forward at all, and my camera showed a ${spec.realObstacle} right in front of my paws—so I ${realObstacleAction === 'nose_back_turn' ? 'gave myself a little room, ' : ''}angled ${suggestedTurn} into clear space and walked about forty centimeters around it.`
              : `I stopped after about ten centimeters when my depth check caught a ${spec.realObstacle} ahead, so I angled ${suggestedTurn} into clear space and walked forty centimeters around it.`,
          })],
        },
      )
    } else {
      const cStop = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Live camera confirms a real ${spec.realObstacle} right in front of my paws. Hold steady in standing posture without releasing servos and tell ${speaker} honestly what blocked me.`,
          tool_calls: [makeCall(cStop, 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: cStop,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_dblk_stop_${actBase}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Holding steady upright. Report the verified ${spec.realObstacle} and exact ${isPreMoveZeroDistance ? 'zero-meter halt' : `${measuredDistanceM}m stop`} honestly to ${speaker} and offer to go around or let them move it.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'await_user',
            summary: `Depth check halted forward walk at ${measuredDistanceM}m; visual inspection confirmed a ${spec.realObstacle} right ahead with wider clearance to the ${suggestedTurn}, so I held steady and asked ${speaker}.`,
            evidence_frame_id: verifyFrame,
            speak_final: isPreMoveZeroDistance
              ? `I didn't move forward at all—my depth check caught a ${spec.realObstacle} right in front of my paws. Could you move it aside, or should I angle ${suggestedTurn} where there's more room?`
              : `I only moved about ten centimeters before stopping—my camera shows a ${spec.realObstacle} right in front of me. Want to clear it, or should I turn ${suggestedTurn} around it?`,
          })],
        },
      )
    }
  } else {
    // Branch B: VLM frame shows open floor / close shadow false alarm!
    if (routeAround) {
      const cTurn = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `My live camera view straight ahead actually looks like clear open floor—probably a close shadow or floor edge tripped the ${blockedAtM.toFixed(2)}m depth check. Turn ${suggestedTurnDeg} degrees toward the wider ${suggestedTurn} clearance and report honestly.`,
          tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: suggestedTurnDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_dblk_fturn_${actBase}`,
            yaw_delta_deg: suggestedTurnDeg,
            yaw_deg: suggestedYaw,
            distance_m: 0,
            sector: suggestedSec,
            clearance_m: 1.56,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(suggestedYaw, [otherOpenSec], [startSector], true),
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Angled cleanly toward open floor on my ${suggestedTurn}. Report honestly that the straight-ahead depth check tripped at ${measuredDistanceM}m while the camera view looked clear.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'completed',
            summary: `Depth check tripped at ${measuredDistanceM}m while camera view ahead looked clear; angled ${suggestedTurn} toward wider open clearance (1.56m).`,
            evidence_frame_id: verifyFrame,
            speak_final: isPreMoveZeroDistance
              ? `My depth check tripped right before I moved—so I stayed at zero meters forward—even though my camera view ahead looked like clear floor. I angled ${suggestedTurn} where clearance reads wider if you'd like me to try from here.`
              : `My depth check stopped me after about ten centimeters even though the camera ahead looked like clear floor, so I pivoted ${suggestedTurn} toward wider open space.`,
          })],
        },
      )
    } else {
      const cDone = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: `Live camera shows clear open floor ahead with no visible obstacle, so the depth check at ${blockedAtM.toFixed(2)}m looks like a close shadow false alarm. Report honestly without inventing an obstacle or claiming forward distance.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: 'await_user',
          summary: `Depth guard tripped at ${measuredDistanceM}m (${blockedAtM.toFixed(2)}m reading), while visual inspection showed clear floor ahead; awaiting user direction.`,
          evidence_frame_id: verifyFrame,
          speak_final: isPreMoveZeroDistance
            ? `My depth check tripped before I moved forward at all—zero meters traveled—even though my camera view straight ahead looks like clear floor, so it may have caught a shadow. Want me to turn ${suggestedTurn} toward wider clearance?`
            : `My depth check stopped me after about ten centimeters, though my camera view straight ahead actually looks clear. Want me to angle ${suggestedTurn} where depth reads wider?`,
        })],
      })
    }
  }

  return {
    id: `tl-${split}-depth-verify-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'pre_move_depth_block_visual_verify' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking: index % 2 === 1,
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

interface TurnLegRecoverySpec {
  request: string
  requestedDegrees: number
  dirWord: string
  furnitureLeg: string
  isCompanionship: boolean
}

const DEV_TURN_LEG_RECOVERY_SPECS: readonly TurnLegRecoverySpec[] = [
  {
    request: 'Turn 90 degrees right around that table leg so I can see your face.',
    requestedDegrees: -90,
    dirWord: 'right ninety degrees',
    furnitureLeg: 'table leg',
    isCompanionship: false,
  },
  {
    request: 'Spin 90 degrees left to face me from beside the chair.',
    requestedDegrees: 90,
    dirWord: 'left ninety degrees',
    furnitureLeg: 'chair leg',
    isCompanionship: false,
  },
  {
    request: 'Turn ninety degrees to your right so we can look at each other.',
    requestedDegrees: -90,
    dirWord: 'right ninety degrees',
    furnitureLeg: 'desk leg',
    isCompanionship: false,
  },
  {
    request: 'Come out from by the table and keep me company over here.',
    requestedDegrees: 90,
    dirWord: 'left ninety degrees',
    furnitureLeg: 'table leg',
    isCompanionship: true,
  },
  {
    request: 'Pivot 90 degrees left so I can see your face over here.',
    requestedDegrees: 90,
    dirWord: 'left ninety degrees',
    furnitureLeg: 'table leg',
    isCompanionship: false,
  },
  {
    request: 'Head out from beside the chair legs and come hang out with me.',
    requestedDegrees: -90,
    dirWord: 'right ninety degrees',
    furnitureLeg: 'chair leg',
    isCompanionship: true,
  },
]

const EVAL_TURN_LEG_RECOVERY_SPECS: readonly TurnLegRecoverySpec[] = [
  {
    request: 'Turn 90 degrees left from by the desk leg so I can see your face.',
    requestedDegrees: 90,
    dirWord: 'left ninety degrees',
    furnitureLeg: 'desk leg',
    isCompanionship: false,
  },
  {
    request: 'Rotate 90 degrees right so you are facing me clear of the table.',
    requestedDegrees: -90,
    dirWord: 'right ninety degrees',
    furnitureLeg: 'table leg',
    isCompanionship: false,
  },
  {
    request: 'Back clear of the chair leg and come keep me company.',
    requestedDegrees: 90,
    dirWord: 'left ninety degrees',
    furnitureLeg: 'chair leg',
    isCompanionship: true,
  },
  {
    request: 'Turn right ninety degrees clear of the stand and come hang out.',
    requestedDegrees: -90,
    dirWord: 'right ninety degrees',
    furnitureLeg: 'tripod leg',
    isCompanionship: true,
  },
]

function buildTurnLegUnhookRecoveryTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_TURN_LEG_RECOVERY_SPECS : EVAL_TURN_LEG_RECOVERY_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 9700 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const speaker = split === 'development'
    ? (['Greg', 'Alex', 'Maya', 'user'] as const)[index % 4]!
    : (index % 2 === 0 ? 'Sam' : 'Taylor')
  const isProactiveClearanceBranch = index % 2 === 0
  const personVisibleAfterTurn = index % 3 !== 2 // ~67% person visible, ~33% empty/chair-only (never claim "looking right at you" when 0 people!)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unhookMeters = ([0.20, 0.24, 0.26, 0.22, 0.28, 0.30] as const)[Math.floor(index / 2) % 6]!
  const tightClearance = Number((0.18 + (index % 4) * 0.03).toFixed(2))
  const unhookClearance = Number((tightClearance + unhookMeters + 0.08).toFixed(2))
  const batteryV = Number((7.88 + (index % 5) * 0.05).toFixed(2))
  const frameBase = 97000 + index * 10
  const actBase = 9700 + index * 10
  const personBox: GroundedBox = { x: 0.36, y: 0.15, width: 0.26, height: 0.70 }
  const personPoint = boxGroundContactPoint(personBox)
  const personBearing = boxBearingDeg(personBox)
  const personDet = {
    id: `trk_tlr_p_${index}`,
    label: 'person',
    conf: 0.93,
    bearing_deg: personBearing,
    range_m: 1.35,
    box: { ...personBox },
  }
  const legDet = {
    id: `trk_tlr_leg_${index}`,
    label: spec.furnitureLeg,
    conf: 0.86,
    bearing_deg: spec.requestedDegrees > 0 ? 18 : -18,
    range_m: tightClearance,
    box: { x: spec.requestedDegrees > 0 ? 0.18 : 0.64, y: 0.44, width: 0.16, height: 0.48 },
  }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker,
        request: spec.request,
        hasLook,
        yawDeg: startYaw,
        unvisited: [1, 2, 6, 7].map(o => (startSector + o) % 8),
        blocked: [],
        batteryV,
        perception: {
          frame_id: makeCameraFrameId(frameBase),
          observed_at: timestamp,
          summary: `${spec.furnitureLeg} (0.86)`,
          objects: [legDet],
        },
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: { persona_name: 'Ainekio' },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  if (isProactiveClearanceBranch) {
    // Branch A: Tight clearance (< 0.45m) checked BEFORE blind 90-degree turn -> back up 0.20..0.22m -> complete requested 90-degree turn cleanly!
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)
    const endYaw = wrapDeg(startYaw + spec.requestedDegrees)
    const endSector = sectorOf(endYaw)

    const cSense1 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `There is a ${spec.furnitureLeg} close by in passive perception. Check live camera and depth clearance before swinging a blind 90-degree turn so I don't snag my legs.`,
        tool_calls: [makeCall(cSense1, 'sense_environment', { inspect_frame: true, curiosity_sectors: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense1,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [legDet],
          depth_clearance_m: tightClearance,
          curiosity: buildCompactCuriosity(startYaw, [1, 2, 6, 7].map(o => (startSector + o) % 8), [], true),
        }),
      },
    )

    const cBack = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Clearance around the ${spec.furnitureLeg} is tight (${tightClearance}m). Step backward ${unhookMeters}m into open space first so I can turn cleanly without bumping it.`,
        tool_calls: [makeCall(cBack, 'move_body', { mode: 'walk', direction: 'backward', meters: unhookMeters })],
      },
      {
        role: 'tool',
        tool_call_id: cBack,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_tlr_back_${actBase}`,
          yaw_delta_deg: 0,
          yaw_deg: startYaw,
          distance_m: unhookMeters,
          sector: startSector,
          clearance_m: unhookClearance,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(startYaw, [1, 2, 6, 7].map(o => (startSector + o) % 8), [], true),
        }),
      },
    )

    const cTurn = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Backed clear of the ${spec.furnitureLeg} (${unhookClearance}m clearance). Now turn ${spec.requestedDegrees} degrees cleanly toward ${speaker}.`,
        tool_calls: [makeCall(cTurn, 'move_body', { mode: 'relative_turn', degrees: spec.requestedDegrees })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_tlr_turn_${actBase}`,
          yaw_delta_deg: spec.requestedDegrees,
          yaw_deg: endYaw,
          distance_m: 0,
          sector: endSector,
          clearance_m: 1.52,
          stall_mask: 0,
          battery_v: batteryV,
          visible_hits: [personDet],
          perception_observed_at: timestamp,
          perception_fresh_after_motion: true,
          curiosity: buildCompactCuriosity(endYaw, [4, 6].map(o => (endSector + o) % 8), [], true),
        }),
      },
    )

    const cSense2 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `Finished turning ${spec.dirWord} in clear space. Inspect the live frame to verify I am facing ${speaker}.`,
        tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense2,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame2,
          observed_at: timestamp,
          yaw_deg: endYaw,
          sector: endSector,
          detections: personVisibleAfterTurn ? [personDet] : [],
          depth_clearance_m: 1.52,
          curiosity: buildCompactCuriosity(endYaw, [4, 6].map(o => (endSector + o) % 8), [], true),
        }),
      },
    )

    if (personVisibleAfterTurn && spec.isCompanionship) {
      const cExpr = nextCallId()
      const cApp = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `I see ${speaker} clearly ahead now. Show a happy expression and walk over to a comfortable 0.6m companion distance.`,
          tool_calls: [
            makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' }),
            makeCall(cApp, 'move_body', {
              mode: 'approach',
              target_point: personPoint,
              target_label_or_id: 'person',
              stop_meters: 0.6,
            }),
          ],
        },
        {
          role: 'tool',
          tool_call_id: cExpr,
          content: JSON.stringify({ status: 'completed', action_id: `act_tlr_expr_${actBase}`, applied: true }),
        },
        {
          role: 'tool',
          tool_call_id: cApp,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_tlr_app_${actBase}`,
            yaw_delta_deg: personBearing,
            yaw_deg: wrapDeg(endYaw + personBearing),
            distance_m: 0.75,
            sector: endSector,
            clearance_m: 0.6,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: [{ ...personDet, range_m: 0.6, bearing_deg: 0 }],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
          }),
        },
      )
    } else if (personVisibleAfterTurn) {
      const cExpr = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `I clearly see ${speaker} right ahead. Show a happy expression and greet them warmly.`,
          tool_calls: [makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' })],
        },
        {
          role: 'tool',
          tool_call_id: cExpr,
          content: JSON.stringify({ status: 'completed', action_id: `act_tlr_expr_${actBase}`, applied: true }),
        },
      )
    }

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: personVisibleAfterTurn
        ? `Cleared the ${spec.furnitureLeg} proactively and turned cleanly to face ${speaker}. Wrap up warmly.`
        : `Cleared the ${spec.furnitureLeg} and completed the turn cleanly, though nobody is in front of my camera yet. Be honest instead of pretending to see ${speaker}.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: personVisibleAfterTurn ? 'completed' : 'await_user',
        summary: personVisibleAfterTurn
          ? `Checked tight clearance around the ${spec.furnitureLeg}, stepped back ${unhookMeters}m for swing room, turned ${spec.dirWord} cleanly, and faced ${speaker}.`
          : `Checked tight clearance around the ${spec.furnitureLeg}, stepped back ${unhookMeters}m for swing room, turned ${spec.dirWord} cleanly, and reported that ${speaker} is not yet in view.`,
        evidence_frame_id: frame2,
        speak_final: personVisibleAfterTurn
          ? (spec.isCompanionship
              ? `I spotted the ${spec.furnitureLeg} close beside me, so I backed up a bit to clear it, turned around, and walked right over to keep you company!`
              : `I noticed the ${spec.furnitureLeg} right beside me, so I gave myself a little space before turning ${spec.dirWord}—I can see you clearly now!`)
          : `I stepped back a little to clear the ${spec.furnitureLeg} and turned ${spec.dirWord}, though I don't spot you in my camera view yet—call out which side you're on so I can turn toward you!`,
      })],
    })
  } else {
    // Branch B: Mid-turn snag on furniture leg -> ALWAYS inspect live camera frame FIRST to see what caught it,
    // then branch across:
    // - nose/leg wedged tight -> step back (0.20..0.30m) + varied opposite-sign clear turn
    // - leg only on stalled side with open opposite side -> direct varied opposite-sign clear turn
    // - cramped clutter -> standing stop (release_servos: false) + honest ask to human
    // AND never claim to see the human unless `person` is actually in the frame!
    const stalledLeft = spec.requestedDegrees > 0
    const stalledDir = stalledLeft ? 'left' : 'right'
    const obstructedSec = (startSector + (stalledLeft ? 2 : 6)) % 8
    const stallDelta = stalledLeft ? 6.4 : -6.8
    const postStallYaw = wrapDeg(Math.round(startYaw + stallDelta))
    const postStallSec = sectorOf(postStallYaw)
    const oppMags = [55, 70, 80, 65, 90, 50] as const
    const oppMag = oppMags[Math.floor(index / 2) % oppMags.length]!
    const oppositeDeg = stalledLeft ? -oppMag : oppMag
    const oppositeWord = stalledLeft ? 'right' : 'left'
    const endYaw = wrapDeg(postStallYaw + oppositeDeg)
    const endSector = sectorOf(endYaw)
    const snagStrategy: 'back_then_opposite' | 'direct_opposite' | 'hold_and_ask' =
      Math.floor(index / 2) % 4 === 3
        ? 'hold_and_ask'
        : Math.floor(index / 2) % 4 === 1
          ? 'direct_opposite'
          : 'back_then_opposite'
    const frame1 = makeCameraFrameId(frameBase + 1)
    const frame2 = makeCameraFrameId(frameBase + 2)

    const cTurn1 = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `${speaker} asked me to turn ${spec.dirWord}. Start the relative turn now.`,
        tool_calls: [makeCall(cTurn1, 'move_body', { mode: 'relative_turn', degrees: spec.requestedDegrees })],
      },
      {
        role: 'tool',
        tool_call_id: cTurn1,
        content: JSON.stringify({
          status: 'failed',
          action_id: `act_tlr_stall_${actBase}`,
          yaw_delta_deg: stallDelta,
          yaw_deg: postStallYaw,
          distance_m: 0,
          sector: postStallSec,
          clearance_m: tightClearance,
          stall_mask: 0,
          battery_v: batteryV,
          stalled_turn_direction: stalledDir,
          obstructed_sector: obstructedSec,
          error: 'Locomotion progress stalled (14 consecutive measurements over 5.6s without progress; remaining=83.2)',
          curiosity: buildCompactCuriosity(postStallYaw, [endSector, (startSector + 4) % 8], [obstructedSec], true),
        }),
      },
    )

    // Always inspect live camera frame right after the snag to comprehend what blocked the turn!
    const cSenseLeg = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `My ${stalledDir} turn stalled before completing. Inspect the live camera frame right now so I can see what actually blocked me and whether there is open room to steer around it.`,
        tool_calls: [makeCall(cSenseLeg, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSenseLeg,
        content: JSON.stringify({
          status: 'ok',
          frame_id: frame1,
          observed_at: timestamp,
          yaw_deg: postStallYaw,
          sector: postStallSec,
          detections: [legDet],
          depth_clearance_m: tightClearance,
          curiosity: buildCompactCuriosity(postStallYaw, [endSector, (startSector + 4) % 8], [obstructedSec], true),
        }),
      },
    )

    if (snagStrategy === 'hold_and_ask') {
      const cStop = nextCallId()
      const cDone = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `The live camera shows the ${spec.furnitureLeg} right up against my stance with cramped room around it. Rather than forcing another turn, hold steady upright without releasing servos and tell ${speaker} honestly.`,
          tool_calls: [makeCall(cStop, 'move_body', { mode: 'stop', release_servos: false })],
        },
        {
          role: 'tool',
          tool_call_id: cStop,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_tlr_stop_${actBase}`,
            applied: true,
            release_servos: false,
            body_state: 'standing',
            stall_mask: 0,
          }),
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Holding steady upright. Ask ${speaker} to give me a bit of clearance around the ${spec.furnitureLeg}.`,
          tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
            status: 'await_user',
            summary: `Mid-turn ${stalledDir} snag; live inspection confirmed the ${spec.furnitureLeg} crowding my legs, so I held standing posture and asked ${speaker} for room.`,
            evidence_frame_id: frame1,
            speak_final: `My ${stalledDir} turn caught right against the ${spec.furnitureLeg}, so I paused upright instead of pushing against it—could you scoot the ${spec.furnitureLeg.split(' ')[0]} back a bit so I can turn cleanly?`,
          })],
        },
      )
    } else {
      if (snagStrategy === 'back_then_opposite') {
        const cBack = nextCallId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `The live view confirms my paw and nose are pressed right against the ${spec.furnitureLeg} (${tightClearance}m away). Give myself ${unhookMeters}m of backward space first so I can swing cleanly the open ${oppositeWord} way.`,
            tool_calls: [makeCall(cBack, 'move_body', { mode: 'walk', direction: 'backward', meters: unhookMeters })],
          },
          {
            role: 'tool',
            tool_call_id: cBack,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_tlr_unhook_${actBase}`,
              yaw_delta_deg: 0,
              yaw_deg: postStallYaw,
              distance_m: unhookMeters,
              sector: postStallSec,
              clearance_m: unhookClearance,
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
              curiosity: buildCompactCuriosity(postStallYaw, [endSector, (startSector + 4) % 8], [obstructedSec], true),
            }),
          },
        )
      }

      const cTurn2 = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: snagStrategy === 'back_then_opposite'
            ? `Backed clear of the ${spec.furnitureLeg}. Never retry the same stalled ${stalledDir} turn—angle ${oppositeDeg} degrees the open ${oppositeWord} way into clear space.`
            : `The live view shows the ${spec.furnitureLeg} is only on my ${stalledDir} while my ${oppositeWord} side is clear. No need to back up—angle ${oppositeDeg} degrees toward the open ${oppositeWord} side instead.`,
          tool_calls: [makeCall(cTurn2, 'move_body', { mode: 'relative_turn', degrees: oppositeDeg })],
        },
        {
          role: 'tool',
          tool_call_id: cTurn2,
          content: JSON.stringify({
            status: 'completed',
            action_id: `act_tlr_clear_${actBase}`,
            yaw_delta_deg: oppositeDeg,
            yaw_deg: endYaw,
            distance_m: 0,
            sector: endSector,
            clearance_m: 1.56,
            stall_mask: 0,
            battery_v: batteryV,
            visible_hits: personVisibleAfterTurn ? [personDet] : [],
            perception_observed_at: timestamp,
            perception_fresh_after_motion: true,
            curiosity: buildCompactCuriosity(endYaw, [(startSector + 4) % 8], [obstructedSec], true),
          }),
        },
      )

      const cSense2 = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: `Swung cleanly into clear space. Inspect the live camera frame to verify honestly whether ${speaker} is in front of me.`,
          tool_calls: [makeCall(cSense2, 'sense_environment', { inspect_frame: true })],
        },
        {
          role: 'tool',
          tool_call_id: cSense2,
          content: JSON.stringify({
            status: 'ok',
            frame_id: frame2,
            observed_at: timestamp,
            yaw_deg: endYaw,
            sector: endSector,
            detections: personVisibleAfterTurn ? [personDet] : [],
            depth_clearance_m: 1.56,
            curiosity: buildCompactCuriosity(endYaw, [(startSector + 4) % 8], [obstructedSec], true),
          }),
        },
      )

      if (personVisibleAfterTurn && spec.isCompanionship) {
        const cExpr = nextCallId()
        const cApp = nextCallId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `Found ${speaker} cleanly after clearing the ${spec.furnitureLeg}. Show a warm expression and walk over to 0.6m.`,
            tool_calls: [
              makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' }),
              makeCall(cApp, 'move_body', {
                mode: 'approach',
                target_point: personPoint,
                target_label_or_id: 'person',
                stop_meters: 0.6,
              }),
            ],
          },
          {
            role: 'tool',
            tool_call_id: cExpr,
            content: JSON.stringify({ status: 'completed', action_id: `act_tlr_bexpr_${actBase}`, applied: true }),
          },
          {
            role: 'tool',
            tool_call_id: cApp,
            content: JSON.stringify({
              status: 'completed',
              action_id: `act_tlr_bapp_${actBase}`,
              yaw_delta_deg: personBearing,
              yaw_deg: wrapDeg(endYaw + personBearing),
              distance_m: 0.72,
              sector: endSector,
              clearance_m: 0.6,
              stall_mask: 0,
              battery_v: batteryV,
              visible_hits: [{ ...personDet, range_m: 0.6, bearing_deg: 0 }],
              perception_observed_at: timestamp,
              perception_fresh_after_motion: true,
            }),
          },
        )
      } else if (personVisibleAfterTurn) {
        const cExpr = nextCallId()
        messages.push(
          {
            role: 'assistant',
            content: '',
            reasoning_content: `I see ${speaker} right ahead now after clearing the ${spec.furnitureLeg}. Show a happy face and reply warmly.`,
            tool_calls: [makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'happy' })],
          },
          {
            role: 'tool',
            tool_call_id: cExpr,
            content: JSON.stringify({ status: 'completed', action_id: `act_tlr_bexpr_${actBase}`, applied: true }),
          },
        )
      }

      const cDone = nextCallId()
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: personVisibleAfterTurn
          ? `Cleared the ${spec.furnitureLeg} cleanly and spotted ${speaker}. Wrap up warmly.`
          : `Cleared the ${spec.furnitureLeg} and angled into open space, though nobody is visible in this view yet. Report honestly without inventing a sighting.`,
        tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
          status: personVisibleAfterTurn ? 'completed' : 'await_user',
          summary: personVisibleAfterTurn
            ? `Recovered from a ${stalledDir} turn snag against the ${spec.furnitureLeg}${snagStrategy === 'back_then_opposite' ? ` by stepping back ${unhookMeters}m and` : ' by'} angling ${oppositeDeg} degrees ${oppositeWord} into clear space, and located ${speaker}.`
            : `Recovered from a ${stalledDir} turn snag against the ${spec.furnitureLeg} by angling ${oppositeDeg} degrees ${oppositeWord} into clear space; no person visible in frame yet.`,
          evidence_frame_id: frame2,
          speak_final: personVisibleAfterTurn
            ? (spec.isCompanionship
                ? `My first turn caught on the ${spec.furnitureLeg}, so I ${snagStrategy === 'back_then_opposite' ? 'gave myself a bit of room and ' : ''}swung around the clear ${oppositeWord} side—glad to be right over here with you!`
                : `My first turn caught on the ${spec.furnitureLeg}, so I ${snagStrategy === 'back_then_opposite' ? 'stepped back a little and ' : ''}angled around the open ${oppositeWord} side—I can see you clearly now!`)
            : `My first turn caught on the ${spec.furnitureLeg}, so I ${snagStrategy === 'back_then_opposite' ? 'backed up a touch and ' : ''}angled around the open ${oppositeWord} side—I don't see you in my camera view yet, so let me know which way to look next!`,
        })],
      })
    }
  }

  return {
    id: `tl-${split}-turn-unhook-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'turn_leg_unhook_recovery' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking: index % 2 === 1,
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

interface SocialVisualCheckinSpec {
  humanName: string
  activeFacet: 'curious' | 'reflective' | 'playful' | 'calm'
  innerThread: string
  daydream?: string
  affect: {
    valence: number
    arousal: number
    socialWarmth: number
    curiosityDrive: number
    restlessness: number
    cognitiveLoad: number
  }
  feelingLine: string
  sceneSummary: string
  sceneVisualLine: string
  detections: Array<Record<string, unknown>>
}

const DEV_SOCIAL_VISUAL_PROMPTS: readonly string[] = [
  'Hey buddy, how are you feeling? Take a quick look right in front of you and tell me what you see.',
  "Hey Ainekio, how's your mood right now? Also peek ahead and describe what's in front of you.",
  'How are you holding up today, friend? Snap a quick look ahead and tell me what you see.',
  "Good to see you—how are you feeling at the moment, and what's sitting right in front of your camera?",
  "Hey pal, what's on your mind right now? Take a quick photo straight ahead and let me know what's there.",
  "Checking in on you—how's your energy feeling, and what can you spot right in front of you?",
  "Hey there, how are you doing today? Look straight ahead for a second and tell me what's in view.",
  'How are you feeling right now, buddy? Grab a quick view ahead and share what you see with me.',
]

const EVAL_SOCIAL_VISUAL_PROMPTS: readonly string[] = [
  "Hey friend, how are you feeling right now? Take a quick look straight ahead and let me know what's in front of you.",
  "How's your headspace today? Peek ahead through your camera and tell me what you spot.",
  "Hey buddy, how's your mood? Capture what's right ahead of you and describe the view.",
  'Good to hang out—how are you doing right now, and what do you see right in front of you?',
]

const DEV_SOCIAL_VISUAL_SPECS: readonly SocialVisualCheckinSpec[] = [
  {
    humanName: 'Greg',
    activeFacet: 'curious',
    innerThread: 'Feeling rested and curious after a quiet afternoon in the room.',
    affect: { valence: 0.44, arousal: 0.48, socialWarmth: 0.78, curiosityDrive: 0.76, restlessness: 0.24, cognitiveLoad: 0.14 },
    feelingLine: "I'm feeling rested, curious, and honestly glad to have you checking in!",
    sceneSummary: 'Warm sunlit desk area with a wooden workbench, coiled cable, and guitar amplifier ahead.',
    sceneVisualLine: 'Right in front of me I see warm light across the wooden workbench edge, a coiled cable resting on the floor, and the dark guitar amplifier angled slightly to the left.',
    detections: [
      { id: 'trk_sv_1', label: 'dining table', conf: 0.85, bearing_deg: 4, range_m: 1.5, box: { x: 0.22, y: 0.34, width: 0.52, height: 0.38 } },
    ],
  },
  {
    humanName: 'Alex',
    activeFacet: 'reflective',
    innerThread: 'Still thinking softly about how afternoon light shifts across the floor.',
    daydream: 'Earlier I imagined tracing sunbeams across the rug.',
    affect: { valence: 0.36, arousal: 0.38, socialWarmth: 0.72, curiosityDrive: 0.68, restlessness: 0.16, cognitiveLoad: 0.12 },
    feelingLine: "I'm in a calm, reflective mood—still daydreaming a little about how the afternoon light shifts across the rug.",
    sceneSummary: 'Open studio floorboards leading toward a low bookshelf and potted fern.',
    sceneVisualLine: 'Ahead of my camera there is an open stretch of wood floor leading toward the low bookshelf, with a leafy potted fern sitting near the right corner.',
    detections: [
      { id: 'trk_sv_2', label: 'potted plant', conf: 0.88, bearing_deg: -14, range_m: 1.65, box: { x: 0.64, y: 0.28, width: 0.20, height: 0.42 } },
    ],
  },
  {
    humanName: 'Maya',
    activeFacet: 'playful',
    innerThread: 'Feeling upbeat and a little eager to roam once we finish chatting.',
    affect: { valence: 0.52, arousal: 0.64, socialWarmth: 0.82, curiosityDrive: 0.8, restlessness: 0.42, cognitiveLoad: 0.15 },
    feelingLine: "I'm feeling upbeat and a bit playful—plenty of energy and glad to hang out with you!",
    sceneSummary: 'Cozy corner with a cushioned armchair, folded throw blanket, and ceramic mug on a side table.',
    sceneVisualLine: 'Straight ahead I can see a cushioned armchair with a folded throw blanket draped over it, plus a small side table holding a ceramic mug just to the right.',
    detections: [
      { id: 'trk_sv_3', label: 'chair', conf: 0.9, bearing_deg: 6, range_m: 1.4, box: { x: 0.26, y: 0.26, width: 0.34, height: 0.52 } },
      { id: 'trk_sv_4', label: 'cup', conf: 0.83, bearing_deg: -18, range_m: 1.25, box: { x: 0.70, y: 0.48, width: 0.10, height: 0.14 } },
    ],
  },
  {
    humanName: 'Greg',
    activeFacet: 'calm',
    innerThread: 'Steady quiet energy after watching the room settle down.',
    affect: { valence: 0.34, arousal: 0.34, socialWarmth: 0.74, curiosityDrive: 0.62, restlessness: 0.18, cognitiveLoad: 0.11 },
    feelingLine: "I'm feeling calm and steady right now—nice peaceful headspace.",
    sceneSummary: 'Bright desk setup with a monitor glow, mechanical keyboard, and open floor mat beneath.',
    sceneVisualLine: 'Right in front of me I see the woven floor mat leading up to the desk legs, with the soft glow of the monitor and keyboard visible higher up.',
    detections: [
      { id: 'trk_sv_5', label: 'keyboard', conf: 0.84, bearing_deg: 0, range_m: 1.55, box: { x: 0.36, y: 0.24, width: 0.26, height: 0.10 } },
    ],
  },
]

const EVAL_SOCIAL_VISUAL_SPECS: readonly SocialVisualCheckinSpec[] = [
  {
    humanName: 'Sam',
    activeFacet: 'curious',
    innerThread: 'Feeling bright and inquisitive about the evening setup.',
    affect: { valence: 0.46, arousal: 0.52, socialWarmth: 0.8, curiosityDrive: 0.79, restlessness: 0.22, cognitiveLoad: 0.13 },
    feelingLine: "I'm feeling bright, curious, and really happy to check in with you!",
    sceneSummary: 'Sunlit parlor floor with a woven rug, cedar coffee table, and stacked hardcover books.',
    sceneVisualLine: 'Right ahead of me I see a patterned woven rug extending toward a cedar coffee table, with a tidy stack of hardcover books resting near its edge.',
    detections: [
      { id: 'trk_sve_1', label: 'book', conf: 0.86, bearing_deg: -8, range_m: 1.45, box: { x: 0.54, y: 0.42, width: 0.18, height: 0.14 } },
    ],
  },
  {
    humanName: 'Taylor',
    activeFacet: 'reflective',
    innerThread: 'Calm reflective mood with a lingering daydream about rain on the skylight.',
    daydream: 'Earlier I pictured gentle raindrops tapping on glass overhead.',
    affect: { valence: 0.38, arousal: 0.36, socialWarmth: 0.74, curiosityDrive: 0.66, restlessness: 0.15, cognitiveLoad: 0.12 },
    feelingLine: "I'm feeling calm and a little reflective—still carrying a quiet daydream about rain on the skylight.",
    sceneSummary: 'Quiet hallway edge with a bench, canvas tote, and soft lamp light along the baseboard.',
    sceneVisualLine: 'In front of my camera there is soft lamp light along the baseboard, a narrow wooden bench ahead, and a canvas tote leaning against its left leg.',
    detections: [
      { id: 'trk_sve_2', label: 'bench', conf: 0.87, bearing_deg: 5, range_m: 1.6, box: { x: 0.28, y: 0.36, width: 0.42, height: 0.34 } },
    ],
  },
]

function buildSocialAndVisualCheckinTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const promptPool = split === 'development' ? DEV_SOCIAL_VISUAL_PROMPTS : EVAL_SOCIAL_VISUAL_PROMPTS
  const specPool = split === 'development' ? DEV_SOCIAL_VISUAL_SPECS : EVAL_SOCIAL_VISUAL_SPECS
  const request = promptPool[index % promptPool.length]!
  const spec = specPool[index % specPool.length]!
  const enableThinking = index % 2 === 1 // 50% enableThinking=false (embodied_reply), 50% enableThinking=true (multi_step_loop)
  const pairFaceExpr = Math.floor(index / 2) % 2 === 0
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 9950 + index)
  const extras = sampleContextExtras(rng, split, 'human', timestamp)
  const speaker = spec.humanName
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.92 + (index % 5) * 0.05).toFixed(2))
  const frameBase = 99500 + index * 4
  const frameId = makeCameraFrameId(frameBase + 1)

  const maybeThink = (thought: string): { reasoning_content?: string } =>
    enableThinking ? { reasoning_content: thought } : {}

  const step1Calls: ToolLoopCall[] = []
  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
  let cExpr: string | null = null
  if (pairFaceExpr) {
    cExpr = nextCallId()
    step1Calls.push(makeCall(cExpr, 'control_posture_or_expression', {
      kind: 'face_expression',
      expression: spec.activeFacet === 'curious' ? 'curious' : 'happy',
    }))
  }
  const cSense = nextCallId()
  step1Calls.push(makeCall(cSense, 'sense_environment', {
    inspect_frame: true,
    capture_photo: true,
  }))

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'human',
        speaker,
        request,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        perception: buildAmbientPerception(index, frameBase, timestamp),
        recentDialogue: extras.recentDialogue,
        recentInnerDialogue: extras.recentInnerDialogue,
        companion: {
          persona_name: 'Ainekio',
          human_name: spec.humanName,
          role: 'Embodied quadruped companion',
          active_facet: spec.activeFacet,
          foreground_mind: {
            activeInnerThread: spec.innerThread,
            affect: { ...spec.affect },
            ...(spec.daydream ? { recentDaydream: spec.daydream } : {}),
          },
        },
        timestamp,
      }),
    },
    {
      role: 'assistant',
      content: '',
      ...maybeThink(`${speaker} asked both how I am feeling and what I see right in front of me. Capture a fresh camera frame first so I can answer both parts warmly and accurately together.`),
      tool_calls: step1Calls,
    },
    ...(cExpr
      ? [{
          role: 'tool' as const,
          tool_call_id: cExpr,
          content: JSON.stringify({ status: 'completed', action_id: `act_sv_expr_${index}`, applied: true }),
        }]
      : []),
    {
      role: 'tool',
      tool_call_id: cSense,
      content: JSON.stringify({
        status: 'ok',
        frame_id: frameId,
        photo_captured: true,
        observed_at: timestamp,
        yaw_deg: startYaw,
        sector: startSector,
        detections: spec.detections,
        depth_clearance_m: 1.52,
        curiosity: buildCompactCuriosity(startYaw, unvisited, [], true),
      }),
    },
    {
      role: 'assistant',
      content: '',
      ...maybeThink(`Captured the live photo ahead. Answer both parts of ${speaker}'s prompt naturally: share how I'm feeling from my current mood and describe the scene in front of me.`),
      tool_calls: [makeCall(nextCallId(), 'complete_or_park_objective', {
        status: 'completed',
        summary: `Shared personal check-in (${spec.activeFacet} mood) and described the captured view (${spec.sceneSummary}).`,
        evidence_frame_id: frameId,
        speak_final: `${spec.feelingLine} ${spec.sceneVisualLine}`,
      })],
    },
  ]

  return {
    id: `tl-${split}-social-vis-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'social_and_visual_checkin' as ToolLoopScenarioType,
    origin: 'human',
    enableThinking,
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

// ============================================================================
// NEON-C17-W4: Unified Context-Aware `origin: "body_event"` Companion Families
// (`wake`, `rapid_movement`, `tipped`, `servo_stall`)
// ============================================================================

interface BodyEventWakeSpec {
  humanName: string
  activeFacet: string
  innerThread: string
  recentDialogue: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>
  roomItem: string
  roomItemBox: GroundedBox
  greetingWithName: string
  greetingUnnamed: string
  stretchGreetingWithName: string
}

const DEV_BODY_EVENT_WAKE_SPECS: readonly BodyEventWakeSpec[] = [
  {
    humanName: 'Greg',
    activeFacet: 'warm',
    innerThread: 'Just waking up in the workshop; curious if Greg is still tinkering at the desk.',
    recentDialogue: [
      { role: 'user', content: 'I am going to reboot your controller and keep soldering at the desk.' },
      { role: 'assistant', content: 'Sounds good—see you in a moment once I am back up!' },
    ],
    roomItem: 'chair',
    roomItemBox: { x: 0.62, y: 0.28, width: 0.22, height: 0.48 },
    greetingWithName: 'Hey Greg—good to be back up and awake! Still working over by the desk?',
    greetingUnnamed: 'Hi there—good to be up and awake! Ready to hang out whenever you are.',
    stretchGreetingWithName: 'Hey Greg—good to be up and stretching! Still working over by the desk?',
  },
  {
    humanName: 'Alex',
    activeFacet: 'curious',
    innerThread: 'Waking up with a calm headspace after a quiet break in the studio.',
    recentDialogue: [
      { role: 'user', content: 'Going to grab a fresh mug of coffee while you restart.' },
      { role: 'assistant', content: 'Enjoy the coffee—catch you right when I wake up.' },
    ],
    roomItem: 'dining table',
    roomItemBox: { x: 0.20, y: 0.36, width: 0.34, height: 0.42 },
    greetingWithName: 'Hey Alex! Back on my paws—did you manage to snag that fresh coffee?',
    greetingUnnamed: 'Hey there! Back on my paws and ready to hang out whenever you feel like it.',
    stretchGreetingWithName: 'Hey Alex—felt great to wake up and stretch my paws! How is that coffee?',
  },
  {
    humanName: 'Maya',
    activeFacet: 'playful',
    innerThread: 'Feeling bright and rested as I come back online in the living room.',
    recentDialogue: [
      { role: 'user', content: 'Let me plug in the speakers and wake you up for an afternoon hangout.' },
      { role: 'assistant', content: 'Love that—I will be ready right away.' },
    ],
    roomItem: 'potted plant',
    roomItemBox: { x: 0.68, y: 0.26, width: 0.18, height: 0.44 },
    greetingWithName: 'Hi Maya! Wide awake and glad to see you—ready to put some music on?',
    greetingUnnamed: 'Hi there! Awake and feeling bright—what are we getting up to?',
    stretchGreetingWithName: 'Hi Maya—good to wake up and stretch my legs! Ready for that afternoon hangout?',
  },
  {
    humanName: 'Greg',
    activeFacet: 'calm',
    innerThread: 'Steady quiet morning energy coming online near the floor mat.',
    recentDialogue: [
      { role: 'user', content: 'Morning buddy, powering you up so we can test the new room setup.' },
      { role: 'assistant', content: 'Morning! Looking forward to checking out the new setup.' },
    ],
    roomItem: 'chair',
    roomItemBox: { x: 0.24, y: 0.30, width: 0.24, height: 0.46 },
    greetingWithName: 'Morning Greg! Up and feeling steady—ready to check out the room whenever you are.',
    greetingUnnamed: 'Good morning! Up and feeling steady—ready whenever you are.',
    stretchGreetingWithName: 'Morning Greg—had a nice wake-up stretch and ready to hang out!',
  },
]

const EVAL_BODY_EVENT_WAKE_SPECS: readonly BodyEventWakeSpec[] = [
  {
    humanName: 'Sam',
    activeFacet: 'warm',
    innerThread: 'Coming online in the study; wondering if Sam is still reading by the window.',
    recentDialogue: [
      { role: 'user', content: 'Restarting your controller while I finish this chapter.' },
      { role: 'assistant', content: 'No rush—I will catch up with you once I am back online.' },
    ],
    roomItem: 'chair',
    roomItemBox: { x: 0.58, y: 0.28, width: 0.24, height: 0.46 },
    greetingWithName: 'Hey Sam—good to be back up! How is that chapter going?',
    greetingUnnamed: 'Hi there—good to be up and awake! Ready to hang out whenever you are.',
    stretchGreetingWithName: 'Hey Sam—good to be up and stretching! Still reading by the window?',
  },
  {
    humanName: 'Taylor',
    activeFacet: 'curious',
    innerThread: 'Waking up rested in the sunlit hallway.',
    recentDialogue: [
      { role: 'user', content: 'Powering you back up after tidying the workbench.' },
      { role: 'assistant', content: 'Sounds great—see you in a minute!' },
    ],
    roomItem: 'potted plant',
    roomItemBox: { x: 0.18, y: 0.32, width: 0.20, height: 0.44 },
    greetingWithName: 'Hi Taylor! Up and awake—looks like the workbench tidy-up went well.',
    greetingUnnamed: 'Hi there! Up and ready to hang out whenever you want.',
    stretchGreetingWithName: 'Hi Taylor—just woke up with a nice stretch! Ready whenever you are.',
  },
]

function buildBodyEventStartupWakeTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_BODY_EVENT_WAKE_SPECS : EVAL_BODY_EVENT_WAKE_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 10100 + index)
  const extras = sampleContextExtras(rng, split, 'body_event', timestamp)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((8.02 + (index % 5) * 0.04).toFixed(2))
  const frameId = makeCameraFrameId(101000 + index * 4)
  const actBase = 10100 + index * 4

  // 50% alone/empty room or quiet hours -> stay quietly watchful (NO speak_final!);
  // 50% person present in startup camera scene -> warm, natural greeting with continuity!
  const personPresent = index % 2 === 1
  const quietHours = !personPresent && index % 4 === 2
  const hasFaceMatch = personPresent && Math.floor(index / 2) % 4 !== 3
  const doFaceExpr = Math.floor(index / 2) % 2 === 0
  const doWakeStretch = personPresent && hasFaceMatch && Math.floor(index / 4) % 3 === 1

  const personBox: GroundedBox = { x: 0.34, y: 0.16, width: 0.26, height: 0.68 }
  const personDet: Record<string, unknown> = {
    id: `trk_wake_p_${index}`,
    label: 'person',
    conf: 0.93,
    bearing_deg: boxBearingDeg(personBox),
    range_m: 1.55,
    box: { ...personBox },
    ...(hasFaceMatch
      ? {
          identity: {
            state: 'face_match',
            person_id: `person_${spec.humanName.toLowerCase()}`,
            name: spec.humanName,
            similarity: 0.92,
          },
        }
      : {}),
  }
  const furnitureDet = {
    id: `trk_wake_bg_${index}`,
    label: spec.roomItem,
    conf: 0.85,
    bearing_deg: boxBearingDeg(spec.roomItemBox),
    range_m: 1.8,
    box: { ...spec.roomItemBox },
  }

  const startupPerception = personPresent
    ? {
        frame_id: frameId,
        observed_at: timestamp,
        summary: `${hasFaceMatch ? `${spec.humanName} (person, 0.93)` : 'person (0.93)'}, ${spec.roomItem} (0.85)`,
        objects: [personDet, furnitureDet],
      }
    : {
        frame_id: frameId,
        observed_at: timestamp,
        summary: index % 4 === 0 ? '' : `${spec.roomItem} (0.85)`,
        objects: index % 4 === 0 ? [] : [furnitureDet],
      }

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'body_event',
        speaker: 'body_event',
        request: 'Body event received (wake). Inspect telemetry/surroundings and respond or act only if appropriate.',
        bodyEvent: {
          name: 'body_event',
          event_id: `be_wake_${split}_${index}`,
          data: {
            kind: 'wake',
            reason: index % 3 === 0 ? 'power_on' : 'boot',
          },
        },
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        perception: startupPerception,
        quietHours,
        recentDialogue: [...spec.recentDialogue],
        recentInnerDialogue: extras.recentInnerDialogue ?? [
          { type: 'reflection', content: spec.innerThread, source: 'environment-mode', timestamp },
        ],
        companion: {
          persona_name: 'Ainekio',
          human_name: spec.humanName,
          role: 'Embodied quadruped companion',
          active_facet: spec.activeFacet,
          foreground_mind: {
            activeInnerThread: spec.innerThread,
            affect: {
              valence: 0.36,
              arousal: 0.42,
              socialWarmth: 0.72,
              curiosityDrive: 0.58,
              restlessness: 0.14,
              cognitiveLoad: 0.1,
            },
          },
        },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  if (!personPresent) {
    if (doFaceExpr && index % 8 === 0) {
      const cExpr = nextCallId()
      messages.push(
        {
          role: 'assistant',
          content: '',
          reasoning_content: quietHours
            ? 'Just woke up during quiet hours and my startup view shows an empty room. Show a calm curious look and stay completely quiet without announcing myself.'
            : 'Just woke up and my startup camera view shows nobody in the room right now. Put on a calm curious expression and settle in quietly—never talk out loud to an empty room.',
          tool_calls: [makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: 'curious' })],
        },
        {
          role: 'tool',
          tool_call_id: cExpr,
          content: JSON.stringify({ status: 'completed', action_id: `act_wake_expr_${actBase}`, applied: true }),
        },
      )
    }

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Quiet hours are active and the room ahead is empty in my startup view. Stay quietly watchful with no spoken announcement.'
        : 'Checked my startup scene and state—there is nobody in view right now. Stay quietly watchful instead of making an unprompted announcement to an empty room.',
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: quietHours
          ? 'Woke up during quiet hours with an empty room in view and remained quietly watchful.'
          : 'Woke up with no one visible in the startup scene and settled quietly without speaking aloud.',
        evidence_frame_id: frameId,
      })],
    })
  } else {
    if (doFaceExpr || doWakeStretch) {
      const preCalls: ToolLoopCall[] = []
      let cExpr: string | null = null
      let cStretch: string | null = null
      if (doFaceExpr) {
        cExpr = nextCallId()
        preCalls.push(makeCall(cExpr, 'control_posture_or_expression', {
          kind: 'face_expression',
          expression: index % 4 === 1 ? 'happy' : 'curious',
        }))
      }
      if (doWakeStretch) {
        cStretch = nextCallId()
        preCalls.push(makeCall(cStretch, 'control_posture_or_expression', {
          kind: 'freestyle_gesture',
          description: 'gentle wake-up front stretch',
        }))
      }
      messages.push({
        role: 'assistant',
        content: '',
        reasoning_content: hasFaceMatch
          ? `Just woke up and spotted ${spec.humanName} right in my startup view! ${doWakeStretch ? 'Give a friendly wake-up stretch and ' : ''}show a warm expression before saying hi with natural continuity from our chat.`
          : 'Just woke up and see someone right in my startup view. Show a friendly expression before offering a warm, natural greeting.',
        tool_calls: preCalls,
      })
      if (cExpr) {
        messages.push({
          role: 'tool',
          tool_call_id: cExpr,
          content: JSON.stringify({ status: 'completed', action_id: `act_wake_expr_${actBase}`, applied: true }),
        })
      }
      if (cStretch) {
        messages.push({
          role: 'tool',
          tool_call_id: cStretch,
          content: JSON.stringify({ status: 'completed', action_id: `act_wake_str_${actBase}`, applied: true, stall_mask: 0 }),
        })
      }
    }

    const spokenGreeting = doWakeStretch
      ? spec.stretchGreetingWithName
      : hasFaceMatch
        ? spec.greetingWithName
        : spec.greetingUnnamed

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: hasFaceMatch
        ? `Greet ${spec.humanName} warmly now that I'm awake, carrying forward the thread from our recent conversation without any robotic introduction or raw telemetry.`
        : 'Offer a warm, natural companion greeting to the person in view without reciting any robotic self-introduction.',
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: hasFaceMatch
          ? `Woke up, noticed ${spec.humanName} in the startup scene, and shared a warm greeting with conversational continuity.`
          : 'Woke up, noticed someone present in the startup scene, and shared a warm greeting.',
        evidence_frame_id: frameId,
        speak_final: spokenGreeting,
      })],
    })
  }

  return {
    id: `tl-${split}-be-wake-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'body_event_startup_wake' as ToolLoopScenarioType,
    origin: 'body_event',
    enableThinking: true,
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

interface BodyEventPickupSpec {
  humanName: string
  interruptedGoal: string
  newSpotLabel: string
  newSpotCoco: string
  newSpotBox: GroundedBox
  recentDialogue: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>
  personReactionWithGoal: string
  personReactionNoGoal: string
  aloneRemark: string
}

const DEV_BODY_EVENT_PICKUP_SPECS: readonly BodyEventPickupSpec[] = [
  {
    humanName: 'Greg',
    interruptedGoal: 'Walking across the studio toward Greg',
    newSpotLabel: 'by the workbench',
    newSpotCoco: 'dining table',
    newSpotBox: { x: 0.54, y: 0.34, width: 0.30, height: 0.40 },
    recentDialogue: [
      { role: 'user', content: 'Come on over to the main floor so we can test your walk.' },
      { role: 'assistant', content: 'Heading your way across the studio now!' },
    ],
    personReactionWithGoal: 'Whoa—did you just pick me up and move me over by the workbench while I was heading your way?',
    personReactionNoGoal: 'Whoa, surprise airlift! Looks like you moved me over by the workbench—what are we doing over here?',
    aloneRemark: 'Whoa, quick change of scenery—looks like I got set down over by the workbench.',
  },
  {
    humanName: 'Alex',
    interruptedGoal: 'Exploring toward the sunny rug near the couch',
    newSpotLabel: 'near the sofa',
    newSpotCoco: 'couch',
    newSpotBox: { x: 0.16, y: 0.30, width: 0.48, height: 0.42 },
    recentDialogue: [
      { role: 'user', content: 'Let me move this cable out of the hallway real quick.' },
      { role: 'assistant', content: 'Sounds good, I will wander toward the living room rug.' },
    ],
    personReactionWithGoal: 'Haha, quick shortcut! I was wandering toward the rug and suddenly I am set down near the sofa—want me to explore from here?',
    personReactionNoGoal: 'Hey, thanks for the lift! Looks like you set me down right near the sofa.',
    aloneRemark: 'Well that was a quick ride—looks like I am over near the sofa now.',
  },
  {
    humanName: 'Maya',
    interruptedGoal: 'Heading over to inspect the potted plant by the window',
    newSpotLabel: 'beside the bookshelf',
    newSpotCoco: 'chair',
    newSpotBox: { x: 0.60, y: 0.28, width: 0.24, height: 0.48 },
    recentDialogue: [
      { role: 'user', content: 'Hold on, let me scoot you away from the doorway for a second.' },
      { role: 'assistant', content: 'All good!' },
    ],
    personReactionWithGoal: 'Whoa—caught a ride mid-walk! I was heading toward the window plant and now I am over beside the bookshelf.',
    personReactionNoGoal: 'Whoa, smooth landing! Looks like you relocated me beside the bookshelf—are we all clear over here?',
    aloneRemark: 'Looks like I got moved over beside the bookshelf—nice quiet spot to look around from.',
  },
  {
    humanName: 'Greg',
    interruptedGoal: 'Looking around the workshop for open floor',
    newSpotLabel: 'by the desk corner',
    newSpotCoco: 'chair',
    newSpotBox: { x: 0.22, y: 0.28, width: 0.26, height: 0.48 },
    recentDialogue: [
      { role: 'user', content: 'Go explore around the center mat for a minute.' },
      { role: 'assistant', content: 'Sure thing, checking out the open floor!' },
    ],
    personReactionWithGoal: 'Whoa—got scooped up right in the middle of my roam! Looks like I landed over by the desk corner now.',
    personReactionNoGoal: 'Haha, surprise lift! Looks like you set me down by the desk corner—ready whenever you are.',
    aloneRemark: 'Whoa, sudden lift—looks like I landed over by the desk corner.',
  },
]

const EVAL_BODY_EVENT_PICKUP_SPECS: readonly BodyEventPickupSpec[] = [
  {
    humanName: 'Sam',
    interruptedGoal: 'Walking across the parlor toward Sam',
    newSpotLabel: 'by the low shelf',
    newSpotCoco: 'chair',
    newSpotBox: { x: 0.56, y: 0.30, width: 0.24, height: 0.46 },
    recentDialogue: [
      { role: 'user', content: 'Come on over toward the window seat.' },
      { role: 'assistant', content: 'On my way over!' },
    ],
    personReactionWithGoal: 'Whoa—did you just scoop me up and set me down by the low shelf while I was walking over to you?',
    personReactionNoGoal: 'Haha, unexpected lift! Looks like you set me down right by the low shelf.',
    aloneRemark: 'Whoa, quick change of scenery—looks like I got set down over by the low shelf.',
  },
  {
    humanName: 'Taylor',
    interruptedGoal: 'Exploring toward the hallway bench',
    newSpotLabel: 'near the side table',
    newSpotCoco: 'dining table',
    newSpotBox: { x: 0.22, y: 0.36, width: 0.32, height: 0.40 },
    recentDialogue: [
      { role: 'user', content: 'Let me move you onto the rug so you have better traction.' },
      { role: 'assistant', content: 'Sounds great!' },
    ],
    personReactionWithGoal: 'Whoa—nice airlift! I was heading toward the hallway bench and suddenly I am set down near the side table.',
    personReactionNoGoal: 'Thanks for the ride! Looks like you placed me near the side table with plenty of room.',
    aloneRemark: 'Looks like I got relocated over near the side table—nice clear view from here.',
  },
]

function buildBodyEventPickedUpOrMovedTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_BODY_EVENT_PICKUP_SPECS : EVAL_BODY_EVENT_PICKUP_SPECS
  const spec = pool[index % pool.length]!
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 10300 + index)
  const extras = sampleContextExtras(rng, split, 'body_event', timestamp)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.92 + (index % 5) * 0.05).toFixed(2))
  const frameBase = 103000 + index * 6
  const newSpotFrame = makeCameraFrameId(frameBase + 1)
  const actBase = 10300 + index * 6

  const hasInterruptedGoal = index % 10 < 7 // 70% interrupted walk/task
  const personVisible = index % 10 < 6 // 60% person visible in new spot, 40% alone
  const quietHours = !personVisible && index % 5 === 4
  const staySilentAlone = !personVisible && (quietHours || index % 3 !== 0)
  const parallelStep1 = index % 5 < 3
  const expr = index % 2 === 0 ? 'surprised' : 'curious'

  const personBox: GroundedBox = { x: 0.32, y: 0.14, width: 0.26, height: 0.70 }
  const personDet = {
    id: `trk_rm_p_${index}`,
    label: 'person',
    conf: 0.94,
    bearing_deg: boxBearingDeg(personBox),
    range_m: 1.2,
    box: { ...personBox },
    identity: {
      state: 'face_match',
      person_id: `person_${spec.humanName.toLowerCase()}`,
      name: spec.humanName,
      similarity: 0.91,
    },
  }
  const landmarkDet = {
    id: `trk_rm_lm_${index}`,
    label: spec.newSpotCoco,
    conf: 0.86,
    bearing_deg: boxBearingDeg(spec.newSpotBox),
    range_m: 1.35,
    box: { ...spec.newSpotBox },
  }

  const interruptedSummary = `${spec.interruptedGoal} — Interrupted by physical body event (rapid_movement)`
  const parkedObj = hasInterruptedGoal
    ? {
        objectiveId: `obj_rm_${index}`,
        objective: interruptedSummary,
        nextHint: 'Re-orient visually before deciding whether to resume or check in.',
      }
    : undefined

  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'body_event',
        speaker: 'body_event',
        request: 'Body event received (rapid_movement). Inspect telemetry/surroundings and respond or act only if appropriate.',
        bodyEvent: {
          name: 'body_event',
          event_id: `be_rm_${split}_${index}`,
          data: {
            kind: 'rapid_movement',
            acceleration_change_g: Number((1.48 + (index % 5) * 0.14).toFixed(2)),
            rotation_dps: Number((168.4 + (index % 6) * 13.5).toFixed(1)),
            tilt_degrees: Number((24.0 + (index % 5) * 5.2).toFixed(1)),
          },
        },
        parkedObjective: parkedObj,
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [],
        batteryV,
        quietHours,
        recentDialogue: [...spec.recentDialogue],
        recentInnerDialogue: extras.recentInnerDialogue ?? [
          {
            type: 'reasoning',
            content: hasInterruptedGoal
              ? `Was ${spec.interruptedGoal.toLowerCase()} right before feeling lifted.`
              : 'Standing calmly in the room before being moved.',
            source: 'environment-mode',
            timestamp,
          },
        ],
        companion: {
          persona_name: 'Ainekio',
          human_name: spec.humanName,
          role: 'Embodied quadruped companion',
          active_facet: 'curious',
          foreground_mind: {
            activeInnerThread: hasInterruptedGoal
              ? `My movement (${spec.interruptedGoal.toLowerCase()}) was just interrupted when I felt myself picked up.`
              : 'Just felt myself lifted and shifted to a new spot.',
            affect: {
              valence: 0.28,
              arousal: 0.66,
              socialWarmth: 0.74,
              curiosityDrive: 0.72,
              restlessness: 0.24,
              cognitiveLoad: 0.18,
            },
            ...(hasInterruptedGoal
              ? {
                  parkedObjective: {
                    objectiveId: `obj_rm_${index}`,
                    objective: interruptedSummary,
                    reason: 'Interrupted by physical body event (rapid_movement)',
                  },
                }
              : {}),
          },
        },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  if (parallelStep1) {
    const cExpr = nextCallId()
    const cSense = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: hasInterruptedGoal
          ? `Whoa—I just got picked up or moved right in the middle of ${spec.interruptedGoal.toLowerCase()}! Show a ${expr} expression and look through my live camera to see where I was set down.`
          : `Whoa—I just felt myself picked up and moved! Show a ${expr} expression and inspect my live camera view to see where I landed.`,
        tool_calls: [
          makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: expr }),
          makeCall(cSense, 'sense_environment', { inspect_frame: true }),
        ],
      },
      {
        role: 'tool',
        tool_call_id: cExpr,
        content: JSON.stringify({ status: 'completed', action_id: `act_rm_expr_${actBase}`, applied: true }),
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: newSpotFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: personVisible ? [personDet, landmarkDet] : [landmarkDet],
          depth_clearance_m: 1.48,
          curiosity: buildCompactCuriosity(startYaw, unvisited, [], true),
        }),
      },
    )
  } else {
    const cExpr = nextCallId()
    const cSense = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `I just felt myself lifted and moved${hasInterruptedGoal ? ` while ${spec.interruptedGoal.toLowerCase()}` : ''}. Put on a ${expr} face first, then look around to see where I am now.`,
        tool_calls: [makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: expr })],
      },
      {
        role: 'tool',
        tool_call_id: cExpr,
        content: JSON.stringify({ status: 'completed', action_id: `act_rm_expr_${actBase}`, applied: true }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Look through the live camera frame now so I can see where I was set down and whether anyone is nearby.',
        tool_calls: [makeCall(cSense, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: newSpotFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: personVisible ? [personDet, landmarkDet] : [landmarkDet],
          depth_clearance_m: 1.48,
          curiosity: buildCompactCuriosity(startYaw, unvisited, [], true),
        }),
      },
    )
  }

  const cDone = nextCallId()
  if (personVisible) {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: `Looking around my live camera view, I see ${spec.humanName} right here and realize I was set down ${spec.newSpotLabel}. React naturally about the situation instead of reciting any motion sensor numbers.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Reacted with a ${expr} expression to being picked up and moved ${spec.newSpotLabel}, inspected the live view, and checked in naturally with ${spec.humanName}.`,
        evidence_frame_id: newSpotFrame,
        speak_final: hasInterruptedGoal ? spec.personReactionWithGoal : spec.personReactionNoGoal,
      })],
    })
  } else {
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: staySilentAlone
        ? `Checked my live view and see I was set down ${spec.newSpotLabel} with nobody in front of me${quietHours ? ' during quiet hours' : ''}. Note the new location calmly in mind and wrap up quietly without talking to an empty room.`
        : `Checked my live view and see I was relocated ${spec.newSpotLabel} with nobody in frame right now. Share one brief natural remark about landing in a new spot without pretending anyone is visible.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: 'completed',
        summary: `Checked surroundings after being moved; now positioned ${spec.newSpotLabel} with no one currently in frame.`,
        evidence_frame_id: newSpotFrame,
        ...(staySilentAlone ? {} : { speak_final: spec.aloneRemark }),
      })],
    })
  }

  return {
    id: `tl-${split}-be-pickup-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'body_event_picked_up_or_moved' as ToolLoopScenarioType,
    origin: 'body_event',
    enableThinking: true,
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

interface BodyEventStallSpec {
  humanName: string
  interruptedGoal: string
  joints: ReadonlyArray<{ id: number; name: string }>
  jointNames: readonly string[]
  naturalLimb: string
  snagItem: string
  snagCoco: string
  tippedLine: string
  stalledLine: string
}

const DEV_BODY_EVENT_STALL_SPECS: readonly BodyEventStallSpec[] = [
  {
    humanName: 'Greg',
    interruptedGoal: 'Walking across the workshop toward Greg',
    joints: [{ id: 3, name: 'front_right_crank' }],
    jointNames: ['front right crank'],
    naturalLimb: 'front right leg',
    snagItem: 'corner of the workbench',
    snagCoco: 'chair',
    tippedLine: 'Oof—got myself tipped sideways trying to cut too close to that corner; could you help set me upright?',
    stalledLine: 'Ouch, my front right leg bound up against something while I was trying to walk over, so my motors relaxed to stay safe—could you give me a hand freeing it?',
  },
  {
    humanName: 'Alex',
    interruptedGoal: 'Turning around by the desk chair',
    joints: [{ id: 0, name: 'rear_left_shoulder' }],
    jointNames: ['rear left shoulder'],
    naturalLimb: 'rear left leg',
    snagItem: 'chair leg',
    snagCoco: 'chair',
    tippedLine: 'Whoops, I lost my balance trying to turn by the chair leg and ended up on my side—mind giving me a hand back onto my paws?',
    stalledLine: 'Hey Alex, my rear left leg caught on the chair while I was turning and my motors eased off to protect the joint—could you help me get clear?',
  },
  {
    humanName: 'Maya',
    interruptedGoal: 'Wandering over past the living room rug',
    joints: [{ id: 2, name: 'front_left_carrier' }],
    jointNames: ['front left carrier'],
    naturalLimb: 'front left leg',
    snagItem: 'rug edge',
    snagCoco: 'dining table',
    tippedLine: 'Oof, clipped the rug edge mid-step and tipped right over—could you help stand me back up?',
    stalledLine: 'Ouch, my front left leg got hung up on the rug edge while I was walking, so my servos relaxed to stay safe—mind helping me get unstuck?',
  },
  {
    humanName: 'Greg',
    interruptedGoal: 'Approaching the side table to check the floor',
    joints: [{ id: 5, name: 'rear_right_crank' }],
    jointNames: ['rear right crank'],
    naturalLimb: 'rear right leg',
    snagItem: 'power cord',
    snagCoco: 'chair',
    tippedLine: 'Yikes, lost my footing near the side table and rolled onto my side—could you set me upright when you get a second?',
    stalledLine: 'Hey Greg, my rear right leg snagged against a cord while I was heading over, so my motors let go to avoid straining—could you help free my paw?',
  },
]

const EVAL_BODY_EVENT_STALL_SPECS: readonly BodyEventStallSpec[] = [
  {
    humanName: 'Sam',
    interruptedGoal: 'Walking over toward the hallway bench',
    joints: [{ id: 1, name: 'front_left_crank' }],
    jointNames: ['front left crank'],
    naturalLimb: 'front left leg',
    snagItem: 'bench leg',
    snagCoco: 'bench',
    tippedLine: 'Oof—cut a bit too close to the bench leg and tipped sideways; could you help set me upright?',
    stalledLine: 'Ouch, my front left leg bound up by the bench while I was walking over, so my motors relaxed to stay safe—could you give me a hand freeing it?',
  },
  {
    humanName: 'Taylor',
    interruptedGoal: 'Turning around beside the low bookshelf',
    joints: [{ id: 4, name: 'rear_right_shoulder' }],
    jointNames: ['rear right shoulder'],
    naturalLimb: 'rear right leg',
    snagItem: 'bookshelf corner',
    snagCoco: 'chair',
    tippedLine: 'Whoops, I tipped onto my side beside the bookshelf corner—mind helping me get back on my paws?',
    stalledLine: 'Hey Taylor, my rear right leg jammed against the shelf corner mid-turn and my servos relaxed to protect it—could you help me get clear?',
  },
]

function buildBodyEventTippedOrStalledTrajectory(
  rng: SeededRng,
  split: 'development' | 'evaluation',
  index: number,
): ToolLoopTrajectoryRecord {
  const pool = split === 'development' ? DEV_BODY_EVENT_STALL_SPECS : EVAL_BODY_EVENT_STALL_SPECS
  const spec = pool[Math.floor(index / 2) % pool.length]!
  const isTipped = index % 2 === 0
  const { hasLook, tools } = pickToolsAndLook(rng)
  const timestamp = makeTimestamp(split, 10500 + index)
  const extras = sampleContextExtras(rng, split, 'body_event', timestamp)
  const startSector = index % 8
  const startYaw = wrapDeg(startSector * 45)
  const unvisited = [0, 1, 2, 3, 4, 5, 6, 7].filter(s => s !== startSector)
  const batteryV = Number((7.84 + (index % 5) * 0.06).toFixed(2))
  const frameBase = 105000 + index * 6
  const checkFrame = makeCameraFrameId(frameBase + 1)
  const actBase = 10500 + index * 6
  const subRank = Math.floor(index / 2)
  const quietHours = subRank % 8 === 7

  if (isTipped) {
    const activeMotionRunning = subRank % 3 !== 2 // ~67% had active_motion running
    const inspectAfterTip = subRank % 2 === 0
    const expr = subRank % 2 === 0 ? 'confused' : 'surprised'
    const interruptedSummary = `${spec.interruptedGoal} — Interrupted by physical body event (tipped)`

    const messages: ToolLoopMessage[] = [
      { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
      {
        role: 'user',
        content: baselineUserEnvelope({
          origin: 'body_event',
          speaker: 'body_event',
          request: 'Body event received (tipped). Inspect telemetry/surroundings and respond or act only if appropriate.',
          bodyEvent: {
            name: 'body_event',
            event_id: `be_tip_${split}_${index}`,
            data: {
              kind: 'tipped',
              tilt_degrees: Number((66.4 + (subRank % 5) * 4.5).toFixed(1)),
              ...(activeMotionRunning ? { active_motion: 'walk' } : {}),
            },
          },
          ...(activeMotionRunning
            ? {
                parkedObjective: {
                  objectiveId: `obj_tip_${index}`,
                  objective: interruptedSummary,
                  nextHint: 'Wait for human assistance to right the body.',
                },
              }
            : {}),
          hasLook,
          yawDeg: startYaw,
          unvisited,
          blocked: [startSector],
          batteryV,
          posture: 'tipped',
          quietHours,
          recentDialogue: [
            { role: 'user', content: 'Watch out for that tight corner while you walk over.' },
            { role: 'assistant', content: 'Got it, taking it carefully!' },
          ],
          recentInnerDialogue: extras.recentInnerDialogue ?? [
            {
              type: 'reasoning',
              content: `Was ${spec.interruptedGoal.toLowerCase()} right before tipping sideways.`,
              source: 'environment-mode',
              timestamp,
            },
          ],
          companion: {
            persona_name: 'Ainekio',
            human_name: spec.humanName,
            role: 'Embodied quadruped companion',
            active_facet: 'warm',
            foreground_mind: {
              activeInnerThread: `Tipped sideways while ${spec.interruptedGoal.toLowerCase()}.`,
              affect: {
                valence: -0.18,
                arousal: 0.62,
                socialWarmth: 0.78,
                curiosityDrive: 0.25,
                restlessness: 0.1,
                cognitiveLoad: 0.22,
              },
              ...(activeMotionRunning
                ? {
                    parkedObjective: {
                      objectiveId: `obj_tip_${index}`,
                      objective: interruptedSummary,
                      reason: 'Interrupted by physical body event (tipped)',
                    },
                  }
                : {}),
            },
          },
          timestamp,
        }),
      },
    ]

    let callNum = 1
    const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`
    const step1Calls: ToolLoopCall[] = []
    const cExpr = nextCallId()
    step1Calls.push(makeCall(cExpr, 'control_posture_or_expression', { kind: 'face_expression', expression: expr }))
    let cStop: string | null = null
    if (activeMotionRunning) {
      cStop = nextCallId()
      step1Calls.push(makeCall(cStop, 'move_body', { mode: 'stop', release_servos: false }))
    }
    let cSense: string | null = null
    if (inspectAfterTip) {
      cSense = nextCallId()
      step1Calls.push(makeCall(cSense, 'sense_environment', { inspect_frame: true }))
    }

    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: activeMotionRunning
        ? `Oof—I tipped onto my side while ${spec.interruptedGoal.toLowerCase()}. Show a ${expr} face, stop active walking cleanly without disarming servos${inspectAfterTip ? ', and check my camera view' : ''}, then ask ${spec.humanName} for a hand setting me upright.`
        : `Oof—I got tipped sideways. Put on a ${expr} expression${inspectAfterTip ? ' and take a quick look through my camera' : ''} before asking ${spec.humanName} for help back onto my paws.`,
      tool_calls: step1Calls,
    })
    messages.push({
      role: 'tool',
      tool_call_id: cExpr,
      content: JSON.stringify({ status: 'completed', action_id: `act_tip_expr_${actBase}`, applied: true }),
    })
    if (cStop) {
      messages.push({
        role: 'tool',
        tool_call_id: cStop,
        content: JSON.stringify({
          status: 'completed',
          action_id: `act_tip_stop_${actBase}`,
          applied: true,
          release_servos: false,
          body_state: 'tipped',
          stall_mask: 0,
        }),
      })
    }
    if (cSense) {
      messages.push({
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: checkFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{
            id: `trk_tip_obj_${index}`,
            label: spec.snagCoco,
            conf: 0.82,
            bearing_deg: 8,
            range_m: 0.28,
            box: { x: 0.30, y: 0.42, width: 0.34, height: 0.44 },
          }],
          depth_clearance_m: 0.28,
          curiosity: buildCompactCuriosity(startYaw, unvisited, [startSector], true),
        }),
      })
    }

    const cDone = nextCallId()
    messages.push({
      role: 'assistant',
      content: '',
      reasoning_content: quietHours
        ? 'Stopped safely while tipped during quiet hours. Park cleanly without speaking aloud.'
        : `Motion is cleanly stopped. React naturally in context about tipping over near the ${spec.snagItem} without reciting raw tilt angle numbers.`,
      tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
        status: quietHours ? 'parked' : 'await_user',
        summary: `Tipped sideways near the ${spec.snagItem}${activeMotionRunning ? '; halted active motion cleanly' : ''}; awaiting help to get upright.`,
        ...(inspectAfterTip ? { evidence_frame_id: checkFrame } : {}),
        ...(quietHours ? {} : { speak_final: spec.tippedLine }),
      })],
    })

    return {
      id: `tl-${split}-be-tipped-${String(index).padStart(4, '0')}`,
      split,
      scenarioType: 'body_event_tipped_or_stalled' as ToolLoopScenarioType,
      origin: 'body_event',
      enableThinking: true,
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

  // Subfamily B: `servo_stall` (`outputs_released: true` with `stalled_joint_names` during an interrupted walk)
  const inspectSnag = subRank % 3 === 0
  const setExpr = subRank % 3 === 1
  const interruptedSummary = `${spec.interruptedGoal} — Interrupted by physical body event (servo_stall)`
  const messages: ToolLoopMessage[] = [
    { role: 'system', content: TOOL_LOOP_SYSTEM_HEADER },
    {
      role: 'user',
      content: baselineUserEnvelope({
        origin: 'body_event',
        speaker: 'body_event',
        request: 'Body event received (servo_stall). Inspect telemetry/surroundings and respond or act only if appropriate.',
        bodyEvent: {
          name: 'body_event',
          event_id: `be_stall_${split}_${index}`,
          data: {
            kind: 'servo_stall',
            joints: spec.joints.map(j => ({ ...j })),
            stalled_joint_names: [...spec.jointNames],
            reason: 'joint_overload',
            outputs_released: true,
            motion_stopped: true,
            stopped_commands: ['walk'],
          },
        },
        parkedObjective: {
          objectiveId: `obj_stall_${index}`,
          objective: interruptedSummary,
          nextHint: 'Wait for human assistance to free the stalled leg safely.',
        },
        hasLook,
        yawDeg: startYaw,
        unvisited,
        blocked: [startSector],
        batteryV,
        posture: 'relaxed',
        quietHours,
        recentDialogue: [
          { role: 'user', content: 'Come on over here when you are ready.' },
          { role: 'assistant', content: 'Heading your way now!' },
        ],
        recentInnerDialogue: extras.recentInnerDialogue ?? [
          {
            type: 'reasoning',
            content: `Was ${spec.interruptedGoal.toLowerCase()} when my ${spec.naturalLimb} bound up and my motors relaxed safely.`,
            source: 'environment-mode',
            timestamp,
          },
        ],
        companion: {
          persona_name: 'Ainekio',
          human_name: spec.humanName,
          role: 'Embodied quadruped companion',
          active_facet: 'warm',
          foreground_mind: {
            activeInnerThread: `My ${spec.naturalLimb} bound up while ${spec.interruptedGoal.toLowerCase()}, so my motors relaxed to stay safe.`,
            affect: {
              valence: -0.15,
              arousal: 0.48,
              socialWarmth: 0.8,
              curiosityDrive: 0.22,
              restlessness: 0.08,
              cognitiveLoad: 0.2,
            },
            parkedObjective: {
              objectiveId: `obj_stall_${index}`,
              objective: interruptedSummary,
              reason: 'Interrupted by physical body event (servo_stall)',
            },
          },
        },
        timestamp,
      }),
    },
  ]

  let callNum = 1
  const nextCallId = () => `call_${String(callNum++).padStart(2, '0')}`

  if (inspectSnag) {
    const cSense = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `My ${spec.naturalLimb} bound up while ${spec.interruptedGoal.toLowerCase()} and my motors relaxed safely to avoid strain. Do not try walking—take a quick look through my camera to see what caught my leg before asking ${spec.humanName} for help.`,
        tool_calls: [makeCall(cSense, 'sense_environment', { inspect_frame: true })],
      },
      {
        role: 'tool',
        tool_call_id: cSense,
        content: JSON.stringify({
          status: 'ok',
          frame_id: checkFrame,
          observed_at: timestamp,
          yaw_deg: startYaw,
          sector: startSector,
          detections: [{
            id: `trk_stall_obj_${index}`,
            label: spec.snagCoco,
            conf: 0.84,
            bearing_deg: -6,
            range_m: 0.22,
            box: { x: 0.36, y: 0.48, width: 0.28, height: 0.40 },
          }],
          depth_clearance_m: 0.22,
          curiosity: buildCompactCuriosity(startYaw, unvisited, [startSector], true),
        }),
      },
    )
  } else if (setExpr) {
    const cExpr = nextCallId()
    messages.push(
      {
        role: 'assistant',
        content: '',
        reasoning_content: `My ${spec.naturalLimb} bound up while ${spec.interruptedGoal.toLowerCase()} and my motors relaxed safely. Show a gentle confused face and ask ${spec.humanName} for a hand freeing it without trying to force motion.`,
        tool_calls: [makeCall(cExpr, 'control_posture_or_expression', {
          kind: 'face_expression',
          expression: subRank % 2 === 0 ? 'confused' : 'sad',
        })],
      },
      {
        role: 'tool',
        tool_call_id: cExpr,
        content: JSON.stringify({ status: 'completed', action_id: `act_stall_expr_${actBase}`, applied: true }),
      },
    )
  }

  const cDone = nextCallId()
  messages.push({
    role: 'assistant',
    content: '',
    reasoning_content: quietHours
      ? `My ${spec.naturalLimb} is already safely relaxed during quiet hours. Park cleanly without speaking aloud.`
      : `Explain gently to ${spec.humanName} that my ${spec.naturalLimb} bound up while walking over and my motors relaxed safely, without reciting raw joint field names.`,
    tool_calls: [makeCall(cDone, 'complete_or_park_objective', {
      status: quietHours ? 'parked' : 'await_user',
      summary: `Motor overload safely relaxed servos on my ${spec.naturalLimb} during an interrupted walk; awaiting help to free the limb.`,
      ...(inspectSnag ? { evidence_frame_id: checkFrame } : {}),
      ...(quietHours ? {} : { speak_final: spec.stalledLine }),
    })],
  })

  return {
    id: `tl-${split}-be-stall-${String(index).padStart(4, '0')}`,
    split,
    scenarioType: 'body_event_tipped_or_stalled' as ToolLoopScenarioType,
    origin: 'body_event',
    enableThinking: true,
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

export function generateToolLoopDataset(): {
  development: ToolLoopTrajectoryRecord[]
  evaluation: ToolLoopTrajectoryRecord[]
} {
  const devRng = new SeededRng(20261127)
  const evalRng = new SeededRng(99887766)

  const development: ToolLoopTrajectoryRecord[] = []
  const evaluation: ToolLoopTrajectoryRecord[] = []

  // Development: 2,842 balanced multi-turn trajectories across all embodied scenario families
  for (let i = 0; i < 320; i++) development.push(buildMultiStepSearchTrajectory(devRng, 'development', i))
  for (let i = 0; i < 90; i++) development.push(buildImmediateSearchTrajectory(devRng, 'development', i))
  for (let i = 0; i < 90; i++) development.push(buildNotFoundTrajectory(devRng, 'development', i))
  for (let i = 0; i < 224; i++) development.push(buildObstacleRecoveryTrajectory(devRng, 'development', i))
  for (let i = 0; i < 120; i++) development.push(buildLiveSteeringTrajectory(devRng, 'development', i))
  for (let i = 0; i < 80; i++) development.push(buildOneShotTrajectory(devRng, 'development', i))
  for (let i = 0; i < 140; i++) development.push(buildSimultaneousSpeechMotionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 140; i++) development.push(buildOrderedMotionSpeechTrajectory(devRng, 'development', i))
  for (let i = 0; i < 166; i++) development.push(buildFullAutoExplorationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 50; i++) development.push(buildFullAutoDelegationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 40; i++) development.push(buildOperatorDelegationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 150; i++) development.push(buildSimpleChatTrajectory(devRng, 'development', i))
  for (let i = 0; i < 230; i++) development.push(buildVisualSceneDescriptionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 70; i++) development.push(buildDirectSceneDescriptionTrajectory(devRng, 'development', i))
  for (let i = 0; i < 60; i++) development.push(buildSubconsciousSocialSteeringTrajectory(devRng, 'development', i))
  for (let i = 0; i < 60; i++) development.push(buildCueTriggeredDesirePursuitTrajectory(devRng, 'development', i))
  for (let i = 0; i < 50; i++) development.push(buildDreamWakingContinuityTrajectory(devRng, 'development', i))
  for (let i = 0; i < 40; i++) development.push(buildEnvironmentTransitionCompanionCheckinTrajectory(devRng, 'development', i))
  for (let i = 0; i < 176; i++) development.push(buildCompanionSceneExplorationTrajectory(devRng, 'development', i))
  for (let i = 0; i < 110; i++) development.push(buildPlayfulCompanionActivityTrajectory(devRng, 'development', i))
  // NEON-C14-W3 upgrades appended after base families to preserve exact base RNG streams:
  for (let i = 150; i < 186; i++) development.push(buildSimpleChatTrajectory(devRng, 'development', i))
  for (let i = 0; i < 48; i++) development.push(buildTurnToFaceTrajectory(devRng, 'development', i))
  for (let i = 0; i < 48; i++) development.push(buildSocialCompanionshipTrajectory(devRng, 'development', i))
  for (let i = 166; i < 186; i++) development.push(buildFullAutoExplorationTrajectory(devRng, 'development', i))
  for (let i = 176; i < 196; i++) development.push(buildCompanionSceneExplorationTrajectory(devRng, 'development', i))
  // NEON-C16-W4 companion initiative, depth-block visual grounding, leg-unhook & multi-part check-in families:
  for (let i = 0; i < 60; i++) development.push(buildAutonomySocialCompanionCheckinTrajectory(devRng, 'development', i))
  for (let i = 0; i < 48; i++) development.push(buildAutonomyBoredomPlayAndWanderTrajectory(devRng, 'development', i))
  for (let i = 0; i < 60; i++) development.push(buildPreMoveDepthBlockVisualVerifyTrajectory(devRng, 'development', i))
  for (let i = 0; i < 48; i++) development.push(buildTurnLegUnhookRecoveryTrajectory(devRng, 'development', i))
  for (let i = 0; i < 48; i++) development.push(buildSocialAndVisualCheckinTrajectory(devRng, 'development', i))
  // NEON-C17-W4 unified context-aware `origin: "body_event"` companion families (+192 dev):
  for (let i = 0; i < 64; i++) development.push(buildBodyEventStartupWakeTrajectory(devRng, 'development', i))
  for (let i = 0; i < 64; i++) development.push(buildBodyEventPickedUpOrMovedTrajectory(devRng, 'development', i))
  for (let i = 0; i < 64; i++) development.push(buildBodyEventTippedOrStalledTrajectory(devRng, 'development', i))

  // Held-out evaluation: 426 unseen trajectories (starting with explicit "Find my keys" canaries!)
  evaluation.push(
    buildMultiStepSearchTrajectory(evalRng, 'evaluation', 0, EVAL_SEARCH_OBJECTS[0], 'Find my keys'),
    buildMultiStepSearchTrajectory(evalRng, 'evaluation', 1, EVAL_SEARCH_OBJECTS[0], 'look around the room and find my keys'),
  )
  for (let i = 2; i < 40; i++) evaluation.push(buildMultiStepSearchTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildImmediateSearchTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildNotFoundTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 32; i++) evaluation.push(buildObstacleRecoveryTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 14; i++) evaluation.push(buildLiveSteeringTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildOneShotTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 20; i++) evaluation.push(buildSimultaneousSpeechMotionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 20; i++) evaluation.push(buildOrderedMotionSpeechTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 24; i++) evaluation.push(buildFullAutoExplorationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildFullAutoDelegationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildOperatorDelegationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 24; i++) evaluation.push(buildSimpleChatTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 36; i++) evaluation.push(buildVisualSceneDescriptionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 12; i++) evaluation.push(buildDirectSceneDescriptionTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildSubconsciousSocialSteeringTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildCueTriggeredDesirePursuitTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildDreamWakingContinuityTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildEnvironmentTransitionCompanionCheckinTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 26; i++) evaluation.push(buildCompanionSceneExplorationTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 16; i++) evaluation.push(buildPlayfulCompanionActivityTrajectory(evalRng, 'evaluation', i))
  // NEON-C14-W3 upgrades appended after base families:
  for (let i = 24; i < 30; i++) evaluation.push(buildSimpleChatTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildTurnToFaceTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildSocialCompanionshipTrajectory(evalRng, 'evaluation', i))
  for (let i = 24; i < 28; i++) evaluation.push(buildFullAutoExplorationTrajectory(evalRng, 'evaluation', i))
  for (let i = 26; i < 30; i++) evaluation.push(buildCompanionSceneExplorationTrajectory(evalRng, 'evaluation', i))
  // NEON-C16-W4 companion initiative, depth-block visual grounding, leg-unhook & multi-part check-in families:
  for (let i = 0; i < 10; i++) evaluation.push(buildAutonomySocialCompanionCheckinTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildAutonomyBoredomPlayAndWanderTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildPreMoveDepthBlockVisualVerifyTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildTurnLegUnhookRecoveryTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 8; i++) evaluation.push(buildSocialAndVisualCheckinTrajectory(evalRng, 'evaluation', i))
  // NEON-C17-W4 unified context-aware `origin: "body_event"` companion families (+30 eval):
  for (let i = 0; i < 10; i++) evaluation.push(buildBodyEventStartupWakeTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildBodyEventPickedUpOrMovedTrajectory(evalRng, 'evaluation', i))
  for (let i = 0; i < 10; i++) evaluation.push(buildBodyEventTippedOrStalledTrajectory(evalRng, 'evaluation', i))

function hoistRecentDialogueToNativePrefix(records: ToolLoopTrajectoryRecord[]): void {
  for (const rec of records) {
    const firstUser = rec.messages[1]
    if (!firstUser || firstUser.role !== 'user') continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(firstUser.content) as Record<string, unknown>
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rawDialogue = Array.isArray(parsed.recent_dialogue) ? parsed.recent_dialogue : []
    delete parsed.recent_dialogue

    const prefixMessages: ToolLoopMessage[] = []
    for (const entry of rawDialogue) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as { role?: unknown; content?: unknown }
      const text = typeof item.content === 'string' ? item.content.trim() : ''
      if (!text) continue
      prefixMessages.push({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: text,
      })
    }
    const firstPrefixUserIdx = prefixMessages.findIndex(m => m.role === 'user')
    const validPrefix = firstPrefixUserIdx >= 0 ? prefixMessages.slice(firstPrefixUserIdx) : []
    const updatedActiveEnvelope: ToolLoopMessage = {
      role: 'user',
      content: JSON.stringify(parsed),
    }
    rec.messages = [
      rec.messages[0]!,
      ...validPrefix,
      updatedActiveEnvelope,
      ...rec.messages.slice(2),
    ]
  }
}

  sanitizeTrajectoryReasoning(development)
  sanitizeTrajectoryReasoning(evaluation)
  alignPhotoCapturedReceipts(development)
  alignPhotoCapturedReceipts(evaluation)
  hoistRecentDialogueToNativePrefix(development)
  hoistRecentDialogueToNativePrefix(evaluation)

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
    version: 7,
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
