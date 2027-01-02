import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type SurfaceViolation = {
  id: string;
  rule: string;
  file: string;
  message: string;
};

export type CorePublicSurfaceLock = {
  version: 1;
  note: string;
  subpaths: Record<string, string[]>;
};

export const CORE_PUBLIC_SURFACE_REL = 'docs/technical/core-public-surface.json';

type ModuleExports = {
  values: Set<string>;
  types: Set<string>;
};

function resolveTsModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const dir = path.dirname(fromFile);
  const stripped = specifier.replace(/\.(?:js|mjs|cjs|ts|mts|cts)$/, '');
  const candidates = [
    path.resolve(dir, specifier),
    `${path.resolve(dir, stripped)}.ts`,
    `${path.resolve(dir, stripped)}.mts`,
    path.resolve(dir, stripped, 'index.ts'),
    path.resolve(dir, specifier, 'index.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && candidate.endsWith('.ts')) return candidate;
    if (existsSync(candidate) && candidate.endsWith('.mts')) return candidate;
  }
  return null;
}

function collectBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) {
      collectBindingIdentifiers(el.name, out);
    }
  }
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function analyzeModule(
  filePath: string,
  cache: Map<string, ModuleExports>,
  visiting: Set<string>,
): ModuleExports {
  const cached = cache.get(filePath);
  if (cached) return cached;
  if (visiting.has(filePath) || !existsSync(filePath)) {
    return { values: new Set(), types: new Set() };
  }

  visiting.add(filePath);
  const values = new Set<string>();
  const types = new Set<string>();
  const localValues = new Set<string>();
  const localTypes = new Set<string>();

  const content = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (stmt.name) {
        localValues.add(stmt.name.text);
        if (hasExportModifier(stmt)) values.add(stmt.name.text);
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        const names = new Set<string>();
        collectBindingIdentifiers(decl.name, names);
        for (const n of names) {
          localValues.add(n);
          if (exported) values.add(n);
        }
      }
    } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      localTypes.add(stmt.name.text);
      if (hasExportModifier(stmt)) types.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const isTypeImport = stmt.importClause.isTypeOnly;
      if (stmt.importClause.name) {
        (isTypeImport ? localTypes : localValues).add(stmt.importClause.name.text);
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        (isTypeImport ? localTypes : localValues).add(bindings.name.text);
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          (isTypeImport || el.isTypeOnly ? localTypes : localValues).add(el.name.text);
        }
      }
    }
  }

  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text
      : null;

    if (stmt.isTypeOnly) continue;

    if (!stmt.exportClause) {
      if (!spec) continue;
      const target = resolveTsModule(filePath, spec);
      if (!target) continue;
      const sub = analyzeModule(target, cache, visiting);
      for (const v of sub.values) values.add(v);
      for (const t of sub.types) types.add(t);
      continue;
    }

    if (ts.isNamespaceExport(stmt.exportClause)) {
      values.add(stmt.exportClause.name.text);
      continue;
    }

    if (ts.isNamedExports(stmt.exportClause)) {
      const target = spec ? resolveTsModule(filePath, spec) : null;
      const sub = target ? analyzeModule(target, cache, visiting) : null;

      for (const el of stmt.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const origName = (el.propertyName ?? el.name).text;
        const exportedName = el.name.text;
        if (sub) {
          if (sub.values.has(origName)) {
            values.add(exportedName);
          } else if (!sub.types.has(origName)) {
            // Re-export from dynamic or external symbol inside target
            values.add(exportedName);
          }
        } else if (spec) {
          // External package re-export
          values.add(exportedName);
        } else {
          if (localValues.has(origName) || !localTypes.has(origName)) {
            values.add(exportedName);
          }
        }
      }
    }
  }

  visiting.delete(filePath);
  const result = { values, types };
  cache.set(filePath, result);
  return result;
}

export function extractCorePublicSurface(rootDir: string): Record<string, string[]> {
  const pkgPath = path.join(rootDir, 'packages/core/package.json');
  if (!existsSync(pkgPath)) return {};
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    exports?: Record<string, string | { import?: string; default?: string; types?: string }>;
  };
  const exportsMap = pkg.exports ?? {};
  const cache = new Map<string, ModuleExports>();
  const subpaths: Record<string, string[]> = {};

  for (const [subpath, target] of Object.entries(exportsMap).sort(([a], [b]) => a.localeCompare(b))) {
    const relTarget = typeof target === 'string'
      ? target
      : (target?.import ?? target?.default ?? null);
    if (!relTarget) continue; // pure type-only subpath
    const absEntry = path.resolve(rootDir, 'packages/core', relTarget);
    if (!existsSync(absEntry)) {
      subpaths[subpath] = [];
      continue;
    }
    const analyzed = analyzeModule(absEntry, cache, new Set());
    subpaths[subpath] = [...analyzed.values].sort((a, b) => a.localeCompare(b));
  }
  return subpaths;
}

export function writeCorePublicSurfaceLock(rootDir: string): CorePublicSurfaceLock {
  const lockPath = path.join(rootDir, CORE_PUBLIC_SURFACE_REL);
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const lock: CorePublicSurfaceLock = {
    version: 1,
    note: 'Owner-locked @metahuman/core runtime public capability surface. Cleanup agents must NEVER delete locked public exports without explicit Installation Owner approval via `./bin/gate lock-surface`.',
    subpaths: extractCorePublicSurface(rootDir),
  };
  const tmp = `${lockPath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  renameSync(tmp, lockPath);
  return lock;
}

export function checkCorePublicSurface(
  rootDir: string,
  options: { checkAddedExports?: boolean } = {},
): SurfaceViolation[] {
  const lockPath = path.join(rootDir, CORE_PUBLIC_SURFACE_REL);
  if (!existsSync(lockPath)) return [];

  const violations: SurfaceViolation[] = [];
  let lock: CorePublicSurfaceLock;
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8')) as CorePublicSurfaceLock;
  } catch (error) {
    return [{
      id: `core-public-surface-invalid:${CORE_PUBLIC_SURFACE_REL}`,
      rule: 'core-public-surface-drift',
      file: CORE_PUBLIC_SURFACE_REL,
      message: `cannot parse ${CORE_PUBLIC_SURFACE_REL}: ${(error as Error).message}`,
    }];
  }

  const current = extractCorePublicSurface(rootDir);

  for (const [subpath, expectedSymbols] of Object.entries(lock.subpaths ?? {})) {
    const pkgName = subpath === '.' ? '@metahuman/core' : `@metahuman/core/${subpath.replace(/^\.\//, '')}`;
    const actualList = current[subpath];
    if (!actualList) {
      const msg = `public subpath "${pkgName}" was removed from packages/core/package.json. Agents must not delete public subpaths without owner approval (\`./bin/gate lock-surface\`).`;
      violations.push({
        id: `core-public-surface-drift:packages/core/package.json:${msg}`,
        rule: 'core-public-surface-drift',
        file: 'packages/core/package.json',
        message: msg,
      });
      continue;
    }
    const actualSet = new Set(actualList);
    for (const sym of expectedSymbols) {
      if (!actualSet.has(sym)) {
        const msg = `protected capability export "${sym}" was deleted from "${pkgName}". Do NOT delete public features during cleanup; restore "${sym}" or obtain explicit owner approval (\`./bin/gate lock-surface\`).`;
        violations.push({
          id: `core-public-surface-drift:packages/core/package.json:${pkgName}#${sym}`,
          rule: 'core-public-surface-drift',
          file: 'packages/core/package.json',
          message: msg,
        });
      }
    }
  }

  if (options.checkAddedExports) {
    for (const [subpath, actualSymbols] of Object.entries(current)) {
      const pkgName = subpath === '.' ? '@metahuman/core' : `@metahuman/core/${subpath.replace(/^\.\//, '')}`;
      const expectedSet = new Set(lock.subpaths?.[subpath] ?? []);
      for (const sym of actualSymbols) {
        if (!expectedSet.has(sym)) {
          const msg = `unapproved new public export "${sym}" added to "${pkgName}". Extend an existing owner cleanly without growing public API sprawl, or authorize via \`./bin/gate lock-surface\`.`;
          violations.push({
            id: `core-public-surface-added:packages/core/package.json:${pkgName}#${sym}`,
            rule: 'core-public-surface-added',
            file: 'packages/core/package.json',
            message: msg,
          });
        }
      }
    }
  }

  return violations.sort((a, b) => a.id.localeCompare(b.id));
}
