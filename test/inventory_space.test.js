const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const config = require('../src/infrastructure/config');
const { dispatchSkill } = require('../src/actions/dispatcher');
const invUtils = require('../src/perception/inventory');
const { getPlanDecision } = require('../src/agent/planner');
const { freeInventorySlotIfFull } = require('../src/actions/behaviors/items/storage');

// Inventory of a real session in which diamonds were broken but could not be picked up
const SATURATED = {
  iron_helmet: 1, iron_boots: 1, furnace: 1, red_sand: 1, calcite: 12, magma_block: 7, torch: 5, red_terracotta: 23,
  smooth_basalt: 3, granite: 64, terracotta: 10, light_gray_terracotta: 3, sandstone: 128, diorite: 64,
  flint_and_steel: 1, gravel: 43, stone_brick_slab: 2, mutton: 6, sand: 10, gray_wool: 1, white_bed: 1,
  white_terracotta: 8, raw_iron: 8, flint: 13, orange_terracotta: 8, andesite: 64, brown_terracotta: 3,
  golden_boots: 1, iron_sword: 1, bucket: 1, stone_pickaxe: 1, cobbled_deepslate: 32, dirt: 4, netherrack: 38,
  iron_pickaxe: 1, oak_log: 2, tuff: 64, shield: 1
};

/**
 * Build a bot carrying the given items, one stack per 64, in a 36-slot inventory
 * @param {Record<string, number>} content Quantities by item name
 * @returns {object} Mock bot with a working toss
 */
function createCarrier(content) {
  const stacks = Object.entries(content).flatMap(([name, count]) => {
    const { id, stackSize } = mcData.itemsByName[name];
    return Array.from({ length: Math.ceil(count / 64) }, (_, i) => ({
      name, type: id, metadata: 0, stackSize, count: Math.min(64, count - i * 64)
    }));
  });
  return {
    version: '1.20.4', registry: mcData, stacks, tossed: [], game: { dimension: 'overworld' }, entities: {},
    entity: { position: new Vec3(0, 65, 0), isInWater: false },
    inventory: { get slots() { return [...new Array(9).fill(null), ...stacks]; }, items: () => stacks, emptySlotCount: () => Math.max(0, 36 - stacks.length) },
    async toss(type, _metadata, count) {
      const index = stacks.findIndex(s => s.type === type && s.count === count);
      this.tossed.push(stacks[index].name);
      stacks.splice(index, 1);
    }
  };
}

const amountOf = (bot, name) => bot.stacks.filter(s => s.name === name).reduce((sum, s) => sum + s.count, 0);

test('a saturated inventory gets free slots back without losing anything useful', async () => {
  const bot = createCarrier(SATURATED);
  assert.equal(bot.inventory.emptySlotCount(), 0);
  // More room than usual, so that every rule is exercised
  await freeInventorySlotIfFull(bot, 36);
  assert.ok(bot.inventory.emptySlotCount() >= 15, `only ${bot.inventory.emptySlotCount()} free`);

  const kept = ['iron_helmet', 'iron_boots', 'furnace', 'torch', 'flint_and_steel', 'mutton', 'gray_wool', 'white_bed', 'raw_iron',
    'flint', 'golden_boots', 'iron_sword', 'bucket', 'stone_pickaxe', 'iron_pickaxe', 'oak_log', 'shield', 'cobbled_deepslate'];
  for (const name of kept) assert.equal(amountOf(bot, name), SATURATED[name], name);
  const blocks = config.BUILDING_BLOCKS.reduce((sum, name) => sum + amountOf(bot, name), 0);
  assert.ok(blocks >= config.INVENTORY.keepBuildingBlocks, `${blocks} building blocks left`);
});

test('gravel is kept while the bot has no flint, and planks are never tossed', async () => {
  const bot = createCarrier({ gravel: 20, oak_planks: 64, spruce_planks: 64, cobblestone: 64, granite: 64, stone: 64 });
  await freeInventorySlotIfFull(bot, 36);
  assert.deepEqual(bot.tossed, ['granite']);
});

test('room is made before an action, but not during an emergency', async () => {
  const bot = createCarrier(SATURATED);
  await dispatchSkill(bot, {}, 'unknown_action', 'none');
  assert.ok(bot.inventory.emptySlotCount() >= config.INVENTORY.freeSlots);

  for (const emergency of ['unstuck', 'fight', 'dragon']) {
    const busy = createCarrier(SATURATED);
    await dispatchSkill(busy, {}, emergency, 'none').catch(() => {});
    assert.deepEqual(busy.tossed, [], emergency);
  }
});

test('an ore is left in place when its drop cannot be carried', async () => {
  const essentials = Object.fromEntries(
    mcData.itemsArray.filter(i => /_wool$|_bed$|^(iron|diamond)_(helmet|chestplate|leggings|boots)$/.test(i.name)).slice(0, 35).map(i => [i.name, 1])
  );
  const bot = createCarrier({ ...essentials, iron_pickaxe: 1 });
  assert.equal(bot.inventory.emptySlotCount(), 0);
  const ore = { name: 'diamond_ore', type: mcData.blocksByName.diamond_ore.id, position: new Vec3(1, 65, 0), boundingBox: 'block', diggable: true };
  bot.findBlocks = () => [ore.position];
  bot.findBlock = () => ore;
  bot.blockAt = pos => (pos.equals(ore.position) ? ore : { name: 'air', boundingBox: 'empty', position: pos });
  bot.equip = async () => {};
  let broken = 0;
  bot.dig = async () => { broken += 1; };
  bot.pathfinder = { goto: async () => {}, setGoal() {} };
  bot.lookAt = async () => {};
  bot.waitForTicks = async () => {};

  const result = await dispatchSkill(bot, { activeActionId: 0, isSurviving: true }, 'mine', 'diamond_ore', 1);
  assert.equal(result.success, false);
  assert.match(result.message, /Inventory full/);
  assert.equal(broken, 0);
});

test('what the run needs is kept even when the inventory must be emptied, unknown items go last', async () => {
  const bot = createCarrier({
    diamond: 3, ender_pearl: 2, ender_eye: 1, blaze_rod: 4, bow: 1, arrow: 20, water_bucket: 1, coal: 6, oak_log: 3, cooked_cod: 2,
    golden_helmet: 1, iron_sword: 1, stone_sword: 1, leather: 5, redstone: 9, rotten_flesh: 4
  });
  await freeInventorySlotIfFull(bot, 36, { currentObjective: 'none' });
  assert.deepEqual(bot.tossed, ['rotten_flesh', 'stone_sword', 'leather', 'redstone']);

  // An ingredient of the current stage is no longer unknown
  const binder = createCarrier({ leather: 5, paper: 3, redstone: 9 });
  await freeInventorySlotIfFull(binder, 36, { currentObjective: 'book' });
  assert.deepEqual(binder.tossed, ['redstone']);

  // In the middle of a craft the stage is not given: an unusual item may be an ingredient
  const crafter = createCarrier({ leather: 5, rotten_flesh: 1 });
  await freeInventorySlotIfFull(crafter, 36);
  assert.deepEqual(crafter.tossed, ['rotten_flesh']);
});

test('items are thrown behind the bot, not where it is heading', async () => {
  const bot = createCarrier(SATURATED);
  bot.entity.yaw = 0;
  const calls = [];
  bot.look = async (yaw) => { calls.push(yaw); };
  bot.waitForTicks = async () => {};
  const toss = bot.toss;
  bot.toss = async (...args) => { calls.push('toss'); return toss.apply(bot, args); };
  await freeInventorySlotIfFull(bot, config.INVENTORY.freeSlots);
  assert.equal(calls[0], Math.PI);
  assert.equal(calls[1], 'toss');
  assert.ok(bot.inventory.emptySlotCount() >= 4);
});

test('one fuel table decides what burns, for how long and in which order', () => {
  const carrying = content => createCarrier(content);
  assert.equal(invUtils.hasFuel(carrying({ stick: 1 })), false);
  assert.equal(invUtils.hasFuel(carrying({ stick: 2 })), true);
  assert.equal(invUtils.hasFuel(carrying({ crimson_planks: 64, warped_stem: 3 })), false);
  assert.equal(invUtils.countFuelCapacity(carrying({ coal: 2, oak_log: 2, stick: 2 })), 20);
  assert.equal(invUtils.findFuelItem(carrying({ stick: 8, oak_planks: 4, charcoal: 1 })).name, 'charcoal');
  // Never burnt: the run needs them
  assert.equal(invUtils.findFuelItem(carrying({ blaze_rod: 4, lava_bucket: 1 })), null);
});

test('wood is cut for the furnace while a tree is near, and coal is used when there is no wood', () => {
  const near = (bot, name) => {
    bot.findBlock = ({ matching }) => {
      const block = { name, type: mcData.blocksByName[name].id, position: new Vec3(3, 65, 0), boundingBox: 'block' };
      return (typeof matching === 'function' ? matching(block) : matching === block.type) ? block : null;
    };
    bot.findBlocks = () => [];
    bot.blockAt = pos => ({ name: 'air', boundingBox: 'empty', position: pos });
    bot.recipesFor = () => [];
    return bot;
  };
  const base = { iron_pickaxe: 1, crafting_table: 1, furnace: 1 };
  const state = () => ({ currentObjective: 'iron_chestplate', base: {}, waypoints: {}, milestones: {}, actionHistory: [] });

  const logger = near(createCarrier(base), 'oak_log');
  assert.deepEqual([getPlanDecision(logger, state())].map(d => `${d.action}:${d.target}`), ['mine:log']);
  const stocked = near(createCarrier({ ...base, coal: 2 }), 'oak_log');
  assert.notEqual(getPlanDecision(stocked, state()).target, 'log');

  const miner = near(createCarrier({ ...base, raw_iron: 8 }), 'coal_ore');
  const placed = { ...state() };
  miner.findBlock = (find => options => (options.matching?.call && options.matching({ name: 'furnace', type: mcData.blocksByName.furnace.id })
    ? { name: 'furnace', position: new Vec3(1, 65, 0) } : find(options)))(miner.findBlock);
  assert.equal(getPlanDecision(miner, placed).target, 'coal');
});
