// Resets caused by the bot's own goal changes say nothing about a blockage
const IGNORED_RESETS = new Set(['goal_updated', 'goal_moved', 'movements_updated', 'block_updated', 'chunk_loaded']);
const LOG_INTERVAL_MS = 30000;

/**
 * Log why the pathfinder gives up, grouped by reason so a blocked bot does not flood the logs
 * @param {object} bot Mineflayer bot instance
 * @param {Function} [log=console.log] Log function (injectable for tests)
 * @param {Function} [clock=Date.now] Clock (injectable for tests)
 */
function attachPathDiagnostics(bot, log = console.log, clock = Date.now) {
  const counters = new Map();

  const note = (reason) => {
    const entry = counters.get(reason) || { count: 0, loggedAt: -Infinity };
    entry.count += 1;
    if (clock() - entry.loggedAt >= LOG_INTERVAL_MS) {
      log(`[PATH] ${reason} x${entry.count}`);
      entry.count = 0;
      entry.loggedAt = clock();
    }
    counters.set(reason, entry);
  };

  bot.on('path_reset', (reason) => {
    if (!IGNORED_RESETS.has(reason)) note(`path_reset: ${reason}`);
  });
  bot.on('path_update', (result) => {
    if (result?.status === 'noPath' || result?.status === 'timeout') note(`path_update: ${result.status}`);
  });
  // The server moved the bot back: its real position differs from what the bot believes
  bot.on('forcedMove', () => note('forced_move (position corrected by the server)'));
}

module.exports = { attachPathDiagnostics };
