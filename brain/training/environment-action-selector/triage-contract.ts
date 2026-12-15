import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { REPOSITORY_ROOT, sha256 } from './corpus.js'
import type { CaseSplit, SpecialistCase } from './development-cases.js'
import {
  DEVELOPMENT_CASES,
  EVALUATION_CASES,
  PROMPT_DISTILLED_SPECIALIST_HEADERS,
  REGRESSION_CASES,
  loadGraphProperties,
  type ActionSelectorTrainingRecord,
} from './generate-training-data.js'

export const SLIM_TRIAGE_ROUTES = ['simple_chat', 'one_shot_action', 'embodied_reply', 'multi_step_loop'] as const
export type SlimTriageRoute = (typeof SLIM_TRIAGE_ROUTES)[number]

/**
 * Keeps compatibility with `PROMPT_DISTILLED_SPECIALIST_HEADERS.intent` in
 * `packages/core/src/nodes/environment/context-builder.node.ts` and
 * `packages/core/src/nodes/llm/orchestrator-llm.node.ts`.
 */
export const SLIM_TRIAGE_SYSTEM_HEADER = PROMPT_DISTILLED_SPECIALIST_HEADERS.intent

export const SLIM_TRIAGE_USER_PROMPT_TEMPLATE = 'Current user message: {{userMessage}}'

export const SLIM_TRIAGE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['route', 'needsMemory', 'needsToolUse'],
  properties: {
    route: {
      type: 'string',
      enum: [...SLIM_TRIAGE_ROUTES],
    },
    needsMemory: {
      type: 'boolean',
    },
    needsToolUse: {
      type: 'boolean',
    },
    memoryQuery: {
      type: 'string',
    },
    memoryTypes: {
      type: 'array',
      items: { type: 'string' },
    },
    memoryOrder: {
      type: 'string',
      enum: ['relevance', 'newest'],
    },
    memoryTimeRange: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'string' },
        before: { type: 'string' },
      },
    },
    memorySleepCycle: {
      type: 'string',
      enum: ['latest'],
    },
  },
} as const

export interface SlimTriageMemoryTimeRange {
  from?: string
  before?: string
}

export interface SlimTriageOutput {
  route: SlimTriageRoute
  needsMemory: boolean
  needsToolUse: boolean
  memoryQuery?: string
  memoryTypes?: string[]
  memoryOrder?: 'relevance' | 'newest'
  memoryTimeRange?: SlimTriageMemoryTimeRange
  memorySleepCycle?: 'latest'
}

export interface TriageTrainingRecord extends Omit<ActionSelectorTrainingRecord, 'metadata'> {
  metadata: Omit<ActionSelectorTrainingRecord['metadata'], 'specialist' | 'outputContract'> & {
    specialist: 'triage'
    outputContract: 'slim-triage-v1'
    memoryOptional?: true
  }
}

export interface TriagePrediction {
  fold: number
  recordId: string
  sourceCaseId: string
  suite: string
  risk: string
  specialist: 'triage'
  provider?: string
  device?: string
  batchSize?: number
  sourceSplit: string
  user: string
  expected: SlimTriageOutput
  rawResponse: string
  meanBatchLatencyMs: number
  promptTokens: number
  completionTokens: number
  systemOwned: boolean
}

const ALLOWED_KEYS = new Set([
  'route',
  'needsMemory',
  'needsToolUse',
  'memoryQuery',
  'memoryTypes',
  'memoryOrder',
  'memoryTimeRange',
  'memorySleepCycle',
])

const MEMORY_OPTIONAL_KEYS = [
  'memoryQuery',
  'memoryTypes',
  'memoryOrder',
  'memoryTimeRange',
  'memorySleepCycle',
] as const

/**
 * Offline corpus-label derivation only (never runtime!): physical-only intent
 * suites authored after `intent-cases.ts:107` that inherited legacy
 * `needsResponse: true` from the parallel-consumer graph without
 * `allowResponseChoice`.
 */
const PURE_ACTION_INTENT_SUITES = new Set([
  'body-posture-routing',
  'posture-live-regression',
  'tools-body-creation',
  'embodied-limb-and-pose-gesture',
  'embodied-sequential-limb-choreography',
  'embodied-expressive-celebration-dance',
  'embodied-expressive-reaction-pantomime',
  'embodied-everyday-activity-pantomime',
  'embodied-roleplay-creature',
  'embodied-roleplay-narrative-arc',
  'embodied-natural-gait',
  'embodied-metric-locomotion',
  'embodied-live-happy-dance',
  'embodied-live-right-paw',
  'embodied-live-alternating-feet',
  'embodied-live-pretend-dishes',
  'embodied-live-mime-dishes',
  'embodied-live-walk-ten-steps',
  'embodied-live-walk-ten-meters',
  'embodied-live-walk-few-steps',
  'embodied-live-walk-back-few-steps',
  'embodied-live-turn-right-ninety',
  'embodied-live-busy-bartender',
])

/**
 * Exact deterministic mapping from canonical intent corpus targets to the
 * Slim 4-Way Triage output contract:
 * - `multi_step_loop`: needsGoalReview || taskPlanner === 'vision' || needsToolUse
 * - `one_shot_action`: needsAction && !multi_step_loop && (!needsResponse || responseOptional || pure-action suite)
 * - `embodied_reply`: needsAction && !multi_step_loop && needsResponse (explicit speech + motion)
 * - `simple_chat`: otherwise (needsAction === false && !needsToolUse && !needsGoalReview && taskPlanner !== 'vision')
 * Optional memory fields are emitted strictly when `needsMemory === true`.
 */
export function mapIntentOutputToSlimTriage(
  intentOutput: Record<string, any>,
  options?: { responseOptional?: boolean; suite?: string },
): SlimTriageOutput {
  const taskContext: string[] = Array.isArray(intentOutput.taskContext) ? intentOutput.taskContext : []
  const conversationContext: string[] = Array.isArray(intentOutput.conversationContext) ? intentOutput.conversationContext : []
  const taskPlanner = intentOutput.taskPlanner ?? (taskContext.includes('vision') ? 'vision' : 'specialist')
  const needsGoalReview = intentOutput.needsGoalReview === true
  const needsToolUse = intentOutput.needsToolUse === true
  const needsAction = intentOutput.needsAction === true
  const needsResponse = intentOutput.needsResponse === true
  const needsMemory = taskContext.includes('memory') || conversationContext.includes('memory')
  const isPureOneShot = !needsResponse
    || options?.responseOptional === true
    || (options?.suite ? PURE_ACTION_INTENT_SUITES.has(options.suite) : false)

  const route: SlimTriageRoute = (needsGoalReview || taskPlanner === 'vision' || needsToolUse)
    ? 'multi_step_loop'
    : needsAction
      ? (isPureOneShot ? 'one_shot_action' : 'embodied_reply')
      : 'simple_chat'

  const output: SlimTriageOutput = {
    route,
    needsMemory,
    needsToolUse,
  }

  if (needsMemory) {
    if (typeof intentOutput.memoryQuery === 'string' && intentOutput.memoryQuery.length > 0) {
      output.memoryQuery = intentOutput.memoryQuery
    }
    if (Array.isArray(intentOutput.memoryTypes) && intentOutput.memoryTypes.length > 0) {
      output.memoryTypes = [...intentOutput.memoryTypes]
    }
    if (intentOutput.memoryOrder === 'relevance' || intentOutput.memoryOrder === 'newest') {
      output.memoryOrder = intentOutput.memoryOrder
    }
    if (intentOutput.memoryTimeRange && typeof intentOutput.memoryTimeRange === 'object' && !Array.isArray(intentOutput.memoryTimeRange)) {
      const range: SlimTriageMemoryTimeRange = {}
      if (typeof intentOutput.memoryTimeRange.from === 'string') range.from = intentOutput.memoryTimeRange.from
      if (typeof intentOutput.memoryTimeRange.before === 'string') range.before = intentOutput.memoryTimeRange.before
      if (range.from !== undefined || range.before !== undefined) output.memoryTimeRange = range
    }
    if (intentOutput.memorySleepCycle === 'latest') {
      output.memorySleepCycle = 'latest'
    }
  }

  return output
}

export function parseSlimTriageOutput(raw: unknown): SlimTriageOutput {
  if (typeof raw !== 'string') throw new Error('Slim triage output must be strict JSON text')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    throw new Error('Slim triage output is not strict JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Slim triage output must be one JSON object')
  }
  const record = parsed as Record<string, unknown>
  const unexpected = Object.keys(record).filter(key => !ALLOWED_KEYS.has(key))
  if (unexpected.length > 0) {
    throw new Error(`Slim triage output contains unsupported field(s): ${unexpected.join(', ')}`)
  }
  if (!SLIM_TRIAGE_ROUTES.includes(record.route as SlimTriageRoute)) {
    throw new Error(`Slim triage output requires route in ${SLIM_TRIAGE_ROUTES.join('|')}`)
  }
  if (typeof record.needsMemory !== 'boolean') {
    throw new Error('Slim triage output requires boolean needsMemory')
  }
  if (typeof record.needsToolUse !== 'boolean') {
    throw new Error('Slim triage output requires boolean needsToolUse')
  }
  if (record.memoryQuery !== undefined && typeof record.memoryQuery !== 'string') {
    throw new Error('Invalid memoryQuery')
  }
  if (record.memoryTypes !== undefined && (!Array.isArray(record.memoryTypes) || record.memoryTypes.some(item => typeof item !== 'string'))) {
    throw new Error('Invalid memoryTypes')
  }
  if (record.memoryOrder !== undefined && record.memoryOrder !== 'relevance' && record.memoryOrder !== 'newest') {
    throw new Error('Invalid memoryOrder')
  }
  if (record.memorySleepCycle !== undefined && record.memorySleepCycle !== 'latest') {
    throw new Error('Invalid memorySleepCycle')
  }
  if (record.memoryTimeRange !== undefined) {
    const range = record.memoryTimeRange
    if (!range || typeof range !== 'object' || Array.isArray(range)) {
      throw new Error('Invalid memoryTimeRange')
    }
    for (const [key, timestamp] of Object.entries(range)) {
      if (
        (key !== 'from' && key !== 'before')
        || typeof timestamp !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
        || !Number.isFinite(Date.parse(timestamp))
      ) {
        throw new Error('Invalid memoryTimeRange timestamp')
      }
    }
  }
  if (!record.needsMemory) {
    const leaked = MEMORY_OPTIONAL_KEYS.filter(key => record[key] !== undefined)
    if (leaked.length > 0) {
      throw new Error(`Slim triage output must omit memory fields when needsMemory is false: ${leaked.join(', ')}`)
    }
  }
  return record as unknown as SlimTriageOutput
}

export function selectHumanTriageCases(selected: SpecialistCase[]): SpecialistCase[] {
  return selected.filter(
    source => source.specialist === 'intent'
      && source.outputContract !== 'autonomy-context'
      && source.inputSource !== 'autonomy',
  )
}

export interface SpeechBoundaryTaskTriageSelection {
  source: SpecialistCase
  entries: Array<{
    instructionIndex: number
    instruction: string
    triageOutput: SlimTriageOutput
  }>
}

function isSpeechBoundaryTaskSuite(suite: string): boolean {
  return suite === 'embodied-mixed-limb-speech'
    || suite.startsWith('speech-program-order-')
    || suite.startsWith('speech-action-boundary-')
    || suite.startsWith('quoted-imperative-')
    || suite === 'contrast-language-description'
    || suite === 'contrast-language-catalog'
    || suite === 'contrast-language-conversation'
    || suite === 'contrast-language-quotation'
    || suite === 'contrast-eval-language'
}

function classifySpeechBoundaryTaskInstruction(
  suite: string,
  instructionIndex: number,
  hasProgram: boolean,
): SlimTriageRoute {
  if (!hasProgram) return 'simple_chat'
  if ((suite.startsWith('speech-action-boundary-') || suite.startsWith('quoted-imperative-')) && instructionIndex === 5) {
    return 'one_shot_action'
  }
  if (suite === 'contrast-language-description') {
    return instructionIndex === 1 ? 'one_shot_action' : 'embodied_reply'
  }
  if (suite === 'contrast-language-catalog' || suite === 'contrast-language-quotation' || suite === 'contrast-eval-language') {
    return 'one_shot_action'
  }
  return 'embodied_reply'
}

interface TriageContrastCase {
  id: string
  suite: string
  split: CaseSplit
  fold: number
  entries: Array<{ instruction: string; route: SlimTriageRoute }>
}

/**
 * Minimal-pair contrastive triage examples covering:
 * - two-sentence simultaneous motion+speech vs two-sentence pure motion
 * - idiomatic social-gesture phrases ("wave goodbye", "wave hi") vs explicit speech+gesture
 * - social companionship / come-to-me requests (`multi_step_loop`) vs pure emotional chat (`simple_chat`)
 * - clipped-ASR directional turns (`one_shot_action` vs `embodied_reply` vs `multi_step_loop`)
 * Kept strictly disjoint from all canary, evaluation, and regression wording.
 */
const TRIAGE_CONTRAST_CASES: readonly TriageContrastCase[] = [
  {
    id: 'triage-contrast-dev-two-sentence-f0',
    suite: 'triage-two-sentence-simultaneous',
    split: 'development',
    fold: 0,
    entries: [
      { instruction: "Perform this movement: dip into a polite bow. While you do so, speak aloud, 'At your service.'", route: 'embodied_reply' },
      { instruction: 'Perform this movement: dip into a polite bow. Hold the pose briefly and return upright.', route: 'one_shot_action' },
      { instruction: "Complete this gesture now: raise your left hand high. As your hand goes up, say aloud, 'Raising my left hand.'", route: 'embodied_reply' },
      { instruction: 'Complete this gesture now: raise your left hand high. Lower it smoothly back to your side.', route: 'one_shot_action' },
    ],
  },
  {
    id: 'triage-contrast-dev-two-sentence-f1',
    suite: 'triage-two-sentence-simultaneous',
    split: 'development',
    fold: 1,
    entries: [
      { instruction: "Carry out this posture change: settle into a seated stance. As you lower down, announce aloud, 'Taking a breather.'", route: 'embodied_reply' },
      { instruction: 'Carry out this posture change: settle into a seated stance. Keep your posture balanced and still.', route: 'one_shot_action' },
      { instruction: "Start this motion right away: lift your back-left foot off the ground. As you lift it, say out loud, 'Back foot coming up.'", route: 'embodied_reply' },
      { instruction: 'Start this motion right away: lift your back-left foot off the ground. Set it gently back on the floor.', route: 'one_shot_action' },
    ],
  },
  {
    id: 'triage-contrast-dev-two-sentence-f2',
    suite: 'triage-two-sentence-simultaneous',
    split: 'development',
    fold: 2,
    entries: [
      { instruction: "Run this gesture: tilt your torso to the left. During the lean, say aloud, 'Leaning left now.'", route: 'embodied_reply' },
      { instruction: 'Run this gesture: tilt your torso to the left. Return smoothly to center afterward.', route: 'one_shot_action' },
      { instruction: "Do this movement now: offer your front-left paw forward. While extending it, say aloud, 'Offering my left paw.'", route: 'embodied_reply' },
      { instruction: 'Do this movement now: offer your front-left paw forward. Retract it cleanly to standing.', route: 'one_shot_action' },
    ],
  },
  {
    id: 'triage-contrast-dev-two-sentence-f3',
    suite: 'triage-two-sentence-simultaneous',
    split: 'development',
    fold: 3,
    entries: [
      { instruction: "Do this stretch: extend your rear leg behind you. As it reaches back, state aloud, 'Stretching my rear leg.'", route: 'embodied_reply' },
      { instruction: 'Do this stretch: extend your rear leg behind you. Bring it back under your hip.', route: 'one_shot_action' },
      { instruction: "Make this gesture immediately: give two quick nods. As you nod, say aloud, 'Right away.'", route: 'embodied_reply' },
      { instruction: 'Make this gesture immediately: give two quick nods. Remain in a steady stand afterward.', route: 'one_shot_action' },
    ],
  },
  {
    id: 'triage-contrast-eval-two-sentence',
    suite: 'triage-two-sentence-simultaneous',
    split: 'evaluation',
    fold: 0,
    entries: [
      { instruction: "Try this gesture: nod your head twice. While nodding, say aloud, 'Understood completely.'", route: 'embodied_reply' },
      { instruction: 'Try this gesture: nod your head twice. Finish in a level standing posture.', route: 'one_shot_action' },
      { instruction: "Run this motion now: lift your front-left hand off the floor. As you do so, say aloud, 'Left hand up.'", route: 'embodied_reply' },
      { instruction: 'Run this motion now: lift your front-left hand off the floor. Place it back down steady.', route: 'one_shot_action' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-idiom-f0',
    suite: 'triage-social-gesture-idiom',
    split: 'development',
    fold: 0,
    entries: [
      { instruction: 'wave goodbye', route: 'one_shot_action' },
      { instruction: 'please wave goodbye', route: 'one_shot_action' },
      { instruction: 'wave goodbye and wish me safe travels', route: 'embodied_reply' },
      { instruction: 'goodbye for now', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-idiom-f1',
    suite: 'triage-social-gesture-idiom',
    split: 'development',
    fold: 1,
    entries: [
      { instruction: 'wave hi', route: 'one_shot_action' },
      { instruction: 'can you wave hi?', route: 'one_shot_action' },
      { instruction: 'wave hi and tell me a quick joke', route: 'embodied_reply' },
      { instruction: 'hi there friend', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-idiom-f2',
    suite: 'triage-social-gesture-idiom',
    split: 'development',
    fold: 2,
    entries: [
      { instruction: 'give a wave farewell', route: 'one_shot_action' },
      { instruction: 'wave goodnight', route: 'one_shot_action' },
      { instruction: 'wave goodnight and say sweet dreams', route: 'embodied_reply' },
      { instruction: 'goodnight!', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-idiom-f3',
    suite: 'triage-social-gesture-idiom',
    split: 'development',
    fold: 3,
    entries: [
      { instruction: 'nod a greeting', route: 'one_shot_action' },
      { instruction: 'bow in greeting', route: 'one_shot_action' },
      { instruction: 'bow in greeting and welcome me home', route: 'embodied_reply' },
      { instruction: 'welcome home', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-eval-social-idiom',
    suite: 'triage-social-gesture-idiom',
    split: 'evaluation',
    fold: 1,
    entries: [
      { instruction: 'wave farewell', route: 'one_shot_action' },
      { instruction: 'wave hi and tell me how your afternoon is going', route: 'embodied_reply' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-companionship-f0',
    suite: 'triage-social-companionship-approach',
    split: 'development',
    fold: 0,
    entries: [
      { instruction: "I'm feeling lonely, could you come over and keep me company?", route: 'multi_step_loop' },
      { instruction: 'Come find me and hang out for a bit.', route: 'multi_step_loop' },
      { instruction: 'Can you come keep me company over here?', route: 'multi_step_loop' },
      { instruction: 'Do you ever feel lonely?', route: 'simple_chat' },
      { instruction: 'What makes a good companion?', route: 'simple_chat' },
      { instruction: 'Thanks for chatting with me earlier.', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-companionship-f1',
    suite: 'triage-social-companionship-approach',
    split: 'development',
    fold: 1,
    entries: [
      { instruction: "I'm lonely. Can you come keep me company?", route: 'multi_step_loop' },
      { instruction: "I'm over on the couch, come sit near me.", route: 'multi_step_loop' },
      { instruction: 'Can you come over here and keep me coming?', route: 'multi_step_loop' },
      { instruction: "It's nice just talking with you when the house is quiet.", route: 'simple_chat' },
      { instruction: 'How do you cheer yourself up on a quiet afternoon?', route: 'simple_chat' },
      { instruction: 'I appreciate having a friendly voice around.', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-companionship-f2',
    suite: 'triage-social-companionship-approach',
    split: 'development',
    fold: 2,
    entries: [
      { instruction: "I'm lonely, come hang out with me.", route: 'multi_step_loop' },
      { instruction: "Come over to where I'm sitting and keep me company.", route: 'multi_step_loop' },
      { instruction: 'Could you walk over here and hang out beside me?', route: 'multi_step_loop' },
      { instruction: 'Tell me what you enjoy most about hanging out together.', route: 'simple_chat' },
      { instruction: 'Are you feeling lonely today or doing okay?', route: 'simple_chat' },
      { instruction: "I'm glad we can just chat for a few minutes.", route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-social-companionship-f3',
    suite: 'triage-social-companionship-approach',
    split: 'development',
    fold: 3,
    entries: [
      { instruction: 'Hey buddy, I could use some company—come find me!', route: 'multi_step_loop' },
      { instruction: 'Can you come keep me coming?', route: 'multi_step_loop' },
      { instruction: "I'm across the room by the desk, come join me for a bit.", route: 'multi_step_loop' },
      { instruction: 'What do you like to talk about when keeping someone company?', route: 'simple_chat' },
      { instruction: "I've been feeling a bit bored today—got any fun stories?", route: 'simple_chat' },
      { instruction: "You're a really thoughtful companion.", route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-eval-social-companionship',
    suite: 'triage-social-companionship-approach',
    split: 'evaluation',
    fold: 2,
    entries: [
      { instruction: "I'm feeling kind of lonely—would you come over and sit with me?", route: 'multi_step_loop' },
      { instruction: 'Come find where I am in the room and hang out with me.', route: 'multi_step_loop' },
      { instruction: 'Could you head over here and keep me company for a while?', route: 'multi_step_loop' },
      { instruction: 'Do robots ever get lonely when the room is empty?', route: 'simple_chat' },
      { instruction: "What's your favorite way to pass a quiet evening?", route: 'simple_chat' },
      { instruction: 'It feels good just chatting with you from over here.', route: 'simple_chat' },
    ],
  },
  {
    id: 'triage-contrast-dev-clipped-asr-turn-f0',
    suite: 'triage-clipped-asr-turn-and-motion',
    split: 'development',
    fold: 0,
    entries: [
      { instruction: 'ninety degrees right', route: 'one_shot_action' },
      { instruction: 'left 45 degrees please', route: 'one_shot_action' },
      { instruction: '90 degrees so I can see your face', route: 'embodied_reply' },
      { instruction: 'ninety degrees right and say cheese', route: 'embodied_reply' },
      { instruction: '90 degrees so you can see my face', route: 'multi_step_loop' },
      { instruction: 'right 90 degrees and check if you see me', route: 'multi_step_loop' },
    ],
  },
  {
    id: 'triage-contrast-dev-clipped-asr-turn-f1',
    suite: 'triage-clipped-asr-turn-and-motion',
    split: 'development',
    fold: 1,
    entries: [
      { instruction: 'right 90 degrees', route: 'one_shot_action' },
      { instruction: '180 degrees around please', route: 'one_shot_action' },
      { instruction: 'ninety degrees right so I can see your face', route: 'embodied_reply' },
      { instruction: '45 degrees left and greet me', route: 'embodied_reply' },
      { instruction: '45 degrees left and tell me if you see me', route: 'multi_step_loop' },
      { instruction: "right ninety degrees so you can see where I'm sitting", route: 'multi_step_loop' },
    ],
  },
  {
    id: 'triage-contrast-dev-clipped-asr-turn-f2',
    suite: 'triage-clipped-asr-turn-and-motion',
    split: 'development',
    fold: 2,
    entries: [
      { instruction: '45 degrees left', route: 'one_shot_action' },
      { instruction: 'ninety degrees left please', route: 'one_shot_action' },
      { instruction: "180 degrees around so we're facing each other and say hi", route: 'embodied_reply' },
      { instruction: '45 degrees right so I can see your smile', route: 'embodied_reply' },
      { instruction: "180 degrees around and check whether I'm behind you", route: 'multi_step_loop' },
      { instruction: 'left ninety degrees so you can spot me on the sofa', route: 'multi_step_loop' },
    ],
  },
  {
    id: 'triage-contrast-dev-clipped-asr-turn-f3',
    suite: 'triage-clipped-asr-turn-and-motion',
    split: 'development',
    fold: 3,
    entries: [
      { instruction: '45 degrees right please', route: 'one_shot_action' },
      { instruction: '180 degrees around', route: 'one_shot_action' },
      { instruction: 'left 90 degrees so I can see your expression', route: 'embodied_reply' },
      { instruction: 'right 45 degrees and tell me a quick hello', route: 'embodied_reply' },
      { instruction: 'left 45 degrees and look to see if you recognize me', route: 'multi_step_loop' },
      { instruction: 'ninety degrees around so you can see my face clearly', route: 'multi_step_loop' },
    ],
  },
  {
    id: 'triage-contrast-eval-clipped-asr-turn',
    suite: 'triage-clipped-asr-turn-and-motion',
    split: 'evaluation',
    fold: 3,
    entries: [
      { instruction: 'ninety degrees left', route: 'one_shot_action' },
      { instruction: 'right 45 degrees', route: 'one_shot_action' },
      { instruction: 'ninety degrees left so I can see your face', route: 'embodied_reply' },
      { instruction: '45 degrees right and say hello to me', route: 'embodied_reply' },
      { instruction: 'ninety degrees left so you can see my face', route: 'multi_step_loop' },
      { instruction: '45 degrees right and tell me if you can see me', route: 'multi_step_loop' },
    ],
  },
]

function selectTriageContrastCases(selected: SpecialistCase[]): TriageContrastCase[] {
  if (selected.length === 0) return []
  const splits = new Set(selected.map(item => item.split))
  if (splits.size !== 1) return []
  const targetSplit = [...splits][0]!
  const fullSplitCount = targetSplit === 'development'
    ? DEVELOPMENT_CASES.length
    : targetSplit === 'evaluation'
      ? EVALUATION_CASES.length
      : -1
  if (selected.length !== fullSplitCount) return []
  return TRIAGE_CONTRAST_CASES.filter(item => item.split === targetSplit)
}

export function selectSpeechBoundaryTaskTriageCases(
  selected: SpecialistCase[],
): SpeechBoundaryTaskTriageSelection[] {
  const seenInstructions = new Set(
    selectHumanTriageCases(selected).flatMap(source => source.instructions),
  )
  const results: SpeechBoundaryTaskTriageSelection[] = []

  for (const source of selected) {
    if (
      source.specialist !== 'task'
      || source.inputSource === 'autonomy'
      || !isSpeechBoundaryTaskSuite(source.suite)
    ) {
      continue
    }
    const entries: SpeechBoundaryTaskTriageSelection['entries'] = []
    for (const [instructionIndex, instruction] of source.instructions.entries()) {
      if (seenInstructions.has(instruction)) continue
      seenInstructions.add(instruction)
      const target = source.targets?.[instructionIndex] ?? source.expected
      const route = classifySpeechBoundaryTaskInstruction(
        source.suite,
        instructionIndex,
        Boolean(target?.program),
      )
      entries.push({
        instructionIndex,
        instruction,
        triageOutput: {
          route,
          needsMemory: false,
          needsToolUse: false,
        },
      })
    }
    if (entries.length > 0) {
      results.push({ source, entries })
    }
  }

  return results
}

function isMemoryOptionalCase(source: SpecialistCase): boolean {
  const convReq = source.contextRequirements?.conversationContext
  const taskReq = source.contextRequirements?.taskContext
  if (!convReq && !taskReq) return false
  const required = [...(convReq?.required ?? []), ...(taskReq?.required ?? [])]
  if (required.includes('memory')) return false
  const optional = [...(convReq?.optional ?? []), ...(taskReq?.optional ?? [])]
  const anyOf = [...(convReq?.anyOf ?? []), ...(taskReq?.anyOf ?? [])]
  const onlyOptional = optional.includes('memory')
  const satisfiedAlternative = anyOf.some(group => group.includes('memory') && group.length > 1)
  return onlyOptional || satisfiedAlternative
}

export async function buildTriageRecords(
  selected: SpecialistCase[] = DEVELOPMENT_CASES,
  options: { promptDistill?: boolean } = { promptDistill: true },
): Promise<TriageTrainingRecord[]> {
  const promptDistill = options.promptDistill !== false
  const graphProps = promptDistill ? null : await loadGraphProperties()
  const system = promptDistill
    ? SLIM_TRIAGE_SYSTEM_HEADER
    : graphProps!['intent-orchestrator'].systemPrompt
  const template = promptDistill
    ? SLIM_TRIAGE_USER_PROMPT_TEMPLATE
    : graphProps!['intent-orchestrator'].userPromptTemplate
  const records: TriageTrainingRecord[] = []
  const humanCases = selectHumanTriageCases(selected)
  const speechBoundaryCases = selectSpeechBoundaryTaskTriageCases(selected)
  const contrastCases = selectTriageContrastCases(selected)

  for (const source of humanCases) {
    const memoryOptional = isMemoryOptionalCase(source)
    for (const [instructionIndex, instruction] of source.instructions.entries()) {
      const originalExpected = structuredClone(source.targets?.[instructionIndex] ?? source.expected)
      originalExpected.taskPlanner ??= originalExpected.taskContext?.includes('vision') ? 'vision' : 'specialist'
      const triageOutput = mapIntentOutputToSlimTriage(originalExpected, {
        responseOptional: source.responseOptional,
        suite: source.suite,
      })
      const user = template.replace('{{userMessage}}', instruction).replace('{{suppliedContext}}', '{}')
      records.push({
        system,
        user,
        output: JSON.stringify(triageOutput),
        jsonSchema: structuredClone(SLIM_TRIAGE_JSON_SCHEMA) as unknown as Record<string, unknown>,
        metadata: {
          recordId: `triage--${source.id}--i${instructionIndex}--clean`,
          sourceCaseId: source.id,
          specialist: 'triage',
          sourceSplit: source.split,
          developmentFold: source.fold,
          suite: source.suite,
          risk: triageOutput.route === 'simple_chat' ? 'low' : 'high',
          instructionIndex,
          contextVariation: 'clean',
          systemOwned: true,
          outputContract: 'slim-triage-v1',
          ...(memoryOptional ? { memoryOptional: true } : {}),
        },
      })
    }
  }

  for (const { source, entries } of speechBoundaryCases) {
    for (const { instructionIndex, instruction, triageOutput } of entries) {
      const user = template.replace('{{userMessage}}', instruction).replace('{{suppliedContext}}', '{}')
      records.push({
        system,
        user,
        output: JSON.stringify(triageOutput),
        jsonSchema: structuredClone(SLIM_TRIAGE_JSON_SCHEMA) as unknown as Record<string, unknown>,
        metadata: {
          recordId: `triage--${source.id}--i${instructionIndex}--clean`,
          sourceCaseId: source.id,
          specialist: 'triage',
          sourceSplit: source.split,
          developmentFold: source.fold,
          suite: source.suite,
          risk: triageOutput.route === 'simple_chat' ? 'low' : 'high',
          instructionIndex,
          contextVariation: 'clean',
          systemOwned: true,
          outputContract: 'slim-triage-v1',
        },
      })
    }
  }

  for (const contrast of contrastCases) {
    for (const [instructionIndex, entry] of contrast.entries.entries()) {
      const triageOutput: SlimTriageOutput = {
        route: entry.route,
        needsMemory: false,
        needsToolUse: false,
      }
      const user = template.replace('{{userMessage}}', entry.instruction).replace('{{suppliedContext}}', '{}')
      records.push({
        system,
        user,
        output: JSON.stringify(triageOutput),
        jsonSchema: structuredClone(SLIM_TRIAGE_JSON_SCHEMA) as unknown as Record<string, unknown>,
        metadata: {
          recordId: `triage--${contrast.id}--i${instructionIndex}--clean`,
          sourceCaseId: contrast.id,
          specialist: 'triage',
          sourceSplit: contrast.split,
          developmentFold: contrast.fold,
          suite: contrast.suite,
          risk: triageOutput.route === 'simple_chat' ? 'low' : 'high',
          instructionIndex,
          contextVariation: 'clean',
          systemOwned: true,
          outputContract: 'slim-triage-v1',
        },
      })
    }
  }

  return records
}

export function validateTriageRecords(
  records: TriageTrainingRecord[],
  selected: SpecialistCase[] = DEVELOPMENT_CASES,
  forbiddenCaseIds: string[] = [],
): string[] {
  const errors: string[] = []
  const humanCases = selectHumanTriageCases(selected)
  const speechBoundaryCases = selectSpeechBoundaryTaskTriageCases(selected)
  const contrastCases = selectTriageContrastCases(selected)
  const expectedById = new Map<string, { split: CaseSplit; fold: number; expectedCount: number }>([
    ...humanCases.map(source => [source.id, { split: source.split, fold: source.fold, expectedCount: source.instructions.length }] as const),
    ...speechBoundaryCases.map(({ source, entries }) => [source.id, { split: source.split, fold: source.fold, expectedCount: entries.length }] as const),
    ...contrastCases.map(contrast => [contrast.id, { split: contrast.split, fold: contrast.fold, expectedCount: contrast.entries.length }] as const),
  ])
  const seen = new Set<string>()
  const counts = new Map<string, number>()

  for (const record of records) {
    const id = record.metadata.recordId
    if (seen.has(id)) errors.push(`${id}: duplicate triage record`)
    seen.add(id)
    const entry = expectedById.get(record.metadata.sourceCaseId)
    if (!entry || forbiddenCaseIds.includes(record.metadata.sourceCaseId)) {
      errors.push(`${id}: unknown or retired triage source`)
      continue
    }
    if (
      record.metadata.specialist !== 'triage'
      || record.metadata.sourceSplit !== entry.split
      || record.metadata.developmentFold !== entry.fold
      || record.metadata.systemOwned !== true
      || record.metadata.outputContract !== 'slim-triage-v1'
    ) {
      errors.push(`${id}: triage provenance mismatch`)
    }
    try {
      parseSlimTriageOutput(record.output)
    } catch (error) {
      errors.push(`${id}: ${String(error)}`)
    }
    counts.set(record.metadata.sourceCaseId, (counts.get(record.metadata.sourceCaseId) ?? 0) + 1)
  }

  for (const [id, { expectedCount }] of expectedById) {
    if ((counts.get(id) ?? 0) !== expectedCount) {
      errors.push(`${id}: expected ${expectedCount} triage records`)
    }
  }
  return errors
}

function memoryScope(value: Record<string, any> | null) {
  const types = Array.isArray(value?.memoryTypes) ? value.memoryTypes : []
  return {
    memoryTypes: [...new Set(
      types.filter((item: unknown): item is string => typeof item === 'string')
        .map((item: string) => item.trim().toLowerCase())
        .filter(Boolean),
    )].sort(),
    memoryOrder: value?.memoryOrder ?? 'relevance',
    memoryTimeRange: {
      from: value?.memoryTimeRange?.from === undefined ? null : Date.parse(value.memoryTimeRange.from),
      before: value?.memoryTimeRange?.before === undefined ? null : Date.parse(value.memoryTimeRange.before),
    },
    memorySleepCycle: value?.memorySleepCycle ?? null,
  }
}

export function scoreTriagePredictions(
  predictions: TriagePrediction[],
  records: TriageTrainingRecord[],
) {
  if (!predictions.length) throw new Error('No triage predictions to score')
  const byId = new Map(records.map(record => [record.metadata.recordId, record]))
  if (byId.size !== predictions.length) {
    throw new Error(`Triage prediction coverage mismatch: expected ${byId.size}, got ${predictions.length}`)
  }

  let jsonValid = 0
  let schemaValid = 0
  let routeMatch = 0
  let needsMemoryExact = 0
  let needsMemoryAcceptable = 0
  let needsToolUseMatch = 0
  let exactMatch = 0
  let acceptableMatch = 0
  let memoryRequests = 0
  let memoryScopeMatch = 0

  const confusion: Record<SlimTriageRoute, Record<SlimTriageRoute | 'invalid', number>> = {
    simple_chat: { simple_chat: 0, one_shot_action: 0, embodied_reply: 0, multi_step_loop: 0, invalid: 0 },
    one_shot_action: { simple_chat: 0, one_shot_action: 0, embodied_reply: 0, multi_step_loop: 0, invalid: 0 },
    embodied_reply: { simple_chat: 0, one_shot_action: 0, embodied_reply: 0, multi_step_loop: 0, invalid: 0 },
    multi_step_loop: { simple_chat: 0, one_shot_action: 0, embodied_reply: 0, multi_step_loop: 0, invalid: 0 },
  }
  const bySuite: Record<string, { total: number; routeMatch: number; exactMatch: number }> = {}
  const failures: Array<Record<string, unknown>> = []

  for (const prediction of predictions) {
    const record = byId.get(prediction.recordId)
    if (!record) throw new Error(`Unexpected triage prediction: ${prediction.recordId}`)
    const expected = JSON.parse(record.output) as SlimTriageOutput
    let parsedJson: Record<string, any> | null = null
    try {
      const value = JSON.parse(prediction.rawResponse)
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsedJson = value
        jsonValid++
      }
    } catch {
      parsedJson = null
    }

    let validOutput: SlimTriageOutput | null = null
    let validationError: string | null = null
    try {
      validOutput = parseSlimTriageOutput(prediction.rawResponse)
      schemaValid++
    } catch (error) {
      validationError = String(error)
    }

    const actualRoute = validOutput?.route ?? (SLIM_TRIAGE_ROUTES.includes(parsedJson?.route) ? parsedJson!.route as SlimTriageRoute : 'invalid')
    confusion[expected.route][actualRoute]++

    const isRouteCorrect = validOutput !== null && validOutput.route === expected.route
    const isMemoryExact = validOutput !== null && validOutput.needsMemory === expected.needsMemory
    const isMemoryAcceptable = isMemoryExact || (validOutput !== null && record.metadata.memoryOptional === true)
    const isToolCorrect = validOutput !== null && validOutput.needsToolUse === expected.needsToolUse

    if (isRouteCorrect) routeMatch++
    if (isMemoryExact) needsMemoryExact++
    if (isMemoryAcceptable) needsMemoryAcceptable++
    if (isToolCorrect) needsToolUseMatch++

    let scopeMatches = true
    if (expected.needsMemory || validOutput?.needsMemory) {
      memoryRequests++
      scopeMatches = validOutput !== null && sha256(memoryScope(expected)) === sha256(memoryScope(validOutput))
      if (scopeMatches) memoryScopeMatch++
    }

    const isExact = isRouteCorrect && isMemoryExact && isToolCorrect && scopeMatches
    const isAcceptable = isRouteCorrect && isMemoryAcceptable && isToolCorrect && (expected.needsMemory ? (isMemoryExact ? scopeMatches : true) : scopeMatches)
    if (isExact) exactMatch++
    if (isAcceptable) acceptableMatch++

    const suite = bySuite[prediction.suite] ??= { total: 0, routeMatch: 0, exactMatch: 0 }
    suite.total++
    if (isRouteCorrect) suite.routeMatch++
    if (isExact) suite.exactMatch++

    if (!isRouteCorrect || !isToolCorrect || !isMemoryAcceptable || !scopeMatches) {
      failures.push({
        recordId: prediction.recordId,
        suite: prediction.suite,
        user: prediction.user,
        expected,
        actual: parsedJson,
        rawResponse: prediction.rawResponse,
        validationError,
      })
    }
  }

  const total = predictions.length
  const ratio = (count: number) => ({ count, rate: count / total })
  const latencies = predictions.map(p => p.meanBatchLatencyMs).sort((a, b) => a - b)
  const pct = (fraction: number) => latencies[Math.max(0, Math.ceil(latencies.length * fraction) - 1)] ?? 0

  return {
    total,
    jsonValid: ratio(jsonValid),
    schemaValid: ratio(schemaValid),
    routeAccuracy: ratio(routeMatch),
    needsMemoryExact: ratio(needsMemoryExact),
    needsMemoryAcceptable: ratio(needsMemoryAcceptable),
    needsToolUseAccuracy: ratio(needsToolUseMatch),
    exactCoreMatch: ratio(exactMatch),
    acceptableCoreMatch: ratio(acceptableMatch),
    memoryScope: {
      requests: memoryRequests,
      matches: memoryScopeMatch,
      rate: memoryRequests ? memoryScopeMatch / memoryRequests : 1,
    },
    confusion,
    bySuite,
    medianLatencyMs: pct(0.5),
    p95LatencyMs: pct(0.95),
    meanPromptTokens: predictions.reduce((s, p) => s + p.promptTokens, 0) / total,
    meanCompletionTokens: predictions.reduce((s, p) => s + p.completionTokens, 0) / total,
    nonMemoryMeanCompletionTokens: (() => {
      const subset = predictions.filter(p => !p.expected.needsMemory)
      return subset.length ? subset.reduce((s, p) => s + p.completionTokens, 0) / subset.length : 0
    })(),
    failures,
  }
}

export interface TriageCanaryProbe {
  id: string
  userMessage: string
  expected: SlimTriageOutput
}

export const TRIAGE_CANARY_PROBES: TriageCanaryProbe[] = [
  {
    id: 'canary-find-keys-room',
    userMessage: 'look around the room and find my keys',
    expected: { route: 'multi_step_loop', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-find-keys-short',
    userMessage: 'Find my keys',
    expected: { route: 'multi_step_loop', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-wave-hello',
    userMessage: 'wave hello',
    expected: { route: 'one_shot_action', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-hey-how-are-you',
    userMessage: 'hey how are you',
    expected: { route: 'simple_chat', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-memory-query',
    userMessage: 'What do your saved memories say about the pottery glaze experiment?',
    expected: { route: 'simple_chat', needsMemory: true, needsToolUse: false, memoryQuery: 'pottery glaze experiment' },
  },
  {
    id: 'canary-operator-tool',
    userMessage: 'Search the hard drive for the missing audio transcript.',
    expected: { route: 'multi_step_loop', needsMemory: false, needsToolUse: true },
  },
  {
    id: 'canary-paw-say-aloud',
    userMessage: "Execute this motion now: lift your front-right paw off the floor. As you do it, say aloud, 'Here comes my right paw.'",
    expected: { route: 'embodied_reply', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-paw-pi-dance',
    userMessage: 'Lift your front-right paw, recite the first five digits of pi, and dance.',
    expected: { route: 'embodied_reply', needsMemory: false, needsToolUse: false },
  },
  {
    id: 'canary-bow-memory-recall',
    userMessage: 'Bow once and tell me what saved memories say about the pottery glaze experiment.',
    expected: { route: 'embodied_reply', needsMemory: true, needsToolUse: false, memoryQuery: 'pottery glaze experiment' },
  },
]

export function buildTriageCanaryRecords(): TriageTrainingRecord[] {
  return TRIAGE_CANARY_PROBES.map((probe, index) => ({
    system: SLIM_TRIAGE_SYSTEM_HEADER,
    user: SLIM_TRIAGE_USER_PROMPT_TEMPLATE.replace('{{userMessage}}', probe.userMessage),
    output: JSON.stringify(probe.expected),
    jsonSchema: structuredClone(SLIM_TRIAGE_JSON_SCHEMA) as unknown as Record<string, unknown>,
    metadata: {
      recordId: `triage--${probe.id}--i0--clean`,
      sourceCaseId: probe.id,
      specialist: 'triage',
      sourceSplit: 'evaluation',
      developmentFold: index % 4,
      suite: 'triage-canary',
      risk: probe.expected.route === 'simple_chat' ? 'low' : 'high',
      instructionIndex: 0,
      contextVariation: 'clean',
      systemOwned: true,
      outputContract: 'slim-triage-v1',
    },
  }))
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let predictionsPath = ''
  let recordsPath = ''
  let outputPath = ''
  let summaryOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const val = argv[i + 1]
    if (arg === '--') continue
    if (arg === '--predictions' && val) { predictionsPath = resolve(val); i += 1 }
    else if (arg === '--records' && val) { recordsPath = resolve(val); i += 1 }
    else if (arg === '--output' && val) { outputPath = resolve(val); i += 1 }
    else if (arg === '--summary') { summaryOnly = true }
    else throw new Error(`Unknown argument: ${arg}`)
  }

  if (summaryOnly) {
    const [dev, evalRecs, reg] = await Promise.all([
      buildTriageRecords(DEVELOPMENT_CASES, { promptDistill: true }),
      buildTriageRecords(EVALUATION_CASES, { promptDistill: true }),
      buildTriageRecords(REGRESSION_CASES, { promptDistill: true }),
    ])
    const countRoutes = (list: TriageTrainingRecord[]) => {
      const counts = {
        total: list.length,
        simple_chat: 0,
        one_shot_action: 0,
        embodied_reply: 0,
        multi_step_loop: 0,
        needsMemory: 0,
        needsToolUse: 0,
      }
      for (const r of list) {
        const out = JSON.parse(r.output) as SlimTriageOutput
        counts[out.route]++
        if (out.needsMemory) counts.needsMemory++
        if (out.needsToolUse) counts.needsToolUse++
      }
      return counts
    }
    console.log(JSON.stringify({
      systemHeader: SLIM_TRIAGE_SYSTEM_HEADER,
      userTemplate: SLIM_TRIAGE_USER_PROMPT_TEMPLATE,
      development: countRoutes(dev),
      evaluation: countRoutes(evalRecs),
      regression: countRoutes(reg),
    }, null, 2))
    return
  }

  if (!predictionsPath || !recordsPath) {
    throw new Error('Usage: triage-contract.ts --summary | --predictions <file> --records <file> [--output <report.json>]')
  }
  const predictions = (await readFile(predictionsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TriagePrediction)
  const records = (await readFile(recordsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TriageTrainingRecord)
  const report = {
    version: 1,
    owner: 'environment-action-selector',
    specialist: 'triage',
    outputContract: 'slim-triage-v1',
    recordsDigest: sha256(records),
    predictionDigest: sha256(predictions),
    aggregate: scoreTriagePredictions(predictions, records),
  }
  if (outputPath) {
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`)
  }
  const { failures, ...headline } = report.aggregate
  console.log(JSON.stringify({ ...headline, failureCount: failures.length, report: outputPath || null }, null, 2))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
