const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const config = require('../src/infrastructure/config');
const stages = require('../src/core/stages');
const recovery = require('../src/agent/recovery');
const { syncObjective, stagePolicy } = require('../src/perception/inventory');
const { persistProgress, loadProgress } = require('../src/core/progress');
const { resolveGoalPlan } = require('../src/minecraft/knowledge');
const { skillMine } = require('../src/actions/behaviors/blocks/mine');
const { buildSnapshot, resetQuestCache } = require('../src/api/snapshot');

const MINUTE = 60 * 1000;
const IRON_GEAR = [['iron_pickaxe', 1], ['iron_sword', 1], ['shield', 1], ['iron_helmet', 1], ['crafting_table', 1]];
const PORTAL_KIT = [['iron_leggings', 1], ['iron_boots', 1], ['bucket', 1], ['white_bed', 1]];

/**
 * Build a bot carrying the given items on open ground
 * @param {Array<[string, number]>} items Carried items
 * @returns {object} Mock bot with an editable inventory
 */
function createBot(items) {
  const slots = new Array(46).fill(null);
  const bot = {
    version: '1.20.4',
    registry: mcData,
    health: 20,
    food: 20,
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0, 64, 0) },
    entities: {},
    inventory: { slots, items: () => slots.filter(Boolean), emptySlotCount: () => 10 },
    findBlock: () => null,
    findBlocks: () => [],
    blockAt: (pos) => ({ name: 'air', boundingBox: 'empty', position: pos }),
    recipesFor: () => [],
    pathfinder: { setGoal() {} },
    clearControlStates() {},
    stopDigging() {},
    chat() {}
  };
  bot.give = (name, count) => {
    slots[slots.findIndex((slot, i) => i >= 9 && !slot)] = { name, count, type: mcData.itemsByName[name].id };
  };
  items.forEach(([name, count]) => bot.give(name, count));
  return bot;
}

/**
 * Build a minimal game state pursuing one objective
 * @param {string} objective Current objective
 * @returns {object} State
 */
function createState(objective) {
  return {
    currentObjective: objective, manualObjective: false, manualObjectiveQty: 1, completedQuests: new Set(),
    unlockedAdvancements: [], base: { crafting_table: null, furnace: new Vec3(3, 64, 0), chest: null }, waypoints: {}, milestones: {},
    stronghold: { throws: [] }, endPortal: {}, actionHistory: [], lastActionResult: null, recovery: null, metrics: {},
    managerDirective: '', progressFile: null, stages: null
  };
}

/**
 * Fail the current objective until its time budget is spent
 * @param {object} bot Mock bot
 * @param {object} state Game state
 * @param {number} startAt First timestamp
 * @returns {number} Last timestamp
 */
function exhaustBudget(bot, state, startAt) {
  let now = startAt;
  for (let i = 0; i <= 16; i++) {
    now += MINUTE;
    recovery.recordOutcome(bot, state, { action: 'mine', target: 'log' }, { success: false, message: 'unreachable' }, now);
  }
  return now;
}

test('an impossible chestplate is postponed, the bot goes on to the portal, then returns when iron and fuel are there', () => {
  // Iron in the pocket but nothing to burn: the chestplate cannot be made here
  const bot = createBot([...IRON_GEAR, ...PORTAL_KIT, ['raw_iron', 8]]);
  const state = createState('iron_chestplate');
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'iron_chestplate');

  exhaustBudget(bot, state, 0);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'water_bucket');
  assert.ok(state.stages.postponed.iron_chestplate);
  assert.equal(state.completedQuests.has('iron_chestplate'), false);

  bot.give('water_bucket', 1);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'flint_and_steel');
  bot.give('flint_and_steel', 1);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'nether_portal');
});

test('a postponed chestplate is resumed once fuel is found', () => {
  const bot = createBot([...IRON_GEAR, ...PORTAL_KIT, ['raw_iron', 8], ['furnace', 1]]);
  const state = createState('iron_chestplate');
  exhaustBudget(bot, state, 0);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'water_bucket');

  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'water_bucket');
  bot.give('coal', 8);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'iron_chestplate');
  assert.equal(state.stages.postponed.iron_chestplate, undefined);
});

test('a new area or the way back from the Nether also brings a postponed stage back', () => {
  for (const change of ['zone', 'nether']) {
    const bot = createBot([...IRON_GEAR, ...PORTAL_KIT]);
    const state = createState('iron_chestplate');
    stagePolicy.postponeStage(bot, state, 'iron_chestplate', 'test');
    syncObjective(bot, state);
    assert.notEqual(state.currentObjective, 'iron_chestplate');
    if (change === 'zone') {
      bot.entity.position = new Vec3(config.STAGE_BUDGET.newZoneDistance + 1, 64, 0);
    } else {
      bot.game.dimension = 'the_nether';
      syncObjective(bot, state);
      assert.ok(state.stages.postponed.iron_chestplate);
      bot.game.dimension = 'overworld';
    }
    syncObjective(bot, state);
    assert.equal(state.currentObjective, 'iron_chestplate', change);
  }
});

test('stages held up by the same missing step are postponed together', () => {
  const bot = createBot([['iron_pickaxe', 1], ['iron_sword', 1], ['shield', 1], ['iron_helmet', 1], ['crafting_table', 1], ['raw_iron', 8]]);
  const state = createState('iron_chestplate');
  stagePolicy.postponeStage(bot, state, 'iron_chestplate', 'test');
  assert.deepEqual(Object.keys(state.stages.postponed).sort(), ['iron_boots', 'iron_chestplate', 'iron_leggings']);
});

test('a required stage is never postponed nor finished: the bot is asked to change area', () => {
  const bot = createBot([['stone_pickaxe', 1], ['crafting_table', 1]]);
  const state = createState('raw_iron');
  syncObjective(bot, state);
  const objective = state.currentObjective;
  assert.equal(stages.isOptionalStage(objective), false);
  exhaustBudget(bot, state, 0);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, objective);
  assert.deepEqual(state.stages.postponed, {});
  assert.ok(state.stages.blocked[objective]);
  const verdict = recovery.detectStuck(bot, state);
  assert.equal(verdict.stuck, true);
  assert.match(verdict.reason, /palier/);
});

test('getting closer to the stage refunds its budget', () => {
  const bot = createBot([...IRON_GEAR, ...PORTAL_KIT, ['raw_iron', 2], ['coal', 4]]);
  const state = createState('iron_chestplate');
  for (let i = 1; i <= 14; i++) stagePolicy.recordStageOutcome(bot, state, { success: false }, i * MINUTE);
  assert.ok(state.stages.active.elapsedMs > 10 * MINUTE);
  bot.give('raw_iron', 3);
  assert.equal(stagePolicy.recordStageOutcome(bot, state, { success: true }, 15 * MINUTE), true);
  assert.equal(state.stages.active.elapsedMs, 0);
  assert.equal(state.stages.active.failures, 0);
});

test('the minimum gear is tried again before the portal, a limited number of times', () => {
  const bot = createBot([['iron_pickaxe', 1]]);
  const state = createState('nether_portal');
  const retried = [];
  for (let i = 0; i < 20; i++) {
    stagePolicy.postponeStage(bot, state, 'shield', 'test');
    stagePolicy.postponeStage(bot, state, 'iron_helmet', 'test');
    retried.push(stagePolicy.takeGearStageBeforeNether(bot, state, 'nether_portal'));
  }
  assert.ok(retried.includes('shield') || retried.includes('iron_helmet'));
  assert.ok(retried.filter(Boolean).every(name => config.MIN_NETHER_GEAR.includes(name)));
  assert.equal(retried.at(-1), null);
});

test('carrying the portal kit no longer marks missing armor as done', () => {
  const bot = createBot([...IRON_GEAR, ...PORTAL_KIT, ['water_bucket', 1], ['flint_and_steel', 1]]);
  const state = createState('iron_chestplate');
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'iron_chestplate');
  assert.equal(state.completedQuests.has('iron_chestplate'), false);
  resetQuestCache();
  assert.equal(buildSnapshot(bot, state).quests.find(q => q.id === 'iron_chestplate').done, false);

  exhaustBudget(bot, state, 0);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'nether_portal');
});

test('an empty bucket is a real need until a portal exists, flint and steel or not', () => {
  const bot = createBot([...IRON_GEAR, ['iron_chestplate', 1], ...PORTAL_KIT, ['flint_and_steel', 1]]);
  const state = createState('nether_portal');
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'water_bucket');
  state.waypoints.nether_portal = { x: 0, y: 64, z: 0, dimension: 'overworld' };
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'nether_portal');
});

test('missing armor does not end a Nether trip', () => {
  const bot = createBot([['iron_pickaxe', 1], ['iron_sword', 1]]);
  bot.game.dimension = 'the_nether';
  const state = createState('blaze_rod');
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'blaze_rod');
  assert.equal(state.completedQuests.has('iron_chestplate'), false);
});

test('a save written before postponed stages existed still loads', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stages-')), 'progress.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, waypoints: { home: { x: 1, y: 64, z: 1, dimension: 'overworld' } }, milestones: {} }));
  const bot = createBot(IRON_GEAR);
  const state = createState('iron_chestplate');
  assert.equal(loadProgress(state, file), 1);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'iron_chestplate');
  fs.rmSync(path.dirname(file), { recursive: true });
});

test('postponed stages survive a restart and appear in the status without a position', () => {
  const bot = createBot(IRON_GEAR);
  const state = createState('iron_chestplate');
  state.progressFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stages-')), 'progress.json');
  stagePolicy.postponeStage(bot, state, 'iron_chestplate', 'test', 1000);
  persistProgress(state);

  const restored = createState('iron_chestplate');
  loadProgress(restored, state.progressFile);
  assert.ok(restored.stages.postponed.iron_chestplate);

  resetQuestCache();
  const { postponed_quests: postponed, quests } = buildSnapshot(bot, restored);
  const entry = postponed.find(item => item.id === 'iron_chestplate');
  assert.deepEqual(Object.keys(entry).sort(), ['id', 'reason', 'since', 'times']);
  assert.equal(quests.find(q => q.id === 'iron_chestplate').done, false);
  fs.rmSync(path.dirname(state.progressFile), { recursive: true });
});

test('during the casting the bot stays on the portal, even though its water is in the mold', () => {
  const bot = createBot([...IRON_GEAR, ['iron_chestplate', 1], ...PORTAL_KIT, ['flint_and_steel', 1]]);
  const state = createState('nether_portal');
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'water_bucket');
  state.portalCastOrigin = new Vec3(5, 64, 5);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'nether_portal');
});

test('a lava bucket is emptied before another bucket is crafted, unless that just failed', () => {
  const bot = createBot([...IRON_GEAR, ['lava_bucket', 1]]);
  const state = createState('water_bucket');
  const actions = () => resolveGoalPlan(bot, 'water_bucket', 1, state).steps.map(s => `${s.action}:${s.target}`);
  assert.deepEqual(actions(), ['mine:water']);
  state.lavaBucketStuckAt = Date.now();
  assert.ok(actions().includes('craft:bucket'));
});

test('filling water with a lava bucket in hand empties it first', async () => {
  const bot = createBot([['lava_bucket', 1]]);
  const state = { ...createState('water_bucket'), activeActionId: 0 };
  // Nowhere to pour the lava: the failure is remembered so that the plan can craft a bucket instead
  const result = await skillMine(bot, state, 'water', 1);
  assert.equal(result.success, false);
  assert.match(result.message, /lava_bucket/);
  assert.ok(state.lavaBucketStuckAt > 0);
});

test('crossing area after area does not bring an impossible armor back for ever', () => {
  const bot = createBot([...IRON_GEAR, ...PORTAL_KIT]);
  const state = createState('iron_chestplate');
  let attempts = 1;
  for (let zone = 1; zone <= 10; zone++) {
    stagePolicy.postponeStage(bot, state, state.currentObjective, 'test');
    bot.entity.position = new Vec3(zone * (config.STAGE_BUDGET.newZoneDistance + 1), 64, 0);
    syncObjective(bot, state);
    if (state.currentObjective === 'iron_chestplate') attempts += 1;
  }
  assert.equal(attempts, config.STAGE_BUDGET.maxGearTries);
  assert.ok(state.stages.postponed.iron_chestplate);

  // Iron and fuel still bring it back
  bot.give('iron_ingot', 8);
  syncObjective(bot, state);
  assert.equal(state.currentObjective, 'iron_chestplate');
});

test('the bot never leaves for the Nether without any pickaxe, but one of any kind is enough', () => {
  const kit = [...PORTAL_KIT, ['water_bucket', 1], ['flint_and_steel', 1], ['iron_sword', 1], ['shield', 1], ['iron_helmet', 1], ['iron_chestplate', 1], ['crafting_table', 1]];
  const unarmed = createBot(kit);
  const state = createState('nether_portal');
  syncObjective(unarmed, state);
  assert.equal(state.currentObjective, 'stone_pickaxe');
  unarmed.give('stone_pickaxe', 1);
  syncObjective(unarmed, state);
  assert.equal(state.currentObjective, 'nether_portal');

  // A pickaxe broken during the casting or in the Nether does not interrupt the work there
  const casting = { ...createState('nether_portal'), portalCastOrigin: new Vec3(5, 64, 5) };
  syncObjective(createBot(kit), casting);
  assert.equal(casting.currentObjective, 'nether_portal');
  const away = createBot(kit);
  away.game.dimension = 'the_nether';
  const nether = createState('blaze_rod');
  syncObjective(away, nether);
  assert.notEqual(nether.currentObjective, 'stone_pickaxe');
});
