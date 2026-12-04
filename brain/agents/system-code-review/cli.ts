#!/usr/bin/env npx tsx
import { initGlobalLogger } from '@metahuman/core';
import { parseSystemCodeReviewArgs, runCycle } from './core.js';

async function main() {
  initGlobalLogger('system-code-review');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const parsed = parseSystemCodeReviewArgs(process.argv.slice(2), process.env);
    const result = await runCycle({
      username: parsed.username,
      signal: controller.signal,
      taskBrief: parsed.taskBrief,
    });
    console.log(JSON.stringify(result));
    if (!result.success) process.exitCode = 1;
  } finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
}
void main().catch(error => { console.error(`[system-code-review] Failed: ${error.message}`); process.exitCode = 1; });
