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

module.exports = { createRestartScheduler };
