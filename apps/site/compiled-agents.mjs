import path from 'node:path';
import { AGENT_CATALOG_DEFINITIONS } from '@metahuman/core/agent-catalog-definitions';
import { resolveAgentExecutablePath } from '@metahuman/core/agent-executable-resolver';

/** Server and delegated processes share one Rollup module graph and executable version. */
export function compiledAgents(repoRoot) {
  let serverBuild = false;
  let executables;
  const emittedRefs = new Set();
  return [
    {
      name: 'metahuman-compiled-agents-urls',
      apply: 'build',
      enforce: 'pre',
      resolveFileUrl({ referenceId, relativePath }) {
        if (!serverBuild || !emittedRefs.has(referenceId)) return null;
        const spec = relativePath.startsWith('.') ? relativePath : `./${relativePath}`;
        return `new URL(${JSON.stringify(spec)}, import.meta.url).href`;
      },
    },
    {
      name: 'metahuman-compiled-agents',
      apply: 'build',
      enforce: 'post',
      configResolved(config) { serverBuild = Boolean(config.build.ssr); },
      buildStart() {
        if (!serverBuild) return;
        emittedRefs.clear();
        // Keep the public Core barrel as an explicit SSR chunk so Rolldown never
        // merges shared Core modules into an agent CLI chunk or tree-shakes public exports.
        this.emitFile({
          type: 'chunk',
          id: path.join(repoRoot, 'packages/core/src/index.ts'),
          fileName: 'chunks/index_core.mjs',
          preserveSignature: 'strict',
        });
        const entries = new Map();
        const emit = (source, name) => {
          if (!entries.has(source)) {
            const ref = this.emitFile({
              type: 'chunk', id: source, fileName: `agents/${name}.mjs`,
              preserveSignature: 'strict',
            });
            entries.set(source, ref);
            emittedRefs.add(ref);
          }
          return `import.meta.ROLLUP_FILE_URL_${entries.get(source)}`;
        };
        const urls = new Map();
        urls.set('$bootstrap', emit(path.join(repoRoot, 'packages/core/src/agents/agent-bootstrap.ts'), 'bootstrap'));
        for (const [id, definition] of Object.entries(AGENT_CATALOG_DEFINITIONS)) {
          const source = resolveAgentExecutablePath(id);
          if (!source) continue;
          const url = emit(source, id);
          urls.set(id, url);
          if (definition.sourceId) urls.set(definition.sourceId, url);
        }
        executables = `{${[...urls].map(([id, url]) => `${JSON.stringify(id)}:${url}`).join(',')}}`;
      },
      transform(code, id) {
        if (!serverBuild || id !== path.join(repoRoot, 'packages/core/src/agents/agent-executable-resolver.ts')) return;
        return { code: code.replaceAll('__METAHUMAN_AGENT_EXECUTABLES__', executables), map: null };
      },
      generateBundle(_options, bundle) {
        if (!serverBuild) return;
        const agentsRoot = `${path.join(repoRoot, 'brain/agents')}${path.sep}`;
        const bootstrapSource = path.join(repoRoot, 'packages/core/src/agents/agent-bootstrap.ts');
        const isAgentModuleId = (rawId) => {
          const cleanId = rawId.split('?', 1)[0];
          const resolvedId = path.isAbsolute(cleanId) ? cleanId : path.resolve(repoRoot, cleanId);
          return resolvedId.startsWith(agentsRoot) || resolvedId === bootstrapSource;
        };
        const getModuleIds = (chunk) => (
          Array.isArray(chunk.moduleIds) && chunk.moduleIds.length > 0
            ? chunk.moduleIds
            : Object.keys(chunk.modules ?? {})
        );
        const resolveImportFileName = (fromFileName, spec) => (
          spec.startsWith('.')
            ? path.posix.normalize(path.posix.join(path.posix.dirname(fromFileName), spec))
            : spec
        );

        const chunks = Object.values(bundle).filter((item) => item.type === 'chunk');
        const agentOwnedChunks = new Set();
        let sawBootstrapModule = false;
        let sawAgentModule = false;
        for (const chunk of chunks) {
          const moduleIds = getModuleIds(chunk);
          if (chunk.fileName.startsWith('agents/')) {
            for (const rawId of moduleIds) {
              const cleanId = rawId.split('?', 1)[0];
              const resolvedId = path.isAbsolute(cleanId) ? cleanId : path.resolve(repoRoot, cleanId);
              if (resolvedId === bootstrapSource) sawBootstrapModule = true;
              if (resolvedId.startsWith(agentsRoot)) sawAgentModule = true;
            }
          }
          if (chunk.fileName.startsWith('agents/') || moduleIds.some(isAgentModuleId)) {
            agentOwnedChunks.add(chunk.fileName);
          }
        }
        if (!sawBootstrapModule || !sawAgentModule) {
          throw new Error(
            'Compiled agent isolation guard could not verify agent module IDs in emitted agents/*.mjs chunks.',
          );
        }

        const violations = [];
        for (const chunk of chunks) {
          if (chunk.fileName.startsWith('agents/')) continue;
          const leakedModules = getModuleIds(chunk).filter(isAgentModuleId);
          if (leakedModules.length > 0) {
            violations.push(
              `${chunk.fileName} bundles agent module(s): ${leakedModules.join(', ')}`,
            );
          }
          const badImports = [
            ...(chunk.imports ?? []),
            ...(chunk.dynamicImports ?? []),
          ]
            .map((spec) => resolveImportFileName(chunk.fileName, spec))
            .filter((target) => target.startsWith('agents/') || agentOwnedChunks.has(target));
          if (badImports.length > 0) {
            violations.push(
              `${chunk.fileName} imports agent chunk(s): ${badImports.join(', ')}`,
            );
          }
        }

        if (violations.length > 0) {
          throw new Error(
            `Compiled agent isolation violated — server/Core chunks must not bundle or import brain/agents/** or agent-bootstrap.ts:\n- ${violations.join('\n- ')}`,
          );
        }
      },
    },
  ];
}
