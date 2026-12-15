#!/usr/bin/env npx tsx
/**
 * Desire Agent — CLI Entry Point
 *
 * Generates desires from persona goals, tasks, memories, and other sources.
 *
 * Usage:
 *   npx tsx brain/agents/desire-generator/cli.ts [options]
 *
 * Options:
 *   --username <name>  Process specific user
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { initGlobalLogger, audit } from '@metahuman/core';
import { parseDesireGeneratorArgs, runCycle } from './core.js';

async function main() {
  initGlobalLogger('desire-agent');

  try {
    const result = await runCycle(parseDesireGeneratorArgs(process.argv.slice(2)));

    if (result.success) {
      console.log(`[desire-agent] Completed review for ${result.usersProcessed} users; ${result.totalGenerated} creations, increases, or activations. Decreases and archival are recorded in the review report.`);
    } else {
      console.error(`[desire-agent] Failed: ${result.errors.at(-1) || 'Unknown failure'}`);
    }

    process.exit(result.success ? 0 : 1);
  } catch (error) {
    console.error('[desire-agent] Fatal error:', error);

    audit({
      category: 'system',
      level: 'error',
      event: `Desire generator CLI error: ${(error as Error).message}`,
      actor: 'desire-agent',
      details: { error: (error as Error).stack },
    });

    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
