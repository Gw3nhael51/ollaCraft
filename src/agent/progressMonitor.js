const config = require('../infrastructure/config');
const { getDimension } = require('../core/progress');
const { reconnectWhenStuck } = require('../core/reconnect');
const { isSiteBoundStage, takeRelocationRequest } = require('../core/stages');
const { stagePolicy } = require('../perception/inventory');
const { isPocketed } = require('../actions/behaviors/movement/pocket');

// Succeeding at these says nothing about the game moving forward
const NEUTRAL_ACTIONS = new Set(['explore', 'unstuck', 'goto', 'wiki', 'eat', 'equip', 'fight', 'chest', 'none', 'error']);

/**
 * Return the monitor stored in the recovery bookkeeping, creating it on first use
 * @param {object} recovery Recovery state
 * @returns {{ anchor: object|null, lastAt: number|null, tried: string[] }} Monitor
 */
function getMonitor(recovery) {
  if (!recovery.monitor) recovery.monitor = { anchor: null, lastAt: null, tried: [] };
  return recovery.monitor;
}

/**
 * Measure net movement and real progress after a cycle. The anchor is the place and time of the last
 * progress: pacing around it does not count as moving.
 * @param {object} bot Mineflayer bot instance
 * @param {object} recovery Recovery state
 * @param {object} decision Executed decision
 * @param {{ success: boolean }} result Execution result
 * @param {boolean} advanced True if the current stage got closer to completion
 * @param {number} now Reference timestamp
 */
function recordCycle(bot, recovery, decision, result, advanced, now) {
  const monitor = getMonitor(recovery);
  const pos = bot?.entity?.position;
  if (!pos) return;

  const { anchor } = monitor;
  const dimension = getDimension(bot);
  const moved = anchor && Math.hypot(pos.x - anchor.x, pos.y - anchor.y, pos.z - anchor.z) >= config.STUCK.radius;
  const paused = monitor.lastAt !== null && now - monitor.lastAt > config.STUCK.pauseMs;
  const productive = result.success && !NEUTRAL_ACTIONS.has(decision.action);
  if (!anchor || moved || paused || advanced || productive || anchor.dimension !== dimension) {
    monitor.anchor = { x: pos.x, y: pos.y, z: pos.z, dimension, at: now };
    monitor.tried = [];
  }
  monitor.lastAt = now;
}

/**
 * Tell how long the bot has been without net movement nor progress, once it is too long
 * @param {object} state Global bot state
 * @returns {number|null} Duration in milliseconds, or null while everything is fine
 */
function getImmobileMs(state) {
  const monitor = state.recovery?.monitor;
  if (!monitor?.anchor || monitor.lastAt === null) return null;
  const limit = config.STUCK.windowMs * (isSiteBoundStage(state.currentObjective) ? config.STUCK.siteFactor : 1);
  const elapsed = monitor.lastAt - monitor.anchor.at;
  return elapsed >= limit ? elapsed : null;
}

/**
 * Pick the next way out of a blockage. Each method is tried once and then left out until the bot moves or
 * progresses: dig, stack blocks, walk another way, go to a known place, put the stage aside, and finally reconnect to the server.
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {object} options Situation known by the recovery
 * @param {boolean} options.trapped True when the terrain check reports a closed space
 * @param {string|null} options.waypoint Known place worth walking to, if any
 * @param {boolean} options.detourJustFailed True when walking away was among the last actions
 * @param {string} options.reason Why a recovery is needed
 * @returns {{ method: string, action: string, target: string }} Chosen way out
 */
function chooseNextMethod(bot, state, { trapped, waypoint, detourJustFailed, reason }) {
  const monitor = getMonitor(state.recovery);
  const immobile = getImmobileMs(state) !== null;
  const shutIn = immobile || trapped || isPocketed(bot);

  const ladder = [
    shutIn && { method: 'dig', action: 'unstuck', target: 'dig' },
    shutIn && { method: 'pillar', action: 'unstuck', target: 'pillar' },
    (immobile || !detourJustFailed) && { method: 'detour', action: 'explore', target: 'relocate' },
    waypoint && { method: 'waypoint', action: 'goto', target: waypoint },
    immobile && { method: 'postpone', action: 'explore', target: 'relocate' }
  ].filter(Boolean);

  let chosen = ladder.find(step => !monitor.tried.includes(step.method));
  // Nothing worked where the bot stands: the forced step returned below only fills the time until it leaves
  if (!chosen && immobile) reconnectWhenStuck(bot, state);
  if (!chosen) {
    // Everything failed once: start over, the surroundings or the time of day may have changed
    monitor.tried = [];
    chosen = ladder[0] || { method: 'unstuck', action: 'unstuck', target: 'none' };
  }
  monitor.tried.push(chosen.method);

  if (chosen.method === 'postpone' && !isSiteBoundStage(state.currentObjective)) {
    stagePolicy.giveUpStage(bot, state, state.currentObjective, reason);
    // The relocation asked for a required stage is the very step returned here
    takeRelocationRequest(state);
  }
  return chosen;
}

module.exports = { recordCycle, getImmobileMs, chooseNextMethod };
