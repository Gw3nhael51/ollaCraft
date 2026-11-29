const { goals } = require('mineflayer-pathfinder');
const { countItem, isBed, isWool, isWoodLog, isPlanks } = require('../../../perception/inventory');
const { isPositionSafeForLoot } = require('../combat/combat');

const PICKUP_SEARCH_RADIUS = 16;
const PICKUP_MAX_VERTICAL_DELTA = 6;
const PICKUP_TIMEOUT_MS = 8000;
const UNREACHABLE_DROP_TTL_MS = 2 * 60 * 1000;

const ALWAYS_IMPORTANT_ITEMS = new Set([
  'raw_iron', 'iron_ingot', 'iron_block',
  'diamond', 'diamond_block',
  'raw_gold', 'gold_ingot',
  'obsidian', 'flint', 'coal', 'charcoal',
  'blaze_rod', 'blaze_powder',
  'ender_pearl', 'ender_eye',
  'netherite_ingot', 'ancient_debris',
  'string', 'feather', 'arrow', 'bow',
  'bucket', 'water_bucket', 'lava_bucket', 'flint_and_steel'
]);

const GOOD_FOOD_ITEMS = new Set([
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'bread', 'golden_apple', 'enchanted_golden_apple', 'golden_carrot', 'baked_potato',
  'apple', 'beef', 'porkchop', 'mutton', 'chicken'
]);

const TIERED_EQUIPMENT = [
  ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  ['wooden_sword', 'stone_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'],
  ['wooden_axe', 'stone_axe', 'iron_axe', 'diamond_axe', 'netherite_axe'],
  ['leather_helmet', 'golden_helmet', 'chainmail_helmet', 'iron_helmet', 'diamond_helmet', 'netherite_helmet'],
  ['leather_chestplate', 'golden_chestplate', 'chainmail_chestplate', 'iron_chestplate', 'diamond_chestplate', 'netherite_chestplate'],
  ['leather_leggings', 'golden_leggings', 'chainmail_leggings', 'iron_leggings', 'diamond_leggings', 'netherite_leggings'],
  ['leather_boots', 'golden_boots', 'chainmail_boots', 'iron_boots', 'diamond_boots', 'netherite_boots']
];

const unreachableDrops = new Map();

/**
 * Mark a dropped item entity as temporarily unreachable so the bot ignores it for two minutes
 * @param {object} entity Dropped item entity
 * @param {number} [now=Date.now()] Current timestamp in milliseconds
 */
function markUnreachableDrop(entity, now = Date.now()) {
  if (entity?.id === undefined) return;
  unreachableDrops.set(entity.id, now + UNREACHABLE_DROP_TTL_MS);
}

/**
 * Check whether a dropped item entity is still inside its unreachable cooldown window
 * @param {object} entity Dropped item entity
 * @param {number} [now=Date.now()] Current timestamp in milliseconds
 * @returns {boolean} True when the entity should be skipped
 */
function isUnreachableDrop(entity, now = Date.now()) {
  const expiresAt = unreachableDrops.get(entity?.id);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    unreachableDrops.delete(entity.id);
    return false;
  }
  return true;
}

/**
 * Clear the unreachable drop blacklist (used by tests and cleanup hooks)
 */
function clearUnreachableDrops() {
  unreachableDrops.clear();
}

/**
 * Resolve the canonical item name held inside a Mineflayer dropped item entity
 * @param {object} bot Mineflayer bot instance
 * @param {object} entity Candidate item entity
 * @returns {string|null} Lowercase item name or null when unknown
 */
function getDroppedItemName(bot, entity) {
  if (!entity) return null;
  const fromGetter = typeof entity.getDroppedItem === 'function' ? entity.getDroppedItem()?.name : null;
  if (typeof fromGetter === 'string' && fromGetter.trim()) {
    return fromGetter.toLowerCase().trim();
  }
  // Vanilla 1.20 item stack sits at metadata index 8 when getDroppedItem() is absent
  const metaItem = entity.metadata?.[8];
  const itemId = metaItem?.itemId;
  const fromRegistry = Number.isInteger(itemId) ? bot?.registry?.items?.[itemId]?.name : null;
  return typeof fromRegistry === 'string' && fromRegistry.trim() ? fromRegistry.toLowerCase().trim() : null;
}

/**
 * Check whether picking up an item can fit into an empty slot or merge into a partial stack
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Canonical item name
 * @returns {boolean} True if inventory has space for the item
 */
function canFitDroppedItem(bot, itemName) {
  if (typeof bot?.inventory?.emptySlotCount !== 'function') return true;
  if (bot.inventory.emptySlotCount() > 0) return true;

  const carried = typeof bot.inventory.items === 'function'
    ? bot.inventory.items()
    : (bot.inventory.slots || []).filter(Boolean);
  const maxStack = bot?.registry?.itemsByName?.[itemName]?.stackSize || 64;
  return carried.some(item => item?.name === itemName && (item.count || 0) < (item.stackSize || maxStack));
}

/**
 * Evaluate whether a candidate tool or armor piece is a strict upgrade over owned gear
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Candidate equipment item name
 * @returns {boolean|null} True for an upgrade, false for equal/worse gear, or null when not tiered gear
 */
function isUpgradeGear(bot, itemName) {
  for (const tiers of TIERED_EQUIPMENT) {
    const candidateIdx = tiers.indexOf(itemName);
    if (candidateIdx === -1) continue;

    let highestOwned = -1;
    for (let i = 0; i < tiers.length; i++) {
      if (countItem(bot, tiers[i]) > 0) {
        highestOwned = i;
      }
    }
    return candidateIdx > highestOwned;
  }
  return null;
}

/**
 * Determine whether a dropped item is valuable for the autonomous run or current objective
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string} itemName Canonical item name
 * @returns {boolean} True if the item should be picked up
 */
function isImportantDroppedItem(bot, state, itemName) {
  if (!itemName || !canFitDroppedItem(bot, itemName)) return false;

  const obj = typeof state?.currentObjective === 'string' ? state.currentObjective.toLowerCase().trim() : '';
  if (obj) {
    if (itemName === obj) return true;
    if ((obj === 'bed' || obj === 'end_bed') && (isBed(itemName) || (isWool(itemName) && countItem(bot, 'bed') === 0 && countItem(bot, 'wool') < 3))) {
      return true;
    }
    if (obj === 'log' && isWoodLog(itemName)) return true;
    if (obj === 'planks' && isPlanks(itemName)) return true;
  }

  const gearUpgrade = isUpgradeGear(bot, itemName);
  if (gearUpgrade !== null) return gearUpgrade;

  if (itemName === 'crafting_table' || itemName === 'furnace' || itemName === 'shield') {
    return countItem(bot, itemName) === 0;
  }
  if (isBed(itemName)) {
    return countItem(bot, 'bed') === 0;
  }
  if (isWool(itemName)) {
    return countItem(bot, 'bed') === 0 && countItem(bot, 'wool') < 3;
  }
  if (itemName === 'torch') {
    return countItem(bot, 'torch') < 16;
  }
  if (isWoodLog(itemName) || isPlanks(itemName)) {
    return countItem(bot, 'log') < 4 && countItem(bot, 'planks') < 8;
  }

  if (ALWAYS_IMPORTANT_ITEMS.has(itemName)) return true;

  if (GOOD_FOOD_ITEMS.has(itemName)) {
    let totalFood = 0;
    for (const foodName of GOOD_FOOD_ITEMS) {
      totalFood += countItem(bot, foodName);
    }
    return totalFood < 16;
  }

  return false;
}

/**
 * Find the highest-priority safe important item drop near the bot
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {object} [options={}] Search options
 * @param {string|null} [options.targetName=null] Optional preferred item name
 * @param {number} [options.maxDistance=PICKUP_SEARCH_RADIUS] Maximum horizontal/3D distance
 * @returns {{ entity: object, itemName: string, distance: number }|null} Best drop candidate or null
 */
function findImportantDrop(bot, state, options = {}) {
  const origin = bot?.entity?.position;
  if (!origin || !bot?.entities) return null;

  const maxDistance = options.maxDistance ?? PICKUP_SEARCH_RADIUS;
  const preferred = typeof options.targetName === 'string' && options.targetName !== 'none'
    ? options.targetName.toLowerCase().trim()
    : null;
  const currentObj = typeof state?.currentObjective === 'string' ? state.currentObjective.toLowerCase().trim() : '';
  const now = Date.now();

  let best = null;
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity.name !== 'item' || entity.isValid === false || !entity.position) continue;
    if (isUnreachableDrop(entity, now)) continue;
    if (Math.abs(entity.position.y - origin.y) > PICKUP_MAX_VERTICAL_DELTA) continue;

    const distance = Math.hypot(entity.position.x - origin.x, entity.position.y - origin.y, entity.position.z - origin.z);
    if (distance > maxDistance) continue;
    if (!isPositionSafeForLoot(bot, entity.position)) continue;

    const itemName = getDroppedItemName(bot, entity);
    if (!itemName) continue;
    if (preferred && itemName !== preferred && !isImportantDroppedItem(bot, state, itemName)) continue;
    if (!preferred && !isImportantDroppedItem(bot, state, itemName)) continue;

    const priorityTier = (preferred && itemName === preferred) || (currentObj && itemName === currentObj) ? 0 : 1;
    if (
      !best ||
      priorityTier < best.priorityTier ||
      (priorityTier === best.priorityTier && distance < best.distance)
    ) {
      best = { entity, itemName, distance, priorityTier };
    }
  }

  return best ? { entity: best.entity, itemName: best.itemName, distance: best.distance } : null;
}

/**
 * Walk onto a nearby important dropped item to collect it
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string|null} [targetName=null] Optional target item name
 * @returns {Promise<{ success: boolean, message: string }>} Pickup attempt result
 */
async function skillPickup(bot, state, targetName = null) {
  let drop = findImportantDrop(bot, state, { targetName });
  if (!drop && targetName && targetName !== 'none') {
    drop = findImportantDrop(bot, state);
  }
  if (!drop) {
    return { success: false, message: 'No important dropped item within reach.' };
  }

  const { entity, itemName } = drop;
  const beforeCount = countItem(bot, itemName);
  const pos = entity.position;
  const goal = goals.GoalBlock
    ? new goals.GoalBlock(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
    : new goals.GoalNear(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z), 0);

  let timer = null;
  try {
    console.log(`[PICKUP] Collecting '${itemName}' on ground at (${Math.floor(pos.x)}, ${Math.floor(pos.y)}, ${Math.floor(pos.z)})...`);
    const gotoPromise = Promise.resolve(bot.pathfinder.goto(goal));
    gotoPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Pickup movement timeout')), PICKUP_TIMEOUT_MS);
    });
    await Promise.race([gotoPromise, timeoutPromise]);
    if (typeof bot.waitForTicks === 'function') {
      await bot.waitForTicks(4);
    }
  } catch {
    // Verify post-move pickup state below even if pathfinder stopped short
  } finally {
    if (timer) clearTimeout(timer);
    bot.pathfinder?.setGoal?.(null);
    bot.clearControlStates?.();
  }

  const collected =
    countItem(bot, itemName) > beforeCount ||
    entity.isValid === false ||
    !bot.entities?.[entity.id];

  if (collected) {
    return { success: true, message: `Picked up '${itemName}' from the ground.` };
  }

  markUnreachableDrop(entity);
  return { success: false, message: `Could not pick up '${itemName}' (unreachable or blocked).` };
}

module.exports = {
  skillPickup,
  findImportantDrop,
  isImportantDroppedItem,
  getDroppedItemName,
  canFitDroppedItem,
  markUnreachableDrop,
  clearUnreachableDrops,
  PICKUP_SEARCH_RADIUS
};
