function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBodyEventDialogueMessage(item: { meta?: Record<string, unknown> | null }): boolean {
  if (!isRecord(item.meta)) return false;
  return item.meta.origin === 'body_event' || item.meta.dialogueSource === 'body-event'
    || (Array.isArray(item.meta.tags) && item.meta.tags.includes('body-event'));
}

function resolveBodyEventMarker(item: { meta?: Record<string, unknown> | null }): string {
  const tags = isRecord(item.meta) && Array.isArray(item.meta.tags)
    ? item.meta.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && t.trim() !== 'body-event')
    : [];
  const kind = tags[0]?.trim()
    || (isRecord(item.meta) && typeof item.meta.bodyEventKind === 'string' && item.meta.bodyEventKind.trim()
      ? item.meta.bodyEventKind.trim()
      : '');
  return kind ? `[Body event: ${kind}]` : '[Body event]';
}

function resolveBodyEventExecutionKey(item: { meta?: Record<string, unknown> | null }): string | null {
  if (!isRecord(item.meta)) return null;
  if (typeof item.meta.executionId === 'string' && item.meta.executionId.trim()) {
    return item.meta.executionId.trim();
  }
  if (typeof item.meta.idempotencyKey === 'string' && item.meta.idempotencyKey.trim()) {
    const colonIdx = item.meta.idempotencyKey.indexOf(':');
    return colonIdx > 0 ? item.meta.idempotencyKey.slice(0, colonIdx) : item.meta.idempotencyKey.trim();
  }
  return null;
}

function isAutonomousDialogueMessage(item: { role?: string; source?: string; meta?: Record<string, unknown> | null }): boolean {
  if (item.role !== 'assistant' || isBodyEventDialogueMessage(item)) return false;
  if (item.source === 'autonomy') return true;
  return isRecord(item.meta) && (
    item.meta.source === 'autonomy' || item.meta.origin === 'autonomy' || item.meta.dialogueSource === 'robot-autonomy-controller'
  );
}

/**
 * Projects prior human-assistant dialogue turns as native `user`/`assistant`
 * prefix messages (`messages[1 .. K]`) ahead of the active turn's user envelope,
 * enabling block-anchored cross-turn KV cache reuse in `llama.cpp`.
 *
 * - Unprompted `meta.source === 'autonomy'` monologues are never concatenated
 *   into synthetic multi-paragraph `assistant` replies to prior human turns.
 * - Physical `body_event` turns emit a concise attributed `[Body event: <kind>]`
 *   `user` boundary marker (coalescing multi-step speech from the same execution
 *   while retaining at most the 2 most recent consecutive body-event pairs between
 *   human turns) so unrelated body events never merge onto prior human replies or
 *   accumulate into multi-kilobyte assistant echo blocks.
 */
export function buildToolLoopDialoguePrefixMessages(
  recentDialogue?: ReadonlyArray<{
    role: string;
    content: string;
    source?: string;
    meta?: Record<string, unknown> | null;
  }>,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (!Array.isArray(recentDialogue) || recentDialogue.length === 0) {
    return [];
  }
  type PrefixEntry = {
    role: 'user' | 'assistant';
    content: string;
    autonomous?: boolean;
    bodyEvent?: boolean;
    bodyEventMarker?: boolean;
    executionKey?: string | null;
  };
  const normalized: PrefixEntry[] = [];
  for (const item of recentDialogue) {
    if (!item || typeof item.content !== 'string') continue;
    const text = item.content.trim();
    if (!text) continue;
    const role: 'user' | 'assistant' = item.role === 'assistant' ? 'assistant' : 'user';
    const isAutonomous = isAutonomousDialogueMessage(item);
    const isBodyEvent = role === 'assistant' && isBodyEventDialogueMessage(item);
    const hasInReplyTo = isRecord(item.meta) && typeof item.meta.inReplyTo === 'string' && Boolean(item.meta.inReplyTo.trim());
    const prev = normalized.at(-1);

    if (isAutonomous) {
      // Never merge consecutive autonomous monologues onto a preceding assistant
      // reply, and never pair an unprompted autonomous monologue (without inReplyTo)
      // as a synthetic reply to an unanswered human message.
      if (prev?.role === 'assistant') continue;
      if (prev?.role === 'user' && !hasInReplyTo) continue;
    }

    if (isBodyEvent) {
      const execKey = resolveBodyEventExecutionKey(item);
      if (prev?.role === 'assistant' && prev.bodyEvent && execKey && prev.executionKey === execKey) {
        if (prev.content !== text && !prev.content.includes(text)) {
          prev.content = `${prev.content}\n\n${text}`;
        }
        continue;
      }
      const marker = resolveBodyEventMarker(item);
      if (prev?.role === 'user') {
        prev.content = `${prev.content}\n\n${marker}`;
        normalized.push({ role: 'assistant', content: text, bodyEvent: true, executionKey: execKey });
      } else {
        let trailingBodyPairs = 0;
        for (let i = normalized.length - 1; i >= 1; i -= 2) {
          const a = normalized[i];
          const u = normalized[i - 1];
          if (a?.role === 'assistant' && a.bodyEvent && u?.role === 'user' && u.bodyEventMarker) {
            trailingBodyPairs += 1;
          } else {
            break;
          }
        }
        if (trailingBodyPairs >= 2) {
          normalized.splice(normalized.length - trailingBodyPairs * 2, 2);
        }
        normalized.push({ role: 'user', content: marker, bodyEventMarker: true });
        normalized.push({ role: 'assistant', content: text, bodyEvent: true, executionKey: execKey });
      }
      continue;
    }

    if (prev && prev.role === role) {
      if (role === 'assistant' && prev.autonomous && isAutonomous) continue;
      if (role === 'assistant' && prev.autonomous) prev.autonomous = false;
      if (prev.content !== text && !prev.content.includes(text)) {
        prev.content = `${prev.content}\n\n${text}`;
      }
    } else {
      normalized.push({ role, content: text, ...(isAutonomous ? { autonomous: true } : {}) });
    }
  }
  const firstUserIdx = normalized.findIndex(m => m.role === 'user');
  if (firstUserIdx < 0) {
    return [];
  }
  return normalized.slice(firstUserIdx).map(({ role, content }) => ({ role, content }));
}
