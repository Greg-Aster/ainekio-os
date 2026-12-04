/**
 * Provider Bridge
 *
 * Canonical entry point for cloud inference providers.
 */

import { RunPodServerlessProvider } from './runpod.js';
import type {
  ProviderConfig,
  ProviderMessage,
  ProviderOptions,
  ProviderProgressEvent,
  ProviderResponse,
  ProviderType,
} from './types.js';

export type CloudProviderName = Extract<ProviderType, 'runpod_serverless'>;
export type CloudProviderConfig = Pick<ProviderConfig, 'runpod'>;

/**
 * Call one configured cloud provider.
 */
export async function callCloudProvider(
  providerName: CloudProviderName,
  messages: ProviderMessage[],
  options: ProviderOptions,
  config: CloudProviderConfig,
  onProgress?: (event: ProviderProgressEvent) => void
): Promise<ProviderResponse> {
  switch (providerName) {
    case 'runpod_serverless':
      return callRunPodProvider(messages, options, config, onProgress);

    default:
      throw new Error(`Unknown cloud provider: ${providerName}`);
  }
}

/**
 * RunPod provider call.
 */
async function callRunPodProvider(
  messages: ProviderMessage[],
  options: ProviderOptions,
  config: CloudProviderConfig,
  onProgress?: (event: ProviderProgressEvent) => void
): Promise<ProviderResponse> {
  const runpodConfig = config.runpod;

  if (!runpodConfig?.apiKey) {
    throw new Error('RunPod API key not configured');
  }

  // Resolve endpoint from tier
  const tier = options.endpointTier || 'default';
  const endpointId = runpodConfig.endpoints[tier] || runpodConfig.endpoints.default;

  if (!endpointId) {
    throw new Error(`RunPod endpoint not configured for tier "${tier}"`);
  }

  // Create provider (inference lifetime belongs to caller AbortSignal)
  const provider = new RunPodServerlessProvider({
    apiKey: runpodConfig.apiKey,
    endpointId,
    maxRetries: 2,
  });

  return provider.generate(messages, options, onProgress);
}
