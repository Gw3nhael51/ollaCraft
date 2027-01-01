const config = require('../infrastructure/config');
const { toPlainPosition, persistProgress } = require('./progress');

/**
 * Create a one-shot restart scheduler used when the server connection ends.
 * A Mineflayer bot cannot be reused once disconnected and many modules hold a reference to it: the process exits
 * with an error code after a delay and Docker starts a fresh one. The status API keeps answering during the delay.
 * @param {{ enabled: boolean, delayMs: number, exit?: Function, setTimer?: Function, log?: Function }} options Settings
 * @returns {() => boolean} Function returning true when it schedules the restart, false when disabled or already planned
 */
function createRestartScheduler({ enabled, delayMs, exit = process.exit, setTimer = setTimeout, log = console.log }) {
  let scheduled = false;
  return () => {
    if (!enabled || scheduled) return false;
    scheduled = true;
    log(`🔁 Restarting in ${Math.round(delayMs / 1000)}s to reconnect.`);
    setTimer(() => exit(1), delayMs);
    return true;
  };
}

/**
 * Leave the server to start afresh when no way out worked: a new session clears a position the server and the bot
 * no longer agree on. Refused when one happened recently, or when that date cannot be saved, so it never loops.
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {number} [now=Date.now()] Reference timestamp
 * @returns {boolean} True if the bot is leaving the server
 */
function reconnectWhenStuck(bot, state, now = Date.now()) {
  const previous = state.reconnect;
  if (!config.AUTO_RECONNECT || typeof bot?.quit !== 'function') return false;
  if (previous && now - previous.at < config.STUCK.reconnectEveryMs) return false;
  state.reconnect = { at: now, from: toPlainPosition(bot.entity?.position), pending: true };
  if (!persistProgress(state)) {
    state.reconnect = previous;
    return false;
  }
  console.log('[RECOVERY] Every way out failed: reconnecting to the server.');
  bot.quit();
  return true;
}

/**
 * Log once whether the bot moves again after a reconnection made because it was stuck
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {boolean} stillStuck True when the bot is reported stuck again
 */
function reportReconnectOutcome(bot, state, stillStuck) {
  const { reconnect } = state;
  const pos = bot?.entity?.position;
  if (!reconnect?.pending || !reconnect.from || !pos) return;
  const { x, y, z } = reconnect.from;
  const moved = Math.hypot(pos.x - x, pos.y - y, pos.z - z) >= config.STUCK.radius;
  if (!moved && !stillStuck) return;
  reconnect.pending = false;
  persistProgress(state);
  console.log(`[RECOVERY] After the reconnection, the bot ${moved ? 'moves again' : 'is still stuck'}.`);
}

module.exports = { createRestartScheduler, reconnectWhenStuck, reportReconnectOutcome };
