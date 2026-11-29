const { createResult } = require('../actions/primitives/result');
const { createDefaultRegistry } = require('./registry');
const { validateProcedure } = require('./validator');
const { resolveReference, resolveDynamicValues } = require('./schema');
const { evaluatePreconditions, evaluatePostconditions, evaluateProcedureExecution } = require('./evaluator');
const { generateProcedure } = require('./generator');
const { registerExperimentalProcedure } = require('./memory');
const { generateExecutionId } = require('./lifecycle');

const DEFAULT_SUPERVISED_TIMEOUT_MS = 60000;
const DEFAULT_SUPERVISED_STEP_TIMEOUT_MS = 15000;
const DEFAULT_SUPERVISED_MAX_STEPS = 25;
const DEFAULT_MAX_DROP_COUNT = 64;

const CRITICAL_ERROR_REASONS = Object.freeze(new Set([
  'aborted',
  'timeout',
  'step_timeout',
  'resolution_error',
  'dangerous_operation',
  'resource_limit_exceeded',
  'critical_error'
]));

/**
 * Build a normalized execution trace consumable by the Evaluator
 * @param {object} params Execution data collected by the Runner
 * @param {string} [params.executionId] Unique execution identifier
 * @param {string} params.procedureId Procedure identifier
 * @param {string} params.status Final Runner status ('completed', 'failed', 'aborted', 'timeout', 'preconditions_failed')
 * @param {Array<object>} [params.steps=[]] Detailed trace entries for each step
 * @param {number} params.startTime Start timestamp in milliseconds
 * @param {number} [params.endTime=Date.now()] End timestamp in milliseconds
 * @param {boolean} params.success Technical completion flag from the Runner
 * @returns {{
 *   executionId: string,
 *   procedureId: string,
 *   status: string,
 *   steps: Array<object>,
 *   startedAt: string,
 *   completedAt: string,
 *   executionDurationMs: number,
 *   success: boolean,
 *   objectiveAchieved: null
 * }} Complete execution trace
 */
function buildExecutionTrace({
  executionId,
  procedureId,
  status,
  steps = [],
  startTime,
  endTime = Date.now(),
  success
}) {
  const durationMs = Math.max(0, endTime - startTime);
  const resolvedProcedureId = procedureId || 'unknown';
  return {
    executionId: executionId || generateExecutionId(resolvedProcedureId),
    procedureId: resolvedProcedureId,
    status,
    steps: [...steps],
    startedAt: new Date(startTime).toISOString(),
    completedAt: new Date(endTime).toISOString(),
    executionDurationMs: durationMs,
    success: Boolean(success),
    objectiveAchieved: null
  };
}

/**
 * Check whether a step violates dangerous-operation safeguards during supervised execution
 * @param {object} step Step definition
 * @param {object} resolvedParams Resolved step parameters
 * @param {object} [options={}] Supervision options
 * @returns {{ safe: boolean, reason: string|null }} Safety verdict
 */
function checkStepSafety(step, resolvedParams, options = {}) {
  const defaultList = Array.isArray(options.dangerousActions) ? options.dangerousActions : [];
  const dangerousActions = options.dangerousActions instanceof Set
    ? options.dangerousActions
    : new Set(defaultList);

  if (dangerousActions.has(step.action)) {
    return {
      safe: false,
      reason: `Step '${step.id}' uses restricted dangerous action '${step.action}'`
    };
  }

  if (step.action === 'drop_item') {
    const maxDrop = options.maxDropCount !== undefined ? options.maxDropCount : DEFAULT_MAX_DROP_COUNT;
    const count = resolvedParams?.count !== undefined ? Number(resolvedParams.count) : 1;
    if (count > maxDrop) {
      return {
        safe: false,
        reason: `Step '${step.id}' attempts to drop ${count} items, exceeding safety limit of ${maxDrop}`
      };
    }
  }

  return { safe: true, reason: null };
}

/**
 * Execute a single step attempt with its own timeout and abort signal
 * @param {object} bot Mineflayer bot instance
 * @param {object} actionDef Action definition from the registry
 * @param {object} resolvedStepParams Resolved parameters
 * @param {number} stepTimeoutMs Step timeout in milliseconds
 * @param {AbortSignal} parentSignal Parent abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Step execution result
 */
async function invokeStepWithTimeout(bot, actionDef, resolvedStepParams, stepTimeoutMs, parentSignal) {
  const stepController = new AbortController();
  let stepTimer = null;
  let stepTimedOut = false;

  const onParentAbort = () => {
    stepController.abort(parentSignal.reason || new Error('Aborted by parent signal'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      return createResult(false, 'aborted', null, 'Step aborted before execution');
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const handlerPromise = Promise.resolve().then(() =>
      actionDef.handler(bot, resolvedStepParams, {
        timeoutMs: stepTimeoutMs,
        abortSignal: stepController.signal
      })
    );

    if (stepTimeoutMs > 0) {
      const timeoutPromise = new Promise((resolve) => {
        stepTimer = setTimeout(() => {
          stepTimedOut = true;
          stepController.abort(new Error(`Step timeout of ${stepTimeoutMs}ms reached`));
          resolve(createResult(
            false,
            'step_timeout',
            null,
            `Step execution exceeded timeout of ${stepTimeoutMs}ms`
          ));
        }, stepTimeoutMs);
      });

      const res = await Promise.race([handlerPromise, timeoutPromise]);
      if (stepTimedOut) {
        return createResult(
          false,
          'step_timeout',
          res?.data || null,
          `Step execution exceeded timeout of ${stepTimeoutMs}ms`
        );
      }
      return res;
    }

    return await handlerPromise;
  } catch (err) {
    if (stepTimedOut) {
      return createResult(
        false,
        'step_timeout',
        null,
        `Step execution exceeded timeout of ${stepTimeoutMs}ms`
      );
    }
    if (parentSignal?.aborted) {
      return createResult(false, 'aborted', null, 'Step execution aborted');
    }
    return createResult(false, err?.critical ? 'critical_error' : 'error', null, String(err?.message || err));
  } finally {
    if (stepTimer) clearTimeout(stepTimer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Execute a validated procedure step by step with supervision, safeguards, and full tracing
 * @param {object} bot Mineflayer bot instance
 * @param {object} procedure Procedure definition object
 * @param {object} [options={}] Execution and supervision options
 * @param {object} [options.inputs={}] Input parameter values
 * @param {object} [options.actionRegistry=null] Registry of allowed actions
 * @param {number} [options.timeoutMs=0] Global procedure timeout in milliseconds
 * @param {number} [options.maxStepTimeoutMs=0] Maximum per-step timeout in milliseconds
 * @param {number} [options.maxSteps=50] Maximum number of steps allowed to execute
 * @param {string[]} [options.dangerousActions=[]] List of safety-restricted actions
 * @param {number} [options.maxDropCount=64] Maximum item count allowed per drop step
 * @param {AbortSignal} [options.abortSignal=null] External abort signal
 * @param {boolean} [options.skipPreconditions=false] Skip precondition checks
 * @param {boolean} [options.skipPostconditions=false] Skip postcondition checks
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Execution result and trace
 */
async function executeProcedure(bot, procedure, options = {}) {
  const registry = options.actionRegistry || createDefaultRegistry();
  const inputs = options.inputs || {};
  const globalTimeoutMs = options.timeoutMs || 0;
  const maxStepTimeoutMs = options.maxStepTimeoutMs || 0;
  const maxSteps = options.maxSteps !== undefined ? options.maxSteps : 50;
  const externalAbortSignal = options.abortSignal;
  const startTime = Date.now();

  const validation = validateProcedure(procedure, registry, options.validationOptions || {});
  if (!validation.valid) {
    const trace = buildExecutionTrace({
      procedureId: procedure?.id || 'invalid',
      status: 'invalid_procedure',
      steps: [],
      startTime,
      success: false
    });
    return createResult(false, 'invalid_procedure', {
      errors: validation.errors,
      trace,
      ...trace
    }, 'Procedure failed semantic validation');
  }

  const resolvedParameters = {};
  for (const [paramName, paramDef] of Object.entries(procedure.parameters || {})) {
    if (inputs[paramName] !== undefined) {
      resolvedParameters[paramName] = inputs[paramName];
    } else if (paramDef?.default !== undefined) {
      resolvedParameters[paramName] = paramDef.default;
    }
  }

  const context = {
    procedureId: procedure.id,
    parameters: resolvedParameters,
    stepResults: {},
    stepTraces: [],
    startTime
  };

  const attachTrace = (status, success, payload = {}) => {
    const endTime = Date.now();
    const trace = buildExecutionTrace({
      procedureId: procedure.id,
      status,
      steps: context.stepTraces,
      startTime,
      endTime,
      success
    });
    return {
      ...payload,
      procedureId: procedure.id,
      durationMs: trace.executionDurationMs,
      executionDurationMs: trace.executionDurationMs,
      startedAt: trace.startedAt,
      completedAt: trace.completedAt,
      status: trace.status,
      steps: trace.steps,
      stepTraces: context.stepTraces,
      stepResults: context.stepResults,
      objectiveAchieved: null,
      trace
    };
  };

  if (externalAbortSignal?.aborted) {
    return createResult(
      false,
      'aborted',
      attachTrace('aborted', false, { stepsExecuted: 0 }),
      'Procedure execution was aborted before start'
    );
  }

  const masterController = new AbortController();
  let globalTimer = null;
  let globalTimedOut = false;

  const onExternalAbort = () => {
    masterController.abort(externalAbortSignal.reason || new Error('Aborted by caller'));
  };

  if (externalAbortSignal) {
    externalAbortSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const executePipeline = async () => {
    if (!options.skipPreconditions && procedure.preconditions?.length > 0) {
      const preResult = await evaluatePreconditions(bot, procedure.preconditions, context);
      if (!preResult.success) {
        return createResult(
          false,
          'preconditions_failed',
          attachTrace('preconditions_failed', false, {
            stepsExecuted: 0,
            preconditionsResult: preResult.data
          }),
          preResult.error
        );
      }
    }

    let stepsExecuted = 0;

    for (const step of procedure.steps) {
      if (externalAbortSignal?.aborted) {
        return createResult(
          false,
          'aborted',
          attachTrace('aborted', false, { stepsExecuted }),
          'Procedure execution aborted by caller'
        );
      }

      if (globalTimedOut) {
        return createResult(
          false,
          'timeout',
          attachTrace('timeout', false, { stepsExecuted }),
          'Procedure global execution timed out'
        );
      }

      if (stepsExecuted >= maxSteps) {
        return createResult(
          false,
          'resource_limit_exceeded',
          attachTrace('failed', false, {
            failedStepId: step.id,
            stepsExecuted
          }),
          `Procedure exceeded maximum allowed executed steps (${maxSteps})`
        );
      }

      let resolvedStepParams;
      try {
        resolvedStepParams = resolveDynamicValues(step.parameters || {}, context);
      } catch (err) {
        return createResult(
          false,
          'resolution_error',
          attachTrace('failed', false, {
            failedStepId: step.id,
            stepsExecuted
          }),
          err.message
        );
      }

      const safetyCheck = checkStepSafety(step, resolvedStepParams, options);
      if (!safetyCheck.safe) {
        return createResult(
          false,
          'dangerous_operation',
          attachTrace('failed', false, {
            failedStepId: step.id,
            stepsExecuted
          }),
          safetyCheck.reason
        );
      }

      const actionDef = registry.get(step.action);
      let stepTimeoutMs = step.timeoutMs !== undefined ? step.timeoutMs : (actionDef.defaultTimeoutMs || 0);
      if (maxStepTimeoutMs > 0 && (stepTimeoutMs === 0 || stepTimeoutMs > maxStepTimeoutMs)) {
        stepTimeoutMs = maxStepTimeoutMs;
      }

      const retries = step.retries || 0;
      let stepResult = null;
      let attempt = 0;
      const stepStartTime = Date.now();

      while (attempt <= retries) {
        attempt++;
        stepResult = await invokeStepWithTimeout(
          bot,
          actionDef,
          resolvedStepParams,
          stepTimeoutMs,
          masterController.signal
        );

        if (
          stepResult.success ||
          externalAbortSignal?.aborted ||
          globalTimedOut ||
          CRITICAL_ERROR_REASONS.has(stepResult.reason) ||
          stepResult.critical === true
        ) {
          break;
        }
      }

      const stepEndTime = Date.now();

      if (externalAbortSignal?.aborted) {
        return createResult(
          false,
          'aborted',
          attachTrace('aborted', false, { stepsExecuted }),
          'Procedure execution aborted by caller'
        );
      }

      if (globalTimedOut) {
        return createResult(
          false,
          'timeout',
          attachTrace('timeout', false, { stepsExecuted }),
          'Procedure global execution timed out'
        );
      }

      const stepTrace = {
        stepId: step.id,
        action: step.action,
        parameters: resolvedStepParams,
        status: stepResult.success ? 'completed' : 'failed',
        success: Boolean(stepResult.success),
        reason: stepResult.reason,
        output: stepResult.data || null,
        error: stepResult.error || null,
        attempts: attempt,
        startedAt: new Date(stepStartTime).toISOString(),
        completedAt: new Date(stepEndTime).toISOString(),
        durationMs: Math.max(0, stepEndTime - stepStartTime)
      };

      context.stepTraces.push(stepTrace);
      context.stepResults[step.id] = stepResult;
      stepsExecuted++;

      if (!stepResult.success) {
        const isCritical = CRITICAL_ERROR_REASONS.has(stepResult.reason) || stepResult.critical === true;
        if (isCritical || !step.optional) {
          const failureReason = isCritical && (stepResult.reason === 'step_timeout' || stepResult.reason === 'critical_error')
            ? stepResult.reason
            : 'step_failed';
          const detail = stepResult.error && stepResult.error !== stepResult.reason
            ? `${stepResult.reason} (${stepResult.error})`
            : (stepResult.reason || stepResult.error);

          return createResult(
            false,
            failureReason,
            attachTrace('failed', false, {
              failedStepId: step.id,
              stepResult,
              stepsExecuted
            }),
            `Step '${step.id}' (${step.action}) failed: ${detail}`
          );
        }
      }
    }

    let postResult = null;
    if (!options.skipPostconditions && procedure.postconditions?.length > 0) {
      postResult = await evaluatePostconditions(bot, procedure.postconditions, context);
      if (!postResult.success) {
        return createResult(
          false,
          'postconditions_failed',
          attachTrace('postconditions_failed', false, {
            stepsExecuted,
            postconditionsResult: postResult.data
          }),
          postResult.error
        );
      }
    }

    return createResult(
      true,
      'completed',
      attachTrace('completed', true, {
        stepsExecuted,
        postconditionsResult: postResult?.data || null
      }),
      null
    );
  };

  try {
    if (globalTimeoutMs > 0) {
      const timeoutPromise = new Promise((resolve) => {
        globalTimer = setTimeout(() => {
          globalTimedOut = true;
          masterController.abort(new Error('Global procedure timeout reached'));
          resolve(createResult(
            false,
            'timeout',
            attachTrace('timeout', false, {
              stepsExecuted: context.stepTraces.length
            }),
            'Global procedure timeout reached'
          ));
        }, globalTimeoutMs);
      });

      return await Promise.race([executePipeline(), timeoutPromise]);
    }

    return await executePipeline();
  } finally {
    if (globalTimer) {
      clearTimeout(globalTimer);
    }
    if (externalAbortSignal) {
      externalAbortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Execute an experimental procedure under strict supervision without auto-promoting its status
 * @param {object} bot Mineflayer bot instance
 * @param {object} procedure Experimental procedure to execute
 * @param {object} [options={}] Supervision options
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Result and full trace
 */
async function executeExperimentalProcedure(bot, procedure, options = {}) {
  const supervisedOptions = {
    ...options,
    timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_SUPERVISED_TIMEOUT_MS,
    maxStepTimeoutMs: options.maxStepTimeoutMs !== undefined ? options.maxStepTimeoutMs : DEFAULT_SUPERVISED_STEP_TIMEOUT_MS,
    maxSteps: options.maxSteps !== undefined ? options.maxSteps : DEFAULT_SUPERVISED_MAX_STEPS,
    maxDropCount: options.maxDropCount !== undefined ? options.maxDropCount : DEFAULT_MAX_DROP_COUNT,
    skipPreconditions: false
  };

  return await executeProcedure(bot, procedure, supervisedOptions);
}

/**
 * Orchestrate the full experimental cycle: Ollama generation, semantic validation, experimental registration, and supervised execution
 * @param {object} bot Mineflayer bot instance
 * @param {object} [options={}] Experimental cycle options
 * @param {string} options.objective Target objective
 * @param {object} options.memory ProcedureMemory instance
 * @param {object} [options.registry=null] ActionRegistry instance
 * @param {object} [options.context={}] Inventory and environment context
 * @param {string} [options.storageDir=null] Persistence directory
 * @param {Function} [options.askOllamaFn=null] Injectable Ollama query function
 * @param {AbortSignal} [options.abortSignal=null] Abort signal
 * @param {number} [options.timeoutMs] Global execution timeout
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Complete cycle result
 */
async function runExperimentalProcedureCycle(bot, options = {}) {
  const {
    objective,
    memory,
    registry = createDefaultRegistry(),
    context = {},
    storageDir = null,
    askOllamaFn = null,
    abortSignal = null,
    timeoutMs = DEFAULT_SUPERVISED_TIMEOUT_MS,
    maxStepTimeoutMs = DEFAULT_SUPERVISED_STEP_TIMEOUT_MS,
    maxSteps = DEFAULT_SUPERVISED_MAX_STEPS,
    inputs = {}
  } = options;

  const genResult = await generateProcedure({
    objective,
    context,
    registry,
    existingProcedures: memory ? memory.getAll() : [],
    signal: abortSignal,
    askOllamaFn
  });

  if (!genResult.success || !genResult.data?.procedure) {
    return createResult(
      false,
      genResult.reason || 'generation_failed',
      { stage: 'generation', generation: genResult.data },
      genResult.error || 'Failed to generate candidate procedure'
    );
  }

  const candidate = genResult.data.procedure;
  const regResult = await registerExperimentalProcedure(memory, candidate, {
    registry,
    storageDir,
    generationMetadata: genResult.data.generationMetadata
  });

  if (!regResult.success || !regResult.data?.procedure) {
    return createResult(
      false,
      regResult.reason || 'registration_failed',
      { stage: 'registration', registration: regResult.data },
      regResult.error || 'Failed to validate and register experimental procedure'
    );
  }

  const registeredProcedure = regResult.data.procedure;
  const execResult = await executeExperimentalProcedure(bot, registeredProcedure, {
    actionRegistry: registry,
    inputs,
    abortSignal,
    timeoutMs,
    maxStepTimeoutMs,
    maxSteps
  });

  let evaluation = null;
  let lifecycle = null;

  if (options.evaluateExecution === true) {
    const evalRes = await evaluateProcedureExecution(bot, registeredProcedure, execResult, {
      objective,
      context
    });
    evaluation = evalRes.data;

    if (options.recordEvaluation === true && memory && typeof memory.recordEvaluation === 'function') {
      lifecycle = await memory.recordEvaluation(registeredProcedure.id, evaluation, {
        executionTrace: execResult.data?.trace || execResult.data,
        context
      });
    }
  }

  return createResult(
    execResult.success,
    execResult.reason,
    {
      stage: 'execution',
      procedure: lifecycle?.updatedProcedure || registeredProcedure,
      registration: regResult.data,
      execution: execResult.data,
      trace: execResult.data?.trace || null,
      evaluation,
      lifecycle
    },
    execResult.error
  );
}

module.exports = {
  DEFAULT_SUPERVISED_TIMEOUT_MS,
  DEFAULT_SUPERVISED_STEP_TIMEOUT_MS,
  DEFAULT_SUPERVISED_MAX_STEPS,
  CRITICAL_ERROR_REASONS,
  resolveReference,
  resolveDynamicValues,
  buildExecutionTrace,
  executeProcedure,
  executeExperimentalProcedure,
  runExperimentalProcedureCycle
};
