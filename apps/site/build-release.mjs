import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_MAX_RETAINED_RELEASES = 3;

async function activeReleaseDirs(releasesDir) {
  const active = new Set();
  if (process.platform !== 'linux') return active;
  const prefix = `${releasesDir}${path.sep}`;
  let pids;
  try {
    pids = await readdir('/proc');
  } catch {
    return active;
  }
  await Promise.all(pids.map(async pid => {
    if (!/^\d+$/.test(pid)) return;
    try {
      const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8');
      const idx = cmdline.indexOf(prefix);
      if (idx === -1) return;
      const tail = cmdline.slice(idx + prefix.length);
      const name = tail.split(/[\/\0]/, 1)[0];
      if (name) active.add(path.join(releasesDir, name));
    } catch {
      // Process exited or unreadable.
    }
  }));
  return active;
}

export async function pruneOldReleases(releasesDir, keepPaths = [], maxRetained = DEFAULT_MAX_RETAINED_RELEASES) {
  let names;
  try {
    names = await readdir(releasesDir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const entries = (await Promise.all(names.map(async name => {
    const fullPath = path.join(releasesDir, name);
    try {
      const info = await stat(fullPath);
      return { name, fullPath, mtimeMs: info.mtimeMs };
    } catch {
      return null;
    }
  }))).filter(Boolean);

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const protectedPaths = new Set([
    ...keepPaths.map(p => path.resolve(p)),
    ...(await activeReleaseDirs(path.resolve(releasesDir))),
  ]);

  const retained = new Set();
  for (const entry of entries) {
    if (protectedPaths.has(path.resolve(entry.fullPath)) || retained.size < maxRetained) {
      retained.add(entry.fullPath);
    }
  }

  const removed = [];
  for (const entry of entries) {
    if (retained.has(entry.fullPath)) continue;
    await rm(entry.fullPath, { recursive: true, force: true });
    removed.push(entry.fullPath);
  }
  return removed;
}

/** Compile separately; running servers and workers retain their original files. */
export async function buildRelease(site, compile, options = {}) {
  const releases = path.join(site, 'build/releases');
  const release = path.join(releases, randomUUID());
  const selected = path.join(site, 'dist');
  const next = path.join(site, `.dist-${randomUUID()}`);
  await mkdir(release, { recursive: true });
  try {
    await compile(pathToFileURL(`${release}/`));
  } catch (error) {
    await rm(release, { recursive: true, force: true });
    throw error;
  }
  // Preserve the pre-release layout once. Activation restarts that older server;
  // subsequent processes resolve the selected release before importing modules.
  const current = await lstat(selected).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const previous = current && !current.isSymbolicLink()
    ? path.join(releases, `previous-${randomUUID()}`) : null;
  let displaced = false;
  try {
    await symlink(path.relative(site, release), next, 'dir');
    if (previous) {
      await rename(selected, previous);
      displaced = true;
    }
    await rename(next, selected);
  } catch (error) {
    await rm(next, { force: true });
    if (displaced) await rename(previous, selected);
    await rm(release, { recursive: true, force: true });
    throw error;
  }
  const keepPaths = [release, ...(previous ? [previous] : [])];
  const maxRetained = options.maxRetained ?? DEFAULT_MAX_RETAINED_RELEASES;
  const pruned = await pruneOldReleases(releases, keepPaths, maxRetained);
  if (pruned.length > 0) {
    console.log(`Pruned ${pruned.length} old site release(s)`);
  }
  console.log(`Site release: ${release}`);
  return release;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { build } = await import('astro');
  const site = path.dirname(fileURLToPath(import.meta.url));
  await buildRelease(site, outDir => build({ root: site, outDir: fileURLToPath(outDir) }));
}
