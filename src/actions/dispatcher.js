const { skillMine } = require('./behaviors/blocks/mine');
const { skillCraft } = require('./behaviors/items/craft');
const { skillPlace } = require('./behaviors/blocks/place');
const { skillUnstuck, skillExplore } = require('./behaviors/movement/navigate');
const { skillWiki } = require('../minecraft/wiki');
const { skillSmelt } = require('./behaviors/items/smelt');
const { skillEat } = require('./behaviors/items/eat');
const { skillHunt, skillFight } = require('./behaviors/combat/combat');
const { skillChest, freeInventorySlotIfFull } = require('./behaviors/items/storage');
const { skillEquip } = require('./behaviors/items/equip');
const { skillPickup } = require('./behaviors/items/pickup');
const { skillPortal } = require('./behaviors/world/portal');
const { skillBed } = require('./behaviors/world/bed');
const { skillStronghold } = require('./behaviors/world/stronghold');
const { skillEndPortal } = require('./behaviors/world/endportal');
const { skillDragon } = require('./behaviors/combat/dragon');
const { skillGoto } = require('./behaviors/movement/waypoint');
const { collectDeployedTableIfAny } = require('./behaviors/items/table');
const config = require('../infrastructure/config');
const { countItem } = require('../perception/inventory');
const { createDefaultRegistry } = require('../procedures/registry');
const { validateProcedure } = require('../procedures/validator');
const { executeProcedure } = require('../procedures/runner');
const { evaluateProcedureExecution } = require('../procedures/evaluator');
const { ProcedureMemory } = require('../procedures/memory');
const { IDENTIFIER_REGEX, ALLOWED_STATUSES } = require('../procedures/schema');

const defaultActionRegistry = createDefaultRegistry();
const defaultProcedureMemory = new ProcedureMemory();

// Actions performed at the crafting table or without moving: they do not count as leaving it.
// 'unstuck' is an emergency (drowning, buried): the table is collected by the following action instead.
const TABLE_SIDE_ACTIONS = new Set(['craft', 'place', 'wiki', 'eat', 'equip', 'unstuck']);
// Turning round to toss items in the middle of a fight, or while drowning, costs more than a full inventory
const NO_SORTING_ACTIONS = new Set([...TABLE_SIDE_ACTIONS, 'fight', 'dragon']);

/**
 * Execute an autonomous registered procedure safely through semantic validation and runner
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string|object} target Procedure identifier or target descriptor
 * @param {number|object} [qty] Requested quantity or parameter payload
 * @param {object} [options={}] Optional runner overrides and dependencies
 * @returns {Promise<{ success: boolean, message: string }>} Execution result conforming to dispatcher contract
 */
async function skillProcedure(bot, state, target, qty, options = {}) {
  const memory = options.memory || state?.procedureMemory || defaultProcedureMemory;
  const registry = options.actionRegistry || defaultActionRegistry;

  let procedureId = null;
  let targetInputs = {};

  if (typeof target === 'string') {
    procedureId = target.trim();
  } else if (target && typeof target === 'object') {
    procedureId = typeof target.id === 'string' ? target.id.trim() : null;
    if (target.parameters && typeof target.parameters === 'object') {
      targetInputs = { ...target.parameters };
    }
  }

  if (!procedureId || !IDENTIFIER_REGEX.test(procedureId)) {
    return {
      success: false,
      message: `Invalid procedure identifier '${procedureId}'.`
    };
  }

  const procedure = memory.get(procedureId);
  if (!procedure) {
    return {
      success: false,
      message: `Procedure '${procedureId}' not found in procedure memory.`
    };
  }

  if (!procedure.status || !ALLOWED_STATUSES.includes(procedure.status)) {
    return {
      success: false,
      message: `Procedure '${procedureId}' has invalid status '${procedure.status}'.`
    };
  }

  if (procedure.status === 'deprecated') {
    return {
      success: false,
      message: `Procedure '${procedureId}' is deprecated and cannot be executed.`
    };
  }

  let inputs = {};
  if (qty && typeof qty === 'object') {
    inputs = { ...qty };
  } else {
    inputs = { ...targetInputs };
    if (options.inputs && typeof options.inputs === 'object') {
      inputs = { ...inputs, ...options.inputs };
    }
    if (typeof qty === 'number') {
      if (procedure.parameters?.count && inputs.count === undefined) {
        inputs.count = qty;
      } else if (procedure.parameters?.qty && inputs.qty === undefined) {
        inputs.qty = qty;
      } else if (procedure.parameters?.amount && inputs.amount === undefined) {
        inputs.amount = qty;
      }
    }
  }

  if (procedure.parameters && typeof procedure.parameters === 'object') {
    for (const [paramName, paramDef] of Object.entries(procedure.parameters)) {
      if (paramDef && typeof paramDef === 'object') {
        const isRequired = paramDef.required === true;
        const hasValue = inputs[paramName] !== undefined;
        const hasDefault = paramDef.default !== undefined;

        if (isRequired && !hasValue && !hasDefault) {
          return {
            success: false,
            message: `Missing required parameter '${paramName}' for procedure '${procedureId}'.`
          };
        }

        if (hasValue && paramDef.type) {
          const val = inputs[paramName];
          if (paramDef.type === 'number' && typeof val !== 'number') {
            return {
              success: false,
              message: `Parameter '${paramName}' must be of type 'number', received '${typeof val}'.`
            };
          }
          if (paramDef.type === 'string' && typeof val !== 'string') {
            return {
              success: false,
              message: `Parameter '${paramName}' must be of type 'string', received '${typeof val}'.`
            };
          }
          if (paramDef.type === 'boolean' && typeof val !== 'boolean') {
            return {
              success: false,
              message: `Parameter '${paramName}' must be of type 'boolean', received '${typeof val}'.`
            };
          }
        }
      }
    }
  }

  const validation = validateProcedure(procedure, registry);
  if (!validation.valid) {
    return {
      success: false,
      message: `Validation failed for procedure '${procedureId}': ${validation.errors.join('; ')}`
    };
  }

  let runnerResult;
  try {
    runnerResult = await executeProcedure(bot, procedure, {
      inputs,
      actionRegistry: registry,
      timeoutMs: options.timeoutMs,
      abortSignal: options.abortSignal,
      skipPreconditions: options.skipPreconditions,
      skipPostconditions: options.skipPostconditions
    });
  } catch (err) {
    return {
      success: false,
      message: `Procedure '${procedureId}' encountered unexpected error: ${err.message}`
    };
  }

  const hasVerifiableOutcome = Boolean(
    (Array.isArray(procedure.postconditions) && procedure.postconditions.length > 0) ||
    options.objective ||
    state?.currentObjective
  );

  if (options.evaluateExecution !== false && hasVerifiableOutcome && typeof memory.recordEvaluation === 'function') {
    try {
      const evalRes = await evaluateProcedureExecution(bot, procedure, runnerResult, {
        objective: options.objective || state?.currentObjective,
        context: {
          parameters: inputs,
          ...options.context
        }
      });
      if (evalRes?.success && evalRes.data) {
        await memory.recordEvaluation(procedureId, evalRes.data, {
          executionTrace: runnerResult.data?.trace || runnerResult.data,
          context: options.context
        });
      }
    } catch {
      // Intentionally suppress storage persistence error
    }
  } else if (typeof memory.recordExecution === 'function') {
    try {
      await memory.recordExecution(procedureId, runnerResult.success);
    } catch {
      // Intentionally suppress storage persistence error in secondary path
    }
  }

  if (runnerResult.success) {
    return {
      success: true,
      message: `Procedure '${procedureId}' completed successfully.`
    };
  }

  const failReason = runnerResult.error || runnerResult.reason || 'Procedure execution failed';
  return {
    success: false,
    message: `Procedure '${procedureId}' failed: ${failReason}`
  };
}

const LAVA_MINE_TARGETS = new Set(['lava', 'flowing_lava', 'lava_bucket']);

/**
 * Route an AI-decided action to its corresponding execution skill
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string} action Type of action to execute
 * @param {string|object} target Action target
 * @param {number|object} [qty] Requested quantity
 * @param {object} [options={}] Additional execution options
 * @returns {Promise<{ success: boolean, message: string }>} Execution result
 */
async function dispatchSkill(bot, state, action, target, qty, options = {}) {
  // Any action that walks away from the deployed crafting table first breaks it and takes it along
  if (state?.deployedTable && !TABLE_SIDE_ACTIONS.has(action)) {
    await collectDeployedTableIfAny(bot, state);
  }
  // Without a free slot, diamonds or blaze rods stay on the ground. Crafting makes its own room
  if (!NO_SORTING_ACTIONS.has(action)) {
    await freeInventorySlotIfFull(bot, config.INVENTORY.freeSlots, state);
  }

  if (action === 'unstuck') return skillUnstuck(bot, target);
  if (action === 'explore') return skillExplore(bot, state, target);
  if (action === 'wiki') return skillWiki(bot, target);
  if (action === 'mine' && state?.currentObjective === 'nether_portal' && typeof target === 'string' && LAVA_MINE_TARGETS.has(target.toLowerCase().trim())) {
    return skillExplore(bot, state, 'lava');
  }
  if (
    action === 'mine' &&
    state?.currentObjective === 'nether_portal' &&
    typeof target === 'string' &&
    target.toLowerCase().trim() === 'obsidian' &&
    countItem(bot, 'diamond_pickaxe') === 0 &&
    countItem(bot, 'netherite_pickaxe') === 0
  ) {
    return skillPortal(bot, state);
  }
  if (action === 'mine') return skillMine(bot, state, target, qty);
  if (action === 'craft') return skillCraft(bot, state, target, qty, options);
  if (action === 'place') return skillPlace(bot, state, target);
  if (action === 'smelt') return skillSmelt(bot, state, target, qty);
  if (action === 'eat') return skillEat(bot, target);
  if (action === 'hunt') return skillHunt(bot, target);
  if (action === 'fight') return skillFight(bot, target);
  if (action === 'chest') return skillChest(bot, state);
  if (action === 'equip') return skillEquip(bot, target);
  if (action === 'pickup') return skillPickup(bot, state, target);
  if (action === 'portal') return skillPortal(bot, state, target);
  if (action === 'goto') return skillGoto(bot, state, target);
  if (action === 'bed') return skillBed(bot, state, target);
  if (action === 'stronghold') return skillStronghold(bot, state);
  if (action === 'endportal') return skillEndPortal(bot, state);
  if (action === 'dragon') return skillDragon(bot, state);
  if (action === 'procedure') return skillProcedure(bot, state, target, qty, options);
  return { success: false, message: `Unknown action '${action}'.` };
}

module.exports = {
  dispatchSkill,
  skillProcedure,
  defaultActionRegistry,
  defaultProcedureMemory
};
