const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');

/**
 * Create an event-driven stand-in for the Mineflayer bot so the entry point can be loaded offline
 * @returns {object} Fake bot recording the chat lines it sends
 */
function createFakeBot() {
  const bot = new EventEmitter();
  const slots = new Array(46).fill(null);
  slots[9] = { name: 'stone_pickaxe', count: 1, type: mcData.itemsByName.stone_pickaxe.id };

  Object.assign(bot, {
    username: 'Ollama',
    version: '1.20.4',
    registry: mcData,
    health: 20,
    food: 20,
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(10, 64, -5), isInWater: false },
    entities: {},
    inventory: { slots, items: () => slots.filter(Boolean) },
    messages: [],
    loadPlugin() {},
    chat(message) { bot.messages.push(message); },
    findBlock: () => null,
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    recipesFor: () => [],
    pathfinder: { setGoal() {}, setMovements() {}, goto: async () => {} },
    clearControlStates() {},
    setControlState() {},
    stopDigging() {}
  });
  return bot;
}

test('Entry point chat commands: direct objective, debug loop-breaker, plan, waypoints, death and respawn', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ollacraft-chat-'));
  const fakeBot = createFakeBot();
  const mineflayerPath = require.resolve('mineflayer');
  const originalModule = require.cache[mineflayerPath];
  require.cache[mineflayerPath] = {
    id: mineflayerPath,
    filename: mineflayerPath,
    loaded: true,
    exports: { createBot: () => fakeBot }
  };

  const config = require('../src/infrastructure/config');
  const originalChatInterval = config.CHAT_MIN_INTERVAL_MS;
  const originalApiPort = config.BOT_API_PORT;
  const originalChatReply = config.CHAT_REPLY_ENABLED;
  // Disable chat rate limiting, status API binding, and live LLM replies so offline chat tests stay synchronous and isolated
  config.CHAT_MIN_INTERVAL_MS = 0;
  config.BOT_API_PORT = 0;
  config.CHAT_REPLY_ENABLED = false;

  try {
    const state = require('../src/core/state');
    // Keep the autonomous loop (and therefore any model call) from starting during this test
    state.hasStarted = true;
    require('../src/index.js');

    // Never read from or write to a real progress file
    state.progressFile = path.join(tempDir, 'progress.json');
    state.waypoints = {};
    state.milestones = {};
    state.stronghold = { throws: [], estimate: null, located: false, reached: false };

    const sendChat = async (text, sender = 'Kaizz', translate = '', jsonMsg = null) => {
      fakeBot.messages.length = 0;
      fakeBot.emit('chat', sender, text, translate, jsonMsg);
      await new Promise(resolve => setImmediate(resolve));
      return [...fakeBot.messages];
    };

    fakeBot.emit('spawn');
    assert.equal(state.lastDimension, 'overworld');

    // Unprefixed conversational chat must never execute bot commands when chat replies are disabled
    state.isSurviving = true;
    const plainChatReply = await sendChat('stop je regarde');
    assert.equal(state.isSurviving, true);
    assert.equal(plainChatReply.length, 0);
    state.isSurviving = false;

    // Prefixed help and unknown command handling (! and $)
    assert.match((await sendChat('!help'))[0], /Commandes \(! ou \$\)/);
    assert.match((await sendChat('$commande_inexistante'))[0], /Commande inconnue/);

    // Direct objective via ! prefix: the bot announces the chain it will build first (iron pickaxe before diamond)
    const goalReply = await sendChat('!objectif diamant 2');
    assert.equal(state.manualObjective, true);
    assert.equal(state.currentObjective, 'diamond');
    assert.equal(state.manualObjectiveQty, 2);
    assert.ok(goalReply[0].includes('2x diamond'));
    const planLine = goalReply.find(line => line.startsWith('Plan :'));
    assert.ok(planLine.indexOf('craft iron_pickaxe') !== -1);
    assert.ok(planLine.indexOf('craft iron_pickaxe') < planLine.indexOf('mine diamond_ore'));

    assert.ok((await sendChat('$plan'))[0].startsWith('Objectif diamond x2'));
    assert.match((await sendChat('!objectif licorne_magique'))[0], /Objectif inconnu/);
    assert.equal(state.currentObjective, 'diamond');

    // Debug report only via $ prefix
    const info = await sendChat('$debug info');
    assert.equal(info.length, 4);
    assert.ok(info.every(line => line.startsWith('[DEBUG]')));
    assert.equal(state.recovery?.forcedQueue?.length || 0, 0);

    // Debug while stopped has nothing to break
    assert.match((await sendChat('!debug')).at(-1), /Mode autonome arrêté/);

    // Debug while running: the last action is refused and a different one is queued
    state.isSurviving = true;
    state.lastActionResult = { action: 'mine', target: 'iron_ore', success: false, message: 'Block unreachable' };
    state.actionHistory = [{ action: 'mine', target: 'iron_ore', success: false }];
    const debugReply = await sendChat('!debug');
    state.isSurviving = false;
    assert.match(debugReply.at(-1), /Déblocage forcé -> /);
    assert.match(debugReply.at(-1), /mine iron_ore/);
    assert.ok(state.recovery.forcedQueue.length >= 1);
    assert.notEqual(`${state.recovery.forcedQueue[0].action}:${state.recovery.forcedQueue[0].target}`, 'mine:iron_ore');

    assert.match((await sendChat('$waypoints'))[0], /Aucun point de repère/);

    // Walking through the portal records both sides
    fakeBot.game.dimension = 'the_nether';
    fakeBot.entity.position = new Vec3(2, 70, 3);
    fakeBot.emit('spawn');
    assert.equal(state.waypoints.nether_exit.dimension, 'the_nether');

    fakeBot.game.dimension = 'overworld';
    fakeBot.entity.position = new Vec3(40, 65, 80);
    fakeBot.emit('spawn');
    assert.deepEqual([state.waypoints.nether_portal.x, state.waypoints.nether_portal.z], [40, 80]);
    assert.equal((await sendChat('!waypoints')).length, 2);

    // Dying in the Nether keeps the portal coordinates: a respawn is not a portal trip
    fakeBot.game.dimension = 'the_nether';
    fakeBot.entity.position = new Vec3(-30, 50, 12);
    fakeBot.emit('spawn');
    fakeBot.emit('death');
    assert.equal(state.waypoints.death.dimension, 'the_nether');
    fakeBot.game.dimension = 'overworld';
    fakeBot.entity.position = new Vec3(900, 70, 900);
    fakeBot.emit('spawn');
    assert.deepEqual([state.waypoints.nether_portal.x, state.waypoints.nether_portal.z], [40, 80]);

    // Respawning away from the recorded spawn bed means the bed is gone without spamming chat
    state.waypoints.spawn_bed = { x: 40, y: 65, z: 78, dimension: 'overworld', savedAt: Date.now() };
    state.milestones.active_spawn = 'spawn_bed';
    fakeBot.emit('death');
    fakeBot.messages.length = 0;
    fakeBot.entity.position = new Vec3(0, 70, 0);
    fakeBot.emit('spawn');
    assert.equal(state.waypoints.spawn_bed, undefined);
    assert.equal(state.milestones.active_spawn, null);
    assert.equal(fakeBot.messages.length, 0);

    // Respawning next to it keeps it
    state.waypoints.spawn_bed = { x: 2, y: 70, z: 1, dimension: 'overworld', savedAt: Date.now() };
    state.milestones.active_spawn = 'spawn_bed';
    fakeBot.emit('death');
    fakeBot.emit('spawn');
    assert.ok(state.waypoints.spawn_bed);

    // Back to the automatic chain, verify live objective query, inventory aggregation, coords, status, and goto
    await sendChat('!objectif diamond 2');
    const manualObjLine = (await sendChat('!objectif'))[0];
    assert.match(manualObjLine, /^Objectif actuel : diamond \(0\/2\) \[manuel\]/);

    await sendChat('!objectif auto');
    assert.equal(state.manualObjective, false);
    const autoGoalLine = (await sendChat('$goal'))[0];
    assert.match(autoGoalLine, /\[auto\]/);

    // Aggregate duplicate item stacks in !inv and include dimension in !coords and !status
    fakeBot.inventory.slots[10] = { name: 'cobblestone', count: 2, type: mcData.itemsByName.cobblestone.id };
    fakeBot.inventory.slots[11] = { name: 'cobblestone', count: 3, type: mcData.itemsByName.cobblestone.id };
    const invReply = (await sendChat('!inv'))[0];
    fakeBot.inventory.slots[10] = null;
    fakeBot.inventory.slots[11] = null;
    assert.match(invReply, /5x cobblestone/);
    assert.match((await sendChat('!coords'))[0], /X:0, Y:70, Z:0 \(overworld\)/);
    assert.match((await sendChat('$status'))[0], /Vie 20\/20 Faim 20\/20 \| 0 70 0 \(overworld\)/);

    // Coordinate !goto stores rounded playerDestination
    const gotoReply = (await sendChat('!goto 71.421 66.98 90.314'))[0];
    assert.match(gotoReply, /Trajet lancé vers 71 67 90/);
    assert.deepEqual(
      { x: state.playerDestination.x, y: state.playerDestination.y, z: state.playerDestination.z },
      { x: 71, y: 67, z: 90 }
    );
    state.playerDestination = null;

    // Server admin broadcasts must be ignored completely (zero replies)
    const adminReply = await sendChat(
      'Set own game mode to Creative Mode',
      'Gwegwe',
      'chat.type.admin',
      { toString: () => '[Gwegwe: Set own game mode to Creative Mode]' }
    );
    assert.equal(adminReply.length, 0);

    assert.equal((await sendChat('$tokens')).length, 2);
  } finally {
    config.CHAT_MIN_INTERVAL_MS = originalChatInterval;
    config.BOT_API_PORT = originalApiPort;
    config.CHAT_REPLY_ENABLED = originalChatReply;
    if (originalModule) require.cache[mineflayerPath] = originalModule;
    else delete require.cache[mineflayerPath];
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Conversational chat reply: sanitizes slash commands, filters admin broadcasts, injects live state, and enforces concurrency guard', async () => {
  const { handlePlayerChat, sanitizeChatReply, extractDirectPlayerIntent, isSystemBroadcast, resetChatHistory } = require('../src/agent/chatReply');
  resetChatHistory();

  assert.equal(sanitizeChatReply('  /tp @a 0 100 0  '), 'tp @a 0 100 0');
  assert.equal(sanitizeChatReply('« **Salut**\nça va ? »'), 'Salut ça va ?');
  assert.equal(sanitizeChatReply('   '), '');

  assert.equal(
    isSystemBroadcast('Gwegwe', 'Set own game mode to Creative Mode', 'chat.type.admin', { toString: () => '[Gwegwe: Set own game mode to Creative Mode]' }),
    true
  );
  assert.equal(isSystemBroadcast('Gwegwe', 'salut Ollama', 'chat.type.text', { toString: () => '<Gwegwe> salut Ollama' }), false);

  assert.deepEqual(
    extractDirectPlayerIntent("essaye d'aller en 71.421 66.98 90.314 on a un village", 'Gwegwe'),
    { type: 'goto_coords', x: 71, y: 67, z: 90, ignoreY: false }
  );
  assert.deepEqual(
    extractDirectPlayerIntent('va en x=10 z=-20 y=64', 'Gwegwe'),
    { type: 'goto_coords', x: 10, y: 64, z: -20, ignoreY: false }
  );
  assert.deepEqual(
    extractDirectPlayerIntent('va en 50 -100', 'Gwegwe'),
    { type: 'goto_coords', x: 50, y: null, z: -100, ignoreY: true }
  );
  assert.deepEqual(
    extractDirectPlayerIntent('viens me voir', 'Gwegwe'),
    { type: 'come_to_player', username: 'Gwegwe' }
  );

  const bot = createFakeBot();
  const state = {
    isSurviving: true,
    currentObjective: 'iron_pickaxe',
    managerDirective: 'Miner du fer pour forger une pioche.',
    lastActionResult: { action: 'mine', target: 'iron_ore', success: true }
  };

  let capturedPrompt = null;
  const sent = [];
  const reply = await handlePlayerChat(bot, state, 'Gwegwe', 'tu fais quoi là ?', {
    bypassCooldown: true,
    askOllamaChatFn: async (prompt) => {
      capturedPrompt = prompt;
      return '"/gamemode creative Je mine du fer en 10 64 -5 !"';
    },
    say: (text) => sent.push(text)
  });

  assert.ok(capturedPrompt.includes('iron_pickaxe'));
  assert.ok(capturedPrompt.includes('stone_pickaxe'));
  assert.ok(capturedPrompt.includes('10 64 -5'));
  assert.equal(reply, 'gamemode creative Je mine du fer en 10 64 -5 !');
  assert.deepEqual(sent, ['gamemode creative Je mine du fer en 10 64 -5 !']);

  // Direct coordinate request triggers onGotoCoords even when Ollama returns a plain chat payload
  let orderedCoords = null;
  await handlePlayerChat(bot, state, 'Gwegwe', "essaye d'aller en 71.421 66.98 90.314 on a un village", {
    bypassCooldown: true,
    askOllamaChatFn: async () => ({ reply: "C'est parti vers le village !", intent: 'chat' }),
    onGotoCoords: (dest) => {
      orderedCoords = dest;
      return { ok: true, destination: dest };
    },
    say: (text) => sent.push(text)
  });
  assert.deepEqual(orderedCoords, { x: 71, y: 67, z: 90, ignoreY: false, requestedBy: 'Gwegwe' });

  // Second reply receives rolling conversation history
  let secondPrompt = null;
  await handlePlayerChat(bot, state, 'Gwegwe', 'et tu as assez de pierre ?', {
    bypassCooldown: true,
    askOllamaChatFn: async (prompt) => {
      secondPrompt = prompt;
      return 'Oui, presque assez !';
    },
    say: (text) => sent.push(text)
  });
  assert.ok(secondPrompt.includes('Gwegwe: tu fais quoi là ?'));
  assert.ok(secondPrompt.includes('Ollama: gamemode creative Je mine du fer en 10 64 -5 !'));

  // Concurrent call while an Ollama chat request is already in flight is dropped cleanly
  let releasePending;
  const firstCall = handlePlayerChat(bot, state, 'Gwegwe', 'question lente', {
    bypassCooldown: true,
    askOllamaChatFn: () => new Promise(resolve => { releasePending = () => resolve('Réponse lente.'); }),
    say: (text) => sent.push(text)
  });
  const concurrentDrop = await handlePlayerChat(bot, state, 'Gwegwe', 'question simultanée', {
    bypassCooldown: true,
    askOllamaChatFn: async () => 'ne doit pas partir',
    say: (text) => sent.push(text)
  });
  assert.equal(concurrentDrop, null);
  releasePending();
  assert.equal(await firstCall, 'Réponse lente.');
});

test('Planner & waypoint navigation honor playerDestination and clear it on arrival', async () => {
  const { getPriorityDecision } = require('../src/agent/planner');
  const { skillGoto } = require('../src/actions/behaviors/movement/waypoint');

  const bot = createFakeBot();
  bot.entity.position = new Vec3(0, 64, 0);
  bot.pathfinder.goto = async () => {
    bot.entity.position = new Vec3(71, 67, 90);
  };

  const state = {
    currentObjective: 'wooden_pickaxe',
    playerDestination: { x: 71, y: 67, z: 90, ignoreY: false, dimension: 'overworld', failedLegs: 0 },
    recovery: null
  };

  const priority = getPriorityDecision(bot, state);
  assert.equal(priority.decision.action, 'goto');
  assert.equal(priority.decision.target, 'player_destination');

  const res = await skillGoto(bot, state, 'player_destination');
  assert.equal(res.success, true);
  assert.equal(state.playerDestination, null);
  assert.match(bot.messages.at(-1), /Arrivé en 71 67 90/);
});
