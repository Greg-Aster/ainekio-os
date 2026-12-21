import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveLocalPresetModel } from './model-routing';
import type { AvailableModel, ModelCategories } from './types';

test('resolveLocalPresetModel skips rolled-back or unloaded 35B coder LoRAs and selects active lineage coder LoRAs', () => {
  const baseQwen35b: AvailableModel = {
    id: 'llama-cpp.qwen4-35b-a3b',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: [],
    capabilities: ['text', 'image'],
    metadata: {},
  };
  const supersededParentCoder: AvailableModel = {
    id: 'llama-cpp-lora.3e845f0f6d6cdf8b',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: ['adapter.F16.gguf'],
    roles: ['coder'],
    metadata: { specialist: 'coder', rolledBack: true, lineageActive: false },
  };
  const rolledBackCoder: AvailableModel = {
    id: 'llama-cpp-lora.7b4e5c88fb84cf49',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: ['adapter.F16.gguf'],
    roles: ['coder'],
    metadata: {
      specialist: 'coder',
      rolledBack: true,
      rolledBackAt: '2026-12-18T18:56:39.409949Z',
      lineageActive: false,
    },
  };
  const availableModels = [baseQwen35b, supersededParentCoder, rolledBackCoder];
  const modelCategories: ModelCategories = {
    local: availableModels,
    remote: [],
    bigBrother: [],
  };

  // When all coder LoRAs in adapter-lineage.json are rolled back or superseded, Local preset falls back to base qwen4-35b-a3b
  assert.equal(
    resolveLocalPresetModel({
      role: 'coder',
      targetMode: 'agent',
      localFamily: '35b',
      availableModels,
      modelCategories,
      defaultRoleAssignments: { coder: 'llama-cpp.qwen4-35b-a3b' },
      cognitiveModeMappings: {},
    }),
    'llama-cpp.qwen4-35b-a3b',
  );

  // When an active lineage coder LoRA exists alongside older non-lineage entries, Local preset prefers the active lineage tip
  const activePromotedCoder: AvailableModel = {
    id: 'llama-cpp-lora.active-coder-v4',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: ['adapter.F16.gguf'],
    roles: ['coder'],
    metadata: { specialist: 'coder', rolledBack: false, lineageActive: true },
  };
  const trailingUnpromotedDraft: AvailableModel = {
    id: 'llama-cpp-lora.unpromoted-coder-draft',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: ['adapter.F16.gguf'],
    roles: ['coder'],
    metadata: { specialist: 'coder' },
  };
  const withActive = [...availableModels, activePromotedCoder, trailingUnpromotedDraft];
  assert.equal(
    resolveLocalPresetModel({
      role: 'coder',
      targetMode: 'agent',
      localFamily: '35b',
      availableModels: withActive,
      modelCategories: { local: withActive, remote: [], bigBrother: [] },
      defaultRoleAssignments: { coder: 'big-brother.gemini' },
      cognitiveModeMappings: {},
    }),
    'llama-cpp-lora.active-coder-v4',
  );
});
