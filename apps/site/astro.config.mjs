import { defineConfig } from 'astro/config';
import svelte from '@astrojs/svelte';
import node from '@astrojs/node';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceExecutableHash } from '@metahuman/core/executable-version';
import { compiledAgents } from './compiled-agents.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const staticUi = process.env.MH_SITE_OUTPUT === 'static';
const staticPages = ['index', 'user-guide'];

// Publish UI shells only. API routes and middleware belong to the local server
// and must never be prerendered here.
function staticUiRoutes() {
  return {
    name: 'metahuman-static-ui',
    hooks: {
      'astro:config:setup': ({ injectRoute }) => {
        for (const page of staticPages) {
          injectRoute({
            pattern: page === 'index' ? '/' : `/${page}`,
            entrypoint: new URL(`./src/pages/${page}.astro`, import.meta.url),
            prerender: true,
          });
        }
      },
    },
  };
}
const exposureMode = process.env.MH_EXPOSURE_MODE === 'shared' ? 'shared' : 'local';
const sharedHosts = (process.env.MH_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);
const allowedHosts = exposureMode === 'shared'
  ? ['localhost', '127.0.0.1', ...sharedHosts]
  : ['localhost', '127.0.0.1'];

/**
 * Custom Vite plugin to externalize @metahuman/core only for CLIENT builds
 * This prevents Node.js code from leaking into browser bundles
 * while allowing normal bundling for SSR builds
 *
 * EXCEPTIONS: the node schemas/types and cognitive graph contract are
 * dependency-free browser contracts shared by the editor and runtime.
 */
function externalizeMetahumanCoreForClient() {
  return {
    name: 'externalize-metahuman-core-for-client',
    enforce: 'pre',
    resolveId(id, _importer, options) {
      // Only externalize for non-SSR (client) builds
      if (!options?.ssr && (id.startsWith('@metahuman/core') || id.startsWith('@metahuman/'))) {
        // Allow the explicit browser-safe contracts to be bundled for client.
        if (id.includes('/nodes/types')
          || id.includes('/cognitive-graph-contract')
          || id.includes('/training-schema') || id.includes('/model-roles')
          || id.includes('/model-defaults')) {
          return null; // Let Vite bundle this normally
        }
        // Return external with empty module to prevent bundling
        return { id, external: true };
      }
      return null;
    },
  };
}

function compiledRuntimeCheck() {
  let serverBuild = false;
  return {
    name: 'metahuman-compiled-runtime-check',
    apply: 'build',
    configResolved(config) { serverBuild = Boolean(config.build.ssr); },
    buildStart() {
      if (serverBuild) {
        this.emitFile({ type: 'chunk', id: path.join(repoRoot, 'scripts/check-site-runtime.ts'), fileName: 'check-runtime.mjs' });
        this.emitFile({ type: 'chunk', id: path.join(__dirname, 'src/server-lifecycle.ts'), fileName: 'server-lifecycle.mjs' });
      }
    },
  };
}

function serverEntryWrapper() {
  let serverDir = '';
  return {
    name: 'metahuman-server-entry-wrapper',
    hooks: {
      'astro:config:done': ({ config }) => {
        serverDir = fileURLToPath(config.build.server);
      },
      'astro:build:done': () => {
        if (!serverDir) return;
        const entryPath = path.join(serverDir, 'entry.mjs');
        const astroEntryPath = path.join(serverDir, 'astro-entry.mjs');
        if (!fs.existsSync(entryPath)) return;
        fs.renameSync(entryPath, astroEntryPath);
        fs.writeFileSync(
          entryPath,
          [
            "const autoStart = process.env.ASTRO_NODE_AUTOSTART !== 'disabled';",
            "process.env.ASTRO_NODE_AUTOSTART = 'disabled';",
            "const astroEntry = await import('./astro-entry.mjs');",
            "const { ensureServerLifecycleStarted, registerServerShutdown } = await import('./server-lifecycle.mjs');",
            "export const handler = astroEntry.handler;",
            "export const options = astroEntry.options;",
            "export const pageMap = astroEntry.pageMap;",
            "export const startServer = astroEntry.startServer;",
            "if (autoStart) {",
            "  void ensureServerLifecycleStarted();",
            "  const instance = startServer();",
            "  registerServerShutdown(instance.server);",
            "}",
            "",
          ].join('\n'),
          'utf8',
        );
      },
    },
  };
}

export default defineConfig({
  // Request origin and host boundaries are enforced dynamically at runtime by
  // src/middleware.ts and Core's router.ts (supporting MH_ALLOWED_ORIGINS/HOSTS).
  security: {
    checkOrigin: false,
  },
  integrations: [
    ...(staticUi ? [staticUiRoutes()] : [serverEntryWrapper()]),
    svelte()
  ],
  adapter: staticUi ? undefined : node({
    mode: 'standalone'
  }),
  server: {
    host: exposureMode === 'shared' ? true : '127.0.0.1',
  },
  output: staticUi ? 'static' : 'server',
  ...(staticUi ? {
    srcDir: './src-static',
    outDir: './dist-static',
    site: 'https://mh.ainek.io',
  } : {}),
  vite: {
    define: {
      __METAHUMAN_EXECUTABLE_HASH__: JSON.stringify(sourceExecutableHash(repoRoot)),
      __METAHUMAN_STATIC_UI__: JSON.stringify(staticUi),
    },
    plugins: [externalizeMetahumanCoreForClient(), ...(staticUi ? [] : [compiledRuntimeCheck(), compiledAgents(repoRoot)])],
    logLevel: 'warn', // Show warnings and errors, allow console.log from API handlers
    clearScreen: false, // Don't clear terminal on restart
    resolve: {
      alias: {
        // Allow imports from brain/ directory outside apps/site
        '@brain': path.join(repoRoot, 'brain'),
      }
    },
    optimizeDeps: {
      exclude: ['@metahuman/core'], // Don't pre-bundle workspace packages
    },
    ssr: {
      // Bundle workspace packages (they have TypeScript that needs transpiling)
      noExternal: [
        '@metahuman/core',
        /^@metahuman\//,
      ],
      // Node.js built-ins and CommonJS packages should be external in SSR builds
      // ws is CommonJS and must be external to preserve correct import semantics
      external: [
        'async_hooks',
        'ws',
      ],
      // Target Node.js for SSR
      target: 'node',
    },
    build: {
      // DO NOT use ssr: true - it forces ALL Svelte components into SSR format
      // which breaks client-side hydration ("Component is not a constructor" error)
      // Instead, use externalizeMetahumanCoreForClient plugin above to prevent
      // Node.js code from leaking into client bundles
      rollupOptions: {
        // Capacitor packages are mobile-only - externalize from server build
        external: [
          '@capacitor/app',
          '@capacitor/browser',
          '@capacitor/core',
          /^@capacitor\//,
        ],
      },
    },
    server: {
      allowedHosts,
      hmr: process.env.DISABLE_HMR === 'true' ? false : true,
      watch: {
        // Exclude agent-modified dirs to prevent 14,000+ reads/sec (80-90% CPU)
        // See: strace shows 28,303 read() calls in 2 seconds
        usePolling: false, // Disable polling to reduce CPU usage
        ignored: [
          '**/node_modules/**',
          '**/.git/**',
          '**/dist/**',
          '**/.astro/**',
          '**/logs/**',      // Audit logs change constantly
          '**/memory/**',    // Episodic memory files change constantly
          '**/persona/**',   // Persona updates
          '**/out/**',       // Generated outputs
          '**/external/**',  // External tools (kokoro, whisper, etc.)
          '**/vendor/**',    // Vendored dependencies
          '**/brain/**',     // Agent code (only edited manually)
          '**/profiles/**',  // User profiles
          '**/scripts/**',   // Build scripts
          '**/tests/**',     // Test files
          '**/etc/**',       // Config files (rarely changed)
          '**/*.log',
          '**/*.gguf',       // Large model files
          '**/*.bin',        // Binary files
          '**/*.wav',        // Audio files
          '**/*.mp3'
        ]
      }
    }
  }
});
