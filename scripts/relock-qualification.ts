#!/usr/bin/env tsx
/**
 * Recompute SHA-256 lock hashes for tests/qualification/*.spec.ts.
 *
 * Owner-only maintenance script:
 *   pnpm qualification:relock
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUAL_DIR = path.join(ROOT, 'tests/qualification');
const LOCK_PATH = path.join(ROOT, 'docs/technical/qualification-lock.json');

const files: Record<string, string> = {};
if (fs.existsSync(QUAL_DIR)) {
  const entries = fs
    .readdirSync(QUAL_DIR)
    .filter(name => /\.(spec|test)\.(ts|mts)$/.test(name))
    .sort();
  for (const name of entries) {
    const rel = `tests/qualification/${name}`;
    const digest = createHash('sha256')
      .update(fs.readFileSync(path.join(ROOT, rel)))
      .digest('hex');
    files[rel] = digest;
  }
}

const manifest = {
  version: 1,
  note: 'Owner-locked qualification test hashes enforced by scripts/check-architecture.ts. Agents must not edit locked qualification tests.',
  files,
};

fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });
fs.writeFileSync(LOCK_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`Locked ${Object.keys(files).length} qualification suite(s) in docs/technical/qualification-lock.json`);
