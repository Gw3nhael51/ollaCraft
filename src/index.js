const mineflayer = require('mineflayer');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const config = require('./infrastructure/config');
const state = require('./core/state');
const { syncObjective, getBestToolForBlock, getQuestRequirement, countItem } = require('./perception/inventory');
const { autoEquipArmorAndShield } = require('./actions/behaviors/items/equip');
const { handleSurvivalRequest } = require('./agent/loop');
const { startManagerLoop } = require('./agent/manager');
const { checkAdvancementMessage } = require('./perception/advancements');
const { clearBadBlocks } = require('./perception/environment');
const { parseGoalCommand, describeGoalPlan, setManualGoal, clearManualGoal } = require('./agent/goals');
const { forceRecovery, describeDebugState } = require('./agent/recovery');
const { handlePlayerChat, isSystemBroadcast } = require('./agent/chatReply');
const { installSurvivalWatchdog } = require('./agent/watchdog');
const { startStatusApi } = require('./api/server');
const { installChatQueue } = require('./core/chat');
const { createRestartScheduler } = require('./core/reconnect');
const {
  loadProgress, getDimension, getWaypoint, saveWaypoint, removeWaypoint, listWaypoints,
  setMilestone, horizontalDistanceTo
} = require('./core/progress');
const { saveRegisteredPortalCoords, loadRegisteredPortalCoords, executeFallbackPortalTeleport } = require('./actions/behaviors/world/portal');
const { parseCoordinatesTarget } = require('./actions/behaviors/movement/waypoint');
const { attachPathDiagnostics } = require('./actions/behaviors/movement/pathDiagnostics');

const bot = mineflayer.createBot(config.BOT_CONFIG);
// Every bot.chat() goes through a rate limiter: the server kicks bots that talk too fast
installChatQueue(bot, { minIntervalMs: config.CHAT_MIN_INTERVAL_MS });
startStatusApi(bot, state, {
  port: config.BOT_API_PORT,
  host: config.BOT_API_HOST,
  apiKey: config.BOT_API_KEY
});
bot.loadPlugin(pathfinder);
// Skills can keep the bot under water longer than its air lasts: this aborts them in time
installSurvivalWatchdog(bot, state);

// Restore the milestone coordinates (portals, spawn beds, stronghold) saved by previous sessions
const restoredWaypoints = loadProgress(state);
if (restoredWaypoints > 0) {
  console.log(`🧭 Restored ${restoredWaypoints} waypoint(s) from ${state.progressFile}.`);
}

const AUTH_SUCCESS_PATTERNS = ['successful login', 'successfully registered', 'already logged in', 'connexion réussie', 'logged in!'];
const AUTH_IGNORE_PATTERNS = ['already have registered', 'please, login', '/login'];
const DEBUG_COMMANDS = new Set(['debug', 'debloque', 'débloque', 'coince', 'coincé', 'unstuck']);
const DEBUG_INFO_COMMANDS = new Set(['debug info', 'debug status', 'debug etat', 'debug état']);
const COMMAND_PREFIX_REGEX = /^([!$])\s*/;
const CHAT_LINE_LIMIT = 240;
let shouldResumeAfterDeath = false;
let respawningAfterDeath = false;

/**
 * Check whether a server message confirms successful authentication
 * @param {string} text Lowercase server message
 * @returns {boolean} True if authenticated
 */
function isAuthConfirmed(text) {
  return !AUTH_IGNORE_PATTERNS.some(p => text.includes(p)) && AUTH_SUCCESS_PATTERNS.some(p => text.includes(p));
}

/**
 * Send a chat line trimmed to the server's message length limit
 * @param {string} text Message to send
 */
function say(text) {
  bot.chat(String(text).slice(0, CHAT_LINE_LIMIT));
}

/**
 * Wait briefly after authentication for server plugins (e.g. AuthMe) to restore inventory slots
 * @param {number} [retriesLeft] Remaining polling attempts
 * @returns {Promise<void>}
 */
async function waitForInventoryRestore(retriesLeft = 8) {
  const hasItems = (bot.inventory?.slots || []).slice(5).some(Boolean);
  if (hasItems || retriesLeft <= 0) return;
  await new Promise(resolve => setTimeout(resolve, 250));
  return waitForInventoryRestore(retriesLeft - 1);
}

/**
 * Load persisted procedures from disk storage
 * @returns {Promise<number>} Number of loaded procedures
 */
async function initializeProcedureMemory() {
  if (!state.procedureMemory || typeof state.procedureMemory.loadAll !== 'function') {
    return 0;
  }
  try {
    const loadedCount = await state.procedureMemory.loadAll();
    console.log(`📚 Loaded ${loadedCount} persisted procedure(s) from ${state.procedureMemory.storageDir}.`);
    return loadedCount;
  } catch (error) {
    console.warn("⚠️ Failed to load persisted procedures:", error.message);
    return 0;
  }
}

/**
 * Check whether the bot's current position is on solid dry ground with no lava nearby
 * @returns {boolean} True if safe to record as a death-back checkpoint
 */
function isSafeGroundForDback() {
  if (!bot.entity?.onGround || bot.entity.isInWater || bot.entity.isInLava || !bot.entity.position) {
    return false;
  }
  const pos = bot.entity.position.floored();
  const below = bot.blockAt(pos.offset(0, -1, 0));
  if (!below || below.name === 'air' || below.name === 'cave_air' || below.name === 'lava' || below.name === 'flowing_lava' || below.name === 'water' || below.name === 'flowing_water') {
    return false;
  }
  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        const name = bot.blockAt(pos.offset(dx, dy, dz))?.name;
        if (name === 'lava' || name === 'flowing_lava') {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Teleport the bot back to its last safe position (/dback) and consume the checkpoint
 * @returns {Promise<boolean>} True if a death-back teleport was executed
 */
async function executeDeathBack() {
  const target = state.lastSafePosition;
  const targetDimension = state.lastSafeDimension;
  if (!target) {
    return false;
  }
  state.lastSafePosition = null;
  state.lastSafeDimension = null;
  state.lastDeathPosition = null;

  const currentDimension = getDimension(bot);
  if (targetDimension && targetDimension !== currentDimension) {
    console.log(`[DBACK] Skipping cross-dimension teleport (${targetDimension} -> ${currentDimension}).`);
    return false;
  }

  // Skip teleporting back into danger when already respawned near the Nether portal
  const portalWaypoint = getWaypoint(state, 'nether_portal');
  if (
    currentDimension === 'overworld' &&
    portalWaypoint &&
    portalWaypoint.dimension === 'overworld' &&
    horizontalDistanceTo(bot, portalWaypoint) <= 24
  ) {
    console.log('[DBACK] Skipping teleport: already respawned near the Nether portal.');
    return false;
  }

  const x = Math.floor(target.x);
  const y = Math.floor(target.y);
  const z = Math.floor(target.z);
  console.log(`[DBACK] Teleporting back to safe position (${x}, ${y}, ${z})...`);
  bot.chat(`/tp ${bot.username} ${x} ${y} ${z}`);
  if (typeof bot.waitForTicks === 'function') {
    try {
      await bot.waitForTicks(20);
    } catch (error) {
      console.warn('[DBACK] waitForTicks timed out after teleport:', error.message);
    }
  }
  return true;
}

/**
 * Synchronize inventory progression and start or resume autonomous survival loop
 * @param {boolean} [shouldDback=false] Whether to teleport back to pre-death safe coordinates before resuming
 */
function launchAutonomousLoop(shouldDback = false) {
  setTimeout(async () => {
    await initializeProcedureMemory();
    await loadRegisteredPortalCoords(state);
    await waitForInventoryRestore();
    if (shouldDback) {
      await executeDeathBack();
    }
    await autoEquipArmorAndShield(bot);
    syncObjective(bot, state);
    state.hasStarted = true;
    state.isSurviving = true;
    state.survivalSessionId = (state.survivalSessionId || 0) + 1;
    const sessionId = state.survivalSessionId;
    console.log(`🚀 Autonomous mode active. Objective : ${state.currentObjective}`);
    await startManagerLoop(bot);
    void handleSurvivalRequest(bot, sessionId);
  }, 800);
}

/**
 * Record portal coordinates when the bot changes dimension by walking through a portal
 * @param {string} previous Dimension the bot came from
 * @param {string} dimension Dimension the bot arrived in
 */
function recordDimensionTransition(previous, dimension) {
  console.log(`[DIMENSION] ${previous} -> ${dimension}`);
  // Nothing from the previous dimension is reachable any more
  state.deployedTable = null;
  state.managerSubGoal = null;

  const pos = bot.entity?.position;
  if (!pos) return;
  if (previous === 'overworld' && dimension === 'the_nether') {
    saveWaypoint(state, 'nether_exit', pos, 'the_nether', 'Nether portal (Nether side)');
  } else if (previous === 'the_nether' && dimension === 'overworld') {
    saveWaypoint(state, 'nether_portal', pos, 'overworld', 'Nether portal (Overworld side)');
  } else if (dimension === 'the_end') {
    setMilestone(state, 'entered_end', true);
  }
}

/**
 * After a death, check that the bot really respawned at its bed; forget the bed if it was destroyed
 */
function verifySpawnBedAfterRespawn() {
  const activeSpawn = state.milestones?.active_spawn;
  const bedWaypoint = activeSpawn ? getWaypoint(state, activeSpawn) : null;
  if (!bedWaypoint) return;

  const sameDimension = bedWaypoint.dimension === getDimension(bot);
  if (sameDimension && horizontalDistanceTo(bot, bedWaypoint) <= 16) {
    console.log(`[BED] Respawned at bed (${bedWaypoint.x}, ${bedWaypoint.y}, ${bedWaypoint.z}). Resuming.`);
    return;
  }

  console.log(`[BED] Respawned away from '${activeSpawn}': the bed is gone or obstructed, waypoint cleared.`);
  removeWaypoint(state, activeSpawn);
  setMilestone(state, 'active_spawn', null);
  console.log("[BED] Spawn bed no longer exists; will craft a new one.");
}

/**
 * Apply dimension-aware pathfinder constraints such as drop limits in the Nether
 * @param {string} dimension Normalized dimension name
 */
function applyDimensionMovements(dimension) {
  const movements = bot.pathfinder?.movements;
  if (!movements) return;
  // Prevent lethal cliff drops inside the Nether
  movements.maxDropDown = dimension === 'the_nether' ? 2 : 4;
}

// Configure movement rules and water physics once upon initial spawn
bot.once('spawn', () => {
  const mcData = require("minecraft-data")(bot.version);
  const defaultMove = new Movements(bot, mcData);
  defaultMove.allowFreeClear = true; // Clear tall grass during movement
  defaultMove.canDig = true;
  defaultMove.allow1by1towers = false;
  defaultMove.digCost = 6;
  defaultMove.placeCost = 15;
  const scafolding = [
    'dirt', 'cobblestone', 'netherrack', 'stone', 'diorite', 'andesite',
    'granite', 'cobbled_deepslate', 'deepslate', 'tuff', 'oak_planks', 'end_stone'
  ].map(name => bot.registry.itemsByName[name]?.id).filter(Boolean);
  defaultMove.scafoldingBlocks = scafolding;

  bot.pathfinder.setMovements(defaultMove);
  bot.pathfinder.bestHarvestTool = (block) => getBestToolForBlock(bot, block);
  applyDimensionMovements(getDimension(bot));
  attachPathDiagnostics(bot);

  // Keep bot at surface if falling into water. Suspended while the water escape swims a route of its own:
  // holding jump there would pin the bot against the ceiling of a flooded cave instead of letting it dive out
  let wasInWater = false;
  bot.on('physicsTick', () => {
    if (bot.autoFloatSuspended) return;
    if (bot.entity.isInWater) {
      wasInWater = true;
      bot.setControlState('jump', true);
    } else if (wasInWater) {
      wasInWater = false;
      bot.setControlState('jump', false);
    }

    if (isSafeGroundForDback()) {
      state.lastSafePosition = bot.entity.position.clone();
      state.lastSafeDimension = getDimension(bot);
    }
  });
});

// Handle bot spawn and respawn events on server
bot.on('spawn', () => {
  state.isConnected = true;
  console.log('✅ Bot spawned on server!');
  const dimension = getDimension(bot);
  console.log(`[DIMENSION] Spawned in dimension: ${dimension}`);

  const previousDimension = state.lastDimension;
  state.lastDimension = dimension;
  applyDimensionMovements(dimension);

  if (respawningAfterDeath) {
    // A respawn is not a portal trip: do not record portal coordinates here
    respawningAfterDeath = false;
    verifySpawnBedAfterRespawn();
  } else if (previousDimension && previousDimension !== dimension) {
    recordDimensionTransition(previousDimension, dimension);
  }

  if (shouldResumeAfterDeath) {
    shouldResumeAfterDeath = false;
    launchAutonomousLoop(true);
    return;
  }

  // Authenticate bot via AuthMe with safety delay
  const pwd = config.AUTH_ENABLED ? config.AUTH_PASSWORD : '';
  if (pwd && !state.hasStarted) {
    setTimeout(() => {
      bot.chat(`/login ${pwd}`);
      console.log(`🔑 Authentication attempt sent.`);
    }, 1500);
  } else if (!pwd && !state.hasStarted) {
    launchAutonomousLoop();
  }
});

// Handle server messages for authentication and advancements
bot.on('messagestr', (message) => {
  const text = message.toLowerCase();
  const pwd = config.AUTH_ENABLED ? config.AUTH_PASSWORD : '';

  if (text.includes('/register') && pwd) {
    bot.chat(`/register ${pwd} ${pwd}`);
  } else if (text.includes('/login') && pwd) {
    bot.chat(`/login ${pwd}`);
  }

  if (isAuthConfirmed(text) && !state.hasStarted) {
    console.log("🚀 Connection confirmed by server! Launching autonomous mode.");
    launchAutonomousLoop();
  }

  checkAdvancementMessage(bot, state, message);
  if (state.unlockedAdvancements.includes('Free the End')) {
    setMilestone(state, 'dragon_defeated', true);
  }
});

/**
 * Set an objective requested by a player and announce the prerequisite chain the bot will follow
 * @param {string} message Raw chat command
 */
function handleGoalCommand(message) {
  const command = parseGoalCommand(message, bot);

  if (command.type === 'error') {
    say(command.message);
    return;
  }

  if (command.type === 'auto') {
    clearManualGoal(bot, state);
    say(`Progression automatique. Objectif : ${state.currentObjective}`);
    return;
  }

  const plan = setManualGoal(bot, state, command.objective, command.qty);
  if (plan.satisfied) {
    clearManualGoal(bot, state);
    say(`${plan.chain} Objectif actuel : ${state.currentObjective}`);
    return;
  }

  // When the objective is not directly reachable, the chain shows what will be built first (e.g. iron pickaxe before diamond)
  say(`Nouvel objectif : ${command.qty}x ${command.objective} (${plan.stepCount} étapes)`);
  say(`Plan : ${plan.chain}`);
  console.log(`[GOAL] Manual objective '${command.objective}' x${command.qty} : ${plan.chain}`);
}

/**
 * Report the situation and break the current failure loop by forcing a different action
 * @param {boolean} infoOnly When true, only report without changing the bot's course
 */
function handleDebugCommand(infoOnly) {
  const report = describeDebugState(bot, state);
  report.forEach(line => console.log(line));
  say(report[0]);
  say(report[1]);

  if (infoOnly) {
    say(report[2]);
    say(report[3]);
    return;
  }

  if (!state.isSurviving) {
    say("Mode autonome arrêté : rien à débloquer. Tape '!start' pour le relancer.");
    return;
  }

  const { decision, blocked } = forceRecovery(bot, state, 'commande debug du joueur', { manual: true });
  const blockedNote = blocked ? ` | '${blocked.replace(':', ' ')}' refusée à cet endroit` : '';
  say(`Déblocage forcé -> ${decision.action} ${decision.target}${blockedNote}`);
}

/**
 * Report current bot inventory contents aggregated by item type in chat
 */
function reportInventoryInChat() {
  const counts = new Map();
  const rawItems = typeof bot.inventory?.items === 'function'
    ? bot.inventory.items()
    : (bot.inventory?.slots || []).filter(Boolean);

  for (const item of rawItems) {
    if (!item?.name) continue;
    counts.set(item.name, (counts.get(item.name) || 0) + (item.count || 1));
  }

  if (counts.size === 0) {
    say("Inventaire vide.");
    return;
  }
  const list = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, total]) => `${total}x ${name}`)
    .join(', ');
  say(`Inventaire : ${list}`);
}

/**
 * Queue a coordinate destination requested by a player and interrupt the active task immediately
 * @param {{ x: number, y?: number|null, z: number, ignoreY?: boolean, requestedBy?: string }} dest Target coordinates
 * @returns {{ ok: boolean, message?: string, destination?: object, paused?: boolean }} Order registration outcome
 */
function setPlayerDestinationOrder(dest) {
  if (!dest || !Number.isFinite(dest.x) || !Number.isFinite(dest.z)) {
    return { ok: false, message: 'Coordonnées invalides. Format : !goto <x> <y> <z>' };
  }
  const hasY = dest.y !== null && dest.y !== undefined && Number.isFinite(Number(dest.y));
  const fallbackY = Math.round(bot.entity?.position?.y ?? 64);
  state.playerDestination = {
    x: Math.round(dest.x),
    y: hasY ? Math.round(Number(dest.y)) : fallbackY,
    z: Math.round(dest.z),
    ignoreY: Boolean(dest.ignoreY) || !hasY,
    dimension: getDimension(bot),
    requestedBy: dest.requestedBy || null,
    failedLegs: 0
  };
  if (state.recovery) {
    state.recovery.forcedQueue = [];
  }
  // Stop current movement or skill right away so the next cycle switches to the player's destination
  bot.pathfinder?.setGoal?.(null);
  state.activeActionController?.abort(new Error('Player destination order'));
  return { ok: true, destination: state.playerDestination, paused: !state.isSurviving };
}

/**
 * Report the bot's live current objective, progress ratio, mode, and any active destination
 */
function reportCurrentObjective() {
  const obj = state.currentObjective || 'aucun';
  const required = getQuestRequirement(bot, state, obj);
  const have = countItem(bot, obj);
  const mode = state.manualObjective ? 'manuel' : 'auto';
  const dest = state.playerDestination;
  const destNote = dest
    ? ` | Trajet : ${dest.x} ${dest.ignoreY ? '' : `${dest.y} `}${dest.z}`.replace(/\s+/g, ' ')
    : '';
  say(`Objectif actuel : ${obj} (${have}/${required}) [${mode}] | Changer : !objectif <item|auto>${destNote}`);
}

/**
 * Report a single-line live status summary covering objective, health, food, and position
 */
function sendBotStatusSummary() {
  const obj = state.currentObjective || 'aucun';
  const required = getQuestRequirement(bot, state, obj);
  const have = countItem(bot, obj);
  const hp = Number.isFinite(bot.health) ? Math.round(bot.health) : 0;
  const food = Number.isFinite(bot.food) ? Math.round(bot.food) : 0;
  const pos = bot.entity?.position?.floored();
  const where = pos ? `${pos.x} ${pos.y} ${pos.z}` : '?';
  const mode = state.isSurviving ? 'actif' : 'pause';
  say(`État [${mode}] : ${obj} (${have}/${required}) | Vie ${hp}/20 Faim ${food}/20 | ${where} (${getDimension(bot)})`);
}

/**
 * Order the bot to walk towards an online player visible in entity range
 * @param {string} username Target player username
 * @returns {{ ok: boolean, message?: string, destination?: object, paused?: boolean }} Outcome
 */
function orderComeToPlayer(username) {
  const targetPos = bot.players?.[username]?.entity?.position;
  if (!targetPos) {
    return {
      ok: false,
      message: `Je ne te vois pas à portée (${username}). Donne-moi tes coordonnées : !goto <x> <y> <z>`
    };
  }
  return setPlayerDestinationOrder({
    x: targetPos.x,
    y: targetPos.y,
    z: targetPos.z,
    ignoreY: false,
    requestedBy: username
  });
}

/**
 * Report the memorized milestone coordinates in chat
 */
function reportWaypointsInChat() {
  const waypoints = listWaypoints(state);
  if (waypoints.length === 0) {
    say("Aucun point de repère mémorisé pour l'instant.");
    return;
  }
  const here = getDimension(bot);
  waypoints.forEach((wp) => {
    const distance = wp.dimension === here ? `${Math.round(horizontalDistanceTo(bot, wp))} blocs` : wp.dimension;
    say(`${wp.name} : ${wp.x}, ${wp.y}, ${wp.z} (${distance})`);
  });
}

/**
 * Handle chat commands to register pre-built Nether portal coordinates or trigger '/portal nether'
 * @param {string} username Sender username
 * @param {string} message Raw chat command string
 * @returns {Promise<boolean>} True if command was handled
 */
async function handlePortalChatCommand(username, message) {
  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('portal') && !lower.startsWith('/portal') && !lower.startsWith('setportal')) {
    return false;
  }

  const tokens = trimmed.replace(/^\//, '').split(/\s+/);
  const subCmd = tokens[0].toLowerCase() === 'setportal' ? 'set' : (tokens[1] || '').toLowerCase();
  const coordStartIdx = tokens[0].toLowerCase() === 'setportal' ? 1 : 2;

  if (subCmd === 'set') {
    let coords = null;
    if (tokens.length >= coordStartIdx + 3) {
      coords = {
        x: Number(tokens[coordStartIdx]),
        y: Number(tokens[coordStartIdx + 1]),
        z: Number(tokens[coordStartIdx + 2])
      };
    } else {
      const senderPos = bot.players?.[username]?.entity?.position || bot.entity?.position;
      if (senderPos) {
        coords = { x: Math.floor(senderPos.x), y: Math.floor(senderPos.y), z: Math.floor(senderPos.z) };
      }
    }
    const saved = await saveRegisteredPortalCoords(state, coords);
    if (!saved) {
      bot.chat("Format invalide. Utilise : !portal set <x> <y> <z> (ou '!portal set' à côté du portail).");
      return true;
    }
    bot.chat(`📍 Portail Nether enregistré en X:${saved.x}, Y:${saved.y}, Z:${saved.z} (actif au palier nether_portal après 3 tours).`);
    return true;
  }

  if (subCmd === 'nether') {
    if (state.currentObjective !== 'nether_portal') {
      bot.chat(`🔒 Accès refusé : le palier 'nether_portal' n'est pas encore atteint (actuel : ${state.currentObjective}).`);
      return true;
    }
    if ((state.netherPortalAttempts || 0) < 3) {
      bot.chat(`⏳ Encore ${3 - (state.netherPortalAttempts || 0)} tour(s) de recherche de lave avant déblocage automatique, téléportation forcée...`);
    }
    const res = await executeFallbackPortalTeleport(bot, state);
    bot.chat(res.message);
    return true;
  }

  return false;
}

// Handle player control commands ($ or !) and direct conversation from chat
bot.on('chat', async (username, message, translate, jsonMsg) => {
  if (!username || username === bot.username) return;
  if (isSystemBroadcast(username, message, translate, jsonMsg)) return;
  const raw = String(message || '').trim();
  if (!raw) return;

  // Log chat messages for debugging
  console.log(`[CHAT SERVER] ${username}: ${raw}`);

  if (!COMMAND_PREFIX_REGEX.test(raw)) {
    if (raw.startsWith('/')) return;
    if (config.CHAT_REPLY_ENABLED !== false) {
      void handlePlayerChat(bot, state, username, raw, {
        say,
        onGotoCoords: (dest) => setPlayerDestinationOrder(dest),
        onComeToPlayer: (playerName) => orderComeToPlayer(playerName),
        onSetGoal: (objective, qty) => {
          const parsed = parseGoalCommand(`objectif ${objective} ${qty || 1}`, bot);
          if (parsed.type !== 'goal') return { ok: false, message: parsed.message };
          const plan = setManualGoal(bot, state, parsed.objective, parsed.qty);
          if (plan.satisfied) {
            clearManualGoal(bot, state);
            return { ok: true, message: `${plan.chain} Objectif actuel : ${state.currentObjective}` };
          }
          return { ok: true, message: `Nouvel objectif : ${parsed.qty}x ${parsed.objective}.` };
        },
        onAutoGoal: () => {
          clearManualGoal(bot, state);
          return { ok: true, message: `Progression automatique. Objectif : ${state.currentObjective}` };
        },
        onStop: () => {
          state.playerDestination = null;
          state.isSurviving = false;
          state.survivalSessionId = (state.survivalSessionId || 0) + 1;
          state.activeActionId = (state.activeActionId || 0) + 1;
          bot.pathfinder.setGoal(null);
          bot.clearControlStates();
        },
        onStart: async () => {
          if (state.isSurviving) return;
          await autoEquipArmorAndShield(bot);
          syncObjective(bot, state);
          state.isSurviving = true;
          state.survivalSessionId = (state.survivalSessionId || 0) + 1;
          const sessionId = state.survivalSessionId;
          await startManagerLoop(bot);
          void handleSurvivalRequest(bot, sessionId);
        }
      });
    }
    return;
  }

  const body = raw.replace(COMMAND_PREFIX_REGEX, '').trim();
  const command = body.toLowerCase();
  if (!command) return;

  if (command === 'help' || command === 'aide') {
    say('Commandes (! ou $) : start, stop, status, objectif [item|auto], goto <x y z|repère>, viens, plan, inv, coords, waypoints, debug [info], dback, portal set|nether, tokens, help');
    return;
  }

  if (await handlePortalChatCommand(username, body)) {
    return;
  }

  if (command === 'dback') {
    const ok = await executeDeathBack();
    if (!ok) {
      say("Aucune position de mort enregistrée pour !dback.");
    }
    return;
  }

  if (command === 'start') {
    if (state.isSurviving) {
      say("Mode autonome déjà actif.");
      return;
    }
    await autoEquipArmorAndShield(bot);
    syncObjective(bot, state);
    state.isSurviving = true;
    state.survivalSessionId = (state.survivalSessionId || 0) + 1;
    const sessionId = state.survivalSessionId;
    say(`Démarrage mode autonome. Objectif : ${state.currentObjective}`);
    await startManagerLoop(bot);
    await handleSurvivalRequest(bot, sessionId);
    return;
  }

  if (command === 'stop') {
    state.playerDestination = null;
    state.isSurviving = false;
    state.survivalSessionId = (state.survivalSessionId || 0) + 1;
    state.activeActionId = (state.activeActionId || 0) + 1;
    bot.pathfinder.setGoal(null);
    bot.clearControlStates();
    say("Mode autonome arrêté.");
    return;
  }

  if (command === 'status' || command === 'etat' || command === 'état') {
    sendBotStatusSummary();
    return;
  }

  if (command === 'viens' || command === 'come') {
    const res = orderComeToPlayer(username);
    if (!res.ok) {
      say(res.message);
      return;
    }
    const pauseNote = res.paused ? " (en pause : tape !start)" : '';
    say(`J'arrive vers toi, ${username}${pauseNote} !`);
    return;
  }

  if (command === 'goto' || command.startsWith('goto ')) {
    const arg = body.slice(4).trim();
    if (!arg) {
      say('Usage : !goto <x> <y> <z> | !goto <repère>');
      return;
    }
    const parsedCoords = parseCoordinatesTarget(arg);
    if (parsedCoords) {
      const res = setPlayerDestinationOrder({ ...parsedCoords, requestedBy: username });
      const d = res.destination;
      const coordStr = `${d.x} ${d.ignoreY ? '' : `${d.y} `}${d.z}`.replace(/\s+/g, ' ');
      const pauseNote = res.paused ? " (en pause : tape !start)" : '';
      say(`Trajet lancé vers ${coordStr}${pauseNote}.`);
      return;
    }
    const wp = getWaypoint(state, arg.toLowerCase());
    if (wp) {
      const res = setPlayerDestinationOrder({ x: wp.x, y: wp.y, z: wp.z, ignoreY: false, requestedBy: username });
      const pauseNote = res.paused ? " (en pause : tape !start)" : '';
      say(`Trajet lancé vers le repère '${wp.name}' (${wp.x} ${wp.y} ${wp.z})${pauseNote}.`);
      return;
    }
    const known = listWaypoints(state).map(w => w.name).join(', ') || 'aucun';
    say(`Destination '${arg}' invalide. Donne <x y z> ou un repère connu (${known}).`);
    return;
  }

  if (command === 'objectif' || command === 'goal') {
    reportCurrentObjective();
    return;
  }

  if (command.startsWith('objectif ') || command.startsWith('goal ')) {
    handleGoalCommand(body);
    return;
  }

  if (DEBUG_INFO_COMMANDS.has(command)) {
    handleDebugCommand(true);
    return;
  }

  if (DEBUG_COMMANDS.has(command)) {
    handleDebugCommand(false);
    return;
  }

  if (command === 'plan') {
    const required = getQuestRequirement(bot, state, state.currentObjective);
    const plan = describeGoalPlan(bot, state, state.currentObjective, required);
    say(`Objectif ${state.currentObjective} x${required} : ${plan.chain}`);
    return;
  }

  if (command === 'waypoints' || command === 'reperes' || command === 'repères') {
    reportWaypointsInChat();
    return;
  }

  if (command === 'inventaire' || command === 'inv') {
    reportInventoryInChat();
    return;
  }

  if (command === 'coords' || command === 'pos') {
    const pos = bot.entity?.position?.floored();
    if (!pos) {
      say("Position indisponible pour l'instant.");
      return;
    }
    say(`Position : X:${pos.x}, Y:${pos.y}, Z:${pos.z} (${getDimension(bot)})`);
    return;
  }

  if (command === 'tokens' || command === 'token') {
    const stats = state.tokenStats;
    const metrics = state.metrics;
    say(`Tokens : Joueur [${stats.playerPromptTokens} in / ${stats.playerCompletionTokens} out] | Manager [${stats.managerPromptTokens} in / ${stats.managerCompletionTokens} out] | Total : ${stats.totalTokens}`);
    say(`Décisions : ${metrics.deterministicDecisions} sans LLM / ${metrics.llmDecisions} via LLM | Manager LLM : ${metrics.managerLlmCalls} | Déblocages : ${metrics.recoveries} | Demandes refusées : ${metrics.refusals || 0}`);
    return;
  }

  say(`Commande inconnue : '${body.split(/\s+/)[0]}'. Tape !help ou $help.`);
});

// Suspend autonomous survival on bot death and schedule respawn recovery
bot.on('death', () => {
  shouldResumeAfterDeath = state.isSurviving;
  respawningAfterDeath = true;
  state.isSurviving = false;
  state.playerDestination = null;
  // Invalidate the running session and abort any in-flight action immediately
  state.survivalSessionId = (state.survivalSessionId || 0) + 1;
  state.activeActionId = (state.activeActionId || 0) + 1;
  state.activeActionController?.abort(new Error('Bot died'));
  const now = Date.now();
  const rapidRepeatDeath = Boolean(state.lastDeathTime && (now - state.lastDeathTime) < 90000);
  state.lastDeathTime = now;
  if (rapidRepeatDeath) {
    state.lastSafePosition = null;
    state.lastSafeDimension = null;
    state.lastDeathPosition = null;
  } else {
    state.lastDeathPosition = bot.entity?.position ? bot.entity.position.clone() : null;
    if (state.lastDeathPosition) {
      saveWaypoint(state, 'death', state.lastDeathPosition, getDimension(bot), 'last death (dropped items)');
    }
  }
  state.actionHistory = [];
  state.lastActionResult = {
    action: 'none',
    target: 'none',
    success: true,
    message: 'Bot respawned and ready.'
  };
  state.managerSubGoal = null;
  state.managerDirective = "Récolter du bois pour fabriquer les premiers outils.";
  state.cyclesSinceLastManager = 0;
  // Stations and the deployed table are lost with the death location; milestone waypoints are kept on purpose
  state.base = { crafting_table: null, furnace: null, chest: null };
  state.deployedTable = null;
  state.recovery = null;
  state.drowningAlert = false;
  clearBadBlocks();
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();
  console.log("[DEATH] Bot died, waiting for respawn to resume progression.");
});

// Display formatted server messages
bot.on('message', (jsonMsg) => {
  console.log(`[SERVER] ${jsonMsg.toAnsi()}`);
});

const scheduleRestart = createRestartScheduler({
  enabled: config.AUTO_RECONNECT,
  delayMs: config.RECONNECT_DELAY_MS
});

/**
 * Stop the autonomous survival loop and clear connection flags when the server disconnects
 * @param {string} [reason] Disconnect reason reported by Mineflayer
 */
function handleDisconnect(reason) {
  console.log(`🔌 Disconnected from server (${reason || 'unknown reason'}). Stopping autonomous loop.`);
  state.isConnected = false;
  state.isSurviving = false;
  state.survivalSessionId = (state.survivalSessionId || 0) + 1;
  state.activeActionId = (state.activeActionId || 0) + 1;
  bot.pathfinder?.setGoal(null);
  bot.clearControlStates?.();
  scheduleRestart();
}

// Log disconnections and socket errors
bot.on('kicked', console.log);
bot.on('error', console.log);
bot.on('end', handleDisconnect);
