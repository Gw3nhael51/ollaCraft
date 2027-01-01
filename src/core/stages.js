const config = require('../infrastructure/config');
const { getDimension, toPlainPosition, horizontalDistanceTo, persistProgress } = require('./progress');

/**
 * Return the stage bookkeeping stored in state, creating it on first use
 * @param {object} state Global bot state
 * @returns {{ postponed: object, counts: object, blocked: object, active: object|null, lastDimension: string|null, relocationReason: string|null }} Stage memory
 */
function getStageMemory(state) {
  if (!state.stages) state.stages = {};
  const memory = state.stages;
  memory.postponed ||= {};
  // How many times each stage was postponed or found blocked, kept after it is resumed
  memory.counts ||= {};
  memory.blocked ||= {};
  memory.active ||= null;
  memory.lastDimension ||= null;
  memory.relocationReason ||= null;
  return memory;
}

/**
 * Tell whether a stage can be left for later
 * @param {string} name Stage name
 * @returns {boolean} True for armor and shield, false for the stages the dragon fight depends on
 */
function isOptionalStage(name) {
  return config.OPTIONAL_QUESTS.has(name);
}

/**
 * Tell whether a stage is worked on at a fixed place (portal, stronghold, End), where leaving ruins the work
 * @param {string} name Stage name
 * @returns {boolean} True for a site-bound stage
 */
function isSiteBoundStage(name) {
  return config.SITE_BOUND_QUESTS.has(name);
}

/**
 * Explain why the budget of the current stage is used up
 * @param {object} state Global bot state
 * @returns {string|null} Reason, or null while the stage may go on
 */
function getBudgetOverrun(state) {
  const active = state.stages?.active;
  if (!active || active.name !== state.currentObjective || state.manualObjective || isSiteBoundStage(active.name)) return null;
  if (active.failures >= config.STAGE_BUDGET.maxFailures) return `${active.failures} échecs sans avancer`;
  if (active.elapsedMs >= config.STAGE_BUDGET.maxMs) return `${Math.round(active.elapsedMs / 60000)} min sans avancer`;
  return null;
}

/**
 * Put a postponed stage back in the chain with a fresh budget
 * @param {object} state Global bot state
 * @param {string} name Stage name
 * @param {string} reason Why it is resumed
 */
function resumeStage(state, name, reason) {
  const memory = getStageMemory(state);
  delete memory.postponed[name];
  if (memory.active?.name === name) memory.active = null;
  console.log(`[STAGE] '${name}' resumed (${reason}).`);
  persistProgress(state);
}

/**
 * Build the only place that decides when a stage is postponed, blocked or resumed
 * @param {object} inventory Inventory queries, injected because the inventory module uses this policy itself
 * @param {(bot: object, state: object, name: string) => Array<object>|null} inventory.planQuest Remaining steps of a stage
 * @param {(bot: object) => boolean} inventory.hasFuel Whether furnace fuel is carried
 * @returns {object} Policy functions
 */
function createStagePolicy({ planQuest, hasFuel }) {
  /**
   * Tell whether everything a stage needs is already carried, fuel included
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} name Stage name
   * @returns {boolean} True when only crafting, smelting or placing remains
   */
  function hasStageResources(bot, state, name) {
    const steps = planQuest(bot, state, name);
    if (!steps || steps.length === 0) return false;
    if (!steps.every(step => ['craft', 'smelt', 'place'].includes(step.action))) return false;
    return !steps.some(step => step.action === 'smelt') || hasFuel(bot);
  }

  /**
   * List the other optional stages held up by the very same next step (no fuel for iron means no fuel for any armor)
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} name Stage that just failed
   * @returns {string[]} Stages that would fail the same way
   */
  function findStagesWithSameObstacle(bot, state, name) {
    const keyOf = (stage) => {
      const next = planQuest(bot, state, stage)?.[0];
      return next ? `${next.action}:${next.target}` : null;
    };
    const obstacle = keyOf(name);
    if (!obstacle || hasStageResources(bot, state, name)) return [];
    return [...config.OPTIONAL_QUESTS].filter(stage => (
      stage !== name && !getStageMemory(state).postponed[stage] && keyOf(stage) === obstacle && !hasStageResources(bot, state, stage)
    ));
  }

  /**
   * Leave an optional stage for later. It stays unfinished: only the order of the chain changes.
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} name Stage name
   * @param {string} reason Why it is postponed
   * @param {number} [now=Date.now()] Reference timestamp
   * @returns {boolean} True if the stage was postponed
   */
  function postponeStage(bot, state, name, reason, now = Date.now()) {
    if (!isOptionalStage(name) || state.manualObjective) return false;
    const memory = getStageMemory(state);
    const names = [name, ...findStagesWithSameObstacle(bot, state, name)];
    for (const stage of names) {
      memory.counts[stage] = (memory.counts[stage] || 0) + 1;
      memory.postponed[stage] = {
        at: now,
        reason,
        position: toPlainPosition(bot?.entity?.position),
        hadResources: hasStageResources(bot, state, stage)
      };
    }
    memory.active = null;
    console.log(`[STAGE] '${names.join("', '")}' postponed (${reason}). To be resumed when the situation changes.`);
    persistProgress(state);
    return true;
  }

  /**
   * Give up the current way of pursuing a stage: an optional one is postponed, a required one is kept
   * as the objective but flagged so the recovery moves the bot to another area
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} name Stage name
   * @param {string} reason Why the stage is stuck
   * @param {number} [now=Date.now()] Reference timestamp
   * @returns {'postponed'|'relocate'} What was decided
   */
  function giveUpStage(bot, state, name, reason, now = Date.now()) {
    if (postponeStage(bot, state, name, reason, now)) return 'postponed';
    const memory = getStageMemory(state);
    memory.blocked[name] = { at: now, reason };
    memory.counts[name] = (memory.counts[name] || 0) + 1;
    memory.active = null;
    memory.relocationReason = `palier '${name}' bloqué : ${reason}`;
    console.log(`[STAGE] Required stage '${name}' is blocked (${reason}): changing area, the objective stays.`);
    persistProgress(state);
    return 'relocate';
  }

  /**
   * Charge an executed action to the budget of the current stage, and refund it when the stage advances
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {{ success: boolean }} result Execution result
   * @param {number} [now=Date.now()] Reference timestamp
   * @returns {boolean} True if the stage is closer to completion than ever before
   */
  function recordStageOutcome(bot, state, result, now = Date.now()) {
    const memory = getStageMemory(state);
    const name = state.currentObjective;
    const steps = planQuest(bot, state, name);
    const remaining = steps ? steps.reduce((sum, step) => sum + (step.qty || 1), 0) : null;

    if (memory.active?.name !== name) {
      memory.active = { name, elapsedMs: 0, failures: 0, lastAt: now, best: remaining };
    }
    const active = memory.active;
    const advanced = remaining !== null && active.best !== null && remaining < active.best;
    if (advanced) {
      active.elapsedMs = 0;
      active.failures = 0;
      delete memory.blocked[name];
    } else {
      active.elapsedMs += Math.min(config.STAGE_BUDGET.maxCycleMs, Math.max(0, now - active.lastAt));
      if (!result.success) active.failures += 1;
    }
    if (remaining !== null && (active.best === null || advanced)) active.best = remaining;
    active.lastAt = now;
    return advanced;
  }

  /**
   * Explain why a postponed stage deserves another try
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} name Stage name
   * @param {object} entry Postponement record
   * @param {boolean} backFromNether True right after returning from the Nether
   * @returns {string|null} Reason to resume, or null
   */
  function getResumeReason(bot, state, name, entry, backFromNether) {
    if (backFromNether) return 'retour du Nether';
    // While looking for lava the bot crosses a new area every minute: that alone is worth a limited number of tries
    const mayRetry = (getStageMemory(state).counts[name] || 0) < config.STAGE_BUDGET.maxGearTries;
    if (mayRetry && entry.position && horizontalDistanceTo(bot, entry.position) >= config.STAGE_BUDGET.newZoneDistance) return 'nouvelle zone';
    const ready = hasStageResources(bot, state, name);
    // Resources that were already there did not help: they only count once they have been missing
    if (!ready) entry.hadResources = false;
    return ready && !entry.hadResources ? 'ressources disponibles' : null;
  }

  /**
   * Apply the whole postponement policy for one objective synchronization: give up the current stage when its
   * budget is spent, then resume the stages whose situation changed
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {Set<string>} done Stages already achieved
   * @param {number} [now=Date.now()] Reference timestamp
   * @returns {Set<string>} Stages to leave aside for now
   */
  function syncPostponedStages(bot, state, done, now = Date.now()) {
    const memory = getStageMemory(state);
    const dimension = getDimension(bot);
    const backFromNether = memory.lastDimension === 'the_nether' && dimension === 'overworld';
    memory.lastDimension = dimension;

    for (const [name, entry] of Object.entries(memory.postponed)) {
      if (done.has(name)) {
        delete memory.postponed[name];
        persistProgress(state);
        continue;
      }
      if (dimension !== 'overworld') continue;
      const reason = getResumeReason(bot, state, name, entry, backFromNether);
      if (reason) resumeStage(state, name, reason);
    }

    const overrun = done.has(state.currentObjective) ? null : getBudgetOverrun(state);
    if (overrun) giveUpStage(bot, state, state.currentObjective, overrun, now);
    const aside = new Set(Object.keys(memory.postponed));
    // Armor cannot be made outside the Overworld: it waits for the way back instead of ending the trip
    if (dimension !== 'overworld') config.OPTIONAL_QUESTS.forEach(name => done.has(name) || aside.add(name));
    return aside;
  }

  /**
   * Pick a postponed armor stage to retry when the bot is about to enter the Nether without the minimum
   * protection. Each piece gets a limited number of tries, so missing armor can delay the trip but never forbid it.
   * @param {object} bot Mineflayer bot instance
   * @param {object} state Global bot state
   * @param {string} nextObjective Objective about to be pursued
   * @returns {string|null} Stage to resume first, or null
   */
  function takeGearStageBeforeNether(bot, state, nextObjective) {
    if (nextObjective !== 'nether_portal' || getDimension(bot) !== 'overworld') return null;
    const { postponed, counts } = getStageMemory(state);
    const candidate = config.MIN_NETHER_GEAR
      .filter(name => postponed[name] && (counts[name] || 0) < config.STAGE_BUDGET.maxGearTries)
      .sort((a, b) => (counts[a] || 0) - (counts[b] || 0))[0];
    if (!candidate) return null;
    resumeStage(state, candidate, 'équipement insuffisant pour le Nether');
    return candidate;
  }

  return { hasStageResources, postponeStage, giveUpStage, recordStageOutcome, syncPostponedStages, takeGearStageBeforeNether };
}

/**
 * Take the pending request to leave the area, if a required stage is blocked
 * @param {object} state Global bot state
 * @returns {string|null} Reason of the request, or null
 */
function takeRelocationRequest(state) {
  const reason = state.stages?.relocationReason || null;
  if (reason) state.stages.relocationReason = null;
  return reason;
}

/**
 * List the postponed stages for the status API, without any position
 * @param {object} state Global bot state
 * @returns {Array<{ id: string, reason: string, since: string, times: number }>} Postponed stages
 */
function listPostponedStages(state) {
  return Object.entries(state.stages?.postponed || {}).map(([id, entry]) => ({
    id,
    reason: entry.reason,
    since: new Date(entry.at).toISOString(),
    times: state.stages.counts?.[id] || 1
  }));
}

module.exports = {
  createStagePolicy,
  getStageMemory,
  isOptionalStage,
  isSiteBoundStage,
  takeRelocationRequest,
  listPostponedStages
};
