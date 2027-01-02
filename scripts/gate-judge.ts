import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PlaneId =
  | 'engine-queue'
  | 'embodied-environment'
  | 'autonomy-agency'
  | 'voice-tts-stt'
  | 'training-models'
  | 'terminal-tools'
  | 'site-ui'
  | 'core-foundation'
  | 'tooling-docs';

export type JudgeViolation = {
  rule: string;
  file: string;
  explanation: string;
  remediation: string;
};

export type JudgeVerdict = {
  verdict: 'PASS' | 'REJECT';
  summary: string;
  violations: JudgeViolation[];
  judgeModel: string;
  cbmAvailable: boolean;
};

export type ExperimentBrief = {
  goal: string;
  recommendedPlane: PlaneId;
  ownerPaths: string[];
  cbmMatches: string;
  tierSummary: string;
  verificationCommand: string;
  synthesizedNotes: string;
};

const LLAMA_URL = process.env.MH_GATE_LLM_URL ?? 'http://127.0.0.1:8080/v1/chat/completions';
const LLAMA_MODEL = process.env.MH_GATE_LLM_MODEL ?? 'qwen4-35b-a3b';

export const PLANE_VERIFICATION_MAP: Record<PlaneId, string> = {
  'engine-queue': 'pnpm typecheck:core && pnpm test:durable-execution',
  'embodied-environment': 'pnpm typecheck:core && pnpm test:environment-perception && pnpm test:environment-graph',
  'autonomy-agency': 'pnpm typecheck:core && pnpm validate:subconscious-governor && pnpm validate:autonomy-agency',
  'voice-tts-stt': 'pnpm typecheck:core && pnpm validate:tts-synthesis && pnpm validate:tts-node-ownership',
  'training-models': 'pnpm typecheck:core && pnpm test:model-defaults',
  'terminal-tools': 'pnpm typecheck:core && pnpm validate:terminal-lifecycle && pnpm validate:big-brother-session',
  'site-ui': 'pnpm typecheck:site && pnpm validate:streams',
  'core-foundation': 'pnpm typecheck:core && pnpm validate:streams',
  'tooling-docs': 'pnpm typecheck:scripts && pnpm check:architecture --fail-on-stale-baseline && pnpm test:qualification',
};

export function resolveCbmBinary(): string | null {
  const candidates = [
    process.env.CBM_MCP_BIN,
    path.join(os.homedir(), '.local', 'bin', 'codebase-memory-mcp'),
    'codebase-memory-mcp',
  ].filter((x): x is string => Boolean(x));

  for (const bin of candidates) {
    if (bin.includes('/') && existsSync(bin)) return bin;
    if (!bin.includes('/')) {
      try {
        execFileSync('which', [bin], { stdio: 'ignore' });
        return bin;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function runCbmTool(tool: string, args: Record<string, unknown>): { ok: boolean; output: string } {
  const bin = resolveCbmBinary();
  if (!bin) return { ok: false, output: 'codebase-memory-mcp binary not found' };
  try {
    const out = execFileSync(bin, ['cli', '--quiet', tool, JSON.stringify(args)], {
      encoding: 'utf8',
      timeout: 12_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, output: out.slice(0, 5000) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, output: `CBM call failed (${tool}): ${msg.slice(0, 300)}` };
  }
}

export function loadArchitectureMapMatches(rootDir: string, query: string): string[] {
  const archPath = path.join(rootDir, 'apps/site/src/components/architecture-map/architecture.json');
  if (!existsSync(archPath)) return [];
  try {
    const arch = JSON.parse(readFileSync(archPath, 'utf8')) as {
      nodes?: Array<{ id: string; title?: string; description?: string; sourcePaths?: string[] }>;
    };
    const terms = query
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter((t) => t.length >= 3);
    if (terms.length === 0) return [];

    const scored: Array<{ score: number; paths: string[]; label: string }> = [];
    for (const node of arch.nodes ?? []) {
      const hay = `${node.id} ${node.title ?? ''} ${node.description ?? ''} ${(node.sourcePaths ?? []).join(' ')}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (hay.includes(term)) score += 1;
      }
      if (score > 0 && (node.sourcePaths?.length ?? 0) > 0) {
        scored.push({
          score,
          paths: node.sourcePaths ?? [],
          label: `${node.title ?? node.id}: ${(node.sourcePaths ?? []).join(', ')}`,
        });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 5).map((s) => s.label);
  } catch {
    return [];
  }
}

export function extractBibleSixTiersExcerpt(rootDir: string): string {
  const biblePath = path.join(rootDir, 'docs/robot/ROBOT_BIBLE.md');
  if (!existsSync(biblePath)) return '';
  const raw = readFileSync(biblePath, 'utf8');
  const marker = 'Six cognitive tiers and hard walls';
  const idx = raw.indexOf(marker);
  if (idx < 0) return raw.slice(0, 2800);
  return raw.slice(Math.max(0, idx - 200), idx + 3800);
}

async function callLocalJudgeLlm(systemPrompt: string, userPrompt: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(LLAMA_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: LLAMA_MODEL,
        temperature: 0.1,
        max_tokens: 900,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function inferPlaneFromText(text: string): PlaneId {
  const lower = text.toLowerCase();
  if (/queue|durable|outbox|checkpoint|lease|recovery|sqlite/.test(lower)) return 'engine-queue';
  if (/governor|salience|subconscious|desire|autonomy|agency|dream|curiosity/.test(lower)) return 'autonomy-agency';
  if (/tts|kokoro|kiolec|whisper|stt|voice|speech|audio/.test(lower)) return 'voice-tts-stt';
  if (/bridge|vision|camera|depth|locomotion|motion|freestyle|gait|servo|perception/.test(lower)) return 'embodied-environment';
  if (/lora|train|adapter|dataset|model-router|llama/.test(lower)) return 'training-models';
  if (/terminal|big-brother|acp|codex/.test(lower)) return 'terminal-tools';
  if (/svelte|astro|component|dashboard|ui|browser/.test(lower)) return 'site-ui';
  return 'embodied-environment';
}

export async function generateExperimentBrief(options: {
  rootDir: string;
  goal: string;
  planeOverride?: PlaneId;
  symbol?: string;
}): Promise<ExperimentBrief> {
  const searchTerms = options.symbol ?? options.goal.split(/\s+/).slice(0, 6).join(' ');
  const cbmMeta = runCbmTool('search_graph', {
    project: 'MetaHuman',
    query: searchTerms,
    limit: 8,
  });
  const cbmTrace = options.symbol
    ? runCbmTool('trace_path', {
        project: 'MetaHuman',
        function_name: options.symbol,
        direction: 'both',
        depth: 2,
        limit: 20,
      })
    : { ok: false, output: '' };

  const archMatches = loadArchitectureMapMatches(options.rootDir, options.goal);
  const bibleTiers = extractBibleSixTiersExcerpt(options.rootDir);
  const fallbackPlane = options.planeOverride ?? inferPlaneFromText(`${options.goal} ${archMatches.join(' ')}`);

  const cbmCombined = [
    cbmMeta.ok ? cbmMeta.output : '',
    cbmTrace.ok ? `\nTrace (${options.symbol}):\n${cbmTrace.output}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 3500);

  const rawJson = await callLocalJudgeLlm(
    [
      'You are the MetaHuman/Ainekio OS Architecture Navigator.',
      'Output ONLY valid JSON with keys: recommendedPlane, ownerPaths (array of repo-relative paths), tierSummary (string), synthesizedNotes (string).',
      'Valid recommendedPlane values: "engine-queue", "embodied-environment", "autonomy-agency", "voice-tts-stt", "training-models", "terminal-tools", "site-ui", "core-foundation", "tooling-docs".',
      'Identify ONE canonical owner responsibility. Forbid creating new managers, timers, or fallback wrappers.',
    ].join(' '),
    [
      `Task / Symptom: ${options.goal}`,
      `Architecture Map Matches:\n${archMatches.join('\n') || '(none)'}`,
      `CBM Lens Graph Matches:\n${cbmCombined || '(none)'}`,
      `Robot Bible 6-Tier Laws:\n${bibleTiers.slice(0, 2200)}`,
    ].join('\n\n'),
  );

  let recommendedPlane: PlaneId = fallbackPlane;
  let ownerPaths: string[] = archMatches;
  let tierSummary = 'Enforce strict 6-Tier separation: models own behavioral choices; code owns factual state, serialization, and single-owner lifecycles.';
  let synthesizedNotes = 'Trace producer -> state transition -> consumer at the single owner. Write a failing regression spec before editing production code.';

  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<{
        recommendedPlane: PlaneId;
        ownerPaths: string[];
        tierSummary: string;
        synthesizedNotes: string;
      }>;
      if (!options.planeOverride && parsed.recommendedPlane && parsed.recommendedPlane in PLANE_VERIFICATION_MAP) {
        recommendedPlane = parsed.recommendedPlane;
      }
      if (Array.isArray(parsed.ownerPaths) && parsed.ownerPaths.length > 0) {
        ownerPaths = parsed.ownerPaths.map(String).slice(0, 8);
      }
      if (typeof parsed.tierSummary === 'string' && parsed.tierSummary.trim()) {
        tierSummary = parsed.tierSummary.trim();
      }
      if (typeof parsed.synthesizedNotes === 'string' && parsed.synthesizedNotes.trim()) {
        synthesizedNotes = parsed.synthesizedNotes.trim();
      }
    } catch {
      // retain deterministic fallback fields
    }
  }

  return {
    goal: options.goal,
    recommendedPlane,
    ownerPaths,
    cbmMatches: cbmCombined || '(no direct CBM symbol query matches)',
    tierSummary,
    verificationCommand: PLANE_VERIFICATION_MAP[recommendedPlane],
    synthesizedNotes,
  };
}

export async function runAdversarialJudge(options: {
  rootDir: string;
  diffText: string;
  changedFiles: string[];
  goal?: string;
  plane?: string;
}): Promise<JudgeVerdict> {
  const cbmImpact = runCbmTool('detect_changes', {
    project: 'MetaHuman',
    scope: 'impact',
    depth: 2,
    changed_limit: 25,
    limit: 60,
  });
  const bibleTiers = extractBibleSixTiersExcerpt(options.rootDir);

  const boundedDiff = options.diffText.length > 22_000
    ? `${options.diffText.slice(0, 22_000)}\n... [diff truncated at 22KB for judge review]`
    : options.diffText;

  const systemPrompt = [
    'You are the Adversarial Architecture Judge for Ainekio / MetaHuman OS.',
    'You NEVER write product code. Your sole duty is to REJECT diffs that introduce architectural rot, AI slop, or Robot Bible violations, and PASS clean root-cause repairs.',
    'Output ONLY strict JSON: {"verdict":"PASS"|"REJECT","summary":"...","violations":[{"rule":"...","file":"...","explanation":"...","remediation":"..."}]}.',
    'MANDATORY REJECTION CRITERIA (only reject when concretely present in the "+" added/deleted lines of the git diff):',
    '1. behavioral-timer-or-heuristic: Adding hardcoded behavioral cooldowns, stillness/boredom timers, delta clamps, keyword routing, or scripted companion disposition if/else branches where models/LoRAs own behavior.',
    '2. compensating-cruft-or-duplicate-owner: Adding a second manager, parallel cache/queue, silent try/catch fallback masking errors, or duplicate helper instead of repairing the existing owner.',
    '3. unrequested-feature-deletion: Deleting or gutting a working companion feature, graph capability, or domain behavior unrelated to the stated goal.',
    '4. unapproved-prompt-or-thinking-clamp: Silently steering model-visible system prompts/tool schemas, enabling global enableThinking:true on interactive human turns, or adding --reasoning-budget caps.',
    'Do NOT invent speculative objections for clean refactors, tests, tooling scripts, or genuine single-owner bug fixes.',
  ].join('\n');

  const userPrompt = [
    `Experiment Goal: ${options.goal ?? '(unspecified)'}`,
    `Authorized Plane: ${options.plane ?? '(inferred from changed files)'}`,
    `Changed Files (${options.changedFiles.length}):\n${options.changedFiles.join('\n')}`,
    `CBM Lens Blast Radius (detect_changes):\n${cbmImpact.ok ? cbmImpact.output : '(CBM impact unavailable)'}`,
    `Robot Bible 6-Tier Laws:\n${bibleTiers.slice(0, 2600)}`,
    `Git Diff to Judge:\n${boundedDiff}`,
  ].join('\n\n');

  const raw = await callLocalJudgeLlm(systemPrompt, userPrompt);
  if (!raw) {
    return {
      verdict: 'REJECT',
      summary: `Local Qwen4-35B-A3B judge at ${LLAMA_URL} did not respond. Start llama-cpp.service (or pass --offline-deterministic only when authorized by the Installation Owner).`,
      violations: [{
        rule: 'judge-unavailable',
        file: '(llama-cpp.service)',
        explanation: `Could not reach ${LLAMA_MODEL} at ${LLAMA_URL}`,
        remediation: 'Verify `systemctl --user status llama-cpp.service` is running on 127.0.0.1:8080.',
      }],
      judgeModel: LLAMA_MODEL,
      cbmAvailable: cbmImpact.ok,
    };
  }

  try {
    const parsed = JSON.parse(raw) as {
      verdict?: string;
      summary?: string;
      violations?: Array<Partial<JudgeViolation>>;
    };
    const violations: JudgeViolation[] = Array.isArray(parsed.violations)
      ? parsed.violations.map((v) => ({
          rule: String(v.rule ?? 'architecture-drift'),
          file: String(v.file ?? '(diff)'),
          explanation: String(v.explanation ?? 'Architectural violation flagged by adversarial judge.'),
          remediation: String(v.remediation ?? 'Fix the single canonical owner without compensating hacks.'),
        }))
      : [];
    const verdict = parsed.verdict === 'PASS' && violations.length === 0 ? 'PASS' : 'REJECT';
    return {
      verdict,
      summary: String(parsed.summary ?? (verdict === 'PASS' ? 'Adversarial architecture review passed.' : 'Adversarial architecture review rejected diff.')),
      violations,
      judgeModel: LLAMA_MODEL,
      cbmAvailable: cbmImpact.ok,
    };
  } catch {
    return {
      verdict: 'REJECT',
      summary: `Judge returned malformed JSON: ${raw.slice(0, 240)}`,
      violations: [{
        rule: 'judge-parse-error',
        file: '(diff)',
        explanation: 'Judge output could not be parsed as JSON.',
        remediation: 'Re-run `./bin/gate judge`.',
      }],
      judgeModel: LLAMA_MODEL,
      cbmAvailable: cbmImpact.ok,
    };
  }
}
