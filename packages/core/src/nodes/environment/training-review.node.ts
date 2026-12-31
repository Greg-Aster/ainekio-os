import {
  readEnvironmentTrainingBank,
  readEnvironmentTrainingEvidenceForProfile, saveEnvironmentTrainingProposal,
} from '../../training/environment-training-bank.js'
import { defineNode } from '../types.js'
import { environmentTrainingReviewInputSchema, environmentTrainingReviewSaveSchema } from './training-review.schemas.js'

type Bank = 'decision'

function reviewIdentity(context: Record<string, any>): { username: string; bank: Bank; candidateId: string } {
  const username = context.username
  const request = context.environmentTrainingReview
  if (typeof username !== 'string' || !username
    || !request || request.bank !== 'decision'
    || typeof request.candidateId !== 'string' || !request.candidateId) {
    throw new Error('Training curator requires a profile, bank, and saved decision identity')
  }
  return { username, bank: request.bank, candidateId: request.candidateId }
}

export const environmentTrainingReviewInputNode = defineNode({
  ...environmentTrainingReviewInputSchema,
  async execute(_inputs, context, properties) {
    const { username, bank, candidateId } = reviewIdentity(context)
    const candidates = readEnvironmentTrainingBank(username).candidates
    const candidate = candidates.find(value => value.id === candidateId)
    if (!candidate) throw new Error(`Training decision ${candidateId} does not exist`)
    const systemPrompt = properties?.systemPrompt
    if (typeof systemPrompt !== 'string' || !systemPrompt.trim()) throw new Error('Training curator graph has no instructions')
    const evidence = readEnvironmentTrainingEvidenceForProfile(username, candidate.executionId, candidates)
    return {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify({ specialist: candidate.specialist,
          decisionIdentity: { id: candidate.id, sourceDigest: candidate.sourceDigest, executionId: candidate.executionId },
          originalInput: { system: candidate.system, user: candidate.user },
          originalOutput: candidate.observedOutput,
          executionEvidence: evidence }) },
      ],
      bank, candidateId, sourceDigest: candidate.sourceDigest,
    }
  },
})

export const environmentTrainingReviewSaveNode = defineNode({
  ...environmentTrainingReviewSaveSchema,
  async execute(inputs, context) {
    const { username, bank: contextBank, candidateId: contextCandidateId } = reviewIdentity(context)
    const bank = inputs.bank as Bank
    const candidateId = String(inputs.candidateId ?? '')
    const sourceDigest = String(inputs.sourceDigest ?? '')
    if (bank !== contextBank || candidateId !== contextCandidateId) {
      throw new Error('Curator proposal identity does not match the requested training review')
    }
    const rawParsed: unknown = JSON.parse(String(inputs.response ?? ''))
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error(`Curator returned an incomplete review for ${candidateId}`)
    }
    const parsed = rawParsed as Record<string, unknown>
    const correction = (Object.hasOwn(parsed, 'correctedOutput') ? parsed.correctedOutput : undefined)
      ?? (Object.hasOwn(parsed, 'corrected_output') ? parsed.corrected_output : undefined)
      ?? (Object.hasOwn(parsed, 'corrected output') ? parsed['corrected output'] : undefined)
    const correctedOutput = typeof correction === 'string' ? correction
      : correction && typeof correction === 'object' ? JSON.stringify(correction) : undefined
    const verdict = Object.hasOwn(parsed, 'verdict') ? parsed.verdict : undefined
    const reason = Object.hasOwn(parsed, 'reason') ? parsed.reason : undefined
    if (!['correct', 'incorrect', 'uncertain'].includes(String(verdict))
      || typeof reason !== 'string' || !reason.trim()
      || verdict === 'incorrect' && !correctedOutput?.trim()) {
      throw new Error(`Curator returned an incomplete review for ${candidateId}`)
    }
    saveEnvironmentTrainingProposal(username, bank, {
      candidateId, sourceDigest, verdict: verdict as 'correct' | 'incorrect' | 'uncertain',
      reason, ...(correctedOutput ? { correctedOutput } : {}),
    })
    return { saved: true, verdict }
  },
})
