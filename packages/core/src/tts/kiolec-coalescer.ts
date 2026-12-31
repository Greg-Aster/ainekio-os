import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../storage/path-builder.js';
import { validateKiolec, type KiolecSyllable } from './kiolec-codec.js';

interface Binding {
  open(packet: Buffer, face?: string): { state: object; syllables: KiolecSyllable[]; durationMs: number };
  render(state: object, samples: Int16Array): number;
}

let binding: Binding | undefined;

const KIOLEC_ADAPTER_REL = path.join('packages', 'core', 'src', 'tts', 'kiolec-native.c');

function resolveKiolecWorkspaceRoot(): string {
  if (fs.existsSync(path.join(ROOT, KIOLEC_ADAPTER_REL))) return ROOT;
  for (const start of [path.dirname(fileURLToPath(import.meta.url)), process.cwd()]) {
    let dir = path.resolve(start);
    while (true) {
      if (fs.existsSync(path.join(dir, KIOLEC_ADAPTER_REL))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return ROOT;
}

// Resolve from the workspace source root so bundled server chunks and isolated METAHUMAN_ROOT data dirs never ENOENT.
export function kiolecNative(): Binding {
  if (binding) return binding;
  const workspaceRoot = resolveKiolecWorkspaceRoot();
  const core = process.env.AINEKIO_ROOT
    ? path.resolve(process.env.AINEKIO_ROOT, 'Slave/software/core')
    : path.resolve(workspaceRoot, '../Ainekio/Slave/software/core');
  const adapter = path.join(workspaceRoot, KIOLEC_ADAPTER_REL);
  const source = path.join(core, 'src/kiolec.c');
  const include = path.join(core, 'include');
  const hash = createHash('sha256').update([process.platform, process.arch, process.versions.modules].join('-'));
  for (const file of [adapter, source, path.join(include, 'ainekio/kiolec.h')]) hash.update(fs.readFileSync(file));
  const dir = path.join(workspaceRoot, 'packages/core/build/kiolec');
  const target = path.join(dir, hash.digest('hex') + '.node');
  if (!fs.existsSync(target)) {
    fs.mkdirSync(dir, { recursive: true });
    const temp = fs.mkdtempSync(path.join(dir, 'compile-'));
    try {
      const output = path.join(temp, 'kiolec.node');
      execFileSync('cc', [
        '-std=c11', '-O3', '-fPIC', '-shared', '-Werror=double-promotion',
        '-I', path.resolve(path.dirname(process.execPath), '../include/node'),
        '-I', include, adapter, source, '-lm', '-o', output,
      ]);
      fs.renameSync(output, target);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  binding = createRequire(import.meta.url)(target) as Binding;
  return binding;
}

export function openKiolec(packet: Uint8Array, face?: string) {
  const header = validateKiolec(packet);
  return { header, ...kiolecNative().open(Buffer.from(packet), face) };
}

export function coalesceKiolec(packet: Uint8Array) {
  const { header, syllables, durationMs } = openKiolec(packet);
  return { header, syllables, durationMs };
}

export function kiolecDurationMs(packet: Uint8Array): number {
  return openKiolec(packet).durationMs;
}
