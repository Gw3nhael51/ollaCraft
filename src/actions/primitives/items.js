const { createResult } = require('./result');
const { withInventoryLock } = require('./lock');

const VALID_DESTINATIONS = ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand'];

const ALWAYS_EDIBLE_ITEMS = new Set([
  'golden_apple',
  'enchanted_golden_apple',
  'chorus_fruit',
  'milk_bucket',
  'honey_bottle',
  'potion',
  'splash_potion',
  'lingering_potion'
]);

/**
 * Retrieve the minecraft-data registry from the bot instance
 * @param {object} bot Mineflayer bot instance
 * @returns {object|null} Minecraft registry data
 */
function getRegistry(bot) {
  if (bot.registry) return bot.registry;
  try {
    const mcData = require('minecraft-data');
    return mcData(bot.version || '1.20.4');
  } catch {
    return null;
  }
}

/**
 * Resolve the inventory slot index corresponding to an equipment destination
 * @param {object} bot Mineflayer bot instance
 * @param {string} destination Destination slot name
 * @returns {number|null} Target inventory slot index
 */
function getDestinationSlot(bot, destination) {
  if (typeof bot.getEquipmentDestSlot === 'function') {
    try {
      const slot = bot.getEquipmentDestSlot(destination);
      if (typeof slot === 'number') return slot;
    } catch {
      return null;
    }
  }

  switch (destination) {
    case 'head': return 5;
    case 'torso': return 6;
    case 'legs': return 7;
    case 'feet': return 8;
    case 'off-hand': return 45;
    case 'hand': return bot.quickBarSlot === undefined ? 36 : 36 + bot.quickBarSlot;
    default: return null;
  }
}

/**
 * Check whether an item is currently equipped in the target destination
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Expected item name
 * @param {string} destination Destination slot name
 * @returns {boolean} True if the item is equipped there
 */
function isItemEquipped(bot, itemName, destination) {
  if (destination === 'hand' && bot.heldItem?.name === itemName) {
    return true;
  }

  const slot = getDestinationSlot(bot, destination);
  if (slot !== null && bot.inventory?.slots?.[slot]) {
    return bot.inventory.slots[slot].name === itemName;
  }

  if (bot.equipment?.[destination]) {
    return bot.equipment[destination].name === itemName;
  }

  return false;
}

/**
 * Count the total units of an item available in the bot inventory
 * @param {object} bot Mineflayer bot instance
 * @param {string|number} itemKey Item name or numeric identifier
 * @returns {number} Available count
 */
function countInventoryItem(bot, itemKey) {
  if (!bot.inventory?.items) return 0;
  return bot.inventory.items().reduce((total, item) => {
    if (item && (item.name === itemKey || item.type === itemKey)) {
      return total + (item.count || 1);
    }
    return total;
  }, 0);
}

/**
 * Check whether an item can be consumed based on minecraft-data food entries
 * @param {object|null} registry Minecraft registry data
 * @param {string} itemName Item name to test
 * @returns {boolean} True if the item is consumable
 */
function isConsumable(registry, itemName) {
  if (ALWAYS_EDIBLE_ITEMS.has(itemName)) return true;
  if (typeof itemName === 'string' && itemName.endsWith('_potion')) return true;
  if (registry?.foodsByName?.[itemName]) return true;

  const itemDef = registry?.itemsByName?.[itemName];
  return Boolean(itemDef && (itemDef.foodPoints !== undefined || itemDef.food !== undefined));
}

/**
 * Check whether an item can be consumed even when hunger is full
 * @param {string} itemName Item name
 * @returns {boolean} True if consumable at full hunger
 */
function isEdibleAtFullHunger(itemName) {
  if (ALWAYS_EDIBLE_ITEMS.has(itemName)) return true;
  return typeof itemName === 'string' && itemName.endsWith('_potion');
}

/**
 * Determine whether a recipe requires a 3x3 crafting table grid
 * @param {object} recipe Recipe instance
 * @returns {boolean} True if a crafting table is required
 */
function recipeRequiresTable(recipe) {
  if (recipe.requiresTable !== undefined) {
    return Boolean(recipe.requiresTable);
  }

  if (Array.isArray(recipe.inShape)) {
    if (recipe.inShape.length > 2) return true;
    if (recipe.inShape.some(row => Array.isArray(row) && row.length > 2)) return true;
  }

  return Array.isArray(recipe.ingredients) && recipe.ingredients.length > 4;
}

/**
 * Execute an asynchronous inventory action guarded by timeout and abort signal
 * @param {Function} actionFn Asynchronous action to execute
 * @param {object} guards Guard options
 * @param {number} guards.timeoutMs Maximum wait time in milliseconds
 * @param {AbortSignal} [guards.abortSignal] External abort signal
 * @param {string} guards.abortMessage Message on abort
 * @param {string} guards.timeoutMessage Message on timeout
 * @returns {Promise<{ ok: boolean, reason?: string, error?: string }>} Guarded execution outcome
 */
async function runItemOperationWithGuards(actionFn, guards) {
  const { timeoutMs, abortSignal, abortMessage, timeoutMessage } = guards;
  let timerId = null;
  let abortHandler = null;
  let isTimedOut = false;
  let isAborted = false;

  try {
    const racePromises = [actionFn()];

    if (abortSignal) {
      const abortPromise = new Promise((_, reject) => {
        abortHandler = () => {
          isAborted = true;
          reject(new Error(abortMessage));
        };
        abortSignal.addEventListener('abort', abortHandler, { once: true });
      });
      racePromises.push(abortPromise);
    }

    if (timeoutMs > 0) {
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          isTimedOut = true;
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      });
      racePromises.push(timeoutPromise);
    }

    await Promise.race(racePromises);
    return { ok: true };
  } catch (err) {
    if (isAborted || abortSignal?.aborted) {
      return { ok: false, reason: 'aborted', error: abortMessage };
    }
    if (isTimedOut) {
      return { ok: false, reason: 'timeout', error: timeoutMessage };
    }
    return { ok: false, reason: 'error', error: String(err?.message || err) };
  } finally {
    if (timerId) clearTimeout(timerId);
    if (abortSignal && abortHandler) abortSignal.removeEventListener('abort', abortHandler);
  }
}

/**
 * Equip the specified item into the target equipment slot
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Name of the item to equip
 * @param {string} [destination='hand'] Target slot ('hand', 'head', 'torso', 'legs', 'feet', 'off-hand')
 * @param {object} [options={}] Operation options
 * @param {number} [options.timeoutMs=0] Maximum wait time in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function equipItem(bot, itemName, destination = 'hand', options = {}) {
  if (!VALID_DESTINATIONS.includes(destination)) {
    return createResult(false, 'invalid_destination', { destination }, 'Destination slot is not recognized');
  }

  return withInventoryLock(bot, async () => {
    const timeoutMs = options.timeoutMs || 0;
    const abortSignal = options.abortSignal;

    if (abortSignal?.aborted) {
      if (isItemEquipped(bot, itemName, destination)) {
        return createResult(true, 'equipped', { itemName, destination }, null);
      }
      return createResult(false, 'aborted', { itemName, destination }, 'Equip operation aborted before start');
    }

    const item = bot.inventory?.items?.().find(i => i.name === itemName);
    if (!item) {
      if (isItemEquipped(bot, itemName, destination)) {
        return createResult(true, 'equipped', { itemName, destination }, null);
      }
      return createResult(false, 'missing_item', { itemName, destination }, 'Item not found in inventory');
    }

    const outcome = await runItemOperationWithGuards(
      async () => {
        if (typeof bot.equip !== 'function') {
          throw new TypeError('Bot does not support equip action');
        }
        await bot.equip(item, destination);
      },
      {
        timeoutMs,
        abortSignal,
        abortMessage: 'Equip operation aborted by caller',
        timeoutMessage: 'Equip operation timed out'
      }
    );

    if (isItemEquipped(bot, itemName, destination)) {
      return createResult(true, 'equipped', { itemName, destination }, null);
    }
    if (!outcome.ok) {
      return createResult(false, outcome.reason, { itemName, destination }, outcome.error);
    }
    return createResult(false, 'error', { itemName, destination }, 'Item was not found in destination slot after equip');
  });
}

/**
 * Check whether consuming food or drink modified the bot state
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Consumed item name
 * @param {object} before Initial state snapshot prior to consumption
 * @param {boolean} [includeSaturation=false] Include saturation delta in check
 * @returns {{ consumed: boolean, payload: object }} Verification outcome
 */
function checkConsumptionEffect(bot, itemName, before, includeSaturation = false) {
  const finalCount = countInventoryItem(bot, itemName);
  const finalFood = bot.food ?? before.food;
  const finalHealth = bot.health ?? before.health;
  const finalSaturation = bot.foodSaturation ?? before.saturation;

  const baseChanged = finalCount < before.count || finalFood > before.food || finalHealth > before.health;
  const consumed = Boolean(baseChanged || (includeSaturation && finalSaturation > before.saturation));

  return {
    consumed,
    payload: {
      itemName,
      consumedCount: before.count - finalCount,
      food: finalFood,
      health: finalHealth
    }
  };
}

/**
 * Consume food or drink from the bot inventory
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Food or drink item name
 * @param {object} [options={}] Operation options
 * @param {number} [options.timeoutMs=0] Maximum wait time in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function consumeItem(bot, itemName, options = {}) {
  return withInventoryLock(bot, async () => {
    const timeoutMs = options.timeoutMs || 0;
    const abortSignal = options.abortSignal;
    const registry = getRegistry(bot);

    if (abortSignal?.aborted) {
      return createResult(false, 'aborted', { itemName }, 'Consume operation aborted before start');
    }

    const initialCount = countInventoryItem(bot, itemName);
    if (initialCount <= 0) {
      return createResult(false, 'missing_item', { itemName }, 'Item not found in inventory');
    }

    if (!isConsumable(registry, itemName)) {
      return createResult(false, 'not_consumable', { itemName }, 'Item cannot be consumed as food or drink');
    }

    const currentFood = bot.food ?? 20;
    if (currentFood >= 20 && !isEdibleAtFullHunger(itemName)) {
      return createResult(false, 'not_hungry', { itemName, food: currentFood }, 'Bot hunger is full and item is not always edible');
    }

    const item = bot.inventory.items().find(i => i.name === itemName);
    if (typeof bot.equip === 'function') {
      try {
        await bot.equip(item, 'hand');
      } catch (err) {
        return createResult(false, 'error', { itemName }, `Failed to equip item to hand: ${err.message}`);
      }
    }

    const beforeState = {
      count: initialCount,
      food: currentFood,
      health: bot.health ?? 20,
      saturation: bot.foodSaturation ?? 0
    };

    const outcome = await runItemOperationWithGuards(
      async () => {
        if (typeof bot.consume !== 'function') {
          throw new TypeError('Bot does not support consume action');
        }
        await bot.consume();
      },
      {
        timeoutMs,
        abortSignal,
        abortMessage: 'Consume operation aborted by caller',
        timeoutMessage: 'Consume operation timed out'
      }
    );

    const effect = checkConsumptionEffect(bot, itemName, beforeState, outcome.ok);
    if (effect.consumed) {
      return createResult(true, 'consumed', effect.payload, null);
    }
    if (!outcome.ok) {
      return createResult(false, outcome.reason, { itemName }, outcome.error);
    }
    return createResult(false, 'error', { itemName }, 'Item state was not modified after consumption');
  });
}

/**
 * Count the carried quantity of a recipe output item
 * @param {object} bot Mineflayer bot instance
 * @param {string|null} resultName Output item name
 * @param {number|undefined} resultId Numeric output item identifier
 * @returns {number} Quantity in inventory
 */
function countRecipeResultItem(bot, resultName, resultId) {
  if (resultName) return countInventoryItem(bot, resultName);
  if (resultId !== undefined) return countInventoryItem(bot, resultId);
  return 0;
}

/**
 * Validate crafting table presence and reachability when required by a recipe
 * @param {object} bot Mineflayer bot instance
 * @param {object} recipe Recipe to validate
 * @param {object|null} tableBlock Provided crafting table block
 * @returns {object|null} Error result or null when valid
 */
function validateCraftingTableAccess(bot, recipe, tableBlock) {
  if (!recipeRequiresTable(recipe)) return null;
  if (!tableBlock || tableBlock.name !== 'crafting_table') {
    return createResult(false, 'missing_table', null, 'Crafting table required for 3x3 recipe');
  }

  const botPos = bot.entity?.position;
  const tablePos = tableBlock.position;
  if (!botPos || !tablePos) return null;

  const distance = typeof botPos.distanceTo === 'function'
    ? botPos.distanceTo(tablePos)
    : Math.hypot(botPos.x - tablePos.x, botPos.y - tablePos.y, botPos.z - tablePos.z);

  if (distance > 4.5) {
    return createResult(false, 'out_of_reach', { distance, maxDistance: 4.5 }, 'Crafting table is out of reach');
  }
  return null;
}

/**
 * Verify that all ingredients required by the recipe delta are in inventory
 * @param {object} bot Mineflayer bot instance
 * @param {object} recipe Recipe to validate
 * @param {number} count Number of craft operations
 * @param {object|null} registry Minecraft registry data
 * @returns {object|null} Error result on missing ingredient or null
 */
function validateRecipeIngredients(bot, recipe, count, registry) {
  if (!Array.isArray(recipe.delta)) return null;

  for (const ingredient of recipe.delta) {
    if (ingredient.count >= 0) continue;
    const required = Math.abs(ingredient.count) * count;
    const key = ingredient.id === undefined ? ingredient.name : ingredient.id;
    const available = countInventoryItem(bot, key);
    if (available < required) {
      const ingredientName = registry?.items?.[ingredient.id]?.name || ingredient.name || String(ingredient.id);
      return createResult(false, 'missing_ingredients', {
        ingredient: ingredientName,
        required,
        available
      }, `Insufficient ingredient: ${ingredientName}`);
    }
  }
  return null;
}

/**
 * Craft a recipe using a placed crafting table or the player 2x2 inventory grid
 * @param {object} bot Mineflayer bot instance
 * @param {object} recipe Recipe instance from registry
 * @param {number} [count=1] Number of craft operations
 * @param {object|null} [tableBlock=null] Placed crafting table block for 3x3 recipes
 * @param {object} [options={}] Operation options
 * @param {number} [options.timeoutMs=0] Maximum wait time in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function craftRecipe(bot, recipe, count = 1, tableBlock = null, options = {}) {
  if (!recipe || typeof recipe !== 'object') {
    return createResult(false, 'invalid_recipe', null, 'Recipe object is invalid or null');
  }

  if (!Number.isInteger(count) || count <= 0) {
    return createResult(false, 'invalid_recipe', { count }, 'Craft count must be a positive integer');
  }

  return withInventoryLock(bot, async () => {
    const timeoutMs = options.timeoutMs || 0;
    const abortSignal = options.abortSignal;
    const registry = getRegistry(bot);

    if (abortSignal?.aborted) {
      return createResult(false, 'aborted', null, 'Craft operation aborted before start');
    }

    const tableError = validateCraftingTableAccess(bot, recipe, tableBlock);
    if (tableError) return tableError;

    const ingredientError = validateRecipeIngredients(bot, recipe, count, registry);
    if (ingredientError) return ingredientError;

    const resultId = recipe.result?.id;
    const fallbackResultName = typeof recipe.result?.name === 'string' ? recipe.result.name : null;
    const resultName = registry?.items?.[resultId]?.name || fallbackResultName;
    const resultPerCraft = recipe.result?.count || 1;
    const expectedOutputCount = resultPerCraft * count;

    const initialResultCount = countRecipeResultItem(bot, resultName, resultId);
    const emptySlots = bot.inventory?.slots ? bot.inventory.slots.slice(9, 45).filter(s => s === null).length : 0;
    if (emptySlots === 0 && initialResultCount === 0) {
      return createResult(false, 'inventory_full', null, 'Inventory has no free slots to receive crafted output');
    }

    const outcome = await runItemOperationWithGuards(
      async () => {
        if (typeof bot.craft !== 'function') {
          throw new TypeError('Bot does not support craft action');
        }
        await bot.craft(recipe, count, tableBlock);
      },
      {
        timeoutMs,
        abortSignal,
        abortMessage: 'Craft operation aborted by caller',
        timeoutMessage: 'Craft operation timed out'
      }
    );

    const finalResultCount = countRecipeResultItem(bot, resultName, resultId);
    const gainedCount = finalResultCount - initialResultCount;

    if (gainedCount > 0) {
      return createResult(true, 'crafted', {
        item: resultName || resultId,
        count,
        gainedCount,
        expectedCount: expectedOutputCount
      }, null);
    }
    if (!outcome.ok) {
      return createResult(false, outcome.reason, null, outcome.error);
    }
    return createResult(false, 'error', null, 'No crafted items were added to inventory after crafting');
  });
}

/**
 * Toss an item stack from inventory onto the ground
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Name of the item to drop
 * @param {number} [count=1] Quantity to drop
 * @param {object} [options={}] Operation options
 * @param {number} [options.timeoutMs=0] Maximum wait time in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function dropItem(bot, itemName, count = 1, options = {}) {
  if (!Number.isInteger(count) || count <= 0) {
    return createResult(false, 'invalid_count', { count }, 'Drop count must be a positive integer');
  }

  return withInventoryLock(bot, async () => {
    const timeoutMs = options.timeoutMs || 0;
    const abortSignal = options.abortSignal;

    if (abortSignal?.aborted) {
      return createResult(false, 'aborted', { itemName, count }, 'Drop operation aborted before start');
    }

    const initialCount = countInventoryItem(bot, itemName);
    if (initialCount < count) {
      return createResult(false, 'missing_item', {
        itemName,
        required: count,
        available: initialCount
      }, 'Insufficient item quantity in inventory to drop');
    }

    const item = bot.inventory.items().find(i => i.name === itemName);

    const outcome = await runItemOperationWithGuards(
      async () => {
        if (typeof bot.toss === 'function') {
          await bot.toss(item.type, null, count);
          return;
        }
        if (typeof bot.tossStack === 'function') {
          await bot.tossStack(item);
          return;
        }
        throw new TypeError('Bot does not support toss action');
      },
      {
        timeoutMs,
        abortSignal,
        abortMessage: 'Drop operation aborted by caller',
        timeoutMessage: 'Drop operation timed out'
      }
    );

    const finalCount = countInventoryItem(bot, itemName);
    const droppedCount = initialCount - finalCount;

    if (droppedCount === count) {
      return createResult(true, 'dropped', { itemName, droppedCount }, null);
    }
    if (!outcome.ok) {
      return createResult(false, outcome.reason, { itemName, count }, outcome.error);
    }
    return createResult(false, 'error', {
      itemName,
      droppedCount,
      expectedCount: count
    }, 'Inventory reduction did not match requested drop count');
  });
}

module.exports = {
  VALID_DESTINATIONS,
  equipItem,
  consumeItem,
  craftRecipe,
  dropItem
};
