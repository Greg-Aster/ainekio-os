import { DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL } from '@metahuman/core/model-defaults';

export type WizardStep = 1 | 2 | 3 | 4 | 5;
export type TrainingMethod = 'local-lora' | 'remote-lora' | 'fine-tune' | null;
export type MonitoringRead = 'events' | 'console' | 'status' | 'history';

export interface SystemCapabilities {
  hasLocalGPU: boolean;
  gpuModel: string | null;
  vramGB: number | null;
  freeVramGB: number | null;
  trainingEnvironmentError: string | null;
  hasUnsloth: boolean;
  hasRunpodKey: boolean;
}

export interface RunpodConfig {
  apiKey: string;
  templateId: string;
  gpuType: string;
}

export interface DatasetStats {
  totalMemories: number;
  episodicMemories: number;
  therapySessions: number;
  chatConversations: number;
  recentMemories: number;
  oldestMemory: string | null;
  newestMemory: string | null;
  cognitiveModeCounts: {
    dual: number;
    agent: number;
    emulation: number;
    environment: number;
  };
  organizedMemories: number;
  pendingOrganization: number;
  curatedMemories: number;
  pendingCuration: number;
  curatedRecords: number;
  validCuratedRecords: number;
  invalidCuratedRecords: number;
  trainableSamples: number;
  estimatedTrainingSamples: number;
  latestCuratedAt: string | null;
  obsoleteCuratedRecords: number;
  invalidSourceRecords: number;
  selection: {
    trainingSamples: number;
    evaluationSamples: number;
    objective: string;
    cutoff: string;
    excluded: Record<string, number>;
  };
  errors: string[];
}

export interface TrainingConfig {
  base_model: string;
  num_train_epochs: number;
  max_samples: number | null;
  monthly_training: boolean;
  days_recent: number;
  old_samples: number;
  lora_rank: number;
  lora_alpha: number;
  learning_rate: number;
  per_device_train_batch_size: number;
  gradient_accumulation_steps: number;
  max_seq_length: number;
  quantization: string;
  skipGguf: boolean;
  load_in_4bit?: boolean;
}

export interface BaseModelOption {
  value: string;
  label: string;
  description: string;
}

export interface RunningTraining {
  success: boolean;
  running: boolean;
  pid: number | null;
  runLabel?: string;
}

export interface TrainingEventLog {
  timestamp: string;
  event: string;
  details?: any;
}

export const RUNPOD_GPU_TYPES = [
  { value: 'NVIDIA GeForce RTX 5090', label: 'NVIDIA GeForce RTX 5090' },
  { value: 'NVIDIA GeForce RTX 4090', label: 'NVIDIA GeForce RTX 4090' },
  { value: 'NVIDIA A100-PCIE-40GB', label: 'NVIDIA A100 PCIe 40GB' },
  { value: 'NVIDIA A100 80GB PCIe', label: 'NVIDIA A100 PCIe 80GB' },
  { value: 'NVIDIA H100 PCIe', label: 'NVIDIA H100 PCIe' },
  { value: 'NVIDIA H100 80GB HBM3', label: 'NVIDIA H100 SXM' },
];

export const LORA_CONFIG_PRESET: TrainingConfig = {
  base_model: DEFAULT_TRAINING_MODEL,
  num_train_epochs: 1,
  max_samples: 3000,
  monthly_training: true,
  days_recent: 30,
  old_samples: 3000,
  lora_rank: 16,
  lora_alpha: 32,
  learning_rate: 0.0001,
  per_device_train_batch_size: 1,
  gradient_accumulation_steps: 16,
  max_seq_length: 2048,
  quantization: 'Q4_K_M',
  skipGguf: false,
};

export const FINE_TUNE_CONFIG_PRESET: TrainingConfig = {
  base_model: DEFAULT_FULL_TRAINING_MODEL,
  num_train_epochs: 2,
  max_samples: 5000,
  monthly_training: true,
  days_recent: 30,
  old_samples: 5000,
  lora_rank: 0,
  lora_alpha: 0,
  learning_rate: 0.00002,
  per_device_train_batch_size: 1,
  gradient_accumulation_steps: 16,
  max_seq_length: 2048,
  quantization: 'Q4_K_M',
  skipGguf: false,
};

export function computeCanProceed(params: {
  currentStep: WizardStep;
  selectedMethod: TrainingMethod;
  preferencesLoaded: boolean;
  runpodValid: boolean;
  datasetStats: DatasetStats | null;
  trainingDataConfigLoaded: boolean;
  trainingDataSaving: { submitted: string } | null;
  trainingDataError: string;
}): boolean {
  switch (params.currentStep) {
    case 1:
      return params.selectedMethod !== null && params.preferencesLoaded;
    case 2:
      return params.selectedMethod === 'local-lora' || params.runpodValid;
    case 3:
      return (
        params.datasetStats !== null &&
        params.trainingDataConfigLoaded &&
        !params.trainingDataSaving &&
        !params.trainingDataError
      );
    case 4:
      return true;
    case 5:
      return false;
    default:
      return false;
  }
}

export function getWizardStepTitle(currentStep: WizardStep): string {
  switch (currentStep) {
    case 1:
      return 'Choose Training Method';
    case 2:
      return 'Configure RunPod';
    case 3:
      return 'Review Dataset';
    case 4:
      return 'Training Configuration';
    case 5:
      return 'Launch Training';
    default:
      return 'Training Wizard';
  }
}

export function getNextWizardStep(currentStep: WizardStep, selectedMethod: TrainingMethod): WizardStep {
  if (currentStep === 1 && selectedMethod === 'local-lora') {
    return 3;
  }
  return Math.min(5, currentStep + 1) as WizardStep;
}

export function getPrevWizardStep(currentStep: WizardStep, selectedMethod: TrainingMethod): WizardStep {
  if (currentStep === 3 && selectedMethod === 'local-lora') {
    return 1;
  }
  return Math.max(1, currentStep - 1) as WizardStep;
}

export function isProgressLine(line: string): boolean {
  return line.includes('[ProgressTracker]');
}
