import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

type Check = {
  name: string;
  pass: boolean;
  details?: string;
};

type ParsedRoute = {
  line: number;
  methods: string[];
  pattern: string;
  rawPattern: string;
  isRegex: boolean;
  requiresAuth: boolean;
  guard: string | null;
  isPublic: boolean;
  publicReason: string | null;
  text: string;
};

const ROOT = process.cwd();
const ROUTER_PATH = path.join(ROOT, 'packages/core/src/api/router.ts');
const UNIFIED_QUEUE_HANDLER_PATH = path.join(ROOT, 'packages/core/src/api/handlers/unified-queue.ts');
const ASTRO_CONFIG_PATH = path.join(ROOT, 'apps/site/astro.config.mjs');
const ASTRO_ADAPTER_PATH = path.join(ROOT, 'packages/core/src/api/adapters/astro.ts');
const SITE_MIDDLEWARE_PATH = path.join(ROOT, 'apps/site/src/middleware.ts');
const WEB_API_CONFIG_PATH = path.join(ROOT, 'apps/site/src/lib/client/api-config.ts');
const START_SCRIPT_PATH = path.join(ROOT, 'start.sh');
const CLOUDFLARE_TUNNEL_PATH = path.join(ROOT, 'packages/core/src/tunnels/cloudflare-tunnel.ts');
const CLOUDFLARE_EXPOSURE_PATH = path.join(ROOT, 'packages/core/src/tunnels/cloudflare-exposure.ts');
const SOURCE = fs.readFileSync(ROUTER_PATH, 'utf8');
const UNIFIED_QUEUE_HANDLER_SOURCE = fs.readFileSync(UNIFIED_QUEUE_HANDLER_PATH, 'utf8');
const ASTRO_CONFIG_SOURCE = fs.readFileSync(ASTRO_CONFIG_PATH, 'utf8');
const ASTRO_ADAPTER_SOURCE = fs.readFileSync(ASTRO_ADAPTER_PATH, 'utf8');
const SITE_MIDDLEWARE_SOURCE = fs.readFileSync(SITE_MIDDLEWARE_PATH, 'utf8');
const WEB_API_CONFIG_SOURCE = fs.readFileSync(WEB_API_CONFIG_PATH, 'utf8');
const START_SCRIPT_SOURCE = fs.readFileSync(START_SCRIPT_PATH, 'utf8');
const CLOUDFLARE_TUNNEL_SOURCE = fs.readFileSync(CLOUDFLARE_TUNNEL_PATH, 'utf8');
const CLOUDFLARE_EXPOSURE_SOURCE = fs.readFileSync(CLOUDFLARE_EXPOSURE_PATH, 'utf8');

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function normalizeRegexPattern(rawLiteral: string): string {
  const lastSlash = rawLiteral.lastIndexOf('/');
  const body = rawLiteral.startsWith('/') && lastSlash > 0
    ? rawLiteral.slice(1, lastSlash)
    : rawLiteral;
  return body
    .replace(/\\\//g, '/')
    .replace(/^\^/, '')
    .replace(/\$$/, '');
}

function parseRoutes(source: string): ParsedRoute[] {
  const sourceFile = ts.createSourceFile('router.ts', source, ts.ScriptTarget.Latest, true);
  const parsed: ParsedRoute[] = [];

  const extractString = (node: ts.Expression): string | null => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    return null;
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'routes'
      && node.initializer
      && ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(element)) continue;
        const line = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile)).line + 1;
        const methods: string[] = [];
        let pattern = '';
        let rawPattern = '';
        let isRegex = false;
        let requiresAuth = false;
        let guard: string | null = null;
        let isPublic = false;
        let publicReason: string | null = null;

        for (const prop of element.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
            ? prop.name.text
            : prop.name.getText(sourceFile);

          if (propName === 'method') {
            const single = extractString(prop.initializer);
            if (single) {
              methods.push(single.toUpperCase());
            } else if (ts.isArrayLiteralExpression(prop.initializer)) {
              for (const item of prop.initializer.elements) {
                const method = extractString(item);
                if (method) methods.push(method.toUpperCase());
              }
            }
          } else if (propName === 'pattern') {
            rawPattern = prop.initializer.getText(sourceFile);
            const literal = extractString(prop.initializer);
            if (literal !== null) {
              pattern = literal;
            } else if (ts.isRegularExpressionLiteral(prop.initializer)) {
              isRegex = true;
              pattern = normalizeRegexPattern(rawPattern);
            } else {
              pattern = rawPattern;
            }
          } else if (propName === 'requiresAuth') {
            requiresAuth = prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
          } else if (propName === 'guard') {
            guard = extractString(prop.initializer);
          } else if (propName === 'public') {
            isPublic = prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
          } else if (propName === 'publicReason') {
            publicReason = extractString(prop.initializer);
          }
        }

        parsed.push({
          line,
          methods,
          pattern,
          rawPattern,
          isRegex,
          requiresAuth,
          guard,
          isPublic,
          publicReason,
          text: element.getText(sourceFile).replace(/\s+/g, ' ').trim(),
        });
      }
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return parsed;
}

const ROUTES = parseRoutes(SOURCE);

const AUTH_BOOTSTRAP_PATTERNS = [
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/register',
  '/api/auth/guest',
  '/api/auth/sync-user',
  '/api/auth/reset-password',
  '/api/profile-sync/export-priority',
  '/api/profile-sync/memories',
  '/api/environment-bridge/behavior-settings',
  '/api/environment-bridge/observation',
  '/api/environment-bridge/action-result',
  '/api/environment-bridge/diagnostics/audio',
  '/api/environment-bridge/telemetry',
  '/api/environment-bridge/visual-result',
  '/api/internal/work-coordinator/enqueue',
];

const PUBLIC_GET_PATTERNS = [
  '/api/environment-bridge/stream',
];

// Routes where every registered method (including GET) must require owner guard.
const OWNER_ROUTE_PATTERNS = [
  '/api/architecture/',
  '/api/server-info',
  '/api/big-brother-status',
  '/api/big-brother-config',
  '/api/terminal/',
  '/api/active-operator/config',
  '/api/active-operator/control',
  '/api/agents/',
  '/api/agency/',
  '/api/environment-bridge/status',
  '/api/environment-bridge/diagnostics/media',
  '/api/executions/',
  '/outcome-review-stream',
  '/api/addons',
  '/api/training-config',
  '/api/training-data',
  '/api/trust',
  '/api/agent-config',
  '/api/audit',
  '/api/monitor',
  '/api/runtime/mode',
  '/api/profiles/create',
  '/api/trigger-manager',
  '/api/agent-catalog',
  '/api/unified-queue/control',
  '/api/unified-queue/clear',
  '/api/runpod/',
  '/api/cognitive-graph',
  '/api/graph-traces',
  '/api/execute-graph-stream',
  '/api/llm-backend/config',
  '/api/llm-backend/ollama',
  '/api/llm/chat',
  '/api/gpu-status',
  '/api/system/gpu-info',
  '/api/training-models',
  '/api/cloudflare/',
  '/api/training/status',
  '/api/training/launch',
  '/api/training/cancel',
  '/api/training/console-logs',
  '/api/training/running',
  '/api/training/dataset-stats',
  '/api/training/automatic',
  '/api/training/logs',
  '/api/training/stream',
  '/api/training/history',
  '/api/environment-training',
  '/api/profile-sync/credentials',
  '/api/server-update',
  '/api/remote-server/',
  '/api/psychoanalyzer-config',
  '/api/persona/generator/reset-persona',
  '/api/persona/generator/purge-sessions',
];

// Routes whose mutating methods must require owner guard while GET stays broader or 405.
const OWNER_MUTATING_ROUTE_PATTERNS = [
  '/api/event-bus-status',
  '/api/kokoro-server',
  '/api/whisper-server',
  '/api/cognitive-mode',
  '/api/embeddings',
  '/api/logging-config',
  '/api/reset-factory',
];

const HIGH_RISK_READ_PATTERNS = [
  '/api/architecture/',
  '/api/big-brother',
  '/api/buffer-stream',
  '/api/kokoro-server',
  '/api/whisper-server',
  '/api/voice-settings',
  '/api/voice-status',
  '/api/voice-models',
  '/api/tts-queue-stream',
  '/api/terminal/',
  '/api/agency/',
  '/api/environment-bridge/status',
  '/api/environment-bridge/diagnostics/media',
  '/api/executions/',
  '/api/conversation-buffer',
  '/api/training-config',
  '/api/training-data',
  '/api/profiles/list',
  '/api/trust',
  '/api/audit',
  '/api/monitor',
  '/api/runtime/mode',
  '/api/big-brother-config',
  '/api/storage-status',
  '/api/unified-queue',
  '/api/queue',
  '/api/memory-content',
  '/api/memories_all',
  '/api/recovery-codes',
  '/api/cognitive-mode',
  '/api/cognitive-graph',
  '/api/graph-traces',
  '/api/llm-backend/config',
  '/api/gpu-status',
  '/api/system/gpu-info',
  '/api/training-models',
  '/api/cloudflare/status',
  '/api/training/',
  '/api/training/dataset-stats',
  '/api/training/stream',
  '/api/environment-training',
  '/api/profile-sync/credentials',
  '/api/runpod/config',
  '/api/server-update',
  '/api/agent-config',
  '/api/agent-catalog',
  '/api/trigger-manager',
];

function check(name: string, pass: boolean, details?: string): Check {
  return { name, pass, details };
}

function isMutatingRoute(route: ParsedRoute): boolean {
  return route.methods.some(method => MUTATING_METHODS.has(method));
}

function hasGetMethod(route: ParsedRoute): boolean {
  return route.methods.includes('GET');
}

function routeHasPublicReason(route: ParsedRoute): boolean {
  return route.isPublic && typeof route.publicReason === 'string' && route.publicReason.trim().length > 0;
}

function routeRequiresOwner(route: ParsedRoute): boolean {
  return route.requiresAuth && route.guard === 'owner';
}

function matchesAnyPattern(route: ParsedRoute, patterns: string[]): boolean {
  return patterns.some(pattern => route.pattern.includes(pattern));
}

function formatRoutes(routes: ParsedRoute[]): string {
  return routes.map(route => `${route.line}: ${route.text}`).join('\n');
}

const mutatingRoutes = ROUTES.filter(isMutatingRoute);
const publicMutatingRoutes = mutatingRoutes.filter(route => route.isPublic);
const unsafeMutatingRoutes = mutatingRoutes.filter(route => !route.requiresAuth && !routeHasPublicReason(route));
const unexpectedPublicRoutes = publicMutatingRoutes.filter(route => !matchesAnyPattern(route, AUTH_BOOTSTRAP_PATTERNS));

const publicGetRoutes = ROUTES.filter(route => hasGetMethod(route) && route.isPublic);
const unexpectedPublicGetRoutes = publicGetRoutes.filter(route => !matchesAnyPattern(route, PUBLIC_GET_PATTERNS));

const ownerRoutesMissingOwner = ROUTES.filter(route => {
  const mustBeOwner = matchesAnyPattern(route, OWNER_ROUTE_PATTERNS)
    || (isMutatingRoute(route) && matchesAnyPattern(route, OWNER_MUTATING_ROUTE_PATTERNS));
  return mustBeOwner && !routeRequiresOwner(route);
});

const unmatchedOwnerPatterns = [
  ...OWNER_ROUTE_PATTERNS.filter(pattern => !ROUTES.some(route => route.pattern.includes(pattern))),
  ...OWNER_MUTATING_ROUTE_PATTERNS.filter(pattern => !mutatingRoutes.some(route => route.pattern.includes(pattern))),
];

const highRiskPublicReads = ROUTES
  .filter(hasGetMethod)
  .filter(route => matchesAnyPattern(route, HIGH_RISK_READ_PATTERNS))
  .filter(route => !route.requiresAuth);

const triggerAgentRoute = ROUTES.find(route =>
  isMutatingRoute(route) && route.pattern.startsWith('/api/unified-queue/trigger/'),
);
const triggerAgentGuardValid = Boolean(triggerAgentRoute?.requiresAuth)
  && /req\.user\.role\s*===\s*['"]guest['"]/.test(UNIFIED_QUEUE_HANDLER_SOURCE)
  && /req\.user\.role\s*!==\s*['"]owner['"]\s*&&\s*agentId\s*!==\s*['"]profile-sync['"]/.test(UNIFIED_QUEUE_HANDLER_SOURCE)
  && !/agentId\s*!==\s*['"]environment-training-trainer['"]/.test(UNIFIED_QUEUE_HANDLER_SOURCE);

const checks: Check[] = [
  check(
    'router AST parsed non-empty route registry',
    ROUTES.length > 0,
    `parsed ${ROUTES.length} routes`,
  ),
  check(
    'mutating routes are authenticated or explicitly public',
    unsafeMutatingRoutes.length === 0,
    formatRoutes(unsafeMutatingRoutes),
  ),
  check(
    'public mutating routes are on the bootstrap/bridge allowlist',
    unexpectedPublicRoutes.length === 0,
    formatRoutes(unexpectedPublicRoutes),
  ),
  check(
    'public mutating routes carry publicReason',
    publicMutatingRoutes.every(routeHasPublicReason),
    formatRoutes(publicMutatingRoutes.filter(route => !routeHasPublicReason(route))),
  ),
  check(
    'public GET routes are on the explicit public-GET allowlist',
    unexpectedPublicGetRoutes.length === 0,
    formatRoutes(unexpectedPublicGetRoutes),
  ),
  check(
    'public GET routes carry publicReason',
    publicGetRoutes.every(routeHasPublicReason),
    formatRoutes(publicGetRoutes.filter(route => !routeHasPublicReason(route))),
  ),
  check(
    'high-impact routes require owner',
    ownerRoutesMissingOwner.length === 0,
    formatRoutes(ownerRoutesMissingOwner),
  ),
  check(
    'owner route policy patterns match live routes',
    unmatchedOwnerPatterns.length === 0,
    unmatchedOwnerPatterns.join('\n'),
  ),
  check(
    'unified-queue agent trigger requires auth, blocks guests, and restricts non-owners',
    triggerAgentGuardValid,
    triggerAgentRoute ? formatRoutes([triggerAgentRoute]) : 'missing POST /api/unified-queue/trigger/:agentId route',
  ),
  check(
    'high-risk read routes require auth',
    highRiskPublicReads.length === 0,
    formatRoutes(highRiskPublicReads),
  ),
  check(
    'retired route guards are removed',
    !/writeMode|operatorMode/.test(SOURCE),
  ),
  check(
    'retired /api/model-info route is removed',
    !ROUTES.some(route => route.pattern === '/api/model-info'),
  ),
  check(
    'retired training and ollama-lora routes are removed',
    !ROUTES.some(route =>
      route.pattern === '/api/ollama/loras'
      || route.pattern === '/api/training/log-file'
      || route.pattern.includes('/api/training/(?<id>'),
    ),
  ),
  check(
    'outcome-review-stream does not allow GET',
    !ROUTES.some(route =>
      route.pattern.includes('/outcome-review-stream')
      && route.methods.includes('GET'),
    ),
  ),
  check(
    'retired agency and active-operator GET routes are removed',
    !ROUTES.some(route =>
      (route.pattern === '/api/active-operator/status' && route.methods.includes('GET'))
      || (route.pattern === '/api/active-operator/config' && route.methods.includes('GET'))
      || (route.pattern === '/api/agency/plans' && route.methods.includes('PUT'))
      || (route.pattern === '/api/agency/desires/(?<id>[^/]+)' && (route.methods.includes('GET') || route.methods.includes('PUT')))
      || (route.pattern.startsWith('/api/agency/desires/') && (
        route.pattern.endsWith('/confirm-complete')
        || route.pattern.endsWith('/execute')
        || route.pattern.endsWith('/feedback')
        || route.pattern.endsWith('/ready-to-plan')
        || route.pattern.endsWith('/request-revision')
      )),
    ),
  ),
  check(
    'router has local/shared request boundary',
    /function requestExposureMode/.test(SOURCE) && /function checkRequestBoundary/.test(SOURCE),
  ),
  check(
    'router enforces loopback boundary on internal coordinator and service-token environment-bridge routes',
    /route\.pattern\s*===\s*'\/api\/internal\/work-coordinator\/enqueue'\s*&&\s*!isInternalLoopbackRequest\(req\)/.test(SOURCE)
      && /route\.pattern\.startsWith\('\/api\/environment-bridge\/'\)\s*&&\s*!isInternalLoopbackRequest\(req\)/.test(SOURCE),
  ),
  check(
    'Astro config defaults to local exposure',
    /exposureMode/.test(ASTRO_CONFIG_SOURCE) && !/mh\.dndiy\.org|\.dndiy\.org/.test(ASTRO_CONFIG_SOURCE),
  ),
  check(
    'web API config has no baked-in personal sync domain',
    !/mh\.dndiy\.org|\.dndiy\.org/.test(WEB_API_CONFIG_SOURCE),
  ),
  check(
    'Astro adapter exposes only the maintained handler path',
    !/createAstroHandler/.test(ASTRO_ADAPTER_SOURCE),
  ),
  check(
    'site middleware does not echo arbitrary credentialed CORS origins',
    /function isCorsAllowed/.test(SITE_MIDDLEWARE_SOURCE) && !/Access-Control-Allow-Origin':\s*origin\s*\|\|\s*'null'/.test(SITE_MIDDLEWARE_SOURCE),
  ),
  check(
    'startup defaults to local exposure',
    /MH_EXPOSURE_MODE/.test(START_SCRIPT_SOURCE) && /HOST=\"\$\{HOST:-127\.0\.0\.1\}\"/.test(START_SCRIPT_SOURCE),
  ),
  check(
    'tunnel auto-start enables shared requests on a loopback listener',
    /config\.enabled === true/.test(START_SCRIPT_SOURCE)
      && /config\.autoStart === true/.test(START_SCRIPT_SOURCE)
      && /MH_EXPOSURE_SOURCE="cloudflare-tunnel"/.test(START_SCRIPT_SOURCE)
      && /HOST=\"\$\{HOST:-127\.0\.0\.1\}\"/.test(START_SCRIPT_SOURCE),
  ),
  check(
    'tunnel lifecycle owns only tunnel-derived exposure',
    /activateTunnelExposure\(config\.hostname\)/.test(CLOUDFLARE_TUNNEL_SOURCE)
      && /deactivateTunnelExposure\(\)/.test(CLOUDFLARE_TUNNEL_SOURCE)
      && /process\.env\.MH_EXPOSURE_SOURCE === TUNNEL_EXPOSURE_SOURCE/.test(CLOUDFLARE_EXPOSURE_SOURCE),
  ),
];

let failed = 0;
for (const result of checks) {
  if (result.pass) {
    console.log(`PASS ${result.name}`);
    continue;
  }
  failed += 1;
  console.error(`FAIL ${result.name}`);
  if (result.details) {
    console.error(result.details);
  }
}

console.log(`security route checks: ${checks.length - failed}/${checks.length} passed`);

if (failed > 0) {
  process.exit(1);
}
