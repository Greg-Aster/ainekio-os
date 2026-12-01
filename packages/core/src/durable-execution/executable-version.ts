import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

declare const __METAHUMAN_EXECUTABLE_HASH__: string | undefined

const sourceHashCache = new Map<string, string>()
const fileDigestCache = new Map<string, { size: number; mtimeMs: number; digest: Buffer }>()

function computeSourceExecutableHash(repoRoot: string): string {
  const hash = createHash('sha256')
  const add = (relative: string) => {
    const filename = path.join(repoRoot, relative)
    const stat = fs.statSync(filename)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(filename).sort()) {
        if (!name.startsWith('.') && name !== 'node_modules' && name !== 'dist') add(path.join(relative, name))
      }
    } else if ((/\.(ts|js|mts|mjs|json)$/.test(relative) && !/\.(spec|test)\./.test(relative)) || relative === 'pnpm-lock.yaml') {
      const cached = fileDigestCache.get(filename)
      let digest: Buffer
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        digest = cached.digest
      } else {
        digest = createHash('sha256').update(fs.readFileSync(filename)).digest()
        fileDigestCache.set(filename, { size: stat.size, mtimeMs: stat.mtimeMs, digest })
      }
      hash.update(relative).update('\0').update(digest).update('\0')
    }
  }
  for (const relative of ['packages/core/src', 'packages/agent-runtime/src', 'packages/core/package.json', 'packages/agent-runtime/package.json', 'pnpm-lock.yaml']) add(relative)
  return hash.digest('hex')
}

/** Shared by source workers and the bundled Site build, including imported node helpers. */
export function sourceExecutableHash(repoRoot: string, options?: { fresh?: boolean }): string {
  const resolved = path.resolve(repoRoot)
  if (!options?.fresh) {
    const cached = sourceHashCache.get(resolved)
    if (cached) return cached
  }
  const computed = computeSourceExecutableHash(resolved)
  sourceHashCache.set(resolved, computed)
  return computed
}

let currentHash: string | undefined
export function executableHash(): string {
  if (typeof __METAHUMAN_EXECUTABLE_HASH__ === 'string') return __METAHUMAN_EXECUTABLE_HASH__
  // Source execution only. Bundled deployments must embed their build's hash.
  if (!import.meta.url.endsWith('.ts')) throw new Error('Bundled graph runtime has no executable version')
  currentHash ??= sourceExecutableHash(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..'))
  return currentHash
}

/** Launch source workers only alongside the runtime built from the same core. */
export function assertExecutableCurrent(repoRoot: string): void {
  const built = executableHash()
  const current = sourceExecutableHash(repoRoot, { fresh: true })
  if (built !== current) {
    throw new Error(`Site runtime ${built.slice(0, 12)} does not match current source ${current.slice(0, 12)}. Rebuild with pnpm --dir apps/site build before starting services.`)
  }
}
