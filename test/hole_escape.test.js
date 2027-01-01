const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const Block = require('prismarine-block')('1.20.4');
const { skillUnstuck, isDiggableObstacle, tryPillarUp } = require('../src/actions/behaviors/movement/navigate');
const { climbOutOfHole, findAndDigEscapeRoute } = require('../src/actions/behaviors/movement/holeEscape');
const { CARDINALS, isPocketed, isPerched } = require('../src/actions/behaviors/movement/pocket');
const { attachPathDiagnostics } = require('../src/actions/behaviors/movement/pathDiagnostics');

const SURFACE_Y = 67;

/**
 * Build a bot standing at the bottom of a 1x1 hole, two blocks deep, in flat ground (feet at Y:65)
 * @param {object} [options={}] World options
 * @param {string} [options.ground='stone'] Block the ground is made of
 * @param {Array<[string, number]>} [options.items] Carried items
 * @param {Record<string, string>} [options.blocks] Blocks overriding the flat world, by "x,y,z"
 * @returns {object} Mock bot with an editable world
 */
function createHoleBot({ ground = 'stone', items = [['cobblestone', 8], ['stone_pickaxe', 1]], blocks = {} } = {}) {
  const world = new Map([['0,65,0', 'air'], ['0,66,0', 'air'], ...Object.entries(blocks)]);
  const nameAt = (pos) => world.get(`${pos.x},${pos.y},${pos.z}`) || (pos.y < SURFACE_Y ? ground : 'air');
  const stacks = items.map(([name, count]) => ({ name, count, type: mcData.itemsByName[name].id, enchants: [] }));
  const bot = {
    version: '1.20.4',
    registry: mcData,
    dug: [],
    game: { dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 65, 0.5), isInWater: false },
    inventory: { slots: [], items: () => stacks.filter(s => s.count > 0) },
    heldItem: null,
    blockAt: (raw) => {
      const pos = raw.floored();
      const block = Block.fromStateId(mcData.blocksByName[nameAt(pos)].defaultState, 0);
      block.position = pos;
      return block;
    },
    equip: async (item) => { bot.heldItem = item; },
    lookAt: async () => {},
    setControlState: () => {},
    clearControlStates: () => {},
    // Gravity: the bot lands on the first block below
    waitForTicks: async () => {
      const { x, y, z } = bot.entity.position;
      let feetY = Math.floor(y);
      while (feetY > 0 && nameAt(new Vec3(Math.floor(x), feetY - 1, Math.floor(z))) === 'air') feetY -= 1;
      if (feetY < Math.floor(y)) bot.entity.position = new Vec3(x, feetY, z);
    },
    dig: async (block) => {
      bot.dug.push(block.name);
      world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
    },
    placeBlock: async (reference, face) => {
      const pos = reference.position.plus(face);
      world.set(`${pos.x},${pos.y},${pos.z}`, 'cobblestone');
      stacks.find(s => s.name === 'cobblestone').count -= 1;
      bot.entity.position = new Vec3(0.5, pos.y + 1, 0.5);
    },
    pathfinder: {
      movements: { allow1by1towers: false },
      setGoal: () => {},
      // Only reaches a cell one step away, like the escape asks for
      goto: async (goal) => {
        if (goal.x === undefined) throw new Error('No path');
        bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
      }
    }
  };
  return bot;
}

test('a bot shut in a 1x1 hole two blocks deep at Y:65 gets out by stacking blocks', async () => {
  const bot = createHoleBot();
  assert.equal(isPocketed(bot), true);

  const startedAt = Date.now();
  const result = await skillUnstuck(bot);
  assert.equal(result.success, true, result.message);
  assert.equal(isPocketed(bot), false);
  assert.ok(bot.entity.position.y > 65);
  assert.ok(Date.now() - startedAt < 30000);
});

test('without blocks to stack, the bot digs a step instead of a tunnel', async () => {
  const bot = createHoleBot({ items: [['stone_pickaxe', 1]] });
  const result = await skillUnstuck(bot);
  assert.equal(result.success, true, result.message);
  // Only the eye-level block is removed: the foot block becomes the step up
  assert.deepEqual(bot.dug, ['stone']);
  assert.equal(bot.entity.position.y, 66);
  assert.equal(isPocketed(bot), false);
});

test('a wall blocking only the feet is dug when a ceiling prevents the jump', async () => {
  const blocks = { '0,67,0': 'obsidian' };
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    blocks[`${x},66,${z}`] = 'air';
    blocks[`${x},67,${z}`] = 'obsidian';
  }
  // A gallery starts right behind the east wall
  for (let x = 2; x <= 8; x++) Object.assign(blocks, { [`${x},65,0`]: 'air', [`${x},66,0`]: 'air' });
  const bot = createHoleBot({ items: [['stone_pickaxe', 1]], blocks });
  assert.equal(isPocketed(bot), true);
  const result = await skillUnstuck(bot, 'dig');
  assert.equal(result.success, true, result.message);
  assert.deepEqual(bot.dug, ['stone']);
});

test('the escape never opens a wall holding lava and never breaks a portal frame', async () => {
  const lava = createHoleBot({
    items: [['stone_pickaxe', 1]],
    blocks: { '2,66,0': 'lava', '-2,66,0': 'lava', '0,66,2': 'lava', '0,66,-2': 'lava' }
  });
  assert.equal((await skillUnstuck(lava, 'dig')).success, false);
  assert.deepEqual(lava.dug, []);

  const miner = createHoleBot({ items: [['diamond_pickaxe', 1]] });
  const frame = miner.blockAt(new Vec3(1, 65, 0));
  frame.name = 'obsidian';
  assert.equal(isDiggableObstacle(frame, miner), false);
});

test('nothing is stacked inside a portal frame and no side is opened above the void', async () => {
  const framed = createHoleBot({ blocks: { '1,65,0': 'obsidian', '1,66,0': 'obsidian', '-1,65,0': 'obsidian', '-1,66,0': 'obsidian' } });
  assert.equal(await tryPillarUp(framed, 1000), false);
  assert.equal(framed.blockAt(new Vec3(0, 65, 0)).name, 'air');

  // Ceiling closed, so leaving means a tunnel: every side hangs over a deep shaft
  const blocks = { '0,67,0': 'obsidian' };
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (let y = 55; y < 65; y++) blocks[`${x},${y},${z}`] = 'air';
  }
  const overVoid = createHoleBot({ items: [['stone_pickaxe', 1]], blocks });
  assert.equal((await skillUnstuck(overVoid, 'dig')).success, false);
  assert.deepEqual(overVoid.dug, []);
});

test('dig time is estimated with the best carried tool, whatever is held', () => {
  const bot = createHoleBot({ ground: 'deepslate', items: [['bread', 1], ['iron_pickaxe', 1]] });
  bot.heldItem = bot.inventory.items()[0];
  assert.equal(isDiggableObstacle(bot.blockAt(new Vec3(1, 65, 0)), bot), true);
});

test('open ground is never reported as a pocket, a fenced cell is', () => {
  const free = createHoleBot();
  free.entity.position = new Vec3(0.5, SURFACE_Y, 5.5);
  assert.equal(isPocketed(free), false);

  const blocks = {};
  for (const [x, z] of [[1, 5], [-1, 5], [0, 6], [0, 4]]) blocks[`${x},${SURFACE_Y},${z}`] = 'oak_fence';
  const fenced = createHoleBot({ blocks });
  fenced.entity.position = new Vec3(0.5, SURFACE_Y, 5.5);
  assert.equal(isPocketed(fenced), true);
});

test('path resets are logged by reason without flooding', () => {
  const bot = new EventEmitter();
  const lines = [];
  let now = 0;
  attachPathDiagnostics(bot, line => lines.push(line), () => now);
  for (let i = 0; i < 5; i++) bot.emit('path_reset', 'stuck');
  bot.emit('path_reset', 'goal_updated');
  assert.deepEqual(lines, ['[PATH] path_reset: stuck x1']);
  now = 31000;
  bot.emit('path_reset', 'stuck');
  assert.equal(lines.at(-1), '[PATH] path_reset: stuck x5');
});

/**
 * Build a bot standing on top of something placed on the flat ground
 * @param {Record<string, string>} blocks Blocks by "x,y,z"
 * @param {number} feetY Altitude of the feet
 * @returns {object} Mock bot
 */
function createRaisedBot(blocks, feetY) {
  const bot = createHoleBot({ items: [['cobblestone', 32], ['stone_pickaxe', 1]], blocks: { '0,65,0': 'stone', '0,66,0': 'stone', ...blocks } });
  bot.entity.position = new Vec3(0.5, feetY, 0.5);
  bot.placed = 0;
  const place = bot.placeBlock;
  bot.placeBlock = async (...args) => { bot.placed += 1; return place(...args); };
  return bot;
}

test('on a pillar of six blocks the bot comes down instead of stacking more', async () => {
  const blocks = {};
  for (let y = SURFACE_Y; y < SURFACE_Y + 6; y++) blocks[`0,${y},0`] = 'cobblestone';
  const bot = createRaisedBot(blocks, SURFACE_Y + 6);
  assert.equal(isPocketed(bot), false);
  assert.equal(isPerched(bot), true);

  const result = await skillUnstuck(bot);
  assert.equal(result.success, true, result.message);
  assert.equal(bot.placed, 0);
  assert.ok(bot.entity.position.y <= SURFACE_Y + 3);
  assert.equal(isPerched(bot), false);
});

test('a tree top and an islet are not holes: nothing is stacked there', async () => {
  const tree = {};
  for (let y = SURFACE_Y; y < SURFACE_Y + 6; y++) tree[`0,${y},0`] = 'oak_log';
  const islet = {};
  for (let x = -12; x <= 12; x++) {
    for (let z = -12; z <= 12; z++) {
      const inside = Math.abs(x) <= 2 && Math.abs(z) <= 2;
      if (inside && (x || z)) tree[`${x},${SURFACE_Y + 5},${z}`] = 'oak_leaves';
      if (!inside) islet[`${x},${SURFACE_Y - 1},${z}`] = 'water';
    }
  }
  const climber = createRaisedBot(tree, SURFACE_Y + 6);
  assert.equal(isPocketed(climber), false);
  const result = await skillUnstuck(climber);
  assert.equal(result.success, true, result.message);
  assert.equal(climber.placed, 0);
  assert.ok(climber.entity.position.y < SURFACE_Y + 6);

  const castaway = createRaisedBot(islet, SURFACE_Y);
  assert.equal(isPocketed(castaway), false);
  assert.equal(isPerched(castaway), false);
  await skillUnstuck(castaway);
  assert.equal(castaway.placed, 0);
  assert.equal(castaway.entity.position.y, SURFACE_Y);
});

test('the bot never comes down into lava, water or a fall', async () => {
  for (const under of ['lava', 'water', 'air']) {
    const blocks = { [`0,${SURFACE_Y},0`]: under };
    for (let y = SURFACE_Y + 1; y < SURFACE_Y + 6; y++) blocks[`0,${y},0`] = y === SURFACE_Y + 5 ? 'cobblestone' : under;
    const bot = createRaisedBot(blocks, SURFACE_Y + 6);
    assert.equal((await skillUnstuck(bot)).success, false, under);
    assert.deepEqual(bot.dug, [], under);
  }
});

test('the pathfinder may build a tower only when shut in and outside a portal frame', async () => {
  const towersDuring = async (bot) => {
    const seen = {};
    bot.pathfinder.movements = { allow1by1towers: false, scafoldingBlocks: [1, 2] };
    bot.pathfinder.goto = async () => { Object.assign(seen, bot.pathfinder.movements); };
    await climbOutOfHole(bot, bot.entity.position.y, 1000);
    assert.deepEqual(bot.pathfinder.movements, { allow1by1towers: false, scafoldingBlocks: [1, 2] });
    return seen;
  };
  const hole = await towersDuring(createHoleBot());
  assert.equal(hole.allow1by1towers, true);

  const openGround = createHoleBot();
  openGround.entity.position = new Vec3(0.5, SURFACE_Y, 5.5);
  assert.equal((await towersDuring(openGround)).allow1by1towers, false);

  const frame = await towersDuring(createHoleBot({ blocks: { '1,65,0': 'obsidian', '-1,65,0': 'obsidian' } }));
  assert.equal(frame.allow1by1towers, false);
  assert.deepEqual(frame.scafoldingBlocks, []);
});

test('a tunnel that leads nowhere is not an escape: the pathfinder climb is still tried', async () => {
  const blocks = { '0,67,0': 'obsidian' };
  for (const { x, z } of CARDINALS) blocks[`${x},67,${z}`] = 'obsidian';
  const bot = createHoleBot({ items: [['stone_pickaxe', 1]], blocks });
  let climbs = 0;
  const goto = bot.pathfinder.goto;
  bot.pathfinder.goto = async (goal) => {
    if (goal.x === undefined) climbs += 1;
    return goto(goal);
  };
  assert.equal((await skillUnstuck(bot, 'dig')).success, false);
  assert.ok(bot.dug.length > 0);
  assert.equal(climbs, 1);
});

test('digging stops at the deadline, even without a pickaxe', async () => {
  const slow = createHoleBot({ ground: 'dirt', items: [] });
  slow.dig = () => new Promise(() => {});
  const startedAt = Date.now();
  assert.equal(await findAndDigEscapeRoute(slow, CARDINALS, startedAt + 1500), false);
  assert.ok(Date.now() - startedAt < 2500);

  // A bare-handed stone wall takes longer than the time left: it is not started
  const bareHanded = createHoleBot({ items: [] });
  await findAndDigEscapeRoute(bareHanded, CARDINALS, Date.now() + 3000);
  assert.deepEqual(bareHanded.dug, []);
});

test('a climb that stops says why', async (t) => {
  const reasonOf = async (bot, timeoutMs = 5000) => {
    const lines = [];
    const log = t.mock.method(console, 'log', line => lines.push(line));
    await tryPillarUp(bot, timeoutMs);
    log.mock.restore();
    return lines.find(line => line.startsWith('[PILLAR]'));
  };
  assert.match(await reasonOf(createHoleBot({ items: [['stone_pickaxe', 1]] })), /no block to stack/);
  assert.match(await reasonOf(createHoleBot({ blocks: { '0,67,0': 'lava' } })), /hazard/);
  assert.match(await reasonOf(createHoleBot({ blocks: { '1,65,0': 'obsidian' } })), /portal frame/);
  assert.match(await reasonOf(createHoleBot({ items: [['cobblestone', 8]], blocks: { '0,67,0': 'stone' } }), 1000), /too slow/);
  assert.match(await reasonOf(createHoleBot()), /after [1-9] block\(s\): out of the hole/);
});
