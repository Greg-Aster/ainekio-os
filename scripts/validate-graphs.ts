#!/usr/bin/env tsx
/**
 * Validate all cognitive graphs
 *
 * This script validates all .json files in etc/cognitive-graphs/
 * (and etc/cognitive-graphs/custom/ when present) to ensure they
 * conform to the schema and have valid cognitiveMode values.
 *
 * Run: pnpm tsx scripts/validate-graphs.ts
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSvelteFlowGraph } from '../packages/core/src/graph/cognitive-graph-schema.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GRAPHS_DIR = path.join(REPO_ROOT, 'etc', 'cognitive-graphs');
const VALID_MODES = ['dual', 'agent', 'emulation', 'environment'];

console.log('🔍 Validating cognitive graphs...\n');

let totalGraphs = 0;
let validGraphs = 0;
const errors: Array<{ file: string; errors: string[] }> = [];

function collectGraphFiles(dir: string, prefix = ''): Array<{ display: string; fullPath: string }> {
  if (!existsSync(dir)) return [];
  const results: Array<{ display: string; fullPath: string }> = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dirent.isFile() && dirent.name.endsWith('.json')) {
      results.push({
        display: prefix ? `${prefix}/${dirent.name}` : dirent.name,
        fullPath: path.join(dir, dirent.name),
      });
    }
  }
  return results.sort((a, b) => a.display.localeCompare(b.display));
}

const files = [
  ...collectGraphFiles(GRAPHS_DIR),
  ...collectGraphFiles(path.join(GRAPHS_DIR, 'custom'), 'custom'),
];

for (const { display: file, fullPath: filePath } of files) {
  totalGraphs++;
  console.log(`Validating: ${file}`);

  try {
    const content = readFileSync(filePath, 'utf-8');
    const graph = JSON.parse(content);

    // Run schema validation
    validateSvelteFlowGraph(graph);

    // Additional checks
    if (graph.cognitiveMode && !VALID_MODES.includes(graph.cognitiveMode)) {
      throw new Error(`Invalid cognitiveMode: "${graph.cognitiveMode}". Must be one of: ${VALID_MODES.join(', ')}, or omit the field for cross-mode graphs.`);
    }

    console.log(`  ✅ Valid (cognitiveMode: ${graph.cognitiveMode || 'not specified'})\n`);
    validGraphs++;
  } catch (error: any) {
    console.log(`  ❌ Invalid\n`);
    if (error.errors) {
      // GraphValidationError
      errors.push({ file, errors: error.errors });
    } else {
      errors.push({ file, errors: [error.message || String(error)] });
    }
  }
}

// Print summary
console.log('\n' + '='.repeat(60));
console.log('VALIDATION SUMMARY');
console.log('='.repeat(60));
console.log(`Total graphs: ${totalGraphs}`);
console.log(`Valid: ${validGraphs}`);
console.log(`Invalid: ${errors.length}`);

if (errors.length > 0) {
  console.log('\n' + '='.repeat(60));
  console.log('ERRORS');
  console.log('='.repeat(60));
  for (const { file, errors: fileErrors } of errors) {
    console.log(`\n${file}:`);
    for (const error of fileErrors) {
      console.log(`  - ${error}`);
    }
  }
  process.exit(1);
}

console.log('\n✅ All graphs are valid!');
process.exit(0);
