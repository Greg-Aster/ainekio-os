import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { withUserContext } from '../../storage/context.js';
import { assertProfileMemoryAvailable } from '../../system/locks.js';
import { storageClient } from '../../storage/storage-client.js';
import { extractPersonaFromTranscript, type ChatMessage } from '../../persona/extractor.js';
import { applyPersonaDraft } from '../../persona/merger.js';
import { captureEvent } from '../../memory/memory.js';

function isValidMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.role === 'user' || record.role === 'assistant' || record.role === 'system') &&
    typeof record.content === 'string'
  );
}

/**
 * POST /api/onboarding/extract-persona
 */
export async function handleExtractOnboardingPersona(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role === 'guest') {
    return { status: 403, error: 'Guest users cannot extract onboarding persona' };
  }

  const username = req.user.username;

  try {
    const { messages } = (req.body || {}) as { messages?: unknown };

    if (!Array.isArray(messages) || messages.length === 0 || !messages.every(isValidMessage)) {
      return {
        status: 400,
        error: 'Invalid request body. Expected { messages: ChatMessage[] }',
      };
    }

    // Verify writable profile storage and absence of active memory reset BEFORE any extraction or mutation.
    const profileRootResult = storageClient.resolveProfileRoot(username);
    if (!profileRootResult.success || !profileRootResult.path) {
      return {
        status: 403,
        error: profileRootResult.error || 'Access denied',
      };
    }
    if (profileRootResult.usingFallback) {
      return {
        status: 403,
        error: `Write blocked: profile is in read-only fallback mode (${profileRootResult.error || 'primary storage unavailable'})`,
      };
    }

    const storageStatus = storageClient.status(username);
    if (!storageStatus.available) {
      return {
        status: 423,
        error: storageStatus.error || 'Profile is locked',
      };
    }

    try {
      assertProfileMemoryAvailable(username);
    } catch (error) {
      return {
        status: 409,
        error: (error as Error).message,
      };
    }

    const personaCoreResult = storageClient.resolvePath({
      username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
    });
    if (!personaCoreResult.success || !personaCoreResult.path) {
      return {
        status: 403,
        error: personaCoreResult.error || 'Access denied',
      };
    }

    return await withUserContext(
      { userId: req.user.userId, username, role: req.user.role },
      async (): Promise<UnifiedResponse> => {
        const extracted = await extractPersonaFromTranscript(messages, req.signal);

        // Re-check lock right before mutating profile state
        assertProfileMemoryAvailable(username);

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const { archiveFilename } = applyPersonaDraft(extracted, 'merge');

        const transcript = messages
          .map((m) => `${m.role === 'assistant' ? 'Interviewer' : 'You'}: ${m.content}`)
          .join('\n\n');

        await captureEvent(`Quick Personality Survey - Onboarding\n\n${transcript}`, {
          type: 'observation',
          tags: ['onboarding', 'personality-survey', 'quick-survey'],
          metadata: {
            source: 'onboarding',
            questionCount: messages.filter((m) => m.role === 'assistant').length,
            extractedPersona: true,
            confidence: extracted.confidence?.overall || 0,
          },
        });

        const trainingData = messages
          .map((m) => JSON.stringify({ role: m.role, content: m.content }))
          .join('\n');

        const trainingWrite = storageClient.writeSync({
          username,
          category: 'memory',
          subcategory: 'training',
          relativePath: `personality-surveys/quick-survey-${timestamp}.jsonl`,
          data: trainingData,
          encoding: 'utf8',
        });
        if (!trainingWrite.success) {
          throw new Error(trainingWrite.error || 'Failed to save personality survey training data');
        }

        return {
          status: 200,
          data: {
            success: true,
            message: 'Personality data extracted and saved',
            extracted,
            archiveFilename,
            episodicMemorySaved: true,
          },
        };
      },
    );
  } catch (error) {
    return {
      status: 500,
      error: error instanceof Error ? error.message : 'Failed to extract personality data',
    };
  }
}
