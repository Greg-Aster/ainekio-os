import type { AgencyConfig, Desire, DesireGoalType, DesireMetrics } from '@metahuman/core/agency/types';
import type { RiskPolicyList } from './types';

const RECURRING_CYCLE_THRESHOLD = 2;
const RECURRING_COMPLETION_THRESHOLD = 2;

export function clampPercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, numeric));
}

export function stripLegacyDecayFields<T>(config: T): T {
  if (!config || typeof config !== 'object') return config;
  const candidate = config as Record<string, any>;
  if (!candidate.thresholds || typeof candidate.thresholds !== 'object') return config;
  const decay = candidate.thresholds.decay;
  if (!decay || typeof decay !== 'object') return config;
  if (!('minStrength' in decay) && !('reinforcementBoost' in decay)) return config;
  const { minStrength: _min, reinforcementBoost: _boost, ...cleanDecay } = decay;
  return {
    ...candidate,
    thresholds: {
      ...candidate.thresholds,
      decay: cleanDecay,
    },
  } as T;
}

export function inferDesireNature(metrics?: DesireMetrics): 'recurring' | 'achievable' | 'aspirational' {
  if (!metrics) return 'achievable';
  if (
    metrics.cycleCount > RECURRING_CYCLE_THRESHOLD
    || metrics.completionCount > RECURRING_COMPLETION_THRESHOLD
  ) {
    return 'recurring';
  }
  if (metrics.executionAttemptCount > 3 && metrics.completionCount === 0) {
    return 'aspirational';
  }
  return 'achievable';
}

export function getNatureIcon(metrics?: DesireMetrics): string {
  switch (inferDesireNature(metrics)) {
    case 'recurring': return '🔄';
    case 'achievable': return '🎯';
    case 'aspirational': return '⭐';
  }
}

export function getNatureLabel(metrics?: DesireMetrics): string {
  if (!metrics) return 'Unobserved';
  switch (inferDesireNature(metrics)) {
    case 'recurring': return 'Recurring';
    case 'achievable': return 'Achievable';
    case 'aspirational': return 'Aspirational';
  }
}

export function getNatureTooltip(metrics?: DesireMetrics): string {
  if (!metrics) return 'New desire - nature will emerge from behavior';
  const nature = inferDesireNature(metrics);
  const parts = [`${nature} (inferred from behavior)`];
  if (metrics.cycleCount > 0) parts.push(`${metrics.cycleCount} cycles`);
  if (metrics.completionCount > 0) parts.push(`${metrics.completionCount} completions`);
  if (metrics.executionAttemptCount > 0) parts.push(`${metrics.executionAttemptCount} attempts`);
  return parts.join(' • ');
}

export function getNatureColor(metrics?: DesireMetrics): string {
  switch (inferDesireNature(metrics)) {
    case 'recurring': return '#3b82f6';
    case 'achievable': return '#22c55e';
    case 'aspirational': return '#a855f7';
  }
}

export function getNatureExplanation(metrics?: DesireMetrics): string {
  if (!metrics) return 'New desire - nature will emerge as you interact with it';
  switch (inferDesireNature(metrics)) {
    case 'recurring':
      return `This desire keeps coming back (${metrics.cycleCount} cycles, ${metrics.completionCount} completions)`;
    case 'achievable':
      return metrics.completionCount > 0
        ? `This desire was achieved! (${metrics.completionCount} completion${metrics.completionCount > 1 ? 's' : ''})`
        : 'This desire can be completed - working toward it';
    case 'aspirational':
      return `A long-term aspiration (${metrics.executionAttemptCount} attempts, still pursuing)`;
  }
}

export function getScratchpadEntryIcon(type: string): string {
  switch (type) {
    case 'origin': return '🌱';
    case 'reinforcement': return '💪';
    case 'decay': return '📉';
    case 'threshold_crossed': return '🚀';
    case 'status_change': return '🔄';
    case 'plan_generated': return '📋';
    case 'plan_revised': return '✏️';
    case 'user_critique': return '💬';
    case 'review_started': return '🔍';
    case 'review_completed': return '✅';
    case 'approval_requested': return '🙋';
    case 'approved': return '👍';
    case 'rejected': return '👎';
    case 'execution_started': return '▶️';
    case 'execution_step': return '⚡';
    case 'execution_completed': return '🎉';
    case 'execution_failed': return '❌';
    case 'outcome_review': return '📊';
    case 'retry_scheduled': return '🔁';
    case 'completed': return '✨';
    case 'recurring_reset': return '🔄';
    case 'strength_adjusted': return '📈';
    case 'user_input': return '👤';
    case 'note': return '📝';
    default: return '•';
  }
}

export function formatTimestamp(ts: string | null): string {
  if (!ts) return 'Never';
  const date = new Date(ts);
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  return `${days}d ago`;
}

export function getRiskColor(risk: string): string {
  switch (risk) {
    case 'none': return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
    case 'low': return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200';
    case 'medium': return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200';
    case 'high': return 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200';
    case 'critical': return 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200';
    default: return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
  }
}

export function getStatusColor(status: string): string {
  switch (status) {
    case 'nascent': return 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200';
    case 'pending': return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200';
    case 'evaluating':
    case 'planning':
    case 'reviewing': return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200';
    case 'awaiting_approval': return 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200';
    case 'approved': return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200';
    case 'executing': return 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200';
    case 'awaiting_review': return 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200';
    case 'needs_attention': return 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200';
    case 'paused': return 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200';
    case 'completed': return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200';
    case 'rejected':
    case 'failed': return 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200';
    case 'abandoned':
    case 'archived': return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
    default: return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
  }
}

export function getSourceIcon(source: string): string {
  switch (source) {
    case 'user_request': return '💬';
    case 'persona_goal': return '🎯';
    case 'urgent_task': return '🔥';
    case 'task': return '📋';
    case 'memory_pattern': return '🧠';
    case 'curiosity': return '❓';
    case 'reflection': return '💭';
    case 'dream': return '🌙';
    case 'tool_suggestion': return '🔧';
    default: return '✨';
  }
}

export function getGoalTypeIcon(goalType: DesireGoalType | undefined): string {
  switch (goalType) {
    case 'long_running': return '🏔️';
    case 'recurring': return '🔄';
    case 'one_time': return '✓';
    default: return '';
  }
}

export function getGoalTypeLabel(goalType: DesireGoalType | undefined): string {
  switch (goalType) {
    case 'long_running': return 'Long-term';
    case 'recurring': return 'Recurring';
    case 'one_time': return 'One-time';
    default: return '';
  }
}

export function getGoalTypeColor(goalType: DesireGoalType | undefined): string {
  switch (goalType) {
    case 'long_running': return 'bg-violet-100 text-violet-800 dark:bg-violet-900 dark:text-violet-200';
    case 'recurring': return 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900 dark:text-cyan-200';
    case 'one_time': return 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300';
    default: return '';
  }
}

export function getMilestoneStatusIcon(status: string): string {
  switch (status) {
    case 'completed': return '✅';
    case 'in_progress': return '🔄';
    case 'skipped': return '⏭️';
    case 'pending':
    default: return '⬜';
  }
}

export function applySourceConfigChange(
  config: AgencyConfig,
  source: string,
  field: 'enabled' | 'weight',
  value: boolean | number,
): AgencyConfig {
  const sourceKey = source as keyof AgencyConfig['sources'];
  return {
    ...config,
    sources: {
      ...config.sources,
      [sourceKey]: { ...config.sources[sourceKey], [field]: value },
    },
  };
}

export function applyRiskPolicyListChange(
  config: AgencyConfig,
  field: RiskPolicyList,
  risk: string,
  checked: boolean,
): AgencyConfig {
  const current = config.riskPolicy[field];
  const next = checked
    ? [...new Set([...current, risk])]
    : current.filter(value => value !== risk);
  return {
    ...config,
    riskPolicy: { ...config.riskPolicy, [field]: next },
  };
}

export function buildInitialQuestionAnswers(
  desire: Desire | undefined,
  existing?: Record<string, string>,
): Record<string, string> | undefined {
  if (!desire?.clarifyingQuestions) return existing;
  if (existing) return existing;
  return Object.fromEntries(
    desire.clarifyingQuestions.questions.map(question => [
      question.id,
      desire.clarifyingQuestions?.answers.find(answer => answer.questionId === question.id)?.answer || '',
    ]),
  );
}
