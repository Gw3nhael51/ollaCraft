const { createResult } = require('../actions/primitives/result');
const { IDENTIFIER_REGEX, IDENTIFIER_MAX_LENGTH } = require('./schema');
const { createDefaultRegistry } = require('./registry');
const { validateProcedure, findMissingSmelting } = require('./validator');
const { saveProcedure, loadProcedure, listProcedures } = require('./store');
const {
  stripVersionSuffix,
  applyEvaluationToLifecycle,
  createVersionedProcedure,
  compareProcedureVersions,
  buildProceduralKnowledgeSummary
} = require('./lifecycle');

const STATUS_WEIGHTS = Object.freeze({
  validated: 2,
  experimental: 1,
  deprecated: 0
});

/**
 * Normalize a raw string into an identifier matching the DSL schema
 * @param {string} rawId Proposed raw identifier
 * @returns {string} Valid normalized identifier
 */
function sanitizeProcedureId(rawId) {
  let cleaned = String(rawId || 'experimental_proc')
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, '_');

  while (cleaned.startsWith('_')) cleaned = cleaned.slice(1);
  while (cleaned.endsWith('_')) cleaned = cleaned.slice(0, -1);
  cleaned = cleaned.slice(0, 48);

  return cleaned.length > 0 ? cleaned : 'experimental_proc';
}

/**
 * Generate a unique procedure identifier guaranteed not to collide with existing IDs
 * @param {string} baseId Desired base identifier
 * @param {Set<string>|Array<string>} [existingIds=[]] Already occupied identifiers
 * @returns {string} Unique identifier matching IDENTIFIER_REGEX
 */
function generateUniqueProcedureId(baseId, existingIds = []) {
  const taken = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const cleanBase = sanitizeProcedureId(baseId);

  if (IDENTIFIER_REGEX.test(cleanBase) && !taken.has(cleanBase)) {
    return cleanBase;
  }

  let counter = 1;
  while (counter < 10000) {
    const suffix = `_exp_${counter}`;
    const prefixMaxLen = IDENTIFIER_MAX_LENGTH - suffix.length;
    const candidate = `${cleanBase.slice(0, prefixMaxLen)}${suffix}`;
    if (!taken.has(candidate) && IDENTIFIER_REGEX.test(candidate)) {
      return candidate;
    }
    counter++;
  }

  const timestampSuffix = `_${Date.now().toString(36)}`;
  return `${cleanBase.slice(0, IDENTIFIER_MAX_LENGTH - timestampSuffix.length)}${timestampSuffix}`;
}

/**
 * Update procedure execution statistics and handle promotion or deprecation transitions
 * @param {object} procedure Procedure object to update
 * @param {boolean|object} successOrEvaluation Boolean flag or full Evaluator report
 * @param {object} [options={}] Trace and lifecycle policy options
 * @returns {object} Updated procedure with refreshed metadata and status
 */
function updateProcedureStats(procedure, successOrEvaluation, options = {}) {
  if (!procedure || typeof procedure !== 'object') {
    throw new TypeError('Procedure must be a valid object');
  }

  if (successOrEvaluation && typeof successOrEvaluation === 'object') {
    const outcome = applyEvaluationToLifecycle(procedure, successOrEvaluation, options);
    return outcome.updatedProcedure;
  }

  const success = Boolean(successOrEvaluation);
  const metadata = procedure.metadata || {};
  const executionCount = (metadata.executionCount || 0) + 1;
  const successCount = (metadata.successCount || 0) + (success ? 1 : 0);
  const failureCount = (metadata.failureCount || 0) + (success ? 0 : 1);
  const confidenceScore = Number((successCount / executionCount).toFixed(3));
  const updatedAt = new Date().toISOString();

  let nextStatus = procedure.status || 'experimental';

  // Prevent promotion to validated based solely on a raw boolean flag
  if (nextStatus === 'validated' && executionCount >= 5 && confidenceScore < 0.5) {
    nextStatus = 'deprecated';
  }

  return {
    ...procedure,
    status: nextStatus,
    metadata: {
      ...metadata,
      executionCount,
      successCount,
      failureCount,
      confidenceScore,
      updatedAt
    }
  };
}

/**
 * Compare two candidate procedures by status, confidence, and execution count
 * @param {object} a First procedure
 * @param {object} b Second procedure
 * @returns {number} Sort comparator value
 */
function compareProcedureCandidates(a, b) {
  const weightA = STATUS_WEIGHTS[a.status] ?? 1;
  const weightB = STATUS_WEIGHTS[b.status] ?? 1;
  if (weightA !== weightB) return weightB - weightA;

  const confA = a.metadata?.confidenceScore ?? 0.5;
  const confB = b.metadata?.confidenceScore ?? 0.5;
  if (confA !== confB) return confB - confA;

  return (b.metadata?.executionCount || 0) - (a.metadata?.executionCount || 0);
}

/**
 * Filter and rank procedures by tags, status, and confidence threshold
 * @param {Array<object>} procedures Collection of candidate procedures
 * @param {object} [criteria={}] Selection criteria
 * @param {string[]} [criteria.tags=[]] Required tags
 * @param {string} [criteria.status] Optional status filter
 * @param {number} [criteria.minConfidence=0] Minimum confidence threshold
 * @returns {object|null} Best matching procedure or null
 */
function selectBestProcedure(procedures, criteria = {}) {
  if (!Array.isArray(procedures) || procedures.length === 0) {
    return null;
  }

  const { tags = [], status, minConfidence = 0 } = criteria;

  const candidates = procedures.filter(proc => {
    if (status && proc.status !== status) return false;
    const confidence = proc.metadata?.confidenceScore ?? 0.5;
    if (confidence < minConfidence) return false;
    if (tags.length === 0) return true;
    const procTags = new Set(proc.metadata?.tags || []);
    return tags.every(t => procTags.has(t));
  });

  if (candidates.length === 0) return null;
  candidates.sort(compareProcedureCandidates);
  return candidates[0];
}

/**
 * Collect existing identifiers on disk and check for collisions against a validated procedure
 * @param {string|null} targetStorageDir On-disk storage directory
 * @param {object} candidateProcedure Candidate procedure
 * @param {Set<string>} existingIds Set of in-memory identifiers to enrich
 * @param {boolean} rejectOnValidatedCollision Reject collisions with a validated procedure
 * @returns {Promise<object|null>} Error result on forbidden collision or null
 */
async function collectDiskIdsAndCheckCollision(targetStorageDir, candidateProcedure, existingIds, rejectOnValidatedCollision) {
  if (!targetStorageDir) return null;

  const diskList = await listProcedures(targetStorageDir);
  if (diskList.success && Array.isArray(diskList.data?.procedures)) {
    for (const diskProc of diskList.data.procedures) {
      existingIds.add(diskProc.id);
      if (diskProc.id === candidateProcedure.id && diskProc.status === 'validated' && rejectOnValidatedCollision) {
        return createResult(
          false,
          'validated_overwrite_forbidden',
          { id: candidateProcedure.id, existingProcedure: diskProc },
          `Cannot overwrite existing validated procedure '${candidateProcedure.id}' on disk`
        );
      }
    }
    return null;
  }

  if (candidateProcedure.id) {
    const diskLoaded = await loadProcedure(candidateProcedure.id, targetStorageDir);
    if (diskLoaded.success && diskLoaded.data?.procedure) {
      existingIds.add(candidateProcedure.id);
    }
  }
  return null;
}

/**
 * Compute version and lineage metadata for a candidate experimental procedure
 * @param {object} candidateProcedure Candidate procedure
 * @param {object|null} parentProcedure Optional parent procedure
 * @param {string} uniqueId Assigned unique identifier
 * @returns {{ resolvedVersion: number, rootId: string, parentId: string|null, lineage: string[] }} Lineage metadata
 */
function resolveCandidateLineage(candidateProcedure, parentProcedure, uniqueId) {
  const baseMetadata = candidateProcedure.metadata || {};
  const candidateVer = Number.isInteger(candidateProcedure.version) && candidateProcedure.version >= 1
    ? candidateProcedure.version
    : 1;
  const resolvedVersion = parentProcedure
    ? Math.max((parentProcedure.version || 1) + 1, candidateVer)
    : candidateVer;

  const rootId = baseMetadata.rootId ||
    parentProcedure?.metadata?.rootId ||
    parentProcedure?.id ||
    candidateProcedure.id ||
    uniqueId;

  const parentId = baseMetadata.parentId || parentProcedure?.id || null;
  const sourceLineage = baseMetadata.lineage || parentProcedure?.metadata?.lineage || [];
  const lineage = Array.isArray(sourceLineage) ? [...sourceLineage] : [];

  if (parentId && !lineage.includes(parentId)) {
    lineage.push(parentId);
  }

  return { resolvedVersion, rootId, parentId, lineage };
}

/**
 * Build the finalized experimental procedure object with initialized metadata
 * @param {object} preparedProcedure Validated procedure with ID and version
 * @param {object} lineageInfo Computed lineage metadata
 * @param {object|null} parentProcedure Optional parent procedure
 * @param {object} validation Semantic validation result
 * @param {object} options Registration options
 * @returns {object} Procedure ready for storage and registration
 */
function buildFinalExperimentalProcedure(preparedProcedure, lineageInfo, parentProcedure, validation, options) {
  const now = new Date().toISOString();
  const baseMetadata = preparedProcedure.metadata || {};
  return {
    ...preparedProcedure,
    status: 'experimental',
    metadata: {
      author: baseMetadata.author || 'ollama_generator',
      createdAt: baseMetadata.createdAt || now,
      updatedAt: now,
      executionCount: 0,
      successCount: 0,
      failureCount: 0,
      penalizableFailureCount: 0,
      confidenceScore: baseMetadata.confidenceScore ?? 0.5,
      effectiveConfidenceScore: baseMetadata.effectiveConfidenceScore ?? 0.5,
      rootId: lineageInfo.rootId,
      parentId: lineageInfo.parentId,
      parentVersion: parentProcedure ? (parentProcedure.version || 1) : null,
      lineage: lineageInfo.lineage,
      tags: Array.isArray(baseMetadata.tags) ? [...baseMetadata.tags] : [],
      evaluationHistory: Array.isArray(baseMetadata.evaluationHistory) ? [...baseMetadata.evaluationHistory] : [],
      knownLimitations: Array.isArray(baseMetadata.knownLimitations) ? [...baseMetadata.knownLimitations] : [],
      generationMetadata: options.generationMetadata || baseMetadata.generationMetadata || null,
      validationMetadata: {
        valid: true,
        validatedAt: now,
        analysis: validation.analysis,
        warningsCount: validation.warnings.length
      }
    }
  };
}

/**
 * Validate, assign a unique ID, register in memory, and persist an experimental procedure
 * @param {ProcedureMemory} memory Target ProcedureMemory instance
 * @param {object} candidateProcedure Generated candidate procedure
 * @param {object} [options={}] Safe registration options
 * @param {object} [options.registry=null] ActionRegistry used for semantic validation
 * @param {string} [options.storageDir=null] On-disk persistence directory
 * @param {object} [options.generationMetadata=null] Generator metadata
 * @param {object} [options.validationOptions={}] Additional validateProcedure options
 * @param {boolean} [options.rejectOnValidatedCollision=false] Reject instead of renaming if ID belongs to a validated procedure
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Registration result
 */
async function registerExperimentalProcedure(memory, candidateProcedure, options = {}) {
  if (!memory || typeof memory.get !== 'function') {
    return createResult(false, 'invalid_memory', null, 'Valid ProcedureMemory instance is required');
  }

  if (!candidateProcedure || typeof candidateProcedure !== 'object') {
    return createResult(false, 'invalid_procedure', null, 'Candidate procedure must be a valid object');
  }

  const registry = options.registry || createDefaultRegistry();
  const targetStorageDir = options.storageDir || memory.storageDir || null;

  const existingInMem = candidateProcedure.id ? memory.get(candidateProcedure.id) : null;
  if (existingInMem?.status === 'validated' && options.rejectOnValidatedCollision) {
    return createResult(
      false,
      'validated_overwrite_forbidden',
      { id: candidateProcedure.id, existingProcedure: existingInMem },
      `Cannot overwrite existing validated procedure '${candidateProcedure.id}'`
    );
  }

  const existingIds = new Set(memory.getAll().map(p => p.id));
  const diskCollision = await collectDiskIdsAndCheckCollision(
    targetStorageDir,
    candidateProcedure,
    existingIds,
    Boolean(options.rejectOnValidatedCollision)
  );
  if (diskCollision) return diskCollision;

  const parentProcedure = options.parentProcedure || existingInMem || null;
  const uniqueId = generateUniqueProcedureId(
    candidateProcedure.id || candidateProcedure.name || 'experimental_proc',
    existingIds
  );

  const lineageInfo = resolveCandidateLineage(candidateProcedure, parentProcedure, uniqueId);
  const preparedProcedure = {
    ...candidateProcedure,
    id: uniqueId,
    version: lineageInfo.resolvedVersion,
    status: 'experimental'
  };

  const validation = validateProcedure(preparedProcedure, registry, options.validationOptions || {});
  if (!validation.valid) {
    return createResult(
      false,
      'validation_failed',
      { errors: validation.errors, warnings: validation.warnings, analysis: validation.analysis },
      `Semantic validation failed: ${validation.errors.join('; ')}`
    );
  }

  const finalProcedure = buildFinalExperimentalProcedure(
    preparedProcedure,
    lineageInfo,
    parentProcedure,
    validation,
    options
  );

  let persistedPath = null;
  if (targetStorageDir) {
    const saveRes = await saveProcedure(finalProcedure, targetStorageDir, {
      preventOverwrite: true,
      allowOverwriteValidated: false
    });
    if (!saveRes.success) {
      return createResult(
        false,
        saveRes.reason || 'storage_error',
        saveRes.data,
        saveRes.error || 'Failed to persist experimental procedure to storage'
      );
    }
    persistedPath = saveRes.data?.path || null;
  }

  memory.register(finalProcedure);

  return createResult(true, 'registered', {
    id: finalProcedure.id,
    originalId: candidateProcedure.id || null,
    parentId: lineageInfo.parentId,
    rootId: lineageInfo.rootId,
    version: finalProcedure.version,
    renamed: finalProcedure.id !== candidateProcedure.id,
    procedure: finalProcedure,
    path: persistedPath,
    validation: {
      valid: true,
      analysis: validation.analysis,
      warnings: validation.warnings
    }
  }, null);
}

/**
 * In-memory registry and lifecycle manager for autonomous procedures
 */
class ProcedureMemory {
  /**
   * Initialize the procedural memory manager
   * @param {object} [options={}] Configuration options
   * @param {string} [options.storageDir=null] Optional directory for on-disk persistence
   */
  constructor(options = {}) {
    this.storageDir = options.storageDir || null;
    this.procedures = new Map();
    // Stored procedures that can never work: kept on disk, never offered (id -> reason)
    this.setAside = new Map();
  }

  /**
   * Register a procedure in memory while protecting validated procedures against experimental overwrites
   * @param {object} procedure Procedure object to register
   * @param {object} [options={}] Registration options
   * @param {boolean} [options.allowOverwriteValidated=false] Explicitly allow replacing a validated procedure
   */
  register(procedure, options = {}) {
    if (!procedure?.id) {
      throw new Error("Procedure must provide an 'id'");
    }

    const existing = this.procedures.get(procedure.id);
    if (
      existing?.status === 'validated' &&
      procedure.status === 'experimental' &&
      options.allowOverwriteValidated !== true
    ) {
      throw new Error(`Cannot overwrite validated procedure '${procedure.id}' with an experimental procedure`);
    }

    this.procedures.set(procedure.id, procedure);
  }

  /**
   * Safely validate, register, and persist a newly generated procedure as experimental
   * @param {object} candidateProcedure Candidate procedure
   * @param {object} [options={}] Validation and storage options
   * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Registration result
   */
  async registerExperimental(candidateProcedure, options = {}) {
    return registerExperimentalProcedure(this, candidateProcedure, options);
  }

  /**
   * Create and register a new experimental version derived from an existing procedure
   * @param {string} baseProcedureId Source procedure identifier
   * @param {object} [candidateChanges={}] Proposed changes (steps, preconditions, postconditions)
   * @param {object} [options={}] Validation and persistence options
   * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Version creation result
   */
  async createVersion(baseProcedureId, candidateChanges = {}, options = {}) {
    const baseProc = this.get(baseProcedureId);
    if (!baseProc) {
      return createResult(false, 'parent_not_found', { baseProcedureId }, `Base procedure '${baseProcedureId}' not found`);
    }

    const existingIds = new Set(this.getAll().map(p => p.id));
    const versionedCandidate = createVersionedProcedure(
      baseProc,
      candidateChanges,
      generateUniqueProcedureId,
      existingIds
    );

    return this.registerExperimental(versionedCandidate, {
      ...options,
      parentProcedure: baseProc
    });
  }

  /**
   * Retrieve all versions belonging to the same procedural lineage
   * @param {string} rootOrProcedureId Root or variant procedure identifier
   * @returns {Array<object>} Versions sorted by ascending version number
   */
  getVersions(rootOrProcedureId) {
    const target = this.get(rootOrProcedureId);
    const rootId = target?.metadata?.rootId || stripVersionSuffix(rootOrProcedureId);

    return this.getAll()
      .filter(p => {
        const pRoot = p.metadata?.rootId || stripVersionSuffix(p.id);
        return p.id === rootOrProcedureId || pRoot === rootId || p.metadata?.parentId === rootOrProcedureId;
      })
      .sort((a, b) => (a.version || 1) - (b.version || 1));
  }

  /**
   * Return the most reliable validated fallback version for a given procedure
   * @param {string} procedureId Procedure identifier
   * @returns {object|null} Most recent reliable validated version or null
   */
  getReliableFallback(procedureId) {
    const family = this.getVersions(procedureId);
    const validated = family
      .filter(p => p.status === 'validated')
      .sort((a, b) => {
        const confA = a.metadata?.effectiveConfidenceScore ?? a.metadata?.confidenceScore ?? 0.5;
        const confB = b.metadata?.effectiveConfidenceScore ?? b.metadata?.confidenceScore ?? 0.5;
        if (confA !== confB) return confB - confA;
        return (b.version || 1) - (a.version || 1);
      });

    return validated[0] || null;
  }

  /**
   * Compare two procedures stored in memory
   * @param {string} idA First identifier
   * @param {string} idB Second identifier
   * @returns {object} Comparison result
   */
  compareVersions(idA, idB) {
    return compareProcedureVersions(this.get(idA), this.get(idB));
  }

  /**
   * Extract synthesized procedural knowledge for the Manager or Generator
   * @param {string|null} [objective=null] Optional target objective
   * @returns {object} Consolidated knowledge (validated procedures, limitations, failures, variants)
   */
  getKnowledge(objective = null) {
    return buildProceduralKnowledgeSummary(this.getAll(), objective);
  }

  /**
   * Retrieve a procedure by identifier
   * @param {string} id Procedure identifier
   * @returns {object|null} Matching procedure or null
   */
  get(id) {
    return this.procedures.get(id) || null;
  }

  /**
   * Check whether a procedure identifier already exists in memory
   * @param {string} id Procedure identifier
   * @returns {boolean} True when present
   */
  has(id) {
    return this.procedures.has(id);
  }

  /**
   * Retrieve all procedures registered in memory
   * @returns {Array<object>} Array of procedures
   */
  getAll() {
    return Array.from(this.procedures.values());
  }

  /**
   * Select the best procedure matching the requested criteria
   * @param {object} criteria Filter criteria
   * @returns {object|null} Best procedure or null
   */
  selectBest(criteria) {
    return selectBestProcedure(this.getAll(), criteria);
  }

  /**
   * Record a complete Evaluator report into the procedure history
   * @param {string} procedureId Procedure identifier
   * @param {object} evaluation Evaluation report produced by evaluateProcedureExecution
   * @param {object} [options={}] Runner trace and lifecycle options
   * @returns {Promise<{
   *   updatedProcedure: object,
   *   record: object,
   *   duplicateSkipped: boolean,
   *   promoted: boolean,
   *   deprecated: boolean,
   *   promotionAnalysis: object,
   *   deprecationAnalysis: object
   * }|null>} Lifecycle update details or null
   */
  async recordEvaluation(procedureId, evaluation, options = {}) {
    const procedure = this.get(procedureId);
    if (!procedure) return null;

    const outcome = applyEvaluationToLifecycle(procedure, evaluation, options);
    this.procedures.set(procedureId, outcome.updatedProcedure);

    if (this.storageDir && !outcome.duplicateSkipped) {
      await saveProcedure(outcome.updatedProcedure, this.storageDir, { allowOverwriteValidated: true });
    }

    return outcome;
  }

  /**
   * Record an execution result, update statistics, and persist to disk when configured
   * @param {string} procedureId Procedure identifier
   * @param {boolean|object} success Boolean success flag or evaluation object
   * @param {object} [options={}] Additional trace and lifecycle options
   * @returns {Promise<object|null>} Updated procedure or null
   */
  async recordExecution(procedureId, success, options = {}) {
    const procedure = this.get(procedureId);
    if (!procedure) return null;

    if (success && typeof success === 'object') {
      const outcome = await this.recordEvaluation(procedureId, success, options);
      return outcome ? outcome.updatedProcedure : null;
    }

    const updated = updateProcedureStats(procedure, success, options);
    this.procedures.set(procedureId, updated);

    if (this.storageDir) {
      await saveProcedure(updated, this.storageDir, { allowOverwriteValidated: true });
    }

    return updated;
  }

  /**
   * Load and cache all procedures from the storage directory
   * @param {string} [storageDir=null] Storage directory
   * @returns {Promise<number>} Number of loaded procedures
   */
  async loadAll(storageDir = null) {
    const targetDir = storageDir || this.storageDir;
    if (!targetDir) {
      throw new Error('No storage directory specified for loading procedures');
    }

    const listResult = await listProcedures(targetDir);
    if (!listResult.success || !listResult.data?.procedures) {
      return 0;
    }

    let loadedCount = 0;
    this.setAside.clear();
    for (const proc of listResult.data.procedures) {
      const metal = findMissingSmelting(proc);
      if (metal) {
        this.setAside.set(proc.id, `uses raw ${metal} without smelting it`);
        console.warn(`[PROCEDURE] '${proc.id}' set aside: it uses raw ${metal} without smelting it. Its file is kept.`);
        continue;
      }
      this.register(proc, { allowOverwriteValidated: true });
      loadedCount += 1;
    }

    return loadedCount;
  }
}

module.exports = {
  STATUS_WEIGHTS,
  sanitizeProcedureId,
  generateUniqueProcedureId,
  updateProcedureStats,
  selectBestProcedure,
  registerExperimentalProcedure,
  ProcedureMemory
};
