import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { storageClient } from '../../storage-client.js';
import { audit } from '../../audit.js';
import { assertProfileMemoryAvailable } from '../../locks.js';
import { captureEvent } from '../../memory.js';
import {
  startSession,
  addQuestion,
  assertValidPersonaSessionId,
  findPendingPersonaQuestion,
  loadSession,
  listSessions,
  purgeAllSessions,
  readSessionSummary,
  recordAnswer,
  updateAnswer,
  saveSession,
  discardSession,
  withPersonaSessionLock,
  writeSessionSummary,
  type Session,
} from '../../persona/session-manager.js';
import {
  generateNextQuestion,
  evaluatePersonaInterviewCompletion,
  loadPersonaInterviewConfig,
} from '../../persona/question-generator.js';
import {
  extractPersonaFromSession,
  extractPersonaFromTranscript,
  type ChatMessage,
} from '../../persona/extractor.js';
import {
  applyPersonaDraft,
  mergePersonaDraft,
  generateDiffText,
  type MergeStrategy,
} from '../../persona/merger.js';
import {
  archivePersonaCore,
  getDefaultPersonaCore,
  loadPersonaCore,
  savePersonaCore,
} from '../../identity.js';

const MERGE_STRATEGIES = new Set<MergeStrategy>(['replace', 'merge', 'append']);

function json(data: unknown, status = 200): UnifiedResponse {
  return { status, data };
}

function error(error: string, status = 500, details?: string): UnifiedResponse {
  return {
    status,
    data: details ? { error, details } : { error },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isProfileLockedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /profile is locked|please unlock/i.test(message);
}

function handleGeneratorError(
  err: unknown,
  fallbackMessage: string,
  includeDetails = false,
): UnifiedResponse {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof Error && err.name === 'AbortError') {
    return error('Request aborted', 499);
  }
  if (isProfileLockedError(err)) {
    return error(message, 423);
  }
  if (message === 'Invalid persona interview session ID') {
    return error(message, 400);
  }
  if (
    message.includes('read-only fallback mode')
    || message.includes('Guest users cannot')
    || message === 'Session does not belong to this user'
  ) {
    return error(message, 403);
  }
  if (message.includes('resetting its memory')) {
    return error(message, 409);
  }
  if (includeDetails) {
    return error(fallbackMessage, 500, message);
  }
  return error(err instanceof Error ? err.message : fallbackMessage, 500);
}

function requireAuthenticated(req: UnifiedRequest): UnifiedResponse | null {
  if (!req.user.isAuthenticated) {
    return error('Authentication required', 401);
  }
  if (req.user.role === 'guest') {
    return error('Guest accounts cannot access Persona Generator', 403);
  }
  return null;
}

function requireOwner(req: UnifiedRequest): UnifiedResponse | null {
  const authError = requireAuthenticated(req);
  if (authError) return authError;
  if (req.user.role !== 'owner') {
    return error('Owner permission required', 403);
  }
  return null;
}

function validateSessionId(value: unknown): { sessionId?: string; response?: UnifiedResponse } {
  if (typeof value !== 'string' || !value) {
    return { response: error('sessionId is required', 400) };
  }
  try {
    return { sessionId: assertValidPersonaSessionId(value) };
  } catch {
    return { response: error('Invalid persona interview session ID', 400) };
  }
}

function assertWritablePersonaStorage(username: string): UnifiedResponse | null {
  const status = storageClient.status(username);
  if (!status.available) {
    const statusCode = isProfileLockedError(new Error(status.error || '')) ? 423 : 403;
    return error(status.error || 'Profile storage is unavailable', statusCode);
  }
  const pathResult = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'therapy',
  });
  if (!pathResult.success || !pathResult.path) {
    return error(pathResult.error || 'Write access denied', 403);
  }
  if (pathResult.usingFallback) {
    return error(`Write blocked: profile is in read-only fallback mode (${pathResult.error || 'primary storage unavailable'})`, 403);
  }
  return null;
}

async function loadOwnedSession(
  username: string,
  userId: string,
  sessionId: string
): Promise<{ session?: Session; response?: UnifiedResponse }> {
  const session = await loadSession(username, sessionId);
  if (!session) {
    return { response: error('Session not found', 404) };
  }

  if (session.userId !== userId) {
    return { response: error('Access denied - session belongs to another user', 403) };
  }

  return { session };
}

export async function handlePersonaGeneratorStart(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    const session = await startSession(req.user.userId, req.user.username);
    const result = await generateNextQuestion(session, req.signal);
    if (!result) throw new Error('Persona interview completed before its first question');
    const firstQuestion = await addQuestion(req.user.username, session.sessionId, result.question);

    return json({
      success: true,
      sessionId: session.sessionId,
      question: firstQuestion,
      progress: session.categoryCoverage,
    });
  } catch (err) {
    console.error('[persona/generator/start] Error:', err);
    return handleGeneratorError(err, 'Failed to start session');
  }
}

export async function handlePersonaGeneratorLoad(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const rawSessionId = req.query?.sessionId;
    if (!rawSessionId) {
      const sessions = await listSessions(req.user.username);
      return json({ success: true, sessions });
    }

    const { sessionId, response: idError } = validateSessionId(rawSessionId);
    if (idError) return idError;

    const { session, response } = await loadOwnedSession(req.user.username, req.user.userId, sessionId!);
    if (response) return response;

    if (session!.status === 'finalized') {
      const summary = await readSessionSummary(req.user.username, sessionId!);
      if (!summary || typeof summary !== 'object') {
        return error('Finalized session summary not found', 500);
      }
      const extracted = summary.extracted as { confidence?: unknown } | undefined;
      return json({
        success: true,
        session,
        reviewData: {
          extracted: summary.extracted,
          diff: { ...summary.diff, text: summary.diffText },
          confidence: extracted?.confidence,
        },
      });
    }
    return json({ success: true, session });
  } catch (err) {
    console.error('[persona/generator/load] Error:', err);
    return handleGeneratorError(err, 'Failed to load session');
  }
}

export async function handlePersonaGeneratorAnswer(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('sessionId, questionId, and answer are required', 400);
    }

    const { sessionId: rawSessionId, questionId, answer: answerContent } = req.body;
    if (typeof rawSessionId !== 'string' || !rawSessionId
      || typeof questionId !== 'string' || !questionId
      || typeof answerContent !== 'string') {
      return error('sessionId, questionId, and answer are required', 400);
    }

    const { sessionId, response: idError } = validateSessionId(rawSessionId);
    if (idError) return idError;

    const username = req.user.username;
    const config = await loadPersonaInterviewConfig(username);
    const answerLength = answerContent.trim().length;
    if (answerLength < config.sessionDefaults.minAnswerLength
      || answerLength > config.sessionDefaults.maxAnswerLength) {
      return error(
        `Answer must be between ${config.sessionDefaults.minAnswerLength} and ${config.sessionDefaults.maxAnswerLength} characters`,
        400,
      );
    }

    const phase1 = await withPersonaSessionLock(username, async (): Promise<
      | { response: UnifiedResponse }
      | { snapshotForLlm: Session }
    > => {
      const { session, response } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (response) return { response };

      if (session!.status !== 'active' && session!.status !== 'completed') {
        return { response: error('Session is not active', 400) };
      }

      const existingQuestion = session!.questions.find(question => question.id === questionId);
      if (!existingQuestion) return { response: error('Question not found in session', 404) };
      const existingAnswer = session!.answers.find(answer => answer.questionId === questionId);
      if (existingAnswer && existingAnswer.content.trim() !== answerContent.trim()) {
        return { response: error('An answer has already been recorded for this question', 409) };
      }
      if (session!.status === 'completed' && !existingAnswer) {
        return { response: error('Session is not active', 400) };
      }

      await recordAnswer(username, sessionId!, questionId, answerContent, {
        minLength: config.sessionDefaults.minAnswerLength,
        maxLength: config.sessionDefaults.maxAnswerLength,
      });

      const updatedSession = await loadSession(username, sessionId!);
      if (!updatedSession) {
        throw new Error('Failed to reload session after recording answer');
      }

      const status = evaluatePersonaInterviewCompletion(updatedSession, config);
      const pendingQuestion = findPendingPersonaQuestion(updatedSession);
      if (pendingQuestion) {
        return {
          response: json({
            success: true,
            nextQuestion: pendingQuestion,
            reasoning: null,
            progress: status.progress,
            isComplete: status.isComplete,
            questionsRemaining: status.questionsRemaining,
            message: status.message,
          }),
        };
      }

      if (status.isComplete) {
        updatedSession.status = 'completed';
        await saveSession(username, updatedSession);
        const completedStatus = evaluatePersonaInterviewCompletion(updatedSession, config);
        return {
          response: json({
            success: true,
            nextQuestion: null,
            reasoning: null,
            progress: completedStatus.progress,
            isComplete: completedStatus.isComplete,
            questionsRemaining: completedStatus.questionsRemaining,
            message: completedStatus.message,
          }),
        };
      }

      return { snapshotForLlm: updatedSession };
    });

    if ('response' in phase1) {
      return phase1.response;
    }

    // Release session lock during LLM inference so concurrent edits/discards are not blocked.
    const result = await generateNextQuestion(phase1.snapshotForLlm, req.signal);

    // Re-read authoritative session state inside the lock before persisting post-LLM transition.
    return await withPersonaSessionLock(username, async (): Promise<UnifiedResponse> => {
      const { session: latestSession, response } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (response) return response;

      if (latestSession!.status !== 'active') {
        if (latestSession!.status === 'completed') {
          const completedStatus = evaluatePersonaInterviewCompletion(latestSession!, config);
          return json({
            success: true,
            nextQuestion: null,
            reasoning: null,
            progress: completedStatus.progress,
            isComplete: completedStatus.isComplete,
            questionsRemaining: completedStatus.questionsRemaining,
            message: completedStatus.message,
          });
        }
        return error(`Session is no longer active (current status: ${latestSession!.status})`, 409);
      }

      const existingPending = findPendingPersonaQuestion(latestSession!);
      if (existingPending) {
        const status = evaluatePersonaInterviewCompletion(latestSession!, config);
        return json({
          success: true,
          nextQuestion: existingPending,
          reasoning: null,
          progress: status.progress,
          isComplete: status.isComplete,
          questionsRemaining: status.questionsRemaining,
          message: status.message,
        });
      }

      if (result) {
        const nextQuestion = await addQuestion(username, sessionId!, result.question);
        const withNextQuestion = await loadSession(username, sessionId!);
        if (!withNextQuestion) throw new Error('Failed to reload session after adding question');
        const status = evaluatePersonaInterviewCompletion(withNextQuestion, config);
        return json({
          success: true,
          nextQuestion,
          reasoning: result.reasoning,
          progress: status.progress,
          isComplete: status.isComplete,
          questionsRemaining: status.questionsRemaining,
          message: status.message,
        });
      }

      latestSession!.status = 'completed';
      await saveSession(username, latestSession!);
      const status = evaluatePersonaInterviewCompletion(latestSession!, config);
      return json({
        success: true,
        nextQuestion: null,
        reasoning: null,
        progress: status.progress,
        isComplete: status.isComplete,
        questionsRemaining: status.questionsRemaining,
        message: status.message,
      });
    });
  } catch (err) {
    console.error('[persona/generator/answer] Error:', err);
    return handleGeneratorError(err, 'Failed to process answer');
  }
}

export async function handlePersonaGeneratorUpdateAnswer(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('sessionId, questionId, and content are required', 400);
    }

    const { sessionId: rawSessionId, questionId, content } = req.body;
    if (typeof rawSessionId !== 'string' || !rawSessionId
      || typeof questionId !== 'string' || !questionId
      || typeof content !== 'string') {
      return error('sessionId, questionId, and content are required', 400);
    }

    const { sessionId, response: idError } = validateSessionId(rawSessionId);
    if (idError) return idError;

    const username = req.user.username;
    const config = await loadPersonaInterviewConfig(username);
    const answerLength = content.trim().length;
    if (answerLength < config.sessionDefaults.minAnswerLength
      || answerLength > config.sessionDefaults.maxAnswerLength) {
      return error(
        `Answer must be between ${config.sessionDefaults.minAnswerLength} and ${config.sessionDefaults.maxAnswerLength} characters`,
        400,
      );
    }

    return await withPersonaSessionLock(username, async (): Promise<UnifiedResponse> => {
      const { session, response } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (response) {
        return response.status === 403 ? error('Access denied', 403) : response;
      }

      if (!session!.answers.some(answer => answer.questionId === questionId)) {
        return error('Answer not found', 404);
      }
      if (session!.status !== 'active' && session!.status !== 'completed') {
        return error('Session answers can no longer be edited', 400);
      }

      const answer = await updateAnswer(username, sessionId!, questionId, content, {
        minLength: config.sessionDefaults.minAnswerLength,
        maxLength: config.sessionDefaults.maxAnswerLength,
      });

      return json({
        success: true,
        answer,
      });
    });
  } catch (err) {
    console.error('[persona/generator/update-answer] Error:', err);
    return handleGeneratorError(err, 'Failed to update answer');
  }
}

export async function handlePersonaGeneratorFinalize(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('sessionId is required', 400);
    }

    const { sessionId: rawSessionId, strategy = 'merge', copyToTraining = false } = req.body;
    const { sessionId, response: idError } = validateSessionId(rawSessionId);
    if (idError) return idError;

    if (typeof strategy !== 'string' || !MERGE_STRATEGIES.has(strategy as MergeStrategy)) {
      return error('strategy must be one of: replace, merge, append', 400);
    }
    if (typeof copyToTraining !== 'boolean') {
      return error('copyToTraining must be a boolean', 400);
    }
    const validStrategy = strategy as MergeStrategy;
    const username = req.user.username;

    const { session, response } = await loadOwnedSession(username, req.user.userId, sessionId!);
    if (response) return response;

    if (session!.status !== 'active' && session!.status !== 'completed') {
      return error(
        session!.status === 'finalized' || session!.status === 'applied'
          ? 'Session already finalized'
          : `Session cannot be finalized in status "${session!.status}"`,
        409,
      );
    }
    if (session!.answers.length === 0) {
      return error('Cannot finalize a session with no answers', 400);
    }

    const extracted = await extractPersonaFromSession(session!, req.signal);

    // Re-read session state inside lock after async extraction to prevent duplicate finalize or reviving aborted sessions.
    const commit = await withPersonaSessionLock(username, async (): Promise<
      | { response: UnifiedResponse }
      | { finalizedSession: Session; diff: ReturnType<typeof mergePersonaDraft>['diff']; diffText: string }
    > => {
      const { session: latestSession, response: latestResponse } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (latestResponse) return { response: latestResponse };

      if (latestSession!.status !== 'active' && latestSession!.status !== 'completed') {
        return {
          response: error(
            latestSession!.status === 'finalized' || latestSession!.status === 'applied'
              ? 'Session already finalized'
              : `Session cannot be finalized in status "${latestSession!.status}"`,
            409,
          ),
        };
      }
      if (latestSession!.answers.length === 0) {
        return { response: error('Cannot finalize a session with no answers', 400) };
      }

      const currentPersona = loadPersonaCore(username);
      const { updated, diff } = mergePersonaDraft(currentPersona, extracted, validStrategy);
      const diffText = generateDiffText(diff);
      const finalizedAt = new Date().toISOString();

      const summary = {
        sessionId: sessionId!,
        userId: req.user.userId,
        username,
        finalizedAt,
        extracted,
        diff: {
          changes: diff.changes,
          summary: diff.summary,
        },
        diffText,
        strategy: validStrategy,
        previewPersona: updated,
      };
      await writeSessionSummary(username, sessionId!, summary);

      latestSession!.status = 'finalized';
      latestSession!.finalizedAt = finalizedAt;
      await saveSession(username, latestSession!);

      return { finalizedSession: latestSession!, diff, diffText };
    });

    if ('response' in commit) {
      return commit.response;
    }

    const { finalizedSession, diff, diffText } = commit;
    const summaryPath = `persona/therapy/${sessionId!}/summary.json`;

    let trainingPath: string | null = null;
    let trainingExported = false;
    let trainingExportError: string | undefined;
    if (copyToTraining) {
      try {
        assertProfileMemoryAvailable(username);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `${sessionId!}-${timestamp}.jsonl`;
        const trainingRequest = {
          username,
          category: 'memory' as const,
          subcategory: 'training/persona-interviews',
          relativePath: filename,
        };
        const resolvedTraining = storageClient.resolvePath(trainingRequest);
        if (!resolvedTraining.success || !resolvedTraining.path) {
          throw new Error(resolvedTraining.error || 'Failed to resolve training export path');
        }
        if (resolvedTraining.usingFallback) {
          throw new Error(`Write blocked: profile is in read-only fallback mode (${resolvedTraining.error || 'primary storage unavailable'})`);
        }

        const lines: string[] = [];
        for (const question of finalizedSession.questions) {
          const answer = finalizedSession.answers.find((a) => a.questionId === question.id);
          if (answer) {
            lines.push(JSON.stringify({
              messages: [
                { role: 'assistant', content: question.prompt },
                { role: 'user', content: answer.content },
              ],
              category: question.category,
              timestamp: answer.capturedAt,
            }));
          }
        }

        const writeResult = await storageClient.write({
          ...trainingRequest,
          data: lines.join('\n'),
          encoding: 'utf8',
        });
        if (!writeResult.success) {
          throw new Error(writeResult.error || 'Failed to export training data');
        }

        trainingPath = `memory/training/persona-interviews/${filename}`;
        trainingExported = true;

        await audit({
          category: 'action',
          level: 'info',
          event: 'persona_training_data_exported',
          actor: username,
          details: {
            action: 'persona_training_data_exported',
            sessionId: sessionId!,
            trainingPath,
            questionCount: finalizedSession.questions.length,
          },
        });
      } catch (exportErr) {
        console.error('[finalize] Failed to copy to training data:', exportErr);
        trainingPath = null;
        trainingExported = false;
        trainingExportError = exportErr instanceof Error ? exportErr.message : String(exportErr);
      }
    }

    await audit({
      category: 'action',
      level: 'info',
      event: 'persona_session_finalized',
      actor: username,
      userId: req.user.userId,
      details: {
        action: 'persona_session_finalized',
        sessionId: sessionId!,
        userId: req.user.userId,
        username,
        questionCount: finalizedSession.questions.length,
        answerCount: finalizedSession.answers.length,
        confidence: extracted.confidence,
        diffSummary: diff.summary,
        trainingExported,
        ...(trainingExportError ? { trainingExportError } : {}),
      },
    });

    return json({
      success: true,
      message: 'Session finalized successfully',
      extracted,
      diff: {
        changes: diff.changes,
        summary: diff.summary,
        text: diffText,
      },
      summaryPath,
      trainingPath,
      trainingExported,
      ...(trainingExportError ? { trainingExportError } : {}),
      confidence: extracted.confidence,
    });
  } catch (err) {
    console.error('[persona/generator/finalize] Error:', err);
    return handleGeneratorError(err, 'Failed to finalize session');
  }
}

export async function handlePersonaGeneratorApply(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('sessionId and strategy are required', 400);
    }

    const { sessionId: rawSessionId, strategy } = req.body;
    if (typeof rawSessionId !== 'string' || !rawSessionId || typeof strategy !== 'string' || !strategy) {
      return error('sessionId and strategy are required', 400);
    }

    const { sessionId, response: idError } = validateSessionId(rawSessionId);
    if (idError) return idError;

    if (!MERGE_STRATEGIES.has(strategy as MergeStrategy)) {
      return error('strategy must be one of: replace, merge, append', 400);
    }
    const validStrategy = strategy as MergeStrategy;
    const username = req.user.username;

    return await withPersonaSessionLock(username, async (): Promise<UnifiedResponse> => {
      const { session, response } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (response) return response;

      if (session!.status === 'applied') {
        return error('Session has already been applied', 409);
      }
      if (session!.status !== 'finalized') {
        return error('Session must be finalized before applying', 400);
      }

      const summary = await readSessionSummary(username, sessionId!);
      if (!summary || !summary.extracted) {
        return error('Summary not found - session may not be finalized', 400);
      }

      const { diff, archiveFilename } = applyPersonaDraft(summary.extracted, validStrategy, username);
      const backupPath = `persona/archives/${archiveFilename}`;
      const personaPath = 'persona/core.json';
      const diffText = generateDiffText(diff);

      session!.status = 'applied';
      session!.appliedAt = new Date().toISOString();
      session!.appliedStrategy = validStrategy;
      await saveSession(username, session!);

      await audit({
        category: 'data_change',
        level: 'info',
        event: 'persona_draft_applied',
        actor: username,
        userId: req.user.userId,
        details: {
          action: 'persona_draft_applied',
          sessionId: sessionId!,
          userId: req.user.userId,
          username,
          strategy: validStrategy,
          diffSummary: diff.summary,
          archiveFilename,
          backupPath,
          personaPath,
        },
      });

      return json({
        success: true,
        message: `Persona updated successfully using ${validStrategy} strategy`,
        diff: {
          changes: diff.changes,
          summary: diff.summary,
          text: diffText,
        },
        archiveFilename,
        backupPath,
        personaPath,
      });
    });
  } catch (err) {
    console.error('[persona/generator/apply] Error:', err);
    return handleGeneratorError(err, 'Failed to apply persona draft');
  }
}

export async function handlePersonaGeneratorDiscard(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('sessionId is required', 400);
    }

    const { sessionId, response: idError } = validateSessionId(req.body.sessionId);
    if (idError) return idError;

    const username = req.user.username;

    return await withPersonaSessionLock(username, async (): Promise<UnifiedResponse> => {
      const { response } = await loadOwnedSession(username, req.user.userId, sessionId!);
      if (response) return response;

      await discardSession(username, sessionId!);

      return json({
        success: true,
        message: 'Session discarded successfully',
      });
    });
  } catch (err) {
    console.error('[persona/generator/discard] Error:', err);
    return handleGeneratorError(err, 'Failed to discard session');
  }
}

export async function handlePersonaGeneratorAddNotes(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;

    const storageError = assertWritablePersonaStorage(req.user.username);
    if (storageError) return storageError;

    if (!isPlainObject(req.body)) {
      return error('Notes text is required', 400);
    }

    const { notes } = req.body;
    if (typeof notes !== 'string' || notes.trim().length === 0) {
      return error('Notes text is required', 400);
    }

    const username = req.user.username;
    assertProfileMemoryAvailable(username);

    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: 'Tell me about yourself, your personality, values, and what matters to you.',
      },
      {
        role: 'user',
        content: notes,
      },
    ];

    const extracted = await extractPersonaFromTranscript(messages, req.signal);

    assertProfileMemoryAvailable(username);
    const { archiveFilename } = applyPersonaDraft(extracted, 'merge', username);
    const backupPath = `persona/archives/${archiveFilename}`;

    await captureEvent(`Persona Notes - Self-Reflection\n\n${notes}`, {
      type: 'observation',
      tags: ['persona-notes', 'self-reflection', 'quick-add'],
      metadata: {
        source: 'persona-generator-notes',
        extractedPersona: true,
        confidence: extracted.confidence?.overall || 0,
      },
    });

    audit({
      category: 'action',
      level: 'info',
      event: 'persona_notes_added',
      actor: username,
      details: {
        action: 'persona_notes_added',
        notesLength: notes.length,
        archiveFilename,
        backupPath,
        confidence: extracted.confidence?.overall || 0,
        timestamp: new Date().toISOString(),
      },
    });

    return json({
      success: true,
      message: 'Notes processed and merged with persona',
      extracted,
      archiveFilename,
      backupPath,
    });
  } catch (err) {
    console.error('[persona/generator/add-notes] POST error:', err);
    return handleGeneratorError(err, 'Failed to process notes', true);
  }
}

export async function handlePersonaGeneratorResetPersona(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const ownerError = requireOwner(req);
    if (ownerError) return ownerError;

    const username = req.user.username;
    const now = new Date();
    const currentPersona = loadPersonaCore(username);
    const archiveFilename = archivePersonaCore(currentPersona, now, username);
    savePersonaCore(getDefaultPersonaCore(), now, username);
    const backupPath = `persona/archives/${archiveFilename}`;

    audit({
      category: 'action',
      level: 'info',
      event: 'persona_file_reset',
      actor: username,
      details: {
        action: 'persona_file_reset',
        reason: 'persona_generator_reset',
        archiveFilename,
        backupPath,
        timestamp: now.toISOString(),
      },
    });

    return json({
      success: true,
      archiveFilename,
      backupPath,
      message: 'Persona file reset to defaults',
    });
  } catch (err) {
    console.error('[persona/generator/reset-persona] POST error:', err);
    return handleGeneratorError(err, 'Failed to reset persona', true);
  }
}

export async function handlePersonaGeneratorPurgeSessions(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const ownerError = requireOwner(req);
    if (ownerError) return ownerError;

    const username = req.user.username;
    const deletedCount = await purgeAllSessions(username);

    audit({
      category: 'action',
      level: 'info',
      event: 'persona_sessions_purged',
      actor: username,
      details: {
        action: 'persona_sessions_purged',
        deletedCount,
        timestamp: new Date().toISOString(),
      },
    });

    return json({
      success: true,
      deletedCount,
    });
  } catch (err) {
    console.error('[persona/generator/purge-sessions] POST error:', err);
    return handleGeneratorError(err, 'Failed to purge sessions', true);
  }
}
