import { parseLoraTrainerArgs, run } from './core.js'

const options = parseLoraTrainerArgs(process.argv.slice(2))
const controller = new AbortController()
process.on('SIGTERM', () => controller.abort(new Error('lora-trainer received SIGTERM')))
process.on('SIGINT', () => controller.abort(new Error('lora-trainer received SIGINT')))

run(options, controller.signal)
  .then(result => {
    console.log(JSON.stringify(result, null, 2))
  })
  .catch(error => {
    console.error('[lora-trainer] Fatal error:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
