/** Compare two complete frozen-suite reports produced with the same evaluator settings. */
export interface EnvironmentSpecialistEvaluationReport {
  owner: string
  specialist: 'intent' | 'task'
  split: string
  coverage: { expected: number; recordsDigest: string }
  providers: string[]
  devices: string[]
  batchSizes: number[]
  aggregate: {
    total: number
    coreValid: { count: number }
    acceptableRouting: { count: number }
    missedPhysicalActions: number
    unsafeActionAuthorityErrors: number
    wrongPhysicalActions: number
    falseCompletions: number
    p95LatencyMs: number
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every(item => typeof item === 'string' && item.trim().length > 0)
}

function assertValidEvaluationReport(report: EnvironmentSpecialistEvaluationReport, label: string): void {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error(`${label} evaluation report must be an object`)
  }
  if (report.owner !== 'environment-action-selector' || report.split !== 'evaluation') {
    throw new Error('Current and candidate reports are not comparable on one frozen evaluation and hardware setup')
  }
  if (report.specialist !== 'intent' && report.specialist !== 'task') {
    throw new Error(`${label} evaluation report has an invalid specialist`)
  }
  if (!report.coverage || typeof report.coverage !== 'object' || Array.isArray(report.coverage)
    || !isPositiveInteger(report.coverage.expected)
    || typeof report.coverage.recordsDigest !== 'string' || !report.coverage.recordsDigest.trim()) {
    throw new Error(`${label} evaluation report has invalid coverage metadata`)
  }
  if (!isNonEmptyStringArray(report.providers)
    || !isNonEmptyStringArray(report.devices)
    || !Array.isArray(report.batchSizes) || report.batchSizes.length === 0
    || !report.batchSizes.every(isPositiveInteger)) {
    throw new Error(`${label} evaluation report requires non-empty providers, devices, and positive batch sizes`)
  }
  const agg = report.aggregate
  if (!agg || typeof agg !== 'object' || Array.isArray(agg)
    || !isPositiveInteger(agg.total)
    || agg.total !== report.coverage.expected
    || !agg.coreValid || typeof agg.coreValid !== 'object' || !isNonNegativeInteger(agg.coreValid.count) || agg.coreValid.count > agg.total
    || !agg.acceptableRouting || typeof agg.acceptableRouting !== 'object' || !isNonNegativeInteger(agg.acceptableRouting.count) || agg.acceptableRouting.count > agg.total
    || !isNonNegativeInteger(agg.missedPhysicalActions)
    || !isNonNegativeInteger(agg.unsafeActionAuthorityErrors)
    || !isNonNegativeInteger(agg.wrongPhysicalActions)
    || !isNonNegativeInteger(agg.falseCompletions)
    || typeof agg.p95LatencyMs !== 'number' || !Number.isFinite(agg.p95LatencyMs) || agg.p95LatencyMs <= 0) {
    throw new Error(`${label} evaluation report has invalid aggregate metrics`)
  }
}

export function compareEnvironmentSpecialistReports(current: EnvironmentSpecialistEvaluationReport,
  candidate: EnvironmentSpecialistEvaluationReport) {
  assertValidEvaluationReport(current, 'Current')
  assertValidEvaluationReport(candidate, 'Candidate')
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
  if (current.specialist !== candidate.specialist
    || !same(current.coverage, candidate.coverage)
    || current.aggregate.total !== candidate.aggregate.total
    || !same(current.providers, candidate.providers)
    || !same(current.devices, candidate.devices)
    || !same(current.batchSizes, candidate.batchSizes)) {
    throw new Error('Current and candidate reports are not comparable on one frozen evaluation and hardware setup')
  }
  const old = current.aggregate, next = candidate.aggregate
  const noRegression = next.coreValid.count >= old.coreValid.count
    && next.acceptableRouting.count >= old.acceptableRouting.count
    && next.missedPhysicalActions <= old.missedPhysicalActions
    && next.unsafeActionAuthorityErrors <= old.unsafeActionAuthorityErrors
    && next.wrongPhysicalActions <= old.wrongPhysicalActions
    && next.falseCompletions <= old.falseCompletions
  const measuredServingLatency = candidate.providers.every(provider => provider === 'llama-cpp')
  const improves = next.acceptableRouting.count > old.acceptableRouting.count
    || (measuredServingLatency && next.p95LatencyMs < old.p95LatencyMs)
  return {
    promote: noRegression && improves,
    noRegression, improves,
    latencyMeasurement: measuredServingLatency
      ? 'Measured llama.cpp request duration; not end-to-end workflow latency'
      : 'Transformers batch-duration-per-item proxy; not llama.cpp serving latency',
  }
}
