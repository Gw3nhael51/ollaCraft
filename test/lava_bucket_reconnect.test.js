const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const state = require('../src/core/state');
const { emptyLavaBucketSafely, skillPortal } = require('../src/actions/behaviors/world/portal');
const { tryAssignPortalOrNetherGoal } = require('../src/agent/manager');
const { createRestartScheduler } = require('../src/core/reconnect');

/**
 * Build a bot standing on flat stone whose findBlock behaves like Mineflayer:
 * the matcher first runs on palette blocks without a position, and a section without match is skipped
 */
function createPaletteBot({ items, lavaAt = null, pourWorks = true }) {
  let inventory = items;
  const poured = new Set();
  const nameAt = (pos) => {
    if (lavaAt && pos.equals(lavaAt)) return 'lava';
    if (poured.has(pos.toString())) return 'lava';
    return pos.y <= 63 ? 'stone' : 'air';
  };
  const toBlock = (name, position) => ({
    name, type: mcData.blocksByName[name].id, metadata: 0, position, boundingBox: name === 'stone' ? 'block' : 'empty'
  });
  const bot = {
    activations: 0,
    entity: { position: new Vec3(0.5, 64, 0.5), isInWater: false },
    entities: {},
    game: { dimension: 'overworld' },
    health: 20,
    food: 20,
    registry: mcData,
    inventory: { items: () => inventory, get slots() { return [...Array(9).fill(null), ...inventory]; } },
    blockAt: (pos) => toBlock(nameAt(pos.floored()), pos.floored()),
    findBlock: ({ matching, maxDistance }) => {
      const matcher = typeof matching === 'function' ? matching : (b) => [].concat(matching).includes(b.type);
      const palette = ['air', 'stone', ...(lavaAt ? ['lava'] : [])];
      if (!palette.some(name => matcher(toBlock(name, null)))) return null;
      const origin = bot.entity.position.floored();
      const range = Math.min(5, Math.ceil(maxDistance));
      const found = [];
      for (let x = -range; x <= range; x += 1) {
        for (let y = -2; y <= 2; y += 1) {
          for (let z = -range; z <= range; z += 1) {
            const pos = origin.offset(x, y, z);
            if (pos.distanceTo(origin) <= maxDistance && matcher(bot.blockAt(pos))) found.push(pos);
          }
        }
      }
      found.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
      return found.length ? bot.blockAt(found[0]) : null;
    },
    equip: async () => {},
    lookAt: async () => {},
    waitForTicks: async () => {},
    activateItem: async () => {
      bot.activations += 1;
      if (pourWorks) inventory = inventory.map(i => (i.name === 'lava_bucket' ? { ...i, name: 'bucket' } : i));
    }
  };
  return bot;
}

test('a lava_bucket is emptied on flat ground despite the palette pre-check', async () => {
  const bot = createPaletteBot({ items: [{ name: 'lava_bucket', count: 1 }] });
  assert.equal(await emptyLavaBucketSafely(bot), true);
  assert.equal(bot.activations, 1);
});

test('a lava source nearby does not crash the emptying', async () => {
  const bot = createPaletteBot({ items: [{ name: 'lava_bucket', count: 1 }], lavaAt: new Vec3(2, 63, 0) });
  assert.equal(await emptyLavaBucketSafely(bot), true);
});

test('a bucket that cannot be emptied makes the manager craft another one, then expires', async () => {
  const saved = { objective: state.currentObjective, last: state.lastActionResult, attempts: state.netherPortalAttempts };
  try {
    const bot = createPaletteBot({
      items: [{ name: 'lava_bucket', count: 1 }, { name: 'iron_pickaxe', count: 1 }, { name: 'iron_ingot', count: 3 },
        { name: 'crafting_table', count: 1 }, { name: 'flint_and_steel', count: 1 }],
      pourWorks: false
    });
    state.currentObjective = 'nether_portal';
    state.netherPortalAttempts = 0;
    state.lastActionResult = null;
    state.lavaBucketStuckAt = 0;

    const result = await skillPortal(bot, state);
    assert.equal(result.success, false);
    assert.match(result.message, /Unable to empty/);
    assert.ok(state.lavaBucketStuckAt > 0);

    assert.equal(tryAssignPortalOrNetherGoal(bot), true);
    assert.match(state.managerDirective, /crafting_table|seau \('bucket'\)/);

    state.lavaBucketStuckAt = Date.now() - 6 * 60 * 1000;
    assert.equal(tryAssignPortalOrNetherGoal(bot), true);
    assert.match(state.managerDirective, /explore pour trouver une source d'eau/);
  } finally {
    state.currentObjective = saved.objective;
    state.lastActionResult = saved.last;
    state.netherPortalAttempts = saved.attempts;
    state.lavaBucketStuckAt = 0;
  }
});

test('the restart is scheduled once with an error code, and can be disabled', () => {
  const calls = [];
  const deps = { delayMs: 15000, exit: code => calls.push(['exit', code]), setTimer: (fn, ms) => { calls.push(['timer', ms]); fn(); }, log: () => {} };
  const schedule = createRestartScheduler({ enabled: true, ...deps });
  assert.equal(schedule(), true);
  assert.equal(schedule(), false);
  assert.deepEqual(calls, [['timer', 15000], ['exit', 1]]);
  assert.equal(createRestartScheduler({ enabled: false, ...deps })(), false);
});
