export const RISK_LEVELS = ['none', 'low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export type RiskPolicyList = 'autoApproveRisk' | 'requireApprovalRisk' | 'blockRisk';
export type AgentOperation = 'planning' | 'reviewing' | 'executing';

export interface AgencySummary {
  total: number;
  active: number;
  waiting: number;
  needsAction: number;
  completed: number;
  failed: number;
}

export interface NewDesireDraft {
  title: string;
  description: string;
  reason: string;
  risk: 'none' | 'low' | 'medium' | 'high';
  goalType: 'one_time' | 'recurring' | 'long_running';
  strength: number;
  status: 'nascent' | 'pending';
  decayRate: number;
  tags: string;
}

export function createEmptyDesireDraft(): NewDesireDraft {
  return {
    title: '',
    description: '',
    reason: '',
    risk: 'low',
    goalType: 'one_time',
    strength: 0.8,
    status: 'pending',
    decayRate: 0.03,
    tags: '',
  };
}

export const STATUS_FILTERS = [
  { value: 'active', label: 'Active (Operational)', icon: '🔄' },
  { value: 'waiting', label: 'Waiting', icon: '⏳' },
  { value: 'open', label: 'All Open', icon: '📂' },
  { value: 'needs_action', label: 'Needs Your Action', icon: '⚠️' },
  { value: 'completed', label: 'Completed', icon: '✅' },
  { value: 'archived', label: 'Archived', icon: '📦' },
  { value: 'all', label: 'All', icon: '' },
] as const;

export type ApiFetchFn = (url: string, init?: RequestInit) => Promise<Response>;
export type ReadJsonSafeFn = <T = any>(response: Response) => Promise<T | null>;
