const config = require('../infrastructure/config');
const { createResult } = require('../actions/primitives/result');
const { VALID_DESTINATIONS } = require('../actions/primitives/items');
const {
  countItem,
  isQuestDone,
  isWoodLog,
  isPlanks
} = require('../perception/inventory');
const { scanNearbyEntities } = require('../perception/environment');
const { resolveDynamicValues } = require('./schema');

const EVALUATION_STATUSES = Object.freeze([
  'achieved',
  'partially_achieved',
  'not_achieved',
  'inconclusive'
]);

const RESOURCE_SHORTAGE_REASONS = Object.freeze(new Set([
  'missing_item',
  'missing_ingredients',
  'missing_table',
  'preconditions_failed',
  'not_a_container',
  'no_fuel',
  'no_input'
]));

const MINED_BLOCK_TO_DROP = Object.freeze({
  stone: 'cobblestone',
  deepslate: 'cobbled_deepslate',
  coal_ore: 'coal',
  deepslate_coal_ore: 'coal',
  iron_ore: 'raw_iron',
  deepslate_iron_ore: 'raw_iron',
  gold_ore: 'raw_gold',
  deepslate_gold_ore: 'raw_gold',
  copper_ore: 'raw_copper',
  deepslate_copper_ore: 'raw_copper',
  diamond_ore: 'diamond',
  deepslate_diamond_ore: 'diamond',
  emerald_ore: 'emerald',
  deepslate_emerald_ore: 'emerald',
  lapis_ore: 'lapis_lazuli',
  deepslate_lapis_ore: 'lapis_lazuli',
  redstone_ore: 'redstone',
  deepslate_redstone_ore: 'redstone'
});

/**
 * Compare two values using a relational or equality operator
 * @param {any} actual Observed value
 * @param {any} expected Expected value
 * @param {string} [operator='gte'] Comparison operator
 * @returns {boolean} True when the condition is satisfied
 */
function compareValues(actual, expected, operator = 'gte') {
  switch (operator) {
    case 'eq':
    case '==':
      return actual === expected;
    case 'not_eq':
    case '!=':
      return actual !== expected;
    case 'gt':
    case '>':
      return Number(actual) > Number(expected);
    case 'gte':
    case '>=':
    case 'has':
      return Number(actual) >= Number(expected);
    case 'lt':
    case '<':
      return Number(actual) < Number(expected);
    case 'lte':
    case '<=':
      return Number(actual) <= Number(expected);
    default:
      return actual === expected;
  }
}

/**
 * Check whether the bot inventory perception is available
 * @param {object} bot Mineflayer bot instance
 * @returns {boolean} True when inventory is observable
 */
function isInventoryObservable(bot) {
  if (!bot?.inventory) return false;
  return (
    typeof bot.inventory.items === 'function' ||
    Array.isArray(bot.inventory.items) ||
    Array.isArray(bot.inventory.slots)
  );
}

/**
 * Extract the list of items from the bot inventory
 * @param {object} bot Mineflayer bot instance
 * @returns {Array<object>} List of items currently in the inventory
 */
function extractInventoryItemsList(bot) {
  if (typeof bot.inventory.items === 'function') {
    return bot.inventory.items();
  }
  return Array.isArray(bot.inventory.items) ? bot.inventory.items : [];
}

/**
 * Count total units of an item in the inventory using existing perception
 * @param {object} bot Mineflayer bot instance
 * @param {string|number} itemName Canonical item name or identifier
 * @returns {number} Total quantity present in the inventory
 */
function getInventoryItemCount(bot, itemName) {
  if (!isInventoryObservable(bot) || itemName === undefined || itemName === null) {
    return 0;
  }

  let perceptionCount = 0;
  if (typeof itemName === 'string') {
    perceptionCount = countItem(bot, itemName);
  }

  const items = extractInventoryItemsList(bot);

  let directCount = 0;
  const cleanName = typeof itemName === 'string' ? itemName.toLowerCase().trim() : null;
  for (const item of items) {
    if (!item) continue;
    const matchesDirect = item.name === itemName || String(item.type) === String(itemName);
    const matchesLog = cleanName && isWoodLog(cleanName) && cleanName === 'log' && isWoodLog(item.name);
    const matchesPlank = cleanName && isPlanks(cleanName) && cleanName === 'planks' && isPlanks(item.name);
    if (matchesDirect || matchesLog || matchesPlank) {
      directCount += (typeof item.count === 'number' ? item.count : 1);
    }
  }

  return Math.max(perceptionCount, directCount);
}

/**
 * Compute Euclidean distance between two 3D positions
 * @param {object} posA First coordinate
 * @param {object} posB Second coordinate
 * @returns {number} Euclidean distance
 */
function getDistance(posA, posB) {
  if (!posA || !posB) return Infinity;
  const dx = (posA.x ?? 0) - (posB.x ?? 0);
  const dy = (posA.y ?? 0) - (posB.y ?? 0);
  const dz = (posA.z ?? 0) - (posB.z ?? 0);
  return Math.hypot(dx, dy, dz);
}

/**
 * Resolve the inventory slot index matching an equipment destination
 * @param {object} bot Mineflayer bot instance
 * @param {string} destination Target slot ('hand', 'head', 'torso', 'legs', 'feet', 'off-hand')
 * @returns {number|null} Slot index or null
 */
function resolveEquipmentSlot(bot, destination) {
  if (typeof bot?.getEquipmentDestSlot === 'function') {
    try {
      const slot = bot.getEquipmentDestSlot(destination);
      if (typeof slot === 'number') return slot;
    } catch (error) {
      if (!error) return null;
    }
  }

  switch (destination) {
    case 'head': return 5;
    case 'torso': return 6;
    case 'legs': return 7;
    case 'feet': return 8;
    case 'off-hand': return 45;
    case 'hand': return bot?.quickBarSlot !== undefined ? 36 + bot.quickBarSlot : 36;
    default: return null;
  }
}

/**
 * Observe the item currently equipped in a specific bot equipment slot
 * @param {object} bot Mineflayer bot instance
 * @param {string} [destination='hand'] Equipment slot destination
 * @returns {{ observable: boolean, itemName: string|null }} Observed equipment state
 */
function observeEquippedItem(bot, destination = 'hand') {
  if (!bot || typeof bot !== 'object') {
    return { observable: false, itemName: null };
  }

  if (!VALID_DESTINATIONS.includes(destination)) {
    return { observable: false, itemName: null };
  }

  const hasEquipmentSource = Boolean(
    bot.heldItem !== undefined ||
    bot.equipment ||
    Array.isArray(bot.inventory?.slots)
  );

  if (!hasEquipmentSource) {
    return { observable: false, itemName: null };
  }

  if (destination === 'hand' && bot.heldItem !== undefined) {
    return { observable: true, itemName: bot.heldItem ? bot.heldItem.name : null };
  }

  const slotIndex = resolveEquipmentSlot(bot, destination);
  if (slotIndex !== null && Array.isArray(bot.inventory?.slots)) {
    const slotItem = bot.inventory.slots[slotIndex];
    if (slotItem) {
      return { observable: true, itemName: slotItem.name || null };
    }
  }

  if (bot.equipment && Object.hasOwn(bot.equipment, destination)) {
    const eqItem = bot.equipment[destination];
    return { observable: true, itemName: eqItem ? eqItem.name : null };
  }

  return { observable: true, itemName: null };
}

/**
 * Evaluate an assertion checking item presence and quantity in the inventory
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateInventoryItem(bot, assertion) {
  const itemName = assertion.item || assertion.itemName;
  const expectedCount = assertion.count ?? assertion.expected ?? 1;
  const operator = assertion.operator || 'gte';

  if (typeof itemName !== 'string' || itemName.trim().length === 0) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedCount,
      operator,
      message: "Unverifiable inventory assertion: missing valid 'item' identifier"
    };
  }

  if (!isInventoryObservable(bot)) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedCount,
      operator,
      message: `Inventory observation unavailable for item '${itemName}'`
    };
  }

  const actualCount = getInventoryItemCount(bot, itemName);
  const passed = compareValues(actualCount, expectedCount, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualCount,
    expected: expectedCount,
    operator,
    message: passed ? null : `Expected inventory '${itemName}' ${operator} ${expectedCount}, but found ${actualCount}`
  };
}

/**
 * Evaluate an assertion checking whether an item is equipped in a specific slot
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateEquippedItem(bot, assertion) {
  const expectedItem = assertion.item || assertion.itemName || assertion.expected;
  const destination = assertion.destination || assertion.slot || 'hand';
  const operator = assertion.operator || 'eq';

  if (typeof expectedItem !== 'string' || expectedItem.trim().length === 0) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedItem || null,
      operator,
      message: "Unverifiable equipment assertion: missing valid 'item' identifier"
    };
  }

  const observation = observeEquippedItem(bot, destination);
  if (!observation.observable) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedItem,
      operator,
      message: `Equipment observation unavailable for destination '${destination}'`
    };
  }

  const actualItem = observation.itemName;
  const passed = compareValues(actualItem, expectedItem, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualItem,
    expected: expectedItem,
    operator,
    message: passed
      ? null
      : `Expected '${expectedItem}' equipped in '${destination}' (${operator}), but found '${actualItem || 'none'}'`
  };
}

/**
 * Evaluate an assertion checking block state at given world coordinates
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateBlockState(bot, assertion) {
  const position = assertion.position;
  const expectedBlock = assertion.block || assertion.blockName || assertion.expected;
  const operator = assertion.operator || 'eq';

  if (!position || typeof position.x !== 'number' || typeof position.y !== 'number' || typeof position.z !== 'number') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedBlock || null,
      operator,
      message: "Unverifiable block assertion: missing valid 'position' coordinates"
    };
  }

  if (!expectedBlock || (typeof expectedBlock !== 'string' && !Array.isArray(expectedBlock))) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedBlock || null,
      operator,
      message: "Unverifiable block assertion: missing valid expected 'block' name"
    };
  }

  if (!bot || typeof bot.blockAt !== 'function') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedBlock,
      operator,
      message: `World block observation unavailable at (${position.x},${position.y},${position.z})`
    };
  }

  const block = bot.blockAt(position);
  if (!block || typeof block.name !== 'string') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedBlock,
      operator,
      message: `Block state unknown at (${position.x},${position.y},${position.z}): chunk unloaded or block null`
    };
  }

  const actualBlock = block.name;
  const passed = Array.isArray(expectedBlock)
    ? expectedBlock.includes(actualBlock)
    : compareValues(actualBlock, expectedBlock, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualBlock,
    expected: expectedBlock,
    operator,
    message: passed
      ? null
      : `Expected block at (${position.x},${position.y},${position.z}) ${operator} '${expectedBlock}', but found '${actualBlock}'`
  };
}

/**
 * Extract the list of items in an open or remembered container
 * @param {object} bot Mineflayer bot instance
 * @param {object} [context={}] Execution context
 * @returns {{ observable: boolean, items: Array<object> }} Observed container contents
 */
function observeContainerItems(bot, context = {}) {
  const windowObj = bot?.currentWindow || context?.containerWindow || bot?.lastOpenedContainer || null;
  if (!windowObj || typeof windowObj !== 'object') {
    return { observable: false, items: [] };
  }

  if (typeof windowObj.containerItems === 'function') {
    return { observable: true, items: windowObj.containerItems().filter(Boolean) };
  }

  if (typeof windowObj.items === 'function') {
    return { observable: true, items: windowObj.items().filter(Boolean) };
  }

  if (Array.isArray(windowObj.slots)) {
    const containerSlotLimit = typeof windowObj.inventoryStart === 'number'
      ? windowObj.inventoryStart
      : Math.max(0, windowObj.slots.length - 36);
    const items = (containerSlotLimit > 0 ? windowObj.slots.slice(0, containerSlotLimit) : windowObj.slots).filter(Boolean);
    return { observable: true, items };
  }

  return { observable: false, items: [] };
}

/**
 * Evaluate an assertion checking the contents of a Minecraft container
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @param {object} [context={}] Execution context
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateContainerItem(bot, assertion, context = {}) {
  const itemName = assertion.item || assertion.itemName;
  const expectedCount = assertion.count ?? assertion.expected ?? 1;
  const operator = assertion.operator || 'gte';

  if (typeof itemName !== 'string' || itemName.trim().length === 0) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedCount,
      operator,
      message: "Unverifiable container assertion: missing valid 'item' identifier"
    };
  }

  const containerObs = observeContainerItems(bot, context);
  if (!containerObs.observable) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedCount,
      operator,
      message: `Container observation unavailable for item '${itemName}'`
    };
  }

  const actualCount = containerObs.items.reduce((sum, item) => {
    if (item && (item.name === itemName || String(item.type) === String(itemName))) {
      return sum + (typeof item.count === 'number' ? item.count : 1);
    }
    return sum;
  }, 0);

  const passed = compareValues(actualCount, expectedCount, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualCount,
    expected: expectedCount,
    operator,
    message: passed
      ? null
      : `Expected container '${itemName}' ${operator} ${expectedCount}, but found ${actualCount}`
  };
}

/**
 * Evaluate an assertion checking entity state or defeat in the world
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateEntityState(bot, assertion) {
  const entityId = assertion.entityId ?? assertion.id;
  const entityName = assertion.entity || assertion.entityName || assertion.name || assertion.target;
  const fallbackRadius = typeof assertion.maxDistance === 'number' ? assertion.maxDistance : 32;
  const radius = typeof assertion.radius === 'number' ? assertion.radius : fallbackRadius;
  const fallbackState = assertion.state || (assertion.expected ?? 'eliminated');
  const expectedState = assertion.type === 'entity_eliminated' ? 'eliminated' : fallbackState;

  if (entityId === undefined && (typeof entityName !== 'string' || entityName.trim().length === 0)) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedState,
      operator: assertion.operator || 'eq',
      message: "Unverifiable entity assertion: missing 'entityId' or 'entity' name"
    };
  }

  if (!bot?.entities || typeof bot.entities !== 'object') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: expectedState,
      operator: assertion.operator || 'eq',
      message: 'Entity observation unavailable: bot.entities is missing'
    };
  }

  if (entityId !== undefined) {
    const entity = bot.entities[entityId];
    const isAlive = Boolean(
      entity &&
      entity.isValid !== false &&
      (entity.health === undefined || entity.health > 0)
    );
    const actualState = isAlive ? 'alive' : 'eliminated';
    const aliveOrRawState = (expectedState === 'present' || expectedState === true) ? 'alive' : expectedState;
    const normalizedExpected = (expectedState === 'dead' || expectedState === 'absent' || expectedState === false)
      ? 'eliminated'
      : aliveOrRawState;
    const passed = actualState === normalizedExpected;

    return {
      passed,
      status: passed ? 'verified' : 'failed',
      verifiable: true,
      actual: actualState,
      expected: normalizedExpected,
      operator: 'eq',
      message: passed
        ? null
        : `Expected entity '${entityId}' state to be '${normalizedExpected}', but observed '${actualState}'`
    };
  }

  const cleanName = entityName.toLowerCase().trim();
  let aliveCount = 0;

  if (bot.entity?.position && typeof bot.entity.position.distanceTo === 'function') {
    const nearbyCounts = scanNearbyEntities(bot, radius);
    aliveCount = nearbyCounts[cleanName] || 0;
  }

  if (aliveCount === 0) {
    for (const id of Object.keys(bot.entities)) {
      const entity = bot.entities[id];
      if (!entity || entity === bot.entity) continue;
      const matchesName = String(entity.name || entity.username || '').toLowerCase() === cleanName;
      if (!matchesName) continue;
      if (entity.isValid === false || (entity.health !== undefined && entity.health <= 0)) continue;
      const dist = bot.entity?.position && entity.position
        ? getDistance(bot.entity.position, entity.position)
        : 0;
      if (dist <= radius) {
        aliveCount++;
      }
    }
  }

  if (typeof assertion.count === 'number') {
    const operator = assertion.operator || 'eq';
    const passed = compareValues(aliveCount, assertion.count, operator);
    return {
      passed,
      status: passed ? 'verified' : 'failed',
      verifiable: true,
      actual: aliveCount,
      expected: assertion.count,
      operator,
      message: passed
        ? null
        : `Expected living entity '${cleanName}' count ${operator} ${assertion.count}, but found ${aliveCount}`
    };
  }

  const expectsEliminated = expectedState === 'eliminated' || expectedState === 'dead' || expectedState === 'absent' || expectedState === 0;
  const passed = expectsEliminated ? aliveCount === 0 : aliveCount > 0;
  const actualState = aliveCount === 0 ? 'eliminated' : 'alive';
  const expectedLabel = expectsEliminated ? 'eliminated' : 'alive';

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualState,
    expected: expectedLabel,
    operator: 'eq',
    message: passed
      ? null
      : `Expected entity '${cleanName}' to be '${expectedLabel}', but found ${aliveCount} alive nearby`
  };
}

/**
 * Evaluate an assertion checking bot health
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateBotHealth(bot, assertion) {
  const expected = assertion.value ?? assertion.expected ?? 1;
  const operator = assertion.operator || 'gte';

  if (!bot || typeof bot.health !== 'number') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected,
      operator,
      message: 'Bot health observation unavailable'
    };
  }

  const actual = bot.health;
  const passed = compareValues(actual, expected, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual,
    expected,
    operator,
    message: passed ? null : `Expected bot health ${operator} ${expected}, but found ${actual}`
  };
}

/**
 * Evaluate an assertion checking bot food level
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateBotFood(bot, assertion) {
  const expected = assertion.value ?? assertion.expected ?? 1;
  const operator = assertion.operator || 'gte';

  if (!bot || typeof bot.food !== 'number') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected,
      operator,
      message: 'Bot food observation unavailable'
    };
  }

  const actual = bot.food;
  const passed = compareValues(actual, expected, operator);

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual,
    expected,
    operator,
    message: passed ? null : `Expected bot food ${operator} ${expected}, but found ${actual}`
  };
}

/**
 * Evaluate spatial proximity between the bot and a target position
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion parameters
 * @returns {{ passed: boolean, status: string, verifiable: boolean, actual: any, expected: any, operator: string, message: string|null }} Evaluation result
 */
function evaluateBotPosition(bot, assertion) {
  const targetPos = assertion.position;
  const maxDistance = assertion.maxDistance !== undefined ? assertion.maxDistance : 3;

  if (!targetPos || typeof targetPos.x !== 'number' || typeof targetPos.y !== 'number' || typeof targetPos.z !== 'number') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: maxDistance,
      operator: 'lte',
      message: "Unverifiable bot_position assertion: missing valid target 'position'"
    };
  }

  const botPos = bot?.entity?.position;
  if (!botPos || typeof botPos.x !== 'number' || typeof botPos.y !== 'number' || typeof botPos.z !== 'number') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      actual: null,
      expected: maxDistance,
      operator: 'lte',
      message: 'Bot position observation unavailable'
    };
  }

  const actualDistance = getDistance(botPos, targetPos);
  const passed = actualDistance <= maxDistance;

  return {
    passed,
    status: passed ? 'verified' : 'failed',
    verifiable: true,
    actual: actualDistance,
    expected: maxDistance,
    operator: 'lte',
    message: passed ? null : `Expected bot distance <= ${maxDistance} from target, but distance is ${actualDistance.toFixed(2)}`
  };
}

/**
 * Evaluate a single assertion against the real state observed in Minecraft
 * @param {object} bot Mineflayer bot instance
 * @param {object} assertion Assertion definition
 * @param {object} [context={}] Execution context for dynamic resolution
 * @returns {Promise<{
 *   passed: boolean,
 *   status: 'verified'|'failed'|'unknown',
 *   verifiable: boolean,
 *   type: string,
 *   assertion: object,
 *   actual: any,
 *   expected: any,
 *   message: string|null
 * }>} Assertion evaluation result
 */
async function evaluateAssertion(bot, assertion, context = {}) {
  if (!assertion || typeof assertion !== 'object') {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      type: 'unknown',
      assertion: assertion || {},
      actual: null,
      expected: null,
      message: 'Assertion definition is missing or invalid'
    };
  }

  let resolved;
  try {
    resolved = context ? resolveDynamicValues(assertion, context) : assertion;
  } catch (err) {
    return {
      passed: false,
      status: 'unknown',
      verifiable: false,
      type: assertion.type || 'unknown',
      assertion,
      actual: null,
      expected: null,
      message: `Dynamic reference in assertion could not be resolved: ${err.message}`
    };
  }

  const type = resolved.type;
  let outcome;

  switch (type) {
    case 'inventory_item':
      outcome = evaluateInventoryItem(bot, resolved);
      break;
    case 'equipped_item':
    case 'equipment':
      outcome = evaluateEquippedItem(bot, resolved);
      break;
    case 'block_state':
      outcome = evaluateBlockState(bot, resolved);
      break;
    case 'container_item':
      outcome = evaluateContainerItem(bot, resolved, context);
      break;
    case 'entity_state':
    case 'entity_eliminated':
      outcome = evaluateEntityState(bot, resolved);
      break;
    case 'bot_health':
      outcome = evaluateBotHealth(bot, resolved);
      break;
    case 'bot_food':
      outcome = evaluateBotFood(bot, resolved);
      break;
    case 'bot_position':
      outcome = evaluateBotPosition(bot, resolved);
      break;
    case 'custom':
      if (typeof resolved.fn === 'function') {
        try {
          const customRes = await resolved.fn(bot, context);
          if (customRes === 'unknown' || customRes === null || customRes === undefined) {
            outcome = {
              passed: false,
              status: 'unknown',
              verifiable: false,
              actual: customRes,
              expected: true,
              message: resolved.description || 'Custom predicate observation returned unknown'
            };
          } else {
            const passed = Boolean(customRes);
            outcome = {
              passed,
              status: passed ? 'verified' : 'failed',
              verifiable: true,
              actual: customRes,
              expected: true,
              message: passed ? null : (resolved.description || 'Custom predicate assertion failed')
            };
          }
        } catch (err) {
          outcome = {
            passed: false,
            status: 'unknown',
            verifiable: false,
            actual: null,
            expected: true,
            message: `Custom assertion threw error: ${err.message}`
          };
        }
      } else {
        outcome = {
          passed: false,
          status: 'unknown',
          verifiable: false,
          actual: null,
          expected: null,
          message: "Custom assertion missing executable 'fn' property"
        };
      }
      break;
    default:
      outcome = {
        passed: false,
        status: 'unknown',
        verifiable: false,
        actual: null,
        expected: null,
        message: `Unverifiable or unknown assertion type '${type}'`
      };
      break;
  }

  return {
    passed: Boolean(outcome.passed && outcome.status === 'verified'),
    status: outcome.status || (outcome.passed ? 'verified' : 'failed'),
    verifiable: outcome.verifiable !== false,
    type,
    assertion: resolved,
    actual: outcome.actual,
    expected: outcome.expected,
    message: outcome.message
  };
}

/**
 * Evaluate a batch of assertions in parallel and classify the results
 * @param {object} bot Mineflayer bot instance
 * @param {Array<object>} assertions List of assertions to check
 * @param {object} context Execution context
 * @returns {Promise<{ passed: Array<object>, failed: Array<object>, unknown: Array<object> }>} Classified results
 */
async function evaluateAssertionBatch(bot, assertions, context) {
  const outcomes = await Promise.all(
    assertions.map(assertion => evaluateAssertion(bot, assertion, context))
  );
  const passed = [];
  const failed = [];
  const unknown = [];

  for (const outcome of outcomes) {
    if (outcome.status === 'verified' && outcome.passed) {
      passed.push(outcome);
    } else if (outcome.status === 'unknown') {
      unknown.push(outcome);
      failed.push(outcome);
    } else {
      failed.push(outcome);
    }
  }

  return { passed, failed, unknown };
}

/**
 * Evaluate an array of declared preconditions before running a procedure
 * @param {object} bot Mineflayer bot instance
 * @param {Array<object>} preconditions Precondition definitions
 * @param {object} [context={}] Execution context
 * @returns {Promise<{ success: boolean, reason: string, data: object, error: string|null }>} Precondition check result
 */
async function evaluatePreconditions(bot, preconditions, context = {}) {
  if (!Array.isArray(preconditions) || preconditions.length === 0) {
    return createResult(true, 'preconditions_met', { passed: [], failed: [], unknown: [], total: 0 }, null);
  }

  const { passed, failed, unknown } = await evaluateAssertionBatch(bot, preconditions, context);

  if (failed.length > 0) {
    const errorDetails = failed.map(f => f.message).join('; ');
    return createResult(false, 'preconditions_failed', {
      passed,
      failed,
      unknown,
      total: preconditions.length
    }, `Preconditions failed: ${errorDetails}`);
  }

  return createResult(true, 'preconditions_met', {
    passed,
    failed: [],
    unknown: [],
    total: preconditions.length
  }, null);
}

/**
 * Evaluate an array of declared postconditions after running a procedure
 * @param {object} bot Mineflayer bot instance
 * @param {Array<object>} postconditions Postcondition definitions
 * @param {object} [context={}] Execution context
 * @returns {Promise<{ success: boolean, reason: string, data: object, error: string|null }>} Postcondition check result
 */
async function evaluatePostconditions(bot, postconditions, context = {}) {
  if (!Array.isArray(postconditions) || postconditions.length === 0) {
    return createResult(true, 'postconditions_met', { passed: [], failed: [], unknown: [], total: 0 }, null);
  }

  const { passed, failed, unknown } = await evaluateAssertionBatch(bot, postconditions, context);

  if (failed.length > 0) {
    const reason = unknown.length > 0 && unknown.length === failed.length
      ? 'postconditions_unknown'
      : 'postconditions_failed';
    const errorDetails = failed.map(f => f.message).join('; ');
    return createResult(false, reason, {
      passed,
      failed,
      unknown,
      total: postconditions.length
    }, `Postconditions failed: ${errorDetails}`);
  }

  return createResult(true, 'postconditions_met', {
    passed,
    failed: [],
    unknown: [],
    total: postconditions.length
  }, null);
}

/**
 * Extract the kind and target of an initial objective into structured form
 * @param {string|object} rawObjective Raw initial objective
 * @param {object} [procedure=null] Evaluated procedure
 * @returns {{ kind: string, target: string|null, count: number, destination?: string, position?: object }|null} Structured objective descriptor
 */
function parseObjectiveDescriptor(rawObjective, procedure = null) {
  let source = rawObjective;
  if (!source && procedure) {
    if (Array.isArray(procedure.metadata?.tags) && procedure.metadata.tags.length > 0) {
      source = procedure.metadata.tags[0];
    } else if (typeof procedure.id === 'string') {
      source = procedure.id.replace(/_exp_\d+$/, '');
    }
  }

  if (!source) return null;

  if (typeof source === 'object') {
    const kind = String(source.type || source.kind || 'item').toLowerCase().trim();
    const rawTargetStr = typeof source.target === 'string' ? source.target : source.item;
    const target = typeof rawTargetStr === 'string' ? rawTargetStr.toLowerCase().trim() : null;
    const defaultQuestCount = target && config.QUEST_AMOUNT?.[target] ? config.QUEST_AMOUNT[target] : 1;
    const count = typeof source.count === 'number' && source.count > 0
      ? source.count
      : defaultQuestCount;
    return {
      kind,
      target,
      count,
      destination: source.destination || 'hand',
      position: source.position || null
    };
  }

  if (typeof source !== 'string') return null;
  const clean = source.toLowerCase().trim().replace(/_exp_\d+$/, '');
  if (!clean || clean === 'none') return null;

  const prefixes = [
    { prefix: 'equip_', kind: 'equip' },
    { prefix: 'kill_', kind: 'entity' },
    { prefix: 'hunt_', kind: 'entity' },
    { prefix: 'fight_', kind: 'entity' },
    { prefix: 'eliminate_', kind: 'entity' },
    { prefix: 'place_', kind: 'place' },
    { prefix: 'deposit_', kind: 'container' },
    { prefix: 'store_', kind: 'container' },
    { prefix: 'craft_', kind: 'item' },
    { prefix: 'mine_', kind: 'item' },
    { prefix: 'harvest_', kind: 'item' },
    { prefix: 'gather_', kind: 'item' },
    { prefix: 'obtain_', kind: 'item' },
    { prefix: 'smelt_', kind: 'item' }
  ];

  for (const { prefix, kind } of prefixes) {
    if (clean.startsWith(prefix)) {
      const rawTarget = clean.slice(prefix.length);
      const target = kind === 'item' && MINED_BLOCK_TO_DROP[rawTarget]
        ? MINED_BLOCK_TO_DROP[rawTarget]
        : rawTarget;
      const count = config.QUEST_AMOUNT?.[target] || config.QUEST_AMOUNT?.[rawTarget] || 1;
      return { kind, target, count };
    }
  }

  const mappedTarget = MINED_BLOCK_TO_DROP[clean] || clean;
  const count = config.QUEST_AMOUNT?.[clean] || config.QUEST_AMOUNT?.[mappedTarget] || 1;
  return { kind: 'item', target: mappedTarget, count };
}

/**
 * Independently verify whether the initial bot objective is actually achieved in Minecraft
 * @param {object} bot Mineflayer bot instance
 * @param {string|object} rawObjective Requested initial objective
 * @param {object} [options={}] Evaluation context and options
 * @returns {Promise<{
 *   achieved: boolean,
 *   partiallyAchieved: boolean,
 *   status: 'verified'|'failed'|'unknown',
 *   verifiable: boolean,
 *   descriptor: object|null,
 *   actual: any,
 *   expected: any,
 *   message: string|null
 * }>} Independent verdict on the objective
 */
async function evaluateObjective(bot, rawObjective, options = {}) {
  const descriptor = parseObjectiveDescriptor(rawObjective, options.procedure || null);
  if (!descriptor?.target) {
    return {
      achieved: false,
      partiallyAchieved: false,
      status: 'unknown',
      verifiable: false,
      descriptor: null,
      actual: null,
      expected: null,
      message: 'Initial objective could not be determined or lacks a verifiable target'
    };
  }

  const { kind, target, count } = descriptor;

  if (kind === 'equip') {
    const eqRes = evaluateEquippedItem(bot, {
      item: target,
      destination: descriptor.destination || 'hand'
    });
    return {
      achieved: eqRes.passed,
      partiallyAchieved: false,
      status: eqRes.status,
      verifiable: eqRes.verifiable,
      descriptor,
      actual: eqRes.actual,
      expected: eqRes.expected,
      message: eqRes.message
    };
  }

  if (kind === 'entity') {
    const entRes = evaluateEntityState(bot, {
      type: 'entity_eliminated',
      entity: target,
      state: 'eliminated'
    });
    return {
      achieved: entRes.passed,
      partiallyAchieved: false,
      status: entRes.status,
      verifiable: entRes.verifiable,
      descriptor,
      actual: entRes.actual,
      expected: entRes.expected,
      message: entRes.message
    };
  }

  if (kind === 'container') {
    const contRes = evaluateContainerItem(bot, {
      item: target,
      count,
      operator: 'gte'
    }, options.context || {});
    const partiallyAchieved = !contRes.passed && contRes.status === 'failed' && typeof contRes.actual === 'number' && contRes.actual > 0;
    return {
      achieved: contRes.passed,
      partiallyAchieved,
      status: contRes.status,
      verifiable: contRes.verifiable,
      descriptor,
      actual: contRes.actual,
      expected: contRes.expected,
      message: contRes.message
    };
  }

  if (kind === 'place') {
    if (descriptor.position) {
      const blockRes = evaluateBlockState(bot, {
        position: descriptor.position,
        block: target,
        operator: 'eq'
      });
      return {
        achieved: blockRes.passed,
        partiallyAchieved: false,
        status: blockRes.status,
        verifiable: blockRes.verifiable,
        descriptor,
        actual: blockRes.actual,
        expected: blockRes.expected,
        message: blockRes.message
      };
    }

    if (!bot || (typeof bot.findBlock !== 'function' && typeof bot.blockAt !== 'function')) {
      return {
        achieved: false,
        partiallyAchieved: false,
        status: 'unknown',
        verifiable: false,
        descriptor,
        actual: null,
        expected: target,
        message: `World observation unavailable to verify placement of '${target}'`
      };
    }

    let placedBlock = null;
    if (typeof bot.findBlock === 'function') {
      placedBlock = bot.findBlock({
        matching: (b) => b?.name === target,
        maxDistance: 32
      });
    }

    const achieved = Boolean(placedBlock);
    return {
      achieved,
      partiallyAchieved: false,
      status: achieved ? 'verified' : 'failed',
      verifiable: true,
      descriptor,
      actual: placedBlock ? placedBlock.name : 'absent',
      expected: target,
      message: achieved ? null : `Expected placed block '${target}' nearby, but none was found`
    };
  }

  if (!isInventoryObservable(bot)) {
    return {
      achieved: false,
      partiallyAchieved: false,
      status: 'unknown',
      verifiable: false,
      descriptor,
      actual: null,
      expected: count,
      message: `Inventory observation unavailable to verify objective '${target}'`
    };
  }

  let questMet = false;
  if (Array.isArray(config.QUEST_CHAIN) && config.QUEST_CHAIN.includes(target)) {
    try {
      questMet = isQuestDone(bot, target, options.state || {});
    } catch {
      questMet = false;
    }
  }

  const actualCount = getInventoryItemCount(bot, target);
  const achieved = questMet || actualCount >= count;
  const baselineCount = typeof options.initialCount === 'number' ? options.initialCount : 0;
  const partiallyAchieved = !achieved && actualCount > baselineCount && actualCount > 0;

  const failureMessage = target === 'nether_portal'
    ? `Objective 'nether_portal' requires the bot to be in 'the_nether' dimension (current: '${bot?.game?.dimension || 'unknown'}')`
    : `Objective '${target}' requires at least ${count} in inventory, but observed ${actualCount}`;

  return {
    achieved,
    partiallyAchieved,
    status: achieved ? 'verified' : 'failed',
    verifiable: true,
    descriptor,
    actual: actualCount,
    expected: count,
    message: achieved ? null : failureMessage
  };
}

/**
 * Extract the array of executed steps from an execution trace
 * @param {object} trace Raw or normalized execution trace
 * @returns {Array<object>} Array of step entries
 */
function extractTraceSteps(trace) {
  if (Array.isArray(trace?.steps)) {
    return trace.steps;
  }
  return Array.isArray(trace?.stepTraces) ? trace.stepTraces : [];
}

/**
 * Detect contradictions between claims in the Runner trace and real Minecraft world state
 * @param {object} bot Mineflayer bot instance
 * @param {object} executionTrace Execution trace produced by the Runner
 * @returns {Array<{ stepId: string, action: string, code: string, message: string }>} List of detected contradictions
 */
function detectTraceContradictions(bot, executionTrace) {
  const contradictions = [];
  const steps = extractTraceSteps(executionTrace);

  if (steps.length === 0 || !bot) {
    return contradictions;
  }

  steps.forEach((step, idx) => {
    if (!step?.success) return;

    const subsequentSteps = steps.slice(idx + 1).filter(s => s?.success);
    const params = step.parameters || {};
    const output = step.output || {};

    if (step.action === 'craft_recipe') {
      const craftedItem = output.item || params.recipe;
      if (typeof craftedItem === 'string' && isInventoryObservable(bot)) {
        const consumedLater = subsequentSteps.some(s =>
          s.action === 'craft_recipe' ||
          s.action === 'drop_item' ||
          s.action === 'deposit_item' ||
          s.action === 'place_block'
        );
        if (!consumedLater && getInventoryItemCount(bot, craftedItem) <= 0) {
          contradictions.push({
            stepId: step.stepId || step.id || `step_${idx}`,
            action: step.action,
            code: 'CRAFT_OUTPUT_MISSING_IN_INVENTORY',
            message: `Runner trace claims step '${step.stepId || step.id}' crafted '${craftedItem}', but inventory contains 0`
          });
        }
      }
    } else if (step.action === 'equip_item') {
      const itemName = output.itemName || params.itemName;
      const destination = output.destination || params.destination || 'hand';
      if (typeof itemName === 'string') {
        const changedLater = subsequentSteps.some(s =>
          (s.action === 'equip_item' && ((s.parameters?.destination || 'hand') === destination)) ||
          (s.action === 'drop_item' && s.parameters?.itemName === itemName) ||
          (s.action === 'deposit_item' && s.parameters?.itemName === itemName)
        );
        if (!changedLater) {
          const eqObs = observeEquippedItem(bot, destination);
          if (eqObs.observable && eqObs.itemName !== itemName) {
            contradictions.push({
              stepId: step.stepId || step.id || `step_${idx}`,
              action: step.action,
              code: 'EQUIPPED_ITEM_MISMATCH',
              message: `Runner trace claims '${itemName}' was equipped in '${destination}', but observed '${eqObs.itemName || 'none'}'`
            });
          }
        }
      }
    } else if (step.action === 'break_block') {
      const pos = output.position || params.position;
      const brokenBlockName = output.blockName;
      if (pos && typeof pos.x === 'number' && typeof bot.blockAt === 'function') {
        const placedLaterAtSamePos = subsequentSteps.some(s => s.action === 'place_block');
        if (!placedLaterAtSamePos) {
          const currentBlock = bot.blockAt(pos);
          if (
            currentBlock &&
            typeof currentBlock.name === 'string' &&
            currentBlock.name !== 'air' &&
            currentBlock.name !== 'cave_air' &&
            currentBlock.name !== 'void_air' &&
            (!brokenBlockName || currentBlock.name === brokenBlockName)
          ) {
            contradictions.push({
              stepId: step.stepId || step.id || `step_${idx}`,
              action: step.action,
              code: 'BROKEN_BLOCK_STILL_PRESENT',
              message: `Runner trace claims block at (${pos.x},${pos.y},${pos.z}) was broken, but '${currentBlock.name}' is still present`
            });
          }
        }
      }
    } else if (step.action === 'place_block') {
      const placedPos = output.placedPosition;
      const blockName = output.blockName || params.blockName;
      if (placedPos && typeof placedPos.x === 'number' && typeof bot.blockAt === 'function') {
        const brokenLater = subsequentSteps.some(s => s.action === 'break_block');
        if (!brokenLater) {
          const currentBlock = bot.blockAt(placedPos);
          if (currentBlock && (currentBlock.name === 'air' || (blockName && currentBlock.name !== blockName))) {
            contradictions.push({
              stepId: step.stepId || step.id || `step_${idx}`,
              action: step.action,
              code: 'PLACED_BLOCK_MISSING',
              message: `Runner trace claims '${blockName || 'block'}' was placed at (${placedPos.x},${placedPos.y},${placedPos.z}), but observed '${currentBlock.name}'`
            });
          }
        }
      }
    }
  });

  return contradictions;
}

/**
 * Determine whether a failure is due to missing resources rather than a procedure defect
 * @param {object} executionTrace Runner execution trace or result
 * @param {Array<object>} failedConditions Failed condition checks
 * @returns {boolean} True when the failure stems from resource shortage
 */
function detectResourceShortage(executionTrace, failedConditions = []) {
  if (!executionTrace) return false;

  if (RESOURCE_SHORTAGE_REASONS.has(executionTrace.status) || RESOURCE_SHORTAGE_REASONS.has(executionTrace.reason)) {
    return true;
  }

  const steps = extractTraceSteps(executionTrace);

  for (const step of steps) {
    if (step && !step.success && RESOURCE_SHORTAGE_REASONS.has(step.reason)) {
      return true;
    }
  }

  if (
    executionTrace.status === 'preconditions_failed' &&
    failedConditions.some(c => c.type === 'inventory_item')
  ) {
    return true;
  }

  return false;
}

/**
 * Compute an objective confidence score strictly from verifiable observations and consistency
 * @param {object} params Confidence calculation parameters
 * @param {number} params.verifiedCount Number of verified facts
 * @param {number} params.failedCount Number of failed verifiable conditions
 * @param {number} params.unknownCount Number of missing or unverifiable observations
 * @param {number} params.contradictionsCount Number of contradictions between trace and world state
 * @returns {number} Confidence score clamped between 0 and 1
 */
function computeEvaluationConfidence({
  verifiedCount = 0,
  failedCount = 0,
  unknownCount = 0,
  contradictionsCount = 0
}) {
  const verifiableCount = verifiedCount + failedCount;
  const totalCount = verifiableCount + unknownCount;

  if (totalCount === 0 || verifiableCount === 0) {
    return 0;
  }

  const observabilityRatio = verifiableCount / totalCount;
  const verificationRatio = verifiedCount / verifiableCount;

  let rawScore = observabilityRatio * verificationRatio;

  if (contradictionsCount > 0) {
    rawScore -= contradictionsCount * 0.5;
  }

  const clamped = Math.max(0, Math.min(1, rawScore));
  return Number(clamped.toFixed(3));
}

/**
 * Rigorously evaluate a procedure execution result without mutating its memory status
 * @param {object} bot Mineflayer bot instance
 * @param {object} procedure Evaluated procedure definition
 * @param {object} executionTrace Execution trace or result produced by the Runner
 * @param {object} [options={}] Evaluation options
 * @param {string|object} [options.objective=null] Initial bot objective
 * @param {object} [options.state=null] Optional global bot state
 * @param {number} [options.initialObjectiveCount=0] Initial item count held before execution
 * @param {object} [options.context={}] Additional context for dynamic resolution
 * @returns {Promise<{
 *   success: boolean,
 *   reason: string,
 *   data: {
 *     procedureId: string,
 *     status: 'achieved'|'partially_achieved'|'not_achieved'|'inconclusive',
 *     executionSuccess: boolean,
 *     postconditionsPassed: boolean,
 *     objectiveAchieved: boolean,
 *     verifiedFacts: Array<object>,
 *     failedConditions: Array<object>,
 *     unknownConditions: Array<object>,
 *     contradictions: Array<object>,
 *     resourceShortage: boolean,
 *     deprecateRecommended: boolean,
 *     confidence: number
 *   },
 *   error: string|null
 * }>} Complete evaluation result
 */
async function evaluateProcedureExecution(bot, procedure, executionTrace, options = {}) {
  const procedureId = procedure?.id || executionTrace?.procedureId || 'unknown_procedure';
  const normalizedTrace = executionTrace?.trace || executionTrace?.data?.trace || executionTrace?.data || executionTrace || {};
  const steps = extractTraceSteps(normalizedTrace);

  const stepResults = normalizedTrace.stepResults || {};
  if (Object.keys(stepResults).length === 0) {
    for (const step of steps) {
      if (step && (step.stepId || step.id)) {
        stepResults[step.stepId || step.id] = {
          success: step.success,
          reason: step.reason,
          data: step.output || null,
          error: step.error || null
        };
      }
    }
  }

  const evalContext = {
    procedureId,
    parameters: options.context?.parameters || {},
    stepResults,
    containerWindow: options.context?.containerWindow || null,
    ...options.context
  };

  const executionSuccess = Boolean(
    normalizedTrace.success === true &&
    (normalizedTrace.status === 'completed' || !normalizedTrace.status)
  );

  const verifiedFacts = [];
  const failedConditions = [];
  const unknownConditions = [];

  const postconditions = Array.isArray(procedure?.postconditions) ? procedure.postconditions : [];
  let postconditionsPassed = false;

  if (postconditions.length > 0) {
    const postRes = await evaluatePostconditions(bot, postconditions, evalContext);
    for (const item of postRes.data.passed) {
      verifiedFacts.push({
        source: 'postcondition',
        type: item.type,
        actual: item.actual,
        expected: item.expected
      });
    }
    for (const item of postRes.data.failed) {
      if (item.status === 'unknown') {
        unknownConditions.push({
          source: 'postcondition',
          type: item.type,
          message: item.message
        });
      }
      failedConditions.push({
        source: 'postcondition',
        type: item.type,
        status: item.status,
        actual: item.actual,
        expected: item.expected,
        message: item.message
      });
    }
    postconditionsPassed = postRes.success && unknownConditions.length === 0;
  } else {
    postconditionsPassed = executionSuccess && isInventoryObservable(bot);
  }

  const objectiveOutcome = await evaluateObjective(bot, options.objective || null, {
    procedure,
    state: options.state || null,
    initialCount: options.initialObjectiveCount || 0,
    context: evalContext
  });

  let objectiveAchieved = false;
  if (objectiveOutcome.status === 'verified' && objectiveOutcome.achieved) {
    objectiveAchieved = true;
    verifiedFacts.push({
      source: 'objective',
      type: objectiveOutcome.descriptor?.kind || 'objective',
      target: objectiveOutcome.descriptor?.target || null,
      actual: objectiveOutcome.actual,
      expected: objectiveOutcome.expected
    });
  } else if (objectiveOutcome.status === 'unknown') {
    unknownConditions.push({
      source: 'objective',
      type: objectiveOutcome.descriptor?.kind || 'objective',
      target: objectiveOutcome.descriptor?.target || null,
      message: objectiveOutcome.message
    });
    failedConditions.push({
      source: 'objective',
      type: objectiveOutcome.descriptor?.kind || 'objective',
      status: 'unknown',
      actual: objectiveOutcome.actual,
      expected: objectiveOutcome.expected,
      message: objectiveOutcome.message
    });
  } else {
    failedConditions.push({
      source: 'objective',
      type: objectiveOutcome.descriptor?.kind || 'objective',
      status: 'failed',
      actual: objectiveOutcome.actual,
      expected: objectiveOutcome.expected,
      message: objectiveOutcome.message
    });
  }

  const contradictions = detectTraceContradictions(bot, normalizedTrace);
  for (const contradiction of contradictions) {
    failedConditions.push({
      source: 'contradiction',
      type: contradiction.code,
      status: 'failed',
      stepId: contradiction.stepId,
      message: contradiction.message
    });
  }

  if (contradictions.length > 0) {
    postconditionsPassed = false;
  }

  const realFailedCount = failedConditions.filter(f => f.status !== 'unknown').length;
  const confidence = computeEvaluationConfidence({
    verifiedCount: verifiedFacts.length,
    failedCount: realFailedCount,
    unknownCount: unknownConditions.length,
    contradictionsCount: contradictions.length
  });

  let status;
  if (unknownConditions.length > 0 && verifiedFacts.length === 0 && realFailedCount === 0) {
    status = 'inconclusive';
  } else if (unknownConditions.length > 0 && !objectiveAchieved) {
    status = 'inconclusive';
  } else if (executionSuccess && postconditionsPassed && objectiveAchieved && contradictions.length === 0) {
    status = 'achieved';
  } else if (
    objectiveAchieved ||
    objectiveOutcome.partiallyAchieved ||
    (verifiedFacts.length > 0 && (postconditionsPassed || executionSuccess))
  ) {
    status = 'partially_achieved';
  } else {
    status = 'not_achieved';
  }

  const resourceShortage = detectResourceShortage(normalizedTrace, failedConditions);
  const deprecateRecommended = status === 'not_achieved' && !resourceShortage && unknownConditions.length === 0;

  return createResult(true, 'evaluation_completed', {
    procedureId,
    status,
    executionSuccess,
    postconditionsPassed,
    objectiveAchieved,
    verifiedFacts,
    failedConditions,
    unknownConditions,
    contradictions,
    resourceShortage,
    deprecateRecommended,
    confidence
  }, null);
}

module.exports = {
  EVALUATION_STATUSES,
  RESOURCE_SHORTAGE_REASONS,
  compareValues,
  getInventoryItemCount,
  getDistance,
  observeEquippedItem,
  observeContainerItems,
  evaluateAssertion,
  evaluatePreconditions,
  evaluatePostconditions,
  parseObjectiveDescriptor,
  evaluateObjective,
  detectTraceContradictions,
  detectResourceShortage,
  computeEvaluationConfidence,
  evaluateProcedureExecution
};
