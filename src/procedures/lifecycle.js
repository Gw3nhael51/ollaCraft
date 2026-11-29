const crypto = require('node:crypto');

const FAILURE_CATEGORIES = Object.freeze({
  RESOURCE_SHORTAGE: 'resource_shortage',
  EXECUTION_ERROR: 'execution_error',
  OBJECTIVE_NOT_ACHIEVED: 'objective_not_achieved',
  CONTRADICTION: 'contradiction',
  INCONCLUSIVE: 'inconclusive'
});

const DEFAULT_PROMOTION_POLICY = Object.freeze({
  minSuccessfulExecutions: 3,
  minDistinctScenarios: 2,
  minEffectiveConfidence: 0.75,
  minEvaluationConfidence: 0.7,
  maxRecentContradictions: 0,
  maxHistoryEntries: 50
});

const DEFAULT_DEPRECATION_POLICY = Object.freeze({
  minPenalizableFailures: 3,
  minConsecutivePenalizableFailures: 3,
  minContradictionsForDeprecation: 2,
  maxEffectiveConfidence: 0.45,
  minQualifiedExecutions: 4
});

/**
 * Strip version or experimental suffixes from a procedure identifier
 * @param {string} id Identifier to normalize
 * @returns {string} Root identifier
 */
function stripVersionSuffix(id) {
  return String(id || '').replace(/_v\d+$/, '').replace(/_exp_\d+$/, '');
}

/**
 * Generate a unique execution identifier to prevent double counting
 * @param {string} [procedureId='proc'] Executed procedure identifier
 * @returns {string} Unique execution identifier
 */
function generateExecutionId(procedureId = 'proc') {
  const randomPart = crypto.randomUUID().slice(0, 8);
  return `exec_${procedureId}_${Date.now().toString(36)}_${randomPart}`;
}

/**
 * Summarize execution trace steps for scenario signature computation
 * @param {object} executionTrace Runner trace
 * @returns {Array<object>} Summarized steps
 */
function summarizeTraceStepsForScenario(executionTrace) {
  const steps = Array.isArray(executionTrace?.steps) ? executionTrace.steps : [];
  return steps.map(s => ({
    id: s.stepId || s.id,
    action: s.action,
    params: s.parameters || {},
    outputPos: s.output?.position || s.output?.placedPosition || null
  }));
}

/**
 * Compute a scenario fingerprint to measure independence across executions
 * @param {object} [executionTrace={}] Runner trace
 * @param {object} [evaluation={}] Evaluator result
 * @param {object} [context={}] Additional execution context
 * @returns {string} Normalized scenario key
 */
function computeScenarioSignature(executionTrace = {}, evaluation = {}, context = {}) {
  const explicitScenario = context.scenarioId || executionTrace.scenarioId;
  if (typeof explicitScenario === 'string' && explicitScenario.trim().length > 0) {
    return explicitScenario.trim();
  }

  const verifiedFacts = Array.isArray(evaluation?.verifiedFacts) ? evaluation.verifiedFacts : [];
  const payload = {
    parameters: context.parameters || executionTrace.parameters || {},
    botPosition: context.botPosition || null,
    worldSeed: context.worldSeed || null,
    verifiedActuals: verifiedFacts.map(f => ({ type: f.type, target: f.target, actual: f.actual })),
    steps: summarizeTraceStepsForScenario(executionTrace)
  };

  const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return `scen_${hash}`;
}

/**
 * Check whether an evaluation is inconclusive due to lack of observability
 * @param {object} evaluation Evaluation data from the Evaluator
 * @returns {boolean} True when the result is inconclusive
 */
function isEvaluationInconclusive(evaluation) {
  if (evaluation.status === 'inconclusive') return true;
  if (!Array.isArray(evaluation.unknownConditions) || evaluation.unknownConditions.length === 0) {
    return false;
  }
  if (!Array.isArray(evaluation.failedConditions)) return true;
  return evaluation.failedConditions.every(f => f.status === 'unknown');
}

/**
 * Accurately classify the failure cause from the trace and evaluation
 * @param {object} [evaluation={}] Evaluation data from the Evaluator
 * @param {object} [executionTrace={}] Execution trace from the Runner
 * @returns {string|null} Failure category or null on complete success
 */
function classifyFailureCause(evaluation = {}, executionTrace = {}) {
  if (!evaluation || typeof evaluation !== 'object') {
    return FAILURE_CATEGORIES.INCONCLUSIVE;
  }

  const hasContradictions = Array.isArray(evaluation.contradictions) && evaluation.contradictions.length > 0;
  const isCompleteSuccess = evaluation.status === 'achieved' &&
    evaluation.objectiveAchieved === true &&
    evaluation.postconditionsPassed === true &&
    !hasContradictions;

  if (isCompleteSuccess) return null;
  if (hasContradictions) return FAILURE_CATEGORIES.CONTRADICTION;
  if (evaluation.resourceShortage === true) return FAILURE_CATEGORIES.RESOURCE_SHORTAGE;
  if (isEvaluationInconclusive(evaluation)) return FAILURE_CATEGORIES.INCONCLUSIVE;
  if (evaluation.executionSuccess === false || executionTrace?.success === false) {
    return FAILURE_CATEGORIES.EXECUTION_ERROR;
  }
  return FAILURE_CATEGORIES.OBJECTIVE_NOT_ACHIEVED;
}

/**
 * Extract the normalized list of executed steps from a raw trace
 * @param {object} normalizedTrace Normalized execution trace
 * @returns {Array<object>} Array of step trace objects
 */
function extractStepTraces(normalizedTrace) {
  if (Array.isArray(normalizedTrace.steps)) return normalizedTrace.steps;
  if (Array.isArray(normalizedTrace.stepTraces)) return normalizedTrace.stepTraces;
  return [];
}

/**
 * Build the execution trace summary for lifecycle history recording
 * @param {object} normalizedTrace Normalized Runner trace
 * @param {object} normalizedEval Normalized Evaluator output
 * @param {Array<object>} steps Extracted steps
 * @returns {object} Structured trace summary
 */
function buildTraceSummaryObject(normalizedTrace, normalizedEval, steps) {
  const failedStep = steps.find(s => s && !s.success) || null;
  const defaultStatus = normalizedTrace.success ? 'completed' : 'failed';
  const executionSuccess = Boolean(normalizedEval.executionSuccess ?? normalizedTrace.success);

  return {
    runnerStatus: normalizedTrace.status || defaultStatus,
    executionSuccess,
    stepsExecuted: steps.length,
    durationMs: normalizedTrace.executionDurationMs || normalizedTrace.durationMs || 0,
    failedStepId: failedStep?.stepId || failedStep?.id || normalizedTrace.failedStepId || null,
    failedStepAction: failedStep?.action || null,
    failureReason: failedStep?.reason || failedStep?.error || normalizedTrace.reason || null
  };
}

/**
 * Shallow-clone an array of evaluation conditions or return an empty array
 * @param {any} arr Candidate value
 * @returns {Array<object>} Cloned array
 */
function cloneConditionArray(arr) {
  return Array.isArray(arr) ? [...arr] : [];
}

/**
 * Build the summary of verified facts and evaluation conditions
 * @param {object} normalizedEval Normalized Evaluator output
 * @param {boolean} isSuccess Global success indicator
 * @returns {object} Structured evaluation summary
 */
function buildEvaluationSummaryObject(normalizedEval, isSuccess) {
  const verifiedFacts = cloneConditionArray(normalizedEval.verifiedFacts);
  const failedConditions = cloneConditionArray(normalizedEval.failedConditions);
  const unknownConditions = cloneConditionArray(normalizedEval.unknownConditions);
  const contradictions = cloneConditionArray(normalizedEval.contradictions);
  const fallbackConfidence = isSuccess ? 1 : 0;
  const confidence = typeof normalizedEval.confidence === 'number' ? normalizedEval.confidence : fallbackConfidence;

  return {
    objectiveAchieved: Boolean(normalizedEval.objectiveAchieved),
    postconditionsPassed: Boolean(normalizedEval.postconditionsPassed),
    observabilitySufficient: unknownConditions.length === 0,
    resourceShortage: Boolean(normalizedEval.resourceShortage),
    deprecateRecommended: Boolean(normalizedEval.deprecateRecommended),
    confidence,
    verifiedFactsCount: verifiedFacts.length,
    failedConditionsCount: failedConditions.length,
    unknownConditionsCount: unknownConditions.length,
    contradictionsCount: contradictions.length,
    verifiedFacts,
    failedConditions,
    unknownConditions,
    contradictions
  };
}

/**
 * Build a normalized, timestamped evaluation record for history storage
 * @param {object} params Recording parameters
 * @param {object} params.procedure Target procedure
 * @param {object} [params.executionTrace={}] Runner trace
 * @param {object} [params.evaluation={}] Evaluator result
 * @param {object} [params.context={}] Optional execution context
 * @returns {object} Structured history entry
 */
function buildEvaluationRecord({
  procedure,
  executionTrace = {},
  evaluation = {},
  context = {}
}) {
  const normalizedTrace = executionTrace?.trace || executionTrace?.data?.trace || executionTrace || {};
  const normalizedEval = evaluation?.data || evaluation || {};
  const procedureId = procedure?.id || normalizedEval.procedureId || normalizedTrace.procedureId || 'unknown';

  const executionId = context.executionId ||
    normalizedTrace.executionId ||
    normalizedEval.executionId ||
    generateExecutionId(procedureId);

  const steps = extractStepTraces(normalizedTrace);
  const failureCategory = classifyFailureCause(normalizedEval, normalizedTrace);
  const scenarioKey = computeScenarioSignature(normalizedTrace, normalizedEval, context);

  const isSuccess = failureCategory === null &&
    normalizedEval.status === 'achieved' &&
    normalizedEval.objectiveAchieved === true &&
    normalizedEval.postconditionsPassed === true;

  const defaultEvalStatus = isSuccess ? 'achieved' : 'not_achieved';
  const isNonPenalizableCategory = failureCategory === FAILURE_CATEGORIES.RESOURCE_SHORTAGE ||
    failureCategory === FAILURE_CATEGORIES.INCONCLUSIVE;

  return {
    executionId,
    procedureId,
    procedureVersion: procedure?.version || 1,
    timestamp: context.timestamp || normalizedTrace.completedAt || new Date().toISOString(),
    scenarioKey,
    artificialRepetition: Boolean(context.artificialRepetition),
    success: isSuccess,
    status: normalizedEval.status || defaultEvalStatus,
    failureCategory,
    penalizableFailure: Boolean(!isSuccess && !isNonPenalizableCategory),
    traceSummary: buildTraceSummaryObject(normalizedTrace, normalizedEval, steps),
    evaluationSummary: buildEvaluationSummaryObject(normalizedEval, isSuccess)
  };
}

/**
 * Check whether a history entry satisfies all criteria for a qualified success
 * @param {object} entry Evaluation history entry
 * @param {number} minEvaluationConfidence Minimum required confidence score
 * @returns {boolean} True when the success is qualified
 */
function isQualifiedSuccessEntry(entry, minEvaluationConfidence) {
  const evalSum = entry.evaluationSummary || {};
  return (
    entry.success === true &&
    entry.status === 'achieved' &&
    evalSum.objectiveAchieved === true &&
    evalSum.postconditionsPassed === true &&
    evalSum.observabilitySufficient === true &&
    evalSum.contradictionsCount === 0 &&
    evalSum.confidence >= minEvaluationConfidence
  );
}

/**
 * Evaluate whether an experimental procedure is eligible for promotion to validated status
 * @param {Array<object>} [evaluationHistory=[]] Procedure evaluation history
 * @param {object} [policy={}] Custom promotion policy
 * @returns {{
 *   eligible: boolean,
 *   qualifiedSuccessCount: number,
 *   distinctScenarioCount: number,
 *   effectiveConfidence: number,
 *   reasons: string[]
 * }} Detailed promotion eligibility verdict
 */
function evaluatePromotionEligibility(evaluationHistory = [], policy = {}) {
  const cfg = { ...DEFAULT_PROMOTION_POLICY, ...policy };
  const history = Array.isArray(evaluationHistory) ? evaluationHistory : [];
  const reasons = [];

  const nonArtificial = history.filter(entry => !entry.artificialRepetition);
  const qualifiedSuccesses = nonArtificial.filter(entry => isQualifiedSuccessEntry(entry, cfg.minEvaluationConfidence));
  const distinctScenarios = new Set(qualifiedSuccesses.map(entry => entry.scenarioKey || entry.executionId));

  const relevantExecutions = nonArtificial.filter(entry =>
    entry.failureCategory !== FAILURE_CATEGORIES.RESOURCE_SHORTAGE &&
    entry.failureCategory !== FAILURE_CATEGORIES.INCONCLUSIVE
  );

  const effectiveConfidence = relevantExecutions.length > 0
    ? Number((qualifiedSuccesses.length / relevantExecutions.length).toFixed(3))
    : 0;

  const recentEntries = nonArtificial.slice(-cfg.minSuccessfulExecutions);
  const recentContradictions = recentEntries.reduce(
    (sum, entry) => sum + (entry.evaluationSummary?.contradictionsCount || 0),
    0
  );

  if (qualifiedSuccesses.length < cfg.minSuccessfulExecutions) {
    reasons.push(`Requires at least ${cfg.minSuccessfulExecutions} fully verified successes (found ${qualifiedSuccesses.length})`);
  }

  const requiredDistinct = policy.requireIndependentScenarios === false
    ? 1
    : Math.min(cfg.minDistinctScenarios, cfg.minSuccessfulExecutions);

  if (distinctScenarios.size < requiredDistinct) {
    reasons.push(`Requires at least ${requiredDistinct} independent execution scenarios (found ${distinctScenarios.size})`);
  }

  if (effectiveConfidence < cfg.minEffectiveConfidence) {
    reasons.push(`Effective confidence ${effectiveConfidence} is below threshold ${cfg.minEffectiveConfidence}`);
  }

  if (recentContradictions > cfg.maxRecentContradictions) {
    reasons.push(`Recent executions contain ${recentContradictions} trace contradiction(s)`);
  }

  return {
    eligible: reasons.length === 0,
    qualifiedSuccessCount: qualifiedSuccesses.length,
    distinctScenarioCount: distinctScenarios.size,
    effectiveConfidence,
    reasons
  };
}

/**
 * Count consecutive penalizable failures at the tail of evaluation history
 * @param {Array<object>} history Evaluation history
 * @returns {number} Number of consecutive penalizable failures
 */
function countTrailingPenalizableFailures(history) {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    const isIgnored = entry.failureCategory === FAILURE_CATEGORIES.RESOURCE_SHORTAGE ||
      entry.failureCategory === FAILURE_CATEGORIES.INCONCLUSIVE;
    if (isIgnored) continue;
    if (entry.penalizableFailure === true) {
      count++;
    } else if (entry.success === true) {
      break;
    }
  }
  return count;
}

/**
 * Analyze failure history conservatively to determine whether a procedure is a deprecation candidate
 * @param {Array<object>} [evaluationHistory=[]] Evaluation history
 * @param {object} [policy={}] Deprecation policy
 * @returns {{
 *   deprecationCandidate: boolean,
 *   shouldDeprecate: boolean,
 *   penalizableFailures: number,
 *   consecutivePenalizableFailures: number,
 *   contradictionFailures: number,
 *   resourceShortageFailures: number,
 *   effectiveConfidence: number,
 *   reasons: string[]
 * }} Deprecation analysis result
 */
function analyzeDeprecationRisk(evaluationHistory = [], policy = {}) {
  const cfg = { ...DEFAULT_DEPRECATION_POLICY, ...policy };
  const history = Array.isArray(evaluationHistory) ? evaluationHistory : [];
  const reasons = [];

  const penalizableEntries = history.filter(e => e.penalizableFailure === true);
  const contradictionEntries = history.filter(e => e.failureCategory === FAILURE_CATEGORIES.CONTRADICTION);
  const resourceShortageEntries = history.filter(e => e.failureCategory === FAILURE_CATEGORIES.RESOURCE_SHORTAGE);

  const relevantExecutions = history.filter(e =>
    e.failureCategory !== FAILURE_CATEGORIES.RESOURCE_SHORTAGE &&
    e.failureCategory !== FAILURE_CATEGORIES.INCONCLUSIVE
  );

  const relevantSuccesses = relevantExecutions.filter(e => e.success === true);
  const effectiveConfidence = relevantExecutions.length > 0
    ? Number((relevantSuccesses.length / relevantExecutions.length).toFixed(3))
    : 1;

  const consecutivePenalizableFailures = countTrailingPenalizableFailures(history);

  if (contradictionEntries.length >= cfg.minContradictionsForDeprecation) {
    reasons.push(`Detected ${contradictionEntries.length} trace contradictions with real world state`);
  }

  if (consecutivePenalizableFailures >= cfg.minConsecutivePenalizableFailures) {
    reasons.push(`Observed ${consecutivePenalizableFailures} consecutive penalizable failures under valid conditions`);
  }

  if (
    relevantExecutions.length >= cfg.minQualifiedExecutions &&
    penalizableEntries.length >= cfg.minPenalizableFailures &&
    effectiveConfidence <= cfg.maxEffectiveConfidence
  ) {
    reasons.push(
      `Low effective success rate (${effectiveConfidence}) across ${relevantExecutions.length} qualified executions`
    );
  }

  const deprecationCandidate = reasons.length > 0;
  const meetsCriticalFailureThreshold = consecutivePenalizableFailures >= cfg.minConsecutivePenalizableFailures ||
    contradictionEntries.length >= cfg.minContradictionsForDeprecation ||
    (relevantExecutions.length >= 5 && effectiveConfidence < 0.5);

  const shouldDeprecate = Boolean(
    deprecationCandidate &&
    policy.autoDeprecate !== false &&
    meetsCriticalFailureThreshold
  );

  return {
    deprecationCandidate,
    shouldDeprecate,
    penalizableFailures: penalizableEntries.length,
    consecutivePenalizableFailures,
    contradictionFailures: contradictionEntries.length,
    resourceShortageFailures: resourceShortageEntries.length,
    effectiveConfidence,
    reasons
  };
}

/**
 * Determine the next lifecycle status of a procedure after analysis
 * @param {string} currentStatus Current procedure status
 * @param {object} promotionAnalysis Promotion eligibility result
 * @param {object} deprecationAnalysis Deprecation analysis result
 * @param {object} options Protection and deprecation options
 * @returns {{ nextStatus: string, promoted: boolean, deprecated: boolean }} Computed status transition
 */
function resolveNextLifecycleStatus(currentStatus, promotionAnalysis, deprecationAnalysis, options) {
  if (currentStatus === 'experimental' && promotionAnalysis.eligible) {
    return { nextStatus: 'validated', promoted: true, deprecated: false };
  }

  const canDeprecateStatus = currentStatus === 'validated' || currentStatus === 'experimental';
  if (canDeprecateStatus && deprecationAnalysis.shouldDeprecate && options.allowDeprecation !== false) {
    if (currentStatus === 'validated' && options.protectValidatedFromAutoDeprecation === true) {
      return { nextStatus: 'validated', promoted: false, deprecated: false };
    }
    return { nextStatus: 'deprecated', promoted: false, deprecated: true };
  }

  return { nextStatus: currentStatus, promoted: false, deprecated: false };
}

/**
 * Compute updated execution counters and failure breakdown after an evaluation
 * @param {object} metadata Current procedure metadata
 * @param {object} finalRecord Current evaluation record
 * @returns {object} Updated counters and confidence score
 */
function computeUpdatedExecutionCounters(metadata, finalRecord) {
  const nextBreakdown = {
    resource_shortage: 0,
    execution_error: 0,
    objective_not_achieved: 0,
    contradiction: 0,
    inconclusive: 0,
    ...metadata.failureBreakdown
  };
  if (finalRecord.failureCategory && Object.hasOwn(nextBreakdown, finalRecord.failureCategory)) {
    nextBreakdown[finalRecord.failureCategory] += 1;
  }

  const executionCount = (metadata.executionCount || 0) + 1;
  const successCount = (metadata.successCount || 0) + (finalRecord.success ? 1 : 0);
  const failureCount = (metadata.failureCount || 0) + (finalRecord.success ? 0 : 1);
  const penalizableFailureCount = (metadata.penalizableFailureCount || 0) + (finalRecord.penalizableFailure ? 1 : 0);

  const qualifiedTotal = successCount + penalizableFailureCount;
  const fallbackConf = metadata.confidenceScore ?? 0.5;
  const rawConfidence = qualifiedTotal > 0 ? Number((successCount / qualifiedTotal).toFixed(3)) : fallbackConf;
  const confidenceScore = Math.max(0, Math.min(1, rawConfidence));

  return {
    executionCount,
    successCount,
    failureCount,
    penalizableFailureCount,
    confidenceScore,
    nextBreakdown
  };
}

/**
 * Apply an evaluation record to a procedure lifecycle without double counting
 * @param {object} procedure Procedure object to update
 * @param {object} evaluationInput Evaluator output or structured record
 * @param {object} [options={}] Runner trace and lifecycle policy options
 * @returns {{
 *   updatedProcedure: object,
 *   record: object,
 *   duplicateSkipped: boolean,
 *   promoted: boolean,
 *   deprecated: boolean,
 *   promotionAnalysis: object,
 *   deprecationAnalysis: object
 * }} Complete procedure lifecycle evolution result
 */
function applyEvaluationToLifecycle(procedure, evaluationInput, options = {}) {
  if (!procedure || typeof procedure !== 'object') {
    throw new TypeError('Procedure must be a valid object');
  }

  const metadata = procedure.metadata || {};
  const existingHistory = Array.isArray(metadata.evaluationHistory) ? [...metadata.evaluationHistory] : [];

  const isAlreadyRecord = Boolean(evaluationInput?.executionId && evaluationInput?.evaluationSummary);
  const record = isAlreadyRecord
    ? evaluationInput
    : buildEvaluationRecord({
        procedure,
        executionTrace: options.executionTrace || options.trace || {},
        evaluation: evaluationInput,
        context: options.context || options
      });

  if (existingHistory.some(item => item.executionId === record.executionId)) {
    return {
      updatedProcedure: procedure,
      record,
      duplicateSkipped: true,
      promoted: false,
      deprecated: false,
      promotionAnalysis: evaluatePromotionEligibility(existingHistory, options.promotionPolicy),
      deprecationAnalysis: analyzeDeprecationRisk(existingHistory, options.deprecationPolicy)
    };
  }

  const isDuplicateScenarioBurst = Boolean(
    options.detectArtificialRepetitions === true &&
    existingHistory.length > 0 &&
    existingHistory.at(-1).scenarioKey === record.scenarioKey
  );

  const finalRecord = isDuplicateScenarioBurst ? { ...record, artificialRepetition: true } : record;
  const maxHistory = options.maxHistoryEntries || DEFAULT_PROMOTION_POLICY.maxHistoryEntries;
  const updatedHistory = [...existingHistory, finalRecord].slice(-maxHistory);
  const counters = computeUpdatedExecutionCounters(metadata, finalRecord);

  const promotionAnalysis = evaluatePromotionEligibility(updatedHistory, {
    requireIndependentScenarios: options.requireIndependentScenarios ?? false,
    ...options.promotionPolicy
  });

  const deprecationAnalysis = analyzeDeprecationRisk(updatedHistory, {
    autoDeprecate: options.autoDeprecate ?? true,
    ...options.deprecationPolicy
  });

  const currentStatus = procedure.status || 'experimental';
  const { nextStatus, promoted, deprecated } = resolveNextLifecycleStatus(
    currentStatus,
    promotionAnalysis,
    deprecationAnalysis,
    options
  );

  const updatedProcedure = {
    ...procedure,
    status: nextStatus,
    metadata: {
      ...metadata,
      executionCount: counters.executionCount,
      successCount: counters.successCount,
      failureCount: counters.failureCount,
      penalizableFailureCount: counters.penalizableFailureCount,
      confidenceScore: counters.confidenceScore,
      effectiveConfidenceScore: promotionAnalysis.effectiveConfidence,
      failureBreakdown: counters.nextBreakdown,
      deprecationCandidate: deprecationAnalysis.deprecationCandidate,
      deprecationReasons: deprecationAnalysis.reasons,
      knownLimitations: extractKnownLimitations(updatedHistory, procedure),
      lastEvaluationAt: finalRecord.timestamp,
      lastExecutionId: finalRecord.executionId,
      evaluationHistory: updatedHistory,
      updatedAt: new Date().toISOString()
    }
  };

  return {
    updatedProcedure,
    record: finalRecord,
    duplicateSkipped: false,
    promoted,
    deprecated,
    promotionAnalysis,
    deprecationAnalysis
  };
}

/**
 * Format the limitation message associated with a failed history entry
 * @param {object} entry Failed evaluation entry
 * @returns {string|null} Limitation description or null
 */
function formatLimitationMessage(entry) {
  if (!entry || entry.success) return null;

  if (entry.failureCategory === FAILURE_CATEGORIES.RESOURCE_SHORTAGE) {
    const reason = entry.traceSummary?.failureReason || 'missing_resources';
    return `Sensitive to resource shortage (${reason})`;
  }
  if (entry.failureCategory === FAILURE_CATEGORIES.EXECUTION_ERROR) {
    const stepId = entry.traceSummary?.failedStepId || 'unknown_step';
    const action = entry.traceSummary?.failedStepAction || 'action';
    const reason = entry.traceSummary?.failureReason || 'failed';
    return `Step '${stepId}' (${action}) prone to execution error (${reason})`;
  }
  if (entry.failureCategory === FAILURE_CATEGORIES.CONTRADICTION) {
    return 'World state contradiction observed after step completion';
  }
  if (entry.failureCategory === FAILURE_CATEGORIES.OBJECTIVE_NOT_ACHIEVED) {
    return 'Steps may complete without achieving the target objective';
  }
  return null;
}

/**
 * Extract known limitations of a procedure from its evaluation history
 * @param {Array<object>} [evaluationHistory=[]] Evaluation history
 * @param {object} [procedure=null] Procedure definition
 * @returns {Array<string>} Concise list of identified limitations
 */
function extractKnownLimitations(evaluationHistory = [], procedure = null) {
  const initial = Array.isArray(procedure?.metadata?.knownLimitations) ? procedure.metadata.knownLimitations : [];
  const limitations = new Set(initial);

  for (const entry of evaluationHistory) {
    const message = formatLimitationMessage(entry);
    if (message) limitations.add(message);
  }

  return Array.from(limitations);
}

/**
 * Assign a free versioned identifier from a candidate ID and a set of taken IDs
 * @param {string} baseVersionedId Candidate versioned identifier
 * @param {Set<string>} taken Set of already assigned identifiers
 * @param {Function|null} uniqueIdGenerator Optional identifier generator function
 * @returns {string} Available identifier
 */
function resolveAvailableVersionId(baseVersionedId, taken, uniqueIdGenerator) {
  if (!taken.has(baseVersionedId)) return baseVersionedId;
  if (typeof uniqueIdGenerator === 'function') {
    return uniqueIdGenerator(baseVersionedId, taken);
  }
  let suffix = 1;
  while (taken.has(`${baseVersionedId}_${suffix}`)) {
    suffix++;
  }
  return `${baseVersionedId}_${suffix}`;
}

/**
 * Create a new experimental version linked to an origin procedure without overwriting it
 * @param {object} baseProcedure Parent procedure (often validated)
 * @param {object} [candidateChanges={}] Proposed new steps, preconditions, or parameters
 * @param {Function|null} [uniqueIdGenerator=null] Unique identifier generator function
 * @param {Set<string>|Array<string>} [existingIds=[]] Set of existing identifiers
 * @returns {object} New versioned procedure with experimental status and lineage
 */
function createVersionedProcedure(baseProcedure, candidateChanges = {}, uniqueIdGenerator = null, existingIds = []) {
  if (!baseProcedure || typeof baseProcedure !== 'object' || !baseProcedure.id) {
    throw new TypeError('Valid baseProcedure with an id is required to create a new version');
  }

  const rootId = baseProcedure.metadata?.rootId || stripVersionSuffix(baseProcedure.id);
  const parentVersion = Number.isInteger(baseProcedure.version) ? baseProcedure.version : 1;
  const requestedVersion = Number.isInteger(candidateChanges.version) ? candidateChanges.version : 2;
  const nextVersion = Math.max(parentVersion + 1, requestedVersion);

  const taken = new Set(existingIds);
  taken.add(baseProcedure.id);

  const versionedId = resolveAvailableVersionId(`${rootId}_v${nextVersion}`, taken, uniqueIdGenerator);
  const now = new Date().toISOString();
  const parentLineage = Array.from(new Set([...(baseProcedure.metadata?.lineage || []), baseProcedure.id]));
  const mergedTags = Array.from(new Set([
    ...(baseProcedure.metadata?.tags || []),
    ...(candidateChanges.metadata?.tags || []),
    rootId
  ]));

  const hasCustomSteps = Array.isArray(candidateChanges.steps) && candidateChanges.steps.length > 0;

  return {
    ...baseProcedure,
    ...candidateChanges,
    id: versionedId,
    version: nextVersion,
    name: candidateChanges.name || `${baseProcedure.name} (v${nextVersion})`,
    status: 'experimental',
    steps: hasCustomSteps ? candidateChanges.steps : baseProcedure.steps,
    preconditions: candidateChanges.preconditions || baseProcedure.preconditions || [],
    postconditions: candidateChanges.postconditions || baseProcedure.postconditions || [],
    parameters: candidateChanges.parameters || baseProcedure.parameters || {},
    metadata: {
      author: candidateChanges.metadata?.author || 'ollama_generator',
      createdAt: now,
      updatedAt: now,
      executionCount: 0,
      successCount: 0,
      failureCount: 0,
      penalizableFailureCount: 0,
      confidenceScore: 0.5,
      effectiveConfidenceScore: 0.5,
      rootId,
      parentId: baseProcedure.id,
      parentVersion,
      lineage: parentLineage,
      tags: mergedTags,
      evaluationHistory: [],
      knownLimitations: []
    }
  };
}

/**
 * Compute average duration across successful executions of a procedure
 * @param {object} proc Procedure object
 * @returns {number} Average duration in milliseconds, or Infinity when unavailable
 */
function computeAverageSuccessDuration(proc) {
  const hist = Array.isArray(proc.metadata?.evaluationHistory)
    ? proc.metadata.evaluationHistory.filter(e => e.success && e.traceSummary?.durationMs > 0)
    : [];
  if (hist.length === 0) return Infinity;
  const total = hist.reduce((s, e) => s + e.traceSummary.durationMs, 0);
  return total / hist.length;
}

/**
 * Compare performance between two versions of the same procedure
 * @param {object} versionA First version (e.g. validated v1)
 * @param {object} versionB Second version (e.g. experimental v2)
 * @returns {{
 *   preferred: object,
 *   fallback: object,
 *   comparison: {
 *     idA: string,
 *     idB: string,
 *     versionA: number,
 *     versionB: number,
 *     statusA: string,
 *     statusB: string,
 *     confidenceDelta: number,
 *     avgDurationDeltaMs: number,
 *     candidateOutperforms: boolean
 *   }
 * }} Comparison metrics and recommendation
 */
function compareProcedureVersions(versionA, versionB) {
  if (!versionA || !versionB) {
    return {
      preferred: versionA || versionB || null,
      fallback: null,
      comparison: null
    };
  }

  const confA = versionA.metadata?.effectiveConfidenceScore ?? versionA.metadata?.confidenceScore ?? 0.5;
  const confB = versionB.metadata?.effectiveConfidenceScore ?? versionB.metadata?.confidenceScore ?? 0.5;
  const durA = computeAverageSuccessDuration(versionA);
  const durB = computeAverageSuccessDuration(versionB);

  const execB = versionB.metadata?.executionCount || 0;
  const sameConfFasterValidated = confB === confA && versionB.status === 'validated' && durB <= durA;
  const candidateOutperforms = Boolean(
    versionB.status !== 'deprecated' &&
    execB >= 3 &&
    (confB > confA || sameConfFasterValidated)
  );

  let preferred = versionA.status === 'deprecated' ? versionB : versionA;
  if (candidateOutperforms) {
    preferred = versionB;
  }
  const fallback = preferred === versionB ? versionA : versionB;
  const avgDurationDeltaMs = Number.isFinite(durA) && Number.isFinite(durB) ? Math.round(durB - durA) : 0;

  return {
    preferred,
    fallback,
    comparison: {
      idA: versionA.id,
      idB: versionB.id,
      versionA: versionA.version || 1,
      versionB: versionB.version || 1,
      statusA: versionA.status,
      statusB: versionB.status,
      confidenceDelta: Number((confB - confA).toFixed(3)),
      avgDurationDeltaMs,
      candidateOutperforms
    }
  };
}

/**
 * Check whether a procedure matches the target objective for knowledge synthesis
 * @param {object} proc Procedure to test
 * @param {string} cleanObj Lowercase trimmed objective string
 * @returns {boolean} True when the procedure matches
 */
function matchesKnowledgeObjective(proc, cleanObj) {
  if (!proc) return false;
  const id = String(proc.id || '').toLowerCase();
  const rootId = String(proc.metadata?.rootId || '').toLowerCase();
  const name = String(proc.name || '').toLowerCase();
  const tags = Array.isArray(proc.metadata?.tags) ? proc.metadata.tags.map(t => String(t).toLowerCase()) : [];

  return (
    tags.includes(cleanObj) ||
    id === cleanObj ||
    rootId === cleanObj ||
    id.includes(cleanObj) ||
    name.includes(cleanObj)
  );
}

/**
 * Collect past failures of a procedure into summary entries
 * @param {object} proc Analyzed procedure
 * @returns {Array<object>} List of formatted failure entries
 */
function collectPastFailuresForProcedure(proc) {
  const history = proc.metadata?.evaluationHistory || [];
  return history
    .filter(entry => entry && !entry.success)
    .map(entry => ({
      executionId: entry.executionId,
      procedureId: proc.id,
      procedureVersion: proc.version || 1,
      timestamp: entry.timestamp,
      failureCategory: entry.failureCategory,
      failedStepId: entry.traceSummary?.failedStepId || null,
      failedStepAction: entry.traceSummary?.failedStepAction || null,
      reason: entry.traceSummary?.failureReason || null,
      resourceShortage: Boolean(entry.evaluationSummary?.resourceShortage)
    }));
}

/**
 * Aggregate preconditions, known limitations, and past failures across a collection of procedures
 * @param {Array<object>} matching Selected matching procedures
 * @returns {{
 *   totalExecutions: number,
 *   totalSuccesses: number,
 *   totalPenalizableFailures: number,
 *   usualPreconditions: Array<object>,
 *   knownLimitations: Array<string>,
 *   pastFailures: Array<object>
 * }} Aggregated statistics and insights
 */
function aggregateHistoricalKnowledge(matching) {
  let totalExecutions = 0;
  let totalSuccesses = 0;
  let totalPenalizableFailures = 0;
  const preconditionMap = new Map();
  const limitationsSet = new Set();
  const pastFailures = [];

  for (const proc of matching) {
    const meta = proc.metadata || {};
    totalExecutions += meta.executionCount || 0;
    totalSuccesses += meta.successCount || 0;
    totalPenalizableFailures += meta.penalizableFailureCount ?? meta.failureCount ?? 0;

    for (const pre of proc.preconditions || []) {
      preconditionMap.set(JSON.stringify(pre), pre);
    }
    for (const lim of meta.knownLimitations || []) {
      limitationsSet.add(lim);
    }
    pastFailures.push(...collectPastFailuresForProcedure(proc));
  }

  return {
    totalExecutions,
    totalSuccesses,
    totalPenalizableFailures,
    usualPreconditions: Array.from(preconditionMap.values()),
    knownLimitations: Array.from(limitationsSet),
    pastFailures
  };
}

/**
 * Sort an array of procedures in descending order of effective confidence
 * @param {Array<object>} arr Procedure array
 * @returns {Array<object>} Sorted array
 */
function sortProceduresByQuality(arr) {
  return [...arr].sort((a, b) => {
    const confA = a.metadata?.effectiveConfidenceScore ?? a.metadata?.confidenceScore ?? 0.5;
    const confB = b.metadata?.effectiveConfidenceScore ?? b.metadata?.confidenceScore ?? 0.5;
    if (confA !== confB) return confB - confA;
    return (b.metadata?.executionCount || 0) - (a.metadata?.executionCount || 0);
  });
}

/**
 * Synthesize all available procedural knowledge for a given objective or the entire memory store
 * @param {Array<object>} [procedures=[]] List of procedures known in memory
 * @param {string|null} [objective=null] Optional objective filter
 * @returns {{
 *   objective: string|null,
 *   validatedProcedures: Array<object>,
 *   experimentalVariants: Array<object>,
 *   deprecatedProcedures: Array<object>,
 *   recommendedProcedure: object|null,
 *   fallbackProcedure: object|null,
 *   overallSuccessRate: number,
 *   effectiveSuccessRate: number,
 *   usualPreconditions: Array<object>,
 *   knownLimitations: Array<string>,
 *   pastFailures: Array<object>,
 *   reusableSteps: Array<object>
 * }} Consolidated knowledge base for Manager and Generator
 */
function buildProceduralKnowledgeSummary(procedures = [], objective = null) {
  const list = Array.isArray(procedures) ? procedures : [];
  const cleanObj = typeof objective === 'string' && objective.trim().length > 0
    ? objective.toLowerCase().trim()
    : null;

  const matching = cleanObj
    ? list.filter(proc => matchesKnowledgeObjective(proc, cleanObj))
    : list.filter(Boolean);

  const validatedProcedures = sortProceduresByQuality(matching.filter(p => p.status === 'validated'));
  const experimentalVariants = sortProceduresByQuality(matching.filter(p => p.status === 'experimental'));
  const deprecatedProcedures = matching.filter(p => p.status === 'deprecated');

  const secondaryExperimental = validatedProcedures[0] ? experimentalVariants[0] : experimentalVariants[1];
  let recommendedProcedure = validatedProcedures[0] || experimentalVariants[0] || null;
  let fallbackProcedure = validatedProcedures[1] || secondaryExperimental || null;

  if (validatedProcedures.length > 0 && experimentalVariants.length > 0) {
    const cmp = compareProcedureVersions(validatedProcedures[0], experimentalVariants[0]);
    recommendedProcedure = cmp.preferred;
    fallbackProcedure = cmp.fallback;
  }

  const aggregated = aggregateHistoricalKnowledge(matching);
  const overallSuccessRate = aggregated.totalExecutions > 0
    ? Number((aggregated.totalSuccesses / aggregated.totalExecutions).toFixed(3))
    : 0;

  const effectiveTotal = aggregated.totalSuccesses + aggregated.totalPenalizableFailures;
  const effectiveSuccessRate = effectiveTotal > 0
    ? Number((aggregated.totalSuccesses / effectiveTotal).toFixed(3))
    : overallSuccessRate;

  const reusableSteps = validatedProcedures.map(proc => ({
    procedureId: proc.id,
    version: proc.version || 1,
    name: proc.name,
    confidenceScore: proc.metadata?.confidenceScore ?? 1,
    stepsCount: Array.isArray(proc.steps) ? proc.steps.length : 0,
    preconditions: proc.preconditions || [],
    postconditions: proc.postconditions || []
  }));

  return {
    objective: cleanObj,
    validatedProcedures,
    experimentalVariants,
    deprecatedProcedures,
    recommendedProcedure,
    fallbackProcedure,
    overallSuccessRate,
    effectiveSuccessRate,
    usualPreconditions: aggregated.usualPreconditions,
    knownLimitations: aggregated.knownLimitations,
    pastFailures: aggregated.pastFailures,
    reusableSteps
  };
}

module.exports = {
  FAILURE_CATEGORIES,
  DEFAULT_PROMOTION_POLICY,
  DEFAULT_DEPRECATION_POLICY,
  stripVersionSuffix,
  generateExecutionId,
  computeScenarioSignature,
  classifyFailureCause,
  buildEvaluationRecord,
  evaluatePromotionEligibility,
  analyzeDeprecationRisk,
  applyEvaluationToLifecycle,
  extractKnownLimitations,
  createVersionedProcedure,
  compareProcedureVersions,
  buildProceduralKnowledgeSummary
};
