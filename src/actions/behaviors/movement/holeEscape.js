const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const config = require('../../../infrastructure/config');
const { getBestToolForBlock, isWoodLog, hasToolType } = require('../../../perception/inventory');
const {
  CARDINALS, LIQUID_BLOCKS, PASSABLE_BLOCKS, PROTECTED_BLOCKS,
  isSolidBlock, isLiquidBehind, hasSafeGround, isInsidePortalFrame, getFeetCell, isPocketed, isPerched
} = require('./pocket');

// Longest time worth spending on one block while digging a way out of a hole
const UNSTUCK_DIG_LIMIT_MS = 7000;
// Without any pickaxe, a slow bare-handed dig is still better than staying shut in
const UNSTUCK_BARE_HAND_LIMIT_MS = 16000;

const SURFACE_PILLAR_Y = 64;
const PILLAR_SCAFFOLD_BLOCKS = [
  'cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'andesite', 'diorite', 'granite', 'tuff', 'netherrack', 'deepslate'
];
const PILLAR_HAZARD_BLOCKS = new Set([
  ...LIQUID_BLOCKS, ...PROTECTED_BLOCKS
]);

/**
 * Estimate how long a block takes to break with the best tool carried, not the one in hand
 * @param {object} bot Mineflayer bot instance
 * @param {object} block Block to break
 * @returns {number} Duration in milliseconds (a typical stone dig when unknown, Infinity on error)
 */
function estimateDigMs(bot, block) {
  try {
    if (typeof block.digTime === 'function') {
      const tool = getBestToolForBlock(bot, block);
      return block.digTime(tool?.type ?? null, false, false, false, tool?.enchants || [], {});
    }
    if (typeof bot.digTime === 'function') return bot.digTime(block);
    return hasToolType(bot, '_pickaxe') ? 2000 : 8000;
  } catch {
    return Infinity;
  }
}

/**
 * Check whether an adjacent block can be dug quickly during an unstuck maneuver
 * @param {object|null} block Candidate block
 * @param {object|null} [bot=null] Mineflayer bot instance; when given, the real dig time with the carried tools decides
 * @returns {boolean} True if block can be broken to escape
 */
function isDiggableObstacle(block, bot = null) {
  if (!block?.name || PROTECTED_BLOCKS.has(block.name)) return false;
  if (config.SOFT_BLOCKS.has(block.name)) return true;
  if (block.name.endsWith('_leaves') || isWoodLog(block.name)) return true;

  // With a pickaxe in the pocket, deepslate, andesite or ore walls are no obstacle either
  if (bot && block.boundingBox === 'block' && block.diggable !== false) {
    const limitMs = typeof block.digTime !== 'function' || hasToolType(bot, '_pickaxe') ? UNSTUCK_DIG_LIMIT_MS : UNSTUCK_BARE_HAND_LIMIT_MS;
    return estimateDigMs(bot, block) <= limitMs;
  }
  return false;
}

/**
 * Dig a block with a bounded safety timeout so bare-handed stone digging does not stall unstuck
 * @param {object} bot Mineflayer bot instance
 * @param {object} block Block to dig
 * @param {number} [timeoutMs=8000] Maximum dig duration in milliseconds
 * @returns {Promise<void>}
 */
async function digWithTimeout(bot, block, timeoutMs = 8000) {
  let timer = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        bot.stopDigging?.();
        reject(new Error("Unstuck dig timeout"));
      }, timeoutMs);
    });
    await Promise.race([bot.dig(block), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * List the blocks to break to leave through one side. When the top of the wall is open, the foot block is kept
 * as a step: a plain tunnel would only make a surface hole longer.
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} feet Cell of the bot's feet
 * @param {Vec3} dir Cardinal direction
 * @returns {{ blocks: Array<object>, target: Vec3 }|null} Blocks to dig and cell to reach, or null when unusable
 */
function planEscapeSide(bot, feet, dir) {
  const side = feet.plus(dir);
  const feetBlock = bot.blockAt(side);
  const eyeBlock = bot.blockAt(side.offset(0, 1, 0));
  const topIsOpen = !isSolidBlock(bot.blockAt(side.offset(0, 2, 0))) && !isSolidBlock(bot.blockAt(feet.offset(0, 2, 0)));
  const keepsStep = topIsOpen && isSolidBlock(feetBlock) && isSolidBlock(eyeBlock);

  const blocks = (keepsStep ? [eyeBlock] : [eyeBlock, feetBlock]).filter(isSolidBlock);
  const target = keepsStep ? side.offset(0, 1, 0) : side;
  if (blocks.length === 0 || !blocks.every(block => isDiggableObstacle(block, bot))) return null;
  if (isLiquidBehind(bot, side) || isLiquidBehind(bot, side.offset(0, 1, 0))) return null;
  if (!hasSafeGround(bot, target)) return null;
  return { blocks, target };
}

/**
 * Dig a way out through one of the surrounding walls, testing both the foot and the eye level blocks
 * @param {object} bot Mineflayer bot instance
 * @param {Array<object>} cardinals Cardinal direction list
 * @param {number} deadlineMs Epoch timestamp by which every dig and move must be over
 * @returns {Promise<boolean>} True if the bot is no longer shut in
 */
async function findAndDigEscapeRoute(bot, cardinals, deadlineMs) {
  const digTimeoutMs = hasToolType(bot, '_pickaxe') ? 8000 : 18000;
  for (const dir of cardinals) {
    if (Date.now() >= deadlineMs) return false;
    const plan = planEscapeSide(bot, getFeetCell(bot), dir);
    if (!plan) continue;
    // A wall that cannot be opened in the time left would only be dug halfway
    const neededMs = plan.blocks.reduce((sum, block) => sum + estimateDigMs(bot, block), 0);
    if (Number.isFinite(neededMs) && Date.now() + neededMs > deadlineMs) continue;

    console.log(`[UNSTUCK] Passable wall found in direction (${dir.x}, ${dir.y}, ${dir.z}) : ${plan.blocks.map(b => b.name).join(', ')}. Digging escape path...`);
    let navTimer = null;
    let escapeGoto = null;
    try {
      for (const block of plan.blocks) {
        const tool = getBestToolForBlock(bot, block);
        if (tool) await bot.equip(tool, 'hand').catch(() => {});
        await digWithTimeout(bot, block, Math.min(digTimeoutMs, Math.max(0, deadlineMs - Date.now())));
      }
      // Abort navigation if unstuck movement exceeds safety timeout
      escapeGoto = bot.pathfinder.goto(new goals.GoalBlock(plan.target.x, plan.target.y, plan.target.z));
      const escapeTimeout = new Promise((_, reject) => {
        navTimer = setTimeout(() => reject(new Error("Timeout navigation unstuck")), Math.min(6000, Math.max(0, deadlineMs - Date.now())));
      });
      await Promise.race([escapeGoto, escapeTimeout]);
      // One cell further may still be shut in: go on from there instead of claiming an escape
      if (!isPocketed(bot)) {
        console.log("[UNSTUCK] Successfully escaped!");
        return true;
      }
    } catch (err) {
      console.warn("[UNSTUCK] Escape digging failure :", err.message);
    } finally {
      if (navTimer) clearTimeout(navTimer);
      escapeGoto?.catch(() => {});
      bot.pathfinder.setGoal?.(null);
    }
  }
  return false;
}

/**
 * Climb a few blocks with the pathfinder, which digs steps. It may also pillar up, but only out of a hole: on open
 * ground a tower would leave the bot perched
 * @param {object} bot Mineflayer bot instance
 * @param {number} startY Altitude the bot was stuck at
 * @param {number} [timeoutMs=12000] Maximum climb duration
 * @returns {Promise<boolean>} True if the bot ended at least two blocks higher
 */
async function climbOutOfHole(bot, startY, timeoutMs = 12000) {
  if (!goals.GoalY || typeof bot.pathfinder?.goto !== 'function') return false;
  let navTimer = null;
  let gotoPromise = null;
  const movements = bot.pathfinder.movements;
  const previousTowers = movements?.allow1by1towers;
  const previousScaffolds = movements?.scafoldingBlocks;
  if (movements) {
    const inFrame = isInsidePortalFrame(bot);
    movements.allow1by1towers = !inFrame && isPocketed(bot);
    // No step either: any block left in a frame prevents the portal from being lit
    if (inFrame) movements.scafoldingBlocks = [];
  }
  try {
    gotoPromise = bot.pathfinder.goto(new goals.GoalY(Math.floor(startY) + 3));
    const timeoutPromise = new Promise((_, reject) => {
      navTimer = setTimeout(() => reject(new Error("Climb timeout")), timeoutMs);
    });
    await Promise.race([gotoPromise, timeoutPromise]);
  } catch (err) {
    console.warn('[UNSTUCK] Climbing out failed:', err.message);
  } finally {
    if (movements) {
      movements.allow1by1towers = previousTowers;
      movements.scafoldingBlocks = previousScaffolds;
    }
    if (navTimer) clearTimeout(navTimer);
    gotoPromise?.catch(() => {});
    bot.pathfinder.setGoal?.(null);
    bot.clearControlStates?.();
  }
  return bot.entity.position.y >= startY + 2;
}

/**
 * Tell whether the bot can come down through a block without digging itself into a shaft
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} cell Cell of the block under the bot's feet
 * @returns {boolean} True when the block can go, rests on solid ground and has at most one wall around it
 */
function canDescendThrough(bot, cell) {
  if (!isDiggableObstacle(bot.blockAt(cell), bot) || isLiquidBehind(bot, cell)) return false;
  if (!isSolidBlock(bot.blockAt(cell.offset(0, -1, 0)))) return false;
  const walls = CARDINALS.filter(dir => {
    const block = bot.blockAt(cell.plus(dir));
    return isSolidBlock(block) && !block.name.endsWith('_leaves');
  });
  return walls.length <= 1;
}

/**
 * Come down from a pillar or a tree top by breaking the block under the feet, one at a time
 * @param {object} bot Mineflayer bot instance
 * @param {number} deadlineMs Epoch deadline timestamp in milliseconds
 * @returns {Promise<boolean>} True once the bot can walk away
 */
async function climbDown(bot, deadlineMs) {
  while (isPerched(bot) && Date.now() < deadlineMs) {
    const feet = getFeetCell(bot);
    const below = feet.offset(0, -1, 0);
    if (!canDescendThrough(bot, below)) return false;
    const block = bot.blockAt(below);
    const tool = getBestToolForBlock(bot, block);
    if (tool) await bot.equip(tool, 'hand').catch(() => {});
    try {
      await digWithTimeout(bot, block, Math.min(8000, Math.max(0, deadlineMs - Date.now())));
    } catch (err) {
      console.warn('[UNSTUCK] Climbing down failed:', err.message);
      return false;
    }
    await bot.waitForTicks(10);
    if (getFeetCell(bot).y >= feet.y) return false;
  }
  return !isPerched(bot);
}

/**
 * Find the highest-priority solid scaffold item carried in inventory for vertical pillaring
 * @param {object} bot Mineflayer bot instance
 * @returns {object|null} Matching inventory item or null
 */
function findPillarScaffoldItem(bot) {
  const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
  for (const name of PILLAR_SCAFFOLD_BLOCKS) {
    const match = items.find(i => i.name === name);
    if (match) return match;
  }
  return null;
}

/**
 * Recursively dig one block overhead and jump-place a scaffold block beneath feet until deadline or open ground
 * @param {object} bot Mineflayer bot instance
 * @param {number} startY Initial floored Y altitude before pillaring
 * @param {number} deadlineMs Epoch deadline timestamp in milliseconds
 * @param {number} sameYRetries Consecutive retries at the same altitude (for falling blocks)
 * @param {number} targetY Altitude from which the climb stops as soon as the bot is not shut in
 * @returns {Promise<boolean>} True if net positive vertical gain was achieved
 */
async function pillarUpRecursive(bot, startY, deadlineMs, sameYRetries, targetY) {
  const isOut = bot.entity.position.y >= targetY && !isPocketed(bot);
  if (Date.now() >= deadlineMs || isOut || bot.entity.isInWater || sameYRetries >= 3) {
    return Math.floor(bot.entity.position.y) > startY;
  }

  const scaffoldItem = findPillarScaffoldItem(bot);
  if (!scaffoldItem) return Math.floor(bot.entity.position.y) > startY;

  const feetPos = getFeetCell(bot);

  const headAbove = bot.blockAt(feetPos.offset(0, 2, 0));
  const aboveHeadAbove = bot.blockAt(feetPos.offset(0, 3, 0));
  if ((headAbove && PILLAR_HAZARD_BLOCKS.has(headAbove.name)) || (aboveHeadAbove && PILLAR_HAZARD_BLOCKS.has(aboveHeadAbove.name))) {
    return Math.floor(bot.entity.position.y) > startY;
  }

  if (headAbove && !PASSABLE_BLOCKS.has(headAbove.name)) {
    // Opening this block would flood the shaft
    if (isLiquidBehind(bot, feetPos.offset(0, 2, 0))) return Math.floor(bot.entity.position.y) > startY;
    const tool = getBestToolForBlock(bot, headAbove);
    const digMs = estimateDigMs(bot, headAbove);
    if (!Number.isFinite(digMs) || Date.now() + digMs > deadlineMs) {
      return Math.floor(bot.entity.position.y) > startY;
    }
    if (tool && typeof bot.equip === 'function') {
      await bot.equip(tool, 'hand').catch(() => {});
    }
    try {
      await digWithTimeout(bot, headAbove, Math.min(Math.ceil(digMs) + 4000, deadlineMs - Date.now()));
    } catch {
      return Math.floor(bot.entity.position.y) > startY;
    }
    await bot.waitForTicks(2);
    const afterDig = bot.blockAt(feetPos.offset(0, 2, 0));
    if (afterDig && !PASSABLE_BLOCKS.has(afterDig.name)) {
      return pillarUpRecursive(bot, startY, deadlineMs, sameYRetries + 1, targetY);
    }
  }

  const belowBlock = bot.blockAt(feetPos.offset(0, -1, 0));
  if (!belowBlock || PASSABLE_BLOCKS.has(belowBlock.name)) {
    return Math.floor(bot.entity.position.y) > startY;
  }

  const dx = (feetPos.x + 0.5) - bot.entity.position.x;
  const dz = (feetPos.z + 0.5) - bot.entity.position.z;
  if (Math.hypot(dx, dz) > 0.18 && typeof bot.lookAt === 'function') {
    await bot.lookAt(new Vec3(feetPos.x + 0.5, bot.entity.position.y + 1.6, feetPos.z + 0.5), true).catch(() => {});
    bot.setControlState('forward', true);
    await bot.waitForTicks(2);
    bot.clearControlStates?.();
  }

  const belowPos = belowBlock.position || feetPos.offset(0, -1, 0);
  if (typeof bot.equip === 'function') {
    await bot.equip(scaffoldItem, 'hand').catch(() => {});
  }
  if (typeof bot.lookAt === 'function') {
    await bot.lookAt(belowPos.offset(0.5, 1, 0.5), true).catch(() => {});
  }
  bot.setControlState('jump', true);
  await bot.waitForTicks(4);
  await bot.placeBlock(belowBlock, new Vec3(0, 1, 0)).catch(() => {});
  bot.setControlState('jump', false);
  await bot.waitForTicks(5);

  const newY = Math.floor(bot.entity.position.y);
  if (newY <= feetPos.y) return newY > startY;
  return pillarUpRecursive(bot, startY, deadlineMs, 0, targetY);
}

/**
 * Climb vertically using 1x1 pillaring when underground pathfinding stalls or no pickaxe is carried
 * @param {object} bot Mineflayer bot instance
 * @param {number} [timeoutMs=24000] Maximum pillaring budget in milliseconds
 * @param {number} [targetY=SURFACE_PILLAR_Y] Altitude from which the climb stops once the bot is not shut in
 * @returns {Promise<boolean>} True if bot gained at least 1 block of altitude
 */
async function tryPillarUp(bot, timeoutMs = 24000, targetY = SURFACE_PILLAR_Y) {
  if (
    !bot.entity?.position ||
    bot.entity.isInWater ||
    typeof bot.blockAt !== 'function' ||
    typeof bot.dig !== 'function' ||
    typeof bot.placeBlock !== 'function' ||
    typeof bot.waitForTicks !== 'function' ||
    typeof bot.setControlState !== 'function'
  ) {
    return false;
  }
  // A block stacked inside a portal frame would prevent it from being lit
  if (isInsidePortalFrame(bot)) return false;
  const startY = Math.floor(bot.entity.position.y);
  bot.pathfinder?.setGoal?.(null);
  bot.clearControlStates?.();
  try {
    return await pillarUpRecursive(bot, startY, Date.now() + timeoutMs, 0, targetY);
  } finally {
    bot.clearControlStates?.();
  }
}

module.exports = {
  isDiggableObstacle,
  digWithTimeout,
  findAndDigEscapeRoute,
  climbOutOfHole,
  climbDown,
  tryPillarUp
};
