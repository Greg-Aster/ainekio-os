/**
 * Desire Generator — Nurturing, Decay, Activation, and Review Formatting
 */

import { createHash } from 'node:crypto';
import {
  audit,
  submitDesireAgent,
  hasDesireActivationCapacity,
  isDesireActivationEligible,
  calculateElapsedDecay,
  calculateEffectiveStrength,
  loadConfig,
  moveDesire,
  listActiveDesires,
  listNascentDesires,
  incrementMetric,
  applyDesireRelevance,
  listAllDesires,
  OPEN_DESIRE_STATUSES,
  depreciateDesire,
  type Desire,
  type DesireCandidate,
  type DesireSummary,
  type DesireReinforcementDecision,
} from '@metahuman/core';
import {
  LOG_PREFIX,
  type AgencyStrengthChange,
  type AgencyActivation,
  type NurtureResult,
  type AgencyReviewReport,
} from './types.js';

/** Equivalent outcomes share one intention even when their titles differ. */
export function selectUniqueDesireCandidates(
  candidates: DesireCandidate[],
  existing: DesireSummary[],
): DesireCandidate[] {
  const seen = new Set(existing.map(desire => desire.outcomeKey).filter(Boolean));
  return candidates.filter(candidate => {
    if (seen.has(candidate.outcomeKey)) return false;
    seen.add(candidate.outcomeKey);
    return true;
  });
}

function reinforcementEvidenceFingerprint(decision: DesireReinforcementDecision): string {
  return createHash('sha256')
    .update(JSON.stringify([...decision.evidenceIds].sort()))
    .digest('hex')
    .slice(0, 24);
}

/**
 * Load the only Desire states governed by reinforcement and decay.
 */
export async function loadNurturableDesires(username: string): Promise<Desire[]> {
  return (await listAllDesires(username)).filter(desire => OPEN_DESIRE_STATUSES.includes(desire.status));
}

export async function reconcileSavedZeroDesires(username: string): Promise<void> {
  for (const desire of await listAllDesires(username)) {
    if (desire.strength === 0 && (desire.status === 'archived' || OPEN_DESIRE_STATUSES.includes(desire.status))) {
      await submitDesireAgent({
        operation: 'archive',
        desireId: desire.id,
        reason: desire.dispositionReason || 'Desire strength is zero',
        idempotencyKey: `desire-archive:${desire.id}:${desire.completedAt || desire.updatedAt}`,
        username,
        source: 'system',
      });
    }
  }
}

export function projectedArchiveCount(
  desires: Desire[],
  reinforcements: Map<string, DesireReinforcementDecision>,
  config: Awaited<ReturnType<typeof loadConfig>>,
  now: string,
): number {
  return desires.filter(desire => {
    if (desire.strength === 0) return true;
    const decision = reinforcements.get(desire.id);
    if (decision) return decision.targetStrength === 0;
    if (!config.thresholds.decay.enabled) return false;
    const reduction = calculateElapsedDecay(
      desire.lastDecayAt || desire.lastReviewedAt || desire.updatedAt,
      now,
      desire.decayRate ?? config.thresholds.decay.ratePerDay,
    );
    return reduction > 0 && Math.max(0, desire.strength - reduction) === 0;
  }).length;
}

/**
 * Commit already-validated nurture decisions. No model work is allowed here:
 * a malformed generation or reinforcement response must fail before storage changes.
 */
export async function applyNurtureDecisions(
  username: string,
  desires: Desire[],
  reinforcements: Map<string, DesireReinforcementDecision>,
  config: Awaited<ReturnType<typeof loadConfig>>,
  now: string,
): Promise<NurtureResult> {
  if (desires.length === 0) {
    console.log(`${LOG_PREFIX} No existing desires to nurture`);
    return { reinforced: [], decayed: [], archived: [] };
  }

  console.log(`${LOG_PREFIX} Nurturing ${desires.length} existing desires...`);
  const reinforced: AgencyStrengthChange[] = [];
  const decayed: AgencyStrengthChange[] = [];
  const archived: AgencyStrengthChange[] = [];

  for (const desire of desires) {
    if (desire.strength === 0) continue;
    const decision = reinforcements.get(desire.id);

    if (decision) {
      const primaryEvidence = decision.evidence[0];
      if (primaryEvidence) {
        const evidenceId = `generator:${desire.id}:${reinforcementEvidenceFingerprint(decision)}`;
        const alreadyReviewed = desire.evidence?.some(item => item.id === evidenceId);
        const updated = await applyDesireRelevance(desire.id, {
          targetStrength: decision.targetStrength,
          reason: decision.reason,
          evidence: {
            id: evidenceId,
            kind: 'relevance',
            source: primaryEvidence.source,
            sourceId: primaryEvidence.sourceId,
            summary: decision.reason,
            observedAt: now,
          },
        }, username);
        if (updated?.strength === 0) {
          await submitDesireAgent({
            operation: 'archive',
            desireId: updated.id,
            reason: decision.reason,
            idempotencyKey: `desire-archive:${updated.id}:${updated.completedAt || updated.updatedAt}`,
            username,
            source: 'system',
          });
        }
        if (updated && !alreadyReviewed && updated.strength !== desire.strength) {
          const change = {
            desireId: desire.id,
            title: desire.title,
            previousStrength: desire.strength,
            newStrength: updated.strength,
            change: updated.strength - desire.strength,
            reason: decision.reason,
            evidence: decision.evidence,
          };
          if (updated.status === 'archived' && desire.status !== 'archived') archived.push(change);
          else if (change.change > 0) reinforced.push(change);
          else decayed.push(change);
        }
      }
    } else {
      if (!config.thresholds.decay.enabled) continue;
      const reduction = calculateElapsedDecay(
        desire.lastDecayAt || desire.lastReviewedAt || desire.updatedAt,
        now,
        desire.decayRate ?? config.thresholds.decay.ratePerDay,
      );
      if (reduction <= 0) continue;
      const finalStrength = Math.max(0, desire.strength - reduction);
      const shouldAbandon = finalStrength === 0;
      const updated = await depreciateDesire(desire.id, {
        reduction,
        reason: `Elapsed-time decay through ${now}`,
      }, username);
      if (!updated) continue;

      if (shouldAbandon) {
        await submitDesireAgent({
          operation: 'archive',
          desireId: desire.id,
          reason: `Elapsed-time decay through ${now} reduced strength to zero`,
          idempotencyKey: `desire-archive:${desire.id}:${updated.completedAt || updated.updatedAt}`,
          username,
          source: 'system',
        });
        archived.push({
          desireId: desire.id,
          title: desire.title,
          previousStrength: desire.strength,
          newStrength: updated.strength,
          change: updated.strength - desire.strength,
          reason: `Elapsed-time decay through ${now} reduced strength to the archive threshold`,
        });
        console.log(`${LOG_PREFIX} 📦 Archived "${desire.title}" (decayed below minimum)`);

        audit({
          category: 'agent',
          level: 'info',
          event: 'desire_archived_after_decay',
          actor: 'desire-agent',
          details: { desireId: desire.id, title: desire.title, finalStrength: updated.strength, username },
        });
      } else {
        decayed.push({
          desireId: desire.id,
          title: desire.title,
          previousStrength: desire.strength,
          newStrength: updated.strength,
          change: updated.strength - desire.strength,
          reason: `No fresh reinforcing evidence; elapsed-time decay applied through ${now}`,
        });
        console.log(`${LOG_PREFIX} ↓ Decayed "${desire.title}" → ${updated.strength.toFixed(2)}`);
      }
    }
  }

  console.log(`${LOG_PREFIX} Nurture complete: ${reinforced.length} reinforced, ${decayed.length} decayed, ${archived.length} archived`);
  if (archived.length > 0) await incrementMetric('totalAbandoned', archived.length, username);
  return { reinforced, decayed, archived };
}

/**
 * Check if any desires have crossed the activation threshold.
 * Moves nascent desires to pending when they reach sufficient strength.
 */
export async function checkActivations(
  username: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
): Promise<AgencyActivation[]> {
  const nascentDesires = await listNascentDesires(username);
  const activeDesires = await listActiveDesires(username);

  const now = new Date().toISOString();
  const activated: AgencyActivation[] = [];

  const currentActive = activeDesires.length;
  const maxActive = config.limits.maxActiveDesires;

  for (const desire of nascentDesires) {
    if (!hasDesireActivationCapacity(currentActive + activated.length, config)) {
      console.log(`${LOG_PREFIX} Active desire limit reached (${maxActive})`);
      break;
    }

    if (isDesireActivationEligible(desire)) {
      const oldStatus = desire.status;
      desire.status = 'pending';
      desire.currentStage = 'strengthening';
      desire.activatedAt = now;
      desire.updatedAt = now;
      await moveDesire(desire, oldStatus, 'pending', username);

      const effectiveStrength = calculateEffectiveStrength(desire.strength, desire.baseWeight);
      activated.push({
        desireId: desire.id,
        title: desire.title,
        strength: desire.strength,
        effectiveStrength,
        threshold: desire.threshold,
      });
      console.log(`${LOG_PREFIX} ⬆ Activated "${desire.title}" (effective: ${effectiveStrength.toFixed(2)}, threshold: ${desire.threshold})`);

      audit({
        category: 'agent',
        level: 'info',
        event: 'desire_activated',
        actor: 'desire-agent',
        details: {
          desireId: desire.id,
          title: desire.title,
          strength: desire.strength,
          effectiveStrength,
          threshold: desire.threshold,
          source: desire.source,
          reinforcements: desire.reinforcements,
          runCount: desire.runCount,
          username,
        },
      });
    }
  }

  if (activated.length > 0) {
    console.log(`${LOG_PREFIX} ${activated.length} desire(s) activated (crossed threshold)`);
  }

  return activated;
}

/** Keep the operational report in audit data; narrative receives only bounded lifecycle facts. */
export function formatAgencyReview(report: AgencyReviewReport): string {
  return `Desire Agent reviewed ${report.freshEvidenceCount} new evidence items: ${report.created.length} new, ${report.reinforced.length} reinforced, ${report.activated.length} ready for planning, ${report.archived.length} archived. Pending work is tracked by Agency; only an approved plan may execute.`;
}
