<script lang="ts">
  import type { AgencyConfig, AgencyMetrics } from '@metahuman/core/agency/types';
  import { RISK_LEVELS, type AgencySummary, type RiskPolicyList } from './types';

  export let summary: AgencySummary | null = null;
  export let metrics: AgencyMetrics | null = null;
  export let agencyConfig: AgencyConfig | null = null;
  export let savingAgencyConfig = false;
  export let onMarkDirty: () => void;
  export let onUpdateSourceConfig: (source: string, field: 'enabled' | 'weight', value: boolean | number) => void;
  export let onUpdateRiskPolicyList: (field: RiskPolicyList, risk: string, checked: boolean) => void;
  export let onSaveSettings: () => void;

  const riskPolicies: Array<{ field: RiskPolicyList; label: string }> = [
    { field: 'autoApproveRisk', label: 'Auto-approval risk levels' },
    { field: 'requireApprovalRisk', label: 'Owner-approval risk levels' },
    { field: 'blockRisk', label: 'Blocked risk levels' },
  ];
</script>

{#if summary}
  <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Total Desires</div>
      <div class="text-2xl font-bold mt-1">{summary.total}</div>
    </div>
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Active</div>
      <div class="text-2xl font-bold mt-1 text-blue-600 dark:text-blue-400">{summary.active}</div>
    </div>
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Waiting</div>
      <div class="text-2xl font-bold mt-1 text-yellow-600 dark:text-yellow-400">{summary.waiting}</div>
    </div>
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Needs Action</div>
      <div class="text-2xl font-bold mt-1 text-orange-600 dark:text-orange-400">{summary.needsAction}</div>
    </div>
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Completed</div>
      <div class="text-2xl font-bold mt-1 text-green-600 dark:text-green-400">{summary.completed}</div>
    </div>
    <div class="panel p-4 text-center">
      <div class="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">Archived/Failed</div>
      <div class="text-2xl font-bold mt-1 text-red-600 dark:text-red-400">{summary.failed}</div>
    </div>
  </div>
{/if}

{#if metrics}
  <div class="panel p-4 mt-4">
    <h3 class="text-sm font-semibold mb-3">Performance Metrics</h3>
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
      <div>
        <span class="muted">Generated:</span>
        <span class="font-semibold ml-1">{metrics.totalGenerated}</span>
      </div>
      <div>
        <span class="muted">Completed:</span>
        <span class="font-semibold ml-1">{metrics.totalCompleted}</span>
      </div>
      <div>
        <span class="muted">Today:</span>
        <span class="font-semibold ml-1">{metrics.completedToday}</span>
      </div>
      <div>
        <span class="muted">Success Rate:</span>
        <span class="font-semibold ml-1">{(metrics.successRate * 100).toFixed(1)}%</span>
      </div>
    </div>
  </div>
{/if}

{#if agencyConfig}
  <details class="panel p-4 mt-4" on:input={onMarkDirty} on:change={onMarkDirty}>
    <summary class="cursor-pointer font-semibold">Agency lifecycle settings</summary>
    <p class="text-xs muted mt-2">These profile settings control desire admission, strength, approval, and execution. YOLO bypasses approval gates only after the plan has passed alignment and safety review.</p>
    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mt-4 text-sm">
      <label class="flex items-center gap-2">
        <input type="checkbox" bind:checked={agencyConfig.enabled} />
        Agency enabled
      </label>
      <label class="flex flex-col gap-1">
        <span>Operating mode</span>
        <select class="select-field" bind:value={agencyConfig.mode}>
          <option value="off">Off</option>
          <option value="supervised">Supervised (owner approval)</option>
          <option value="autonomous">Autonomous within trust policy</option>
          <option value="yolo">YOLO approval bypass</option>
        </select>
      </label>
      <label class="flex flex-col gap-1">
        <span>Review bypass</span>
        <select class="select-field" bind:value={agencyConfig.riskPolicy.reviewBypass}>
          <option value="never">Never</option>
          <option value="trust_based">Trust based</option>
          <option value="always">Always</option>
        </select>
      </label>
      <label class="flex flex-col gap-1">
        <span>Minimum trust for auto-approval</span>
        <select class="select-field" bind:value={agencyConfig.riskPolicy.autoApproveTrustLevel}>
          <option value="observe">Observe</option>
          <option value="suggest">Suggest</option>
          <option value="supervised_auto">Supervised auto</option>
          <option value="bounded_auto">Bounded auto</option>
          <option value="adaptive_auto">Adaptive auto</option>
        </select>
      </label>
      <div class="md:col-span-2 lg:col-span-3 grid grid-cols-1 md:grid-cols-3 gap-3">
        {#each riskPolicies as policy}
          <fieldset class="rounded border border-gray-200 dark:border-gray-700 p-3">
            <legend class="px-1 text-xs font-medium">{policy.label}</legend>
            <div class="flex flex-wrap gap-x-3 gap-y-2">
              {#each RISK_LEVELS as risk}
                <label class="flex items-center gap-1 text-xs capitalize">
                  <input
                    type="checkbox"
                    checked={agencyConfig.riskPolicy[policy.field].includes(risk)}
                    on:change={(event) => onUpdateRiskPolicyList(policy.field, risk, event.currentTarget.checked)}
                  />
                  {risk}
                </label>
              {/each}
            </div>
          </fieldset>
        {/each}
      </div>
      <label class="flex flex-col gap-1">
        <span>Activation strength</span>
        <input class="input-field" type="number" min="0" max="1" step="0.01" bind:value={agencyConfig.thresholds.activation} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Auto-approval strength</span>
        <input class="input-field" type="number" min="0" max="1" step="0.01" bind:value={agencyConfig.thresholds.autoApprove} />
      </label>
      <label class="flex items-center gap-2 self-end py-2">
        <input type="checkbox" bind:checked={agencyConfig.thresholds.decay.enabled} />
        Time-based decay enabled
      </label>
      <label class="flex flex-col gap-1">
        <span>Decay per elapsed day</span>
        <input class="input-field" type="number" min="0" max="1" step="0.001" bind:value={agencyConfig.thresholds.decay.ratePerDay} />
      </label>
      <label class="flex flex-col gap-1">
        <span>New desire strength</span>
        <input class="input-field" type="number" min="0" max="1" step="0.01" bind:value={agencyConfig.thresholds.decay.initialStrength} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Maximum operational desires</span>
        <input class="input-field" type="number" min="1" step="1" bind:value={agencyConfig.limits.maxActiveDesires} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Maximum nascent/pending desires</span>
        <input class="input-field" type="number" min="1" step="1" bind:value={agencyConfig.limits.maxPendingDesires} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Maximum daily executions</span>
        <input class="input-field" type="number" min="0" step="1" bind:value={agencyConfig.limits.maxDailyExecutions} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Maximum plan retries</span>
        <input class="input-field" type="number" min="0" step="1" bind:value={agencyConfig.execution.maxPlanRetries} />
      </label>
      <label class="flex items-center gap-2 self-end py-2">
        <input type="checkbox" bind:checked={agencyConfig.execution.feasibilityCheckEnabled} />
        Feasibility check enabled
      </label>
      <label class="flex flex-col gap-1">
        <span>Preferred execution backend</span>
        <input class="input-field" type="text" bind:value={agencyConfig.execution.preferredBackend} />
      </label>
      <label class="flex flex-col gap-1">
        <span>Fallback execution backend</span>
        <input class="input-field" type="text" bind:value={agencyConfig.execution.fallbackBackend} />
      </label>
      <label class="flex items-center gap-2">
        <input type="checkbox" bind:checked={agencyConfig.logging.logToInnerDialogue} />
        Log Agency reflections to inner dialogue
      </label>
    </div>
    <h4 class="text-sm font-semibold mt-5 mb-2">Input sources</h4>
    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
      {#each Object.entries(agencyConfig.sources) as [source, sourceConfig]}
        <div class="flex items-center gap-2 p-2 rounded border border-gray-200 dark:border-gray-700">
          <input
            type="checkbox"
            checked={sourceConfig.enabled}
            on:change={(event) => onUpdateSourceConfig(source, 'enabled', event.currentTarget.checked)}
          />
          <span class="text-xs flex-1">{source.replaceAll('_', ' ')}</span>
          <input
            class="input-field !w-20"
            aria-label={`${source} source weight`}
            type="number"
            min="0"
            max="1"
            step="0.05"
            value={sourceConfig.weight}
            on:change={(event) => onUpdateSourceConfig(source, 'weight', event.currentTarget.valueAsNumber)}
          />
        </div>
      {/each}
    </div>
    <div class="flex justify-end mt-4">
      <button class="btn-primary btn-sm" disabled={savingAgencyConfig} on:click={onSaveSettings}>
        {savingAgencyConfig ? 'Saving…' : 'Save Agency settings'}
      </button>
    </div>
  </details>
{/if}
