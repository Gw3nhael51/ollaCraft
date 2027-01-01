const { Vec3 } = require('vec3');

// Reaching this many standing cells, or getting this far from the start, means the bot is not shut in
const POCKET_MAX_CELLS = 40;
const POCKET_MAX_RADIUS = 6;
const MAX_STEP_DOWN = 3;
// Result of a step leading to a fall too long to walk down: an opening, not a wall
const DEEP_DROP = Symbol('deep drop');

const LAVA_BLOCKS = new Set(['lava', 'flowing_lava']);
const LIQUID_BLOCKS = new Set([...LAVA_BLOCKS, 'water', 'flowing_water', 'bubble_column']);
const PASSABLE_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'fern', 'torch', 'wall_torch', 'snow'
]);
// Blocks never broken to escape: portals and their frames must survive any unstuck attempt
const PORTAL_BLOCKS = new Set(['nether_portal', 'end_portal', 'end_portal_frame', 'obsidian']);
const PROTECTED_BLOCKS = new Set([...PORTAL_BLOCKS, 'bedrock', 'spawner']);

const CARDINALS = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/**
 * Tell whether a block stops the bot's body
 * @param {object|null} block Block to test
 * @returns {boolean} True for a solid block (an unloaded block counts as open)
 */
function isSolidBlock(block) {
  if (!block?.name) return false;
  if (block.boundingBox) return block.boundingBox === 'block';
  return !PASSABLE_BLOCKS.has(block.name) && !LIQUID_BLOCKS.has(block.name);
}

/**
 * Tell whether a block is taller than a jump (fences, walls and closed gates)
 * @param {object|null} block Block to test
 * @returns {boolean} True when the bot cannot step onto it
 */
function isTallBarrier(block) {
  const name = block?.name || '';
  return name.endsWith('_fence') || name.endsWith('_wall') || name.endsWith('_fence_gate');
}

/**
 * Return the cell the bot's feet are in, tolerating blocks slightly lower than a full one (dirt path, farmland)
 * @param {object} bot Mineflayer bot instance
 * @returns {Vec3} Feet cell
 */
function getFeetCell(bot) {
  const { x, y, z } = bot.entity.position;
  return new Vec3(Math.floor(x), Math.floor(y + 0.1), Math.floor(z));
}

/**
 * Tell whether opening a cell would let lava or water in
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} cell Cell about to be opened
 * @returns {boolean} True if a liquid touches the cell from above or from a side
 */
function isLiquidBehind(bot, cell) {
  return [new Vec3(0, 1, 0), ...CARDINALS].some(dir => LIQUID_BLOCKS.has(bot.blockAt(cell.plus(dir))?.name));
}

/**
 * Tell whether stepping into a cell lands on solid ground after a short drop, never in the void, water or lava
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} cell Cell about to be entered
 * @returns {boolean} True when the landing is known and dry
 */
function hasSafeGround(bot, cell) {
  for (let drop = 1; drop <= MAX_STEP_DOWN + 1; drop++) {
    const ground = bot.blockAt(cell.offset(0, -drop, 0));
    if (!ground || LIQUID_BLOCKS.has(ground.name)) return false;
    if (isSolidBlock(ground)) return true;
  }
  return false;
}

/**
 * Tell whether the bot stands in or against a portal frame, where no block may be stacked
 * @param {object} bot Mineflayer bot instance
 * @returns {boolean} True when a portal or frame block touches the bot
 */
function isInsidePortalFrame(bot) {
  const feet = getFeetCell(bot);
  return [0, 1].some(dy => [new Vec3(0, 0, 0), ...CARDINALS].some(dir => (
    PORTAL_BLOCKS.has(bot.blockAt(feet.plus(dir).offset(0, dy, 0))?.name)
  )));
}

/**
 * Find where the bot ends up when it walks from one cell to its neighbour: same level, one up, a short drop or
 * swimming. Only walls and lava close a way.
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} cell Cell the bot stands in
 * @param {Vec3} dir Cardinal direction
 * @returns {Vec3|symbol|null} Cell reached, DEEP_DROP above a long fall, or null when the way is closed
 */
function stepTowards(bot, cell, dir) {
  const side = cell.plus(dir);
  const isOpen = (pos) => {
    const block = bot.blockAt(pos);
    return !isSolidBlock(block) && !LAVA_BLOCKS.has(block?.name);
  };
  if (!isOpen(side.offset(0, 1, 0))) return null;

  if (!isOpen(side)) {
    const wall = bot.blockAt(side);
    const canJump = isSolidBlock(wall) && !isTallBarrier(wall) && isOpen(side.offset(0, 2, 0)) && isOpen(cell.offset(0, 2, 0));
    return canJump ? side.offset(0, 1, 0) : null;
  }

  for (let drop = 0; drop <= MAX_STEP_DOWN; drop++) {
    const landing = side.offset(0, -drop, 0);
    if (!isOpen(landing)) return null;
    if (LIQUID_BLOCKS.has(bot.blockAt(landing)?.name)) return landing;
    const ground = bot.blockAt(landing.offset(0, -1, 0));
    if (!ground || isSolidBlock(ground)) return landing;
  }
  return DEEP_DROP;
}

/**
 * Walk the cells reachable on foot, stopping as soon as there are enough of them, to tell how the bot is held
 * @param {object} bot Mineflayer bot instance
 * @returns {'open'|'pocketed'|'perched'} Free to go, shut in by walls, or on a small spot above long drops
 */
function getConfinement(bot) {
  if (!bot?.entity?.position || typeof bot.blockAt !== 'function') return 'open';
  let overDrop = false;
  const start = getFeetCell(bot);
  const seen = new Set([start.toString()]);
  const queue = [start];
  while (queue.length > 0) {
    const cell = queue.shift();
    for (const dir of CARDINALS) {
      const next = stepTowards(bot, cell, dir);
      if (next === DEEP_DROP) overDrop = true;
      if (!next || next === DEEP_DROP || seen.has(next.toString())) continue;
      if (Math.hypot(next.x - start.x, next.z - start.z) >= POCKET_MAX_RADIUS) return 'open';
      seen.add(next.toString());
      if (seen.size >= POCKET_MAX_CELLS) return 'open';
      queue.push(next);
    }
  }
  return overDrop ? 'perched' : 'pocketed';
}

/**
 * Tell whether walls shut the bot in a small space, at any altitude
 * @param {object} bot Mineflayer bot instance
 * @returns {boolean} True when the bot is in a pocket
 */
function isPocketed(bot) {
  return getConfinement(bot) === 'pocketed';
}

/**
 * Tell whether the bot stands on a pillar, a tree top or a ledge it cannot walk down from
 * @param {object} bot Mineflayer bot instance
 * @returns {boolean} True when only long drops surround the spot
 */
function isPerched(bot) {
  return getConfinement(bot) === 'perched';
}

/**
 * Name the blocks around the bot, without coordinates, so a failed escape can be understood from the logs
 * @param {object} bot Mineflayer bot instance
 * @returns {string} One-line description
 */
function describeSurroundings(bot) {
  const feet = getFeetCell(bot);
  const nameAt = (pos) => bot.blockAt(pos)?.name || 'unloaded';
  const column = (pos) => [0, 1, 2].map(dy => nameAt(pos.offset(0, dy, 0))).join('/');
  const sides = ['E', 'W', 'S', 'N'].map((label, i) => `${label}=${column(feet.plus(CARDINALS[i]))}`).join(' ');
  return `below=${nameAt(feet.offset(0, -1, 0))} self=${column(feet)} ${sides} confinement=${getConfinement(bot)}`;
}

module.exports = {
  CARDINALS,
  LIQUID_BLOCKS,
  PASSABLE_BLOCKS,
  PROTECTED_BLOCKS,
  isSolidBlock,
  isLiquidBehind,
  hasSafeGround,
  isInsidePortalFrame,
  getFeetCell,
  isPocketed,
  isPerched,
  describeSurroundings
};
