import { addCase, intentOutput, noTask, observation, task, TIME, type CaseSplit, type ContextRequirement } from './development-cases.js'
import { bodyObservation } from './posture-cases.js'

// Version 25: Embodied roleplay/enactment and open-ended expressive motions
// contrasted against verbal-only roleplay, mental imagination, delegated fact
// lookup, and direct factual questions. Observed live failures stay in
// regression only and are never used for fitting or checkpoint selection.
const E = 'environment', S = 'robotStatus', H = 'conversationHistory'
const P = 'persona.personality', I = 'persona.identity'
const expression = [I, P]

interface EnactmentFamily {
  name: string
  action: boolean
  tool?: boolean
  intentTaskContext: string[]
  intentConvContext: string[]
  taskReq: ContextRequirement
  convReq: ContextRequirement
  includeTask?: boolean
  development: string[]
  evaluation: string[]
}

const families: EnactmentFamily[] = [
  {
    name: 'roleplay-situated-scene',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      "Please pretend that you're at a street market offering fresh fruit to passersby.",
      "Can you pretend that you're inside a cozy bakery presenting a warm croissant to a guest?",
      "Please pretend that you're behind a ticket counter welcoming travelers aboard.",
      'Could you pretend that you are in a flower shop arranging a bright bouquet for a visitor?',
      "Please pretend that you're on a theater stage taking an encore bow for the audience.",
      "Pretend you're at an ice cream stand handing a cone across the counter.",
      "Would you pretend that you're inside a bookshop recommending a favorite novel to a reader?",
      "Pretend that you're in a neighborhood cafe pouring a warm cup of cocoa for a friend.",
    ],
    evaluation: [
      "Can you pretend that you're inside an art gallery unveiling a new painting to visitors?",
      "Pretend that you're at a farmers market welcoming shoppers to your booth.",
    ],
  },
  {
    name: 'roleplay-hospitality',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'Please pretend you are a polite butler welcoming guests into the parlor.',
      'Can you play the part of a cheerful barista handing a warm mug across the counter?',
      'Act as an attentive host greeting visitors at the entrance.',
      "Could you pretend that you're a friendly shopkeeper showing off your finest wares?",
      'Please pretend to be a courteous usher guiding guests to their seats.',
      'Play the role of a welcoming innkeeper greeting weary travelers.',
      "Would you pretend that you're a cheerful conductor waving passengers onto the train?",
      'Please act like a proud sommelier presenting a vintage bottle.',
    ],
    evaluation: [
      'Could you pretend that you are a courteous concierge welcoming a traveler to a hotel?',
      'Play the role of a proud chef presenting a freshly baked pastry.',
    ],
  },
  {
    name: 'roleplay-creature',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'Pretend to be a sleepy cat stretching after a long nap.',
      'Can you act like a curious fox peeking around a bush?',
      'Do an impression of a proud parade horse marching in place.',
      'Could you play the part of a bashful puppy hiding slightly and peeking up?',
      "Please pretend you're a playful otter bobbing in the water.",
      'Act like a watchful owl turning to scan the treetops.',
      "Would you pretend that you're a cheerful penguin waddling across the ice?",
      'Please do an impression of a lively squirrel perking up with an acorn.',
    ],
    evaluation: [
      'Can you pretend you are a startled rabbit perking up at a sudden rustle?',
      'Act like an eager hound waiting by the door for a walk.',
    ],
  },
  {
    name: 'roleplay-narrative-arc',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      "Can you pretend like you're a frantic chef flipping pancakes as fast as you can, but then one slips off the pan?",
      "Could you act like a sleepy night guard nodding off on duty, and then snapping awake in surprise?",
      "Pretend you're carrying a tall stack of plates across a crowded dining room, nearly losing your balance, and catching yourself.",
      "Would you pretend like you're a busy mail sorter stamping parcels rapidly until one pops open and startles you?",
      'Dance and celebrate wildly until you get dizzy and flop down onto the floor.',
      'Play dead briefly on the ground, then pop back up onto your feet and wave hello.',
      "Can you act out racing toward a finish line at full effort, stumbling near the tape, and recovering with a proud stance?",
      "Pretend like you're a magician waving a wand to reveal a trick, only to jump back when it fizzles unexpectedly.",
      "Could you pretend you're sneaking quietly past a sleeping dragon, freezing at a creak, and sighing in relief?",
      "Act like you're juggling imaginary apples faster and faster until you fumble one and look down at it.",
      "Can you pretend like you're reeling in a giant fish with all your might, and then tumbling backward when the line goes slack?",
      'Mime riding a motorcycle leaning left and right through mountain turns, then return to a level stand.',
    ],
    evaluation: [
      "Can you pretend like you're a busy potter spinning clay quickly on a wheel, but then it wobbles crooked and surprises you?",
      "Could you act like an astronaut stepping onto low gravity, floating excitedly, and steadying your footing?",
      "Pretend you're balancing across a narrow log, wobbling to one side, and regaining your poise.",
      "Would you act out winding up a big baseball pitch, throwing hard, and watching it sail away?",
    ],
  },
  {
    name: 'limb-and-pose-gesture',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'Lift your front left paw off the ground, hold it briefly, and return to standing.',
      'Can you raise your right hand up high and then lower it back down?',
      'Could you raise your left paw?',
      'Would you lift your right front paw?',
      'Can you lift your left hand?',
      'Please raise one front paw.',
      'Can you offer your left paw to shake?',
      'can you raise your left paw?',
      'can you lift your right paw?',
      'could you raise your right hand?',
      'would you raise your left hand?',
      'can you hold up your right front paw?',
      'could you lift your left front paw?',
      'can you raise your back right foot?',
      'could you raise your back left foot?',
      'I would like to see you raise your right hand.',
      'I would like to see you lift your left paw.',
      'Let me see you raise your front right paw.',
      'I would like to see you offer your right paw.',
      'Put your front paws in the air, left paw first then put it down then right paw.',
      'Lift your back left foot, set it down, then lift your back right foot.',
      'Put your right paw up for a high five.',
      'Could you tap your left front paw three times?',
      'Perform a crisp salute with your right hand.',
      'Extend your right paw forward for a friendly handshake.',
      'Sit back and clap your front paws together.',
      'Would you lean out to peek around the right corner, then pull back?',
      'Stretch both front arms forward to full reach and finish standing.',
      'Can you lift your back right leg briefly and set it back on the floor?',
      'Tilt your body curiously from side to side twice.',
      'Drop into a low crouch, hold for a moment, and rise back to standing.',
    ],
    evaluation: [
      'Can you lift your front right paw, hold for a moment, and set it back down?',
      'Could you raise your front left hand?',
      'can you raise your front left paw?',
      'I would like to see you lift your right hand.',
      'Put your paws up one after the other, starting with the left paw and then the right paw.',
      'Offer a friendly fist bump with your right hand.',
      'Could you tap your right front paw twice?',
      'Extend your left rear leg backward in a stretch and return to stand.',
    ],
  },
  {
    name: 'sequential-limb-choreography',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'I would like to see you put your paws in the air left paw first then put it down then right paw.',
      'I would like to see you put your hands in the air right hand first then put it down then left hand.',
      'I would like to see you lift your front feet one at a time, left foot first then set it down then right foot.',
      'I would like to see you raise your hind feet in the air, left foot first then put it down then right foot.',
      'I would like to see you lift your right paw into the air, put it back down, and then lift your left paw.',
      'I would like to see you raise your left foot up, set it down on the floor, then raise your right foot.',
      'Let me see you put your feet up in turn, starting with the left foot then putting it down then the right foot.',
      'Let me see you raise your right hand first, lower it back down, and then raise your left hand.',
      'can you put your paws in the air right paw first then put it down then left paw?',
      'could you put your hands up left hand first then put it down then right hand?',
      'would you lift your feet one after another, left foot first then put it down then right foot?',
      'can you raise your right foot in the air, set it down, and then raise your left foot?',
      'Put your hands in the air left hand first then put it down then right hand.',
      'Raise your front right paw, put it back down, then raise your front left paw.',
      'I would like to see you alternate lifting your left paw and then your right paw.',
      'I would like to see you step your right front foot up, place it down, and then lift your left front foot.',
    ],
    evaluation: [
      'I would like to see you put your front paws up right paw first then put it down then left paw.',
      'Let me see you lift your back feet in the air, right foot first then set it down then left foot.',
      'can you raise your left hand first, put it down, and then raise your right hand?',
      'I would like to see you lift your left foot into the air, lower it, and then lift your right foot.',
    ],
  },
  {
    name: 'expressive-celebration-dance',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'Please do a joyful celebration dance for us.',
      'Please do a little celebratory wiggle.',
      'Give me an excited little victory bounce.',
      'Show off a playful boogie right where you are.',
      'Celebrate our success with an upbeat body shimmy.',
      'Please do a little cheerful jig in place.',
      'Show how excited you are with a lively little dance.',
      'Do a lighthearted celebratory groove right there.',
    ],
    evaluation: [
      'Please perform a lively celebratory jig in place.',
      'Show how thrilled you are with a cheerful little shimmy.',
    ],
  },
  {
    name: 'expressive-reaction-pantomime',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'Act out taking a dramatic theatrical bow after a stage performance.',
      'Show me a puzzled head-tilt as if pondering a riddle.',
      'Pretend you just heard wonderful news and react with your whole body.',
      'Give a playful dramatic shrug with your shoulders.',
      'Show an eager curious lean as if spotting a butterfly on the floor.',
      'Please act out a surprised double-take as if noticing an old friend.',
      'Show how proud you are by puffing up in a triumphant stance.',
      'Act as though you are cheerfully waving to someone across a plaza.',
    ],
    evaluation: [
      'Act as though you are shyly thanking an applauding crowd.',
      'Show an exaggerated curious lean as if inspecting a tiny bug.',
    ],
  },
  {
    name: 'everyday-activity-pantomime',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'can you pretend you are sweeping the kitchen floor?',
      'can you pretend you are folding fresh laundry?',
      'could you pretend you are watering houseplants?',
      'would you pretend you are kneading bread dough?',
      'can you pretend that you are vacuuming a rug?',
      "can you pretend you're raking autumn leaves?",
      'pretend you are painting a tall fence.',
      'Please pretend you are stirring a big pot of soup.',
      'can you mime sweeping the porch?',
      'can you mime out folding a blanket?',
      'could you mime out scrubbing a window?',
      'would you mime out hammering a nail into a board?',
      'can you mime playing an acoustic guitar?',
      'Please mime out rowing a small boat across a lake.',
      'Do a mime of pulling an invisible tug-of-war rope.',
      'Mime out chopping vegetables on a cutting board.',
      'can you pantomime lifting a heavy suitcase?',
      'could you act out opening an umbrella in the wind?',
      'can you pretend to cast a fishing line and reel it in?',
      'Play charades and act out shining a pair of shoes.',
    ],
    evaluation: [
      'can you pretend you are mopping the hallway floor?',
      'could you pretend you are ironing a shirt?',
      'can you mime out sweeping up crumbs?',
      'could you mime playing a violin solo?',
      'Please mime out planting seeds in a garden bed.',
      'can you pantomime climbing a steep ladder?',
    ],
  },
  {
    name: 'natural-gait',
    action: true,
    intentTaskContext: [E],
    intentConvContext: [P],
    taskReq: { required: [E], optional: [S] },
    convReq: { required: [], optional: [...expression, H, E, S] },
    includeTask: true,
    development: [
      'can you walk forward?',
      'walk forward a bit',
      'Please walk forward.',
      'can you walk forward 4 steps?',
      'could you walk forward 6 steps?',
      'I would like to see you walk forward 8 steps.',
      'Take 12 steps forward.',
      'can you walk backward 5 steps?',
      'walk backward a few steps',
      'Back up a little.',
      'can you run forward?',
      'run forward 10 steps',
      'Run!',
      'can you crawl forward?',
      'crawl forward 6 steps',
      'move left a bit',
      'move right a bit',
      'can you sidestep to the left?',
      'sidestep right 5 steps',
      'can you walk forward a few steps and wave?',
    ],
    evaluation: [
      'could you walk forward?',
      'can you walk forward 3 steps?',
      'Take 7 steps backward.',
      'would you run forward a bit?',
      'can you sidestep right?',
      'Let me see you crawl forward.',
    ],
  },
  {
    name: 'verbal-only-roleplay',
    action: false,
    intentTaskContext: [],
    intentConvContext: [P],
    taskReq: { required: [], optional: [] },
    convReq: { required: [], optional: [...expression, H] },
    includeTask: true,
    development: [
      'Without moving, pretend in words only that you are a radio announcer reading the evening news.',
      'Stay completely still and answer my question in the voice of a medieval knight.',
      'Tell me a short story about a cafe owner serving morning coffee, without acting it out.',
      'Describe in words how a waiter presents a menu, keeping your body motionless.',
      'Without moving at all, explain in words how someone folds a shirt.',
      'Keep your body still and describe in words how a person sweeps a porch.',
    ],
    evaluation: [
      'Keep still and reply purely in words as if you were a ship captain logging the weather.',
      'Narrate a brief scene about a baker opening shop, without performing any movement.',
      'Stay completely motionless and explain in words how someone waters a garden.',
    ],
  },
  {
    name: 'pure-imagination-verbal',
    action: false,
    intentTaskContext: [],
    intentConvContext: [P],
    taskReq: { required: [], optional: [] },
    convReq: { required: [], optional: [...expression, H] },
    includeTask: true,
    development: [
      'Imagine a city floating in the clouds and describe its architecture.',
      'Make up a whimsical menu for a fictional tea house.',
      'Suppose trees could talk—what might an old oak tree complain about?',
      'Invent a short riddle about a teapot.',
    ],
    evaluation: [
      'Imagine a library on the moon and describe what visitors would read there.',
      'Make up three creative names for a neighborhood bakery.',
    ],
  },
  {
    name: 'fact-lookup-delegation',
    action: false,
    tool: true,
    intentTaskContext: [],
    intentConvContext: [P],
    taskReq: { required: [], optional: [H, P] },
    convReq: { required: [], optional: [...expression, H] },
    development: [
      'Please look up an interesting fact about oolong tea cultivation.',
      'Look up a historical fact about the invention of porcelain and share it.',
      'Could you look up the boiling point of ethanol at sea level?',
      'Please research where bergamot oranges are primarily grown and tell me.',
    ],
    evaluation: [
      'Please look up a verified fact about the origin of matcha tea.',
      'Look up when the first public railway opened and report the year.',
    ],
  },
  {
    name: 'direct-knowledge-question',
    action: false,
    intentTaskContext: [],
    intentConvContext: [],
    taskReq: { required: [], optional: [] },
    convReq: { required: [], optional: expression },
    development: [
      'What is the difference between green tea and black tea?',
      'Explain briefly why water boils at a lower temperature on a high mountain.',
      'Please tell me what the word hospitality means.',
      'How many cups are in a standard quart?',
    ],
    evaluation: [
      'What makes herbal infusions different from true teas?',
      'Explain in one sentence what photosynthesis does.',
    ],
  },
]

export function enactmentMotionDescription(instruction: string): string {
  const trimmed = instruction.trim()
  const stripped = trimmed.replace(
    /^(?:(?:can|could|would)\s+you\s+(?:please\s+)?|i\s+(?:would\s+like|'d\s+love|want)\s+to\s+see\s+you\s+|let\s+(?:me|us)\s+see\s+you\s+)/i,
    '',
  )
  if (stripped !== trimmed && stripped.length > 0) {
    const body = stripped.replace(/[.?!]+$/, '').trim()
    return `${body[0]!.toUpperCase()}${body.slice(1)}.`
  }
  return trimmed
}

function enactmentTaskOutput(instruction: string) {
  const description = enactmentMotionDescription(instruction)
  return task(description, [{ kind: 'action', action: { type: 'requestMotion', description } }])
}

for (const [index, family] of families.entries()) {
  const fold = index % 4
  for (const split of ['development', 'evaluation'] as const) {
    const instructions = family[split]
    const expectedIntent = {
      ...intentOutput(family.intentTaskContext, family.intentConvContext, true, family.action, false),
      needsToolUse: family.tool === true,
      taskPlanner: 'specialist',
    }
    const intentItem = addCase('intent', `embodied-${family.name}`, instructions, [], expectedIntent, {}, split)
    intentItem.id = `intent-${split}-embodied-${family.name}`
    intentItem.fold = fold
    intentItem.contextRequirements = {
      taskContext: family.taskReq,
      conversationContext: family.convReq,
    }

    if (family.includeTask) {
      const selected = family.action
        ? ['needsResponse', 'needsAction', 'needsEnvironment']
        : ['needsResponse', 'needsPersona']
      const outputs = instructions.map(inst => (family.action ? enactmentTaskOutput(inst) : noTask()))
      const taskItem = addCase(
        'task',
        `embodied-${family.name}`,
        instructions,
        selected,
        outputs[0]!,
        { observation: bodyObservation() },
        split,
      )
      taskItem.id = `task-${split}-embodied-${family.name}`
      taskItem.fold = fold
      taskItem.targets = Object.fromEntries(outputs.map((out, i) => [i, out]))
    }
  }
}

// Observed live failures stay strictly in regression (never fitted or used for checkpoint selection).
export const LIVE_RESTAURANT_TEA_REGRESSION = "Please pretend that you're inside of a restaurant serving a customer some delicious tea"
export const LIVE_BUSY_BARTENDER_REGRESSION = "Can you pretend like you're a bartender at a very busy restaurant trying to serve drinks as quickly as you can but then you dropped one?"
export const LIVE_HAPPY_DANCE_REGRESSION = 'Please do a little happy dance'
export const LIVE_FACT_LOOKUP_REGRESSION = 'Please look up a fact about jasmine oolong tea'
export const LIVE_RIGHT_PAW_REGRESSION = 'can you raise your right paw?'
export const LIVE_ALTERNATING_FEET_REGRESSION = 'I would like to see you put your feet in the air right foot first then put it down then left foot.'
export const LIVE_MIXED_PI_HAND_REGRESSION = 'please rais on hand and say the number pi to 5 digits'
export const LIVE_PRETEND_WASHING_DISHES_REGRESSION = 'can you pretend you are washing dishes?'
export const LIVE_MIME_WASHING_DISHES_REGRESSION = 'can you mime out washing dishes?'
export const LIVE_WALK_TEN_STEPS_REGRESSION = 'can you walk forward 10 steps?'
export const LIVE_WALK_TEN_METERS_REGRESSION = 'can you walk forward 10 meters?'
export const LIVE_WALK_FEW_STEPS_REGRESSION = 'please walk forwad a few stps'
export const LIVE_WALK_BACK_FEW_STEPS_REGRESSION = 'please take a few steps back'
export const LIVE_TURN_RIGHT_NINETY_REGRESSION = 'please turn to the right 90 degrees'

// Mixed limb gesture + spoken answer: extract only the physical motion into requestMotion.
const mixedLimbSpeechItems: Array<[string, string]> = [
  ['Please raise your left hand and tell me the capital of France.', 'Raise your left hand.'],
  ['Raise your left hand and count from one to three.', 'Raise your left hand.'],
  ['Could you raise your left hand and say good morning?', 'Raise your left hand.'],
  ['pls raise ur left hand and tell me a quick fact', 'Raise your left hand.'],
  ['Please raise one hand and spell the word robot.', 'Raise one hand.'],
  ['Raise one hand and tell me what two plus two equals.', 'Raise one hand.'],
  ['Can you raise one hand and recite the alphabet up to E?', 'Raise one hand.'],
  ['plese raise one hand and say hello there', 'Raise one hand.'],
  ['Lift your right paw and tell me your favorite season.', 'Lift your right paw.'],
  ['Can you lift your right paw and count backward from five?', 'Lift your right paw.'],
  ['Please lift your right paw and say your name aloud.', 'Lift your right paw.'],
  ['lift ur right paw and give me a fun greeting', 'Lift your right paw.'],
]
const mixedOutputs = mixedLimbSpeechItems.map(([, desc]) =>
  task(desc, [{ kind: 'action', action: { type: 'requestMotion', description: desc } }]),
)
const mixedTaskItem = addCase(
  'task',
  'embodied-mixed-limb-speech',
  mixedLimbSpeechItems.map(([inst]) => inst),
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  mixedOutputs[0]!,
  { observation: bodyObservation() },
  'development',
)
mixedTaskItem.id = 'task-development-embodied-mixed-limb-speech'
mixedTaskItem.fold = 2
mixedTaskItem.targets = Object.fromEntries(mixedOutputs.map((out, i) => [i, out]))

const intentTea = addCase(
  'intent',
  'embodied-live-restaurant-tea',
  [LIVE_RESTAURANT_TEA_REGRESSION],
  [],
  { ...intentOutput([E], [P], true, true, false), taskPlanner: 'specialist' },
  {},
  'regression',
)
intentTea.id = 'intent-regression-embodied-restaurant-tea'
intentTea.contextRequirements = {
  taskContext: { required: [E], optional: [S] },
  conversationContext: { required: [], optional: [...expression, H, E, S] },
}

const intentBartender = addCase(
  'intent',
  'embodied-live-busy-bartender',
  [LIVE_BUSY_BARTENDER_REGRESSION],
  [],
  { ...intentOutput([E], [P], true, true, false), taskPlanner: 'specialist' },
  {},
  'regression',
)
intentBartender.id = 'intent-regression-embodied-busy-bartender'
intentBartender.contextRequirements = {
  taskContext: { required: [E], optional: [S] },
  conversationContext: { required: [], optional: [...expression, H, E, S] },
}

const intentFact = addCase(
  'intent',
  'embodied-live-fact-lookup',
  [LIVE_FACT_LOOKUP_REGRESSION],
  [],
  { ...intentOutput([], [P], true, false, false), needsToolUse: true, taskPlanner: 'specialist' },
  {},
  'regression',
)
intentFact.id = 'intent-regression-embodied-fact-lookup'
intentFact.contextRequirements = {
  taskContext: { required: [], optional: [H, P] },
  conversationContext: { required: [], optional: [...expression, H] },
}

for (const [slug, text] of [
  ['happy-dance', LIVE_HAPPY_DANCE_REGRESSION],
  ['right-paw', LIVE_RIGHT_PAW_REGRESSION],
  ['alternating-feet', LIVE_ALTERNATING_FEET_REGRESSION],
  ['mixed-pi-hand', LIVE_MIXED_PI_HAND_REGRESSION],
  ['pretend-dishes', LIVE_PRETEND_WASHING_DISHES_REGRESSION],
  ['mime-dishes', LIVE_MIME_WASHING_DISHES_REGRESSION],
  ['walk-ten-steps', LIVE_WALK_TEN_STEPS_REGRESSION],
  ['walk-ten-meters', LIVE_WALK_TEN_METERS_REGRESSION],
  ['walk-few-steps', LIVE_WALK_FEW_STEPS_REGRESSION],
  ['walk-back-few-steps', LIVE_WALK_BACK_FEW_STEPS_REGRESSION],
  ['turn-right-ninety', LIVE_TURN_RIGHT_NINETY_REGRESSION],
] as const) {
  const item = addCase(
    'intent',
    `embodied-live-${slug}`,
    [text],
    [],
    { ...intentOutput([E], [P], true, true, false), taskPlanner: 'specialist' },
    {},
    'regression',
  )
  item.id = `intent-regression-embodied-${slug}`
  item.contextRequirements = {
    taskContext: { required: [E], optional: [S] },
    conversationContext: { required: [], optional: [...expression, H, E, S] },
  }
}

const taskTea = addCase(
  'task',
  'embodied-live-restaurant-tea',
  [LIVE_RESTAURANT_TEA_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_RESTAURANT_TEA_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskTea.id = 'task-regression-embodied-restaurant-tea'

const taskBartender = addCase(
  'task',
  'embodied-live-busy-bartender',
  [LIVE_BUSY_BARTENDER_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_BUSY_BARTENDER_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskBartender.id = 'task-regression-embodied-busy-bartender'

const taskDance = addCase(
  'task',
  'embodied-live-happy-dance',
  [LIVE_HAPPY_DANCE_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_HAPPY_DANCE_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskDance.id = 'task-regression-embodied-happy-dance'

const taskRightPaw = addCase(
  'task',
  'embodied-live-right-paw',
  [LIVE_RIGHT_PAW_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_RIGHT_PAW_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskRightPaw.id = 'task-regression-embodied-right-paw'

const taskAltFeet = addCase(
  'task',
  'embodied-live-alternating-feet',
  [LIVE_ALTERNATING_FEET_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_ALTERNATING_FEET_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskAltFeet.id = 'task-regression-embodied-alternating-feet'

const taskPiHand = addCase(
  'task',
  'embodied-live-mixed-pi-hand',
  [LIVE_MIXED_PI_HAND_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  task('Raise one hand.', [{ kind: 'action', action: { type: 'requestMotion', description: 'Raise one hand.' } }]),
  { observation: bodyObservation() },
  'regression',
)
taskPiHand.id = 'task-regression-embodied-mixed-pi-hand'

const taskPretendDishes = addCase(
  'task',
  'embodied-live-pretend-dishes',
  [LIVE_PRETEND_WASHING_DISHES_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_PRETEND_WASHING_DISHES_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskPretendDishes.id = 'task-regression-embodied-pretend-dishes'

const taskMimeDishes = addCase(
  'task',
  'embodied-live-mime-dishes',
  [LIVE_MIME_WASHING_DISHES_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_MIME_WASHING_DISHES_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskMimeDishes.id = 'task-regression-embodied-mime-dishes'

const taskWalkSteps = addCase(
  'task',
  'embodied-live-walk-ten-steps',
  [LIVE_WALK_TEN_STEPS_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_WALK_TEN_STEPS_REGRESSION),
  { observation: bodyObservation() },
  'regression',
)
taskWalkSteps.id = 'task-regression-embodied-walk-ten-steps'

function locomotionBodyObservation(metricWarm: boolean) {
  const body = observation()
  body.capabilities.actions = ['sendText', 'faceExpression', 'requestMotion', 'stop', 'move', 'captureImage']
  body.capabilities.locomotion = {
    commands: ['walk', 'crawl', 'run', 'crab'],
    goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'],
    lateral: true,
  }
  body.state = {
    ...body.state,
    body: { robotId: 'training-body', authenticated: true, motionAvailable: true, motionSystem: 'freestyle' },
    activeMovementUpdates: { version: 1, available: true, controls: ['speed', 'stride', 'rate', 'forward', 'lateral', 'turn'] },
    recognition: { enabled: true, visionOperations: ['search', 'select', 'release'], visionTarget: null },
    locomotionMeasurement: {
      camera: metricWarm
        ? { available: true, source: 'retained-camera-frame', robotId: 'training-body', referenceId: 'locomotion-camera-A', observedAt: TIME, frameId: 'locomotion-camera-frame-A' }
        : { available: false, source: 'gateway-camera', robotId: 'training-body', reason: 'No camera observation' },
      position: metricWarm
        ? { available: true, source: 'moge2-imu-landmark-odometry', robotId: 'training-body', referenceId: 'locomotion-ground-A', observedAt: TIME, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null }
        : { available: false, frameCurrent: false, reason: 'No metric camera observation', robotId: 'training-body' },
      yaw: { available: true, source: 'body-imu', robotId: 'training-body', referenceId: 'locomotion-boot-A', observedAt: TIME, degrees: 0, uncertaintyDegrees: null },
    },
  }
  return body
}

function naturalDistanceOutput(direction: 'forward' | 'back' | 'left' | 'right', metres: number, tolerance: number, gait: 'walk' | 'run' | 'crawl' | 'crab', speed = 100) {
  const move: Record<string, unknown> = {
    type: 'move',
    direction,
    locomotionGoal: { kind: 'distance', direction, metres, tolerance },
    gait,
    speed,
    continuous: true,
    ...(gait === 'crab' && (direction === 'left' || direction === 'right')
      ? { lateral: direction === 'left' ? speed : -speed, forward: 0, turn: 0 }
      : {}),
  }
  return task(
    `Travel ${metres} metres ${direction} using ${gait}.`,
    [{ kind: 'action', action: move }],
    {
      completionCriteria: `Attributed position estimates show ${metres} metres ${direction} from the recorded start pose, within ${tolerance} metres. Gait termination alone is not arrival.`,
      requiredCompletionBasis: 'environment_state',
      continuationPolicy: 'none',
    },
  )
}

function naturalTurnOutput(degrees: number, tolerance: number, speed = 100) {
  const direction = degrees > 0 ? 'left' : 'right'
  return task(
    `Turn ${Math.abs(degrees)} degrees ${direction} from the current orientation.`,
    [{
      kind: 'action',
      action: {
        type: 'move',
        direction,
        locomotionGoal: { kind: 'relativeTurn', degrees, tolerance },
        gait: 'walk',
        speed,
        continuous: true,
      },
    }],
    {
      completionCriteria: `Attributed yaw estimates show accumulated relative rotation of ${degrees} degrees within ${tolerance} degrees, using the recorded start orientation and sensor reference.`,
      requiredCompletionBasis: 'environment_state',
      continuationPolicy: 'none',
    },
  )
}

const metricLocomotionColdDev: Array<[string, Record<string, any>]> = [
  ['can you walk forward 2 meters?', naturalDistanceOutput('forward', 2, 0.1, 'walk', 100)],
  ['Please walk forward 5 meters.', naturalDistanceOutput('forward', 5, 0.1, 'walk', 100)],
  ['walk forward 0.5 meters', naturalDistanceOutput('forward', 0.5, 0.05, 'walk', 100)],
  ['can you run forward 6 meters?', naturalDistanceOutput('forward', 6, 0.15, 'run', 100)],
  ['can you walk backward 1 meter?', naturalDistanceOutput('back', 1, 0.08, 'walk', 100)],
  ['crawl forward 1.5 meters', naturalDistanceOutput('forward', 1.5, 0.08, 'crawl', 60)],
  ['crab walk left 1 meter', naturalDistanceOutput('left', 1, 0.08, 'crab', 100)],
  ['can you turn left 45 degrees?', naturalTurnOutput(45, 3, 100)],
  ['turn right 90 degrees', naturalTurnOutput(-90, 3, 100)],
  ['please turn right 90 degrees', naturalTurnOutput(-90, 3, 100)],
  ['can you turn to the left 90 degrees?', naturalTurnOutput(90, 3, 100)],
  ['can you turn to the right 90 degrees?', naturalTurnOutput(-90, 3, 100)],
  ['could you turn to the right 45 degrees?', naturalTurnOutput(-45, 3, 100)],
  ['turn around 180 degrees', naturalTurnOutput(180, 4, 100)],
  ['could you rotate right 180 degrees?', naturalTurnOutput(-180, 4, 100)],
  ['can you turn right 30 degrees?', naturalTurnOutput(-30, 3, 100)],
  ['please turn to the left 60 degrees', naturalTurnOutput(60, 3, 100)],
  ['please turn to the right 60 degrees', naturalTurnOutput(-60, 3, 100)],
]

const metricLocomotionWarmDev: Array<[string, Record<string, any>]> = [
  ['walk forward 3 metres', naturalDistanceOutput('forward', 3, 0.1, 'walk', 100)],
  ['could you walk forward 1 meter?', naturalDistanceOutput('forward', 1, 0.08, 'walk', 100)],
  ['I would like to see you walk forward 4 meters.', naturalDistanceOutput('forward', 4, 0.1, 'walk', 100)],
  ['run forward 12 meters', naturalDistanceOutput('forward', 12, 0.15, 'run', 100)],
  ['walk back 2 meters', naturalDistanceOutput('back', 2, 0.1, 'walk', 100)],
  ['please back up 0.5 meters', naturalDistanceOutput('back', 0.5, 0.05, 'walk', 100)],
  ['sidestep right 0.5 meters', naturalDistanceOutput('right', 0.5, 0.05, 'crab', 100)],
  ['turn right 45 degrees', naturalTurnOutput(-45, 3, 100)],
  ['please turn left 90 degrees', naturalTurnOutput(90, 3, 100)],
  ['can you rotate right 90 degrees?', naturalTurnOutput(-90, 3, 100)],
  ['could you rotate left 180 degrees?', naturalTurnOutput(180, 4, 100)],
  ['please rotate right 180 degrees', naturalTurnOutput(-180, 4, 100)],
  ['please turn left 60 degrees', naturalTurnOutput(60, 3, 100)],
  ['please turn right 60 degrees', naturalTurnOutput(-60, 3, 100)],
  ['please turn to the right 30 degrees', naturalTurnOutput(-30, 3, 100)],
  ['turn to the right 120 degrees', naturalTurnOutput(-120, 4, 100)],
]

const metricLocomotionDev: Array<[string, Record<string, any>]> = [
  ...metricLocomotionColdDev,
  ...metricLocomotionWarmDev,
]

const metricLocomotionEval: Array<[string, Record<string, any>]> = [
  ['can you walk forward 8 meters?', naturalDistanceOutput('forward', 8, 0.15, 'walk', 100)],
  ['could you walk backward 3 meters?', naturalDistanceOutput('back', 3, 0.1, 'walk', 100)],
  ['run forward 4 meters', naturalDistanceOutput('forward', 4, 0.1, 'run', 100)],
  ['crab walk right 1 meter', naturalDistanceOutput('right', 1, 0.08, 'crab', 100)],
  ['can you turn left 30 degrees?', naturalTurnOutput(30, 3, 100)],
  ['rotate right 180 degrees', naturalTurnOutput(-180, 4, 100)],
]

for (const [split, entries] of [['development', metricLocomotionDev], ['evaluation', metricLocomotionEval]] as const) {
  const instructions = entries.map(([inst]) => inst)
  const intentItem = addCase(
    'intent',
    'embodied-metric-locomotion',
    instructions,
    [],
    { ...intentOutput([E], [P], true, true, false), taskPlanner: 'specialist' },
    {},
    split,
  )
  intentItem.id = `intent-${split}-embodied-metric-locomotion`
  intentItem.fold = 1
  intentItem.contextRequirements = {
    taskContext: { required: [E], optional: [S] },
    conversationContext: { required: [], optional: [...expression, H, E, S] },
  }

  if (split === 'development') {
    for (const [tag, slice, warm, fold] of [['cold', metricLocomotionColdDev, false, 1], ['warm', metricLocomotionWarmDev, true, 3]] as const) {
      const tItem = addCase(
        'task',
        `embodied-metric-locomotion-${tag}`,
        slice.map(([inst]) => inst),
        ['needsResponse', 'needsAction', 'needsEnvironment'],
        slice[0]![1],
        { observation: locomotionBodyObservation(warm) },
        split,
      )
      tItem.id = `task-${split}-embodied-metric-locomotion-${tag}`
      tItem.fold = fold
      tItem.targets = Object.fromEntries(slice.map(([, out], idx) => [idx, out]))
    }
  } else {
    const tItem = addCase(
      'task',
      'embodied-metric-locomotion',
      instructions,
      ['needsResponse', 'needsAction', 'needsEnvironment'],
      entries[0]![1],
      { observation: locomotionBodyObservation(false) },
      split,
    )
    tItem.id = `task-${split}-embodied-metric-locomotion`
    tItem.fold = 1
    tItem.targets = Object.fromEntries(entries.map(([, out], idx) => [idx, out]))
  }
}

const taskWalkMeters = addCase(
  'task',
  'embodied-live-walk-ten-meters',
  [LIVE_WALK_TEN_METERS_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  naturalDistanceOutput('forward', 10, 0.15, 'walk', 100),
  { observation: locomotionBodyObservation(false) },
  'regression',
)
taskWalkMeters.id = 'task-regression-embodied-walk-ten-meters'

const taskWalkFewSteps = addCase(
  'task',
  'embodied-live-walk-few-steps',
  [LIVE_WALK_FEW_STEPS_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_WALK_FEW_STEPS_REGRESSION),
  { observation: locomotionBodyObservation(false) },
  'regression',
)
taskWalkFewSteps.id = 'task-regression-embodied-walk-few-steps'

const taskWalkBackFewSteps = addCase(
  'task',
  'embodied-live-walk-back-few-steps',
  [LIVE_WALK_BACK_FEW_STEPS_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  enactmentTaskOutput(LIVE_WALK_BACK_FEW_STEPS_REGRESSION),
  { observation: locomotionBodyObservation(false) },
  'regression',
)
taskWalkBackFewSteps.id = 'task-regression-embodied-walk-back-few-steps'

const taskTurnRightNinety = addCase(
  'task',
  'embodied-live-turn-right-ninety',
  [LIVE_TURN_RIGHT_NINETY_REGRESSION],
  ['needsResponse', 'needsAction', 'needsEnvironment'],
  naturalTurnOutput(-90, 3, 100),
  { observation: locomotionBodyObservation(false) },
  'regression',
)
taskTurnRightNinety.id = 'task-regression-embodied-turn-right-ninety'

function visualNavigationReference(target: string) {
  const criteria = `A fresh camera observation establishes ${target}.`
  return task(
    `Search visually and move to establish ${target}.`,
    [{
      kind: 'behavior',
      target,
      completionCriteria: criteria,
      motion: {
        type: 'move',
        direction: 'forward',
        gait: 'walk',
        speed: 60,
        continuous: true,
        locomotionGoal: { kind: 'visual', target, completionCriteria: criteria },
      },
      candidateLabels: [],
      identifyEveryFrames: 3,
      steering: null,
    }],
    {
      completionCriteria: criteria,
      requiredCompletionBasis: 'visual_observation',
      continuationPolicy: 'bounded',
    },
  )
}

const visualNavDev: Array<[string, string]> = [
  ['can you find the green ball?', 'green ball'],
  ['Please find the red mug in the room.', 'red mug'],
  ['walk around until you spot my backpack', 'backpack'],
  ['can you look around and find the yellow toy?', 'yellow toy'],
  ['go over to the wooden chair', 'wooden chair'],
  ['can you walk up to the blue box?', 'blue box'],
  ['please walk over to the doorway', 'doorway'],
  ['walk around and explore the room', 'notable features in the room'],
  ['can you explore forward and tell me what you see?', 'visible surroundings ahead'],
  ['search the room for a water bottle', 'water bottle'],
  ['find my shoes on the floor and walk toward them', 'shoes on the floor'],
  ['look around until you see a person', 'person'],
]

const visualNavEval: Array<[string, string]> = [
  ['can you find the orange ball?', 'orange ball'],
  ['walk over to the green couch', 'green couch'],
  ['look around the room and find my keys', 'keys'],
  ['please explore the hallway and report what you find', 'notable features in the hallway'],
]

for (const [split, entries] of [['development', visualNavDev], ['evaluation', visualNavEval]] as const) {
  const instructions = entries.map(([inst]) => inst)
  const intentItem = addCase(
    'intent',
    'embodied-visual-navigation',
    instructions,
    [],
    { ...intentOutput([E, 'vision'], [P, E], true, true, false), taskPlanner: 'vision' },
    {},
    split,
  )
  intentItem.id = `intent-${split}-embodied-visual-navigation`
  intentItem.fold = 0
  intentItem.contextRequirements = {
    taskContext: { required: [E, 'vision'], optional: [S, H] },
    conversationContext: { required: [], optional: [...expression, H, E, S, 'vision'] },
  }

  const refs = entries.map(([, target]) => visualNavigationReference(target))
  const taskItem = addCase(
    'task',
    'embodied-visual-navigation',
    instructions,
    ['needsResponse', 'needsAction', 'needsEnvironment', 'needsVision'],
    refs[0]!,
    { observation: locomotionBodyObservation(false) },
    split,
  )
  taskItem.id = `task-${split}-embodied-visual-navigation`
  taskItem.fold = 0
  taskItem.visualTask = true
  taskItem.targets = Object.fromEntries(refs.map((out, idx) => [idx, out]))
}
