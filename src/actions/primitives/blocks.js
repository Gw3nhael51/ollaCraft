const { Vec3 } = require('vec3');
const { createResult } = require('./result');
const { getBestToolForBlock, isToolOrWeapon } = require('../../perception/inventory');

const VALID_FACES = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 }
];

/**
 * Validate a face normal vector against the six allowed cardinal directions
 * @param {{ x: number, y: number, z: number }} faceVector Face normal vector
 * @returns {boolean} True if the vector is strictly valid
 */
function isValidFaceVector(faceVector) {
  if (!faceVector) return false;
  return VALID_FACES.some(
    f => f.x === faceVector.x && f.y === faceVector.y && f.z === faceVector.z
  );
}

/**
 * Verify that 3D coordinates are valid finite numbers
 * @param {{ x: number, y: number, z: number }} coords Coordinates to check
 * @returns {boolean} True if all three axes are valid
 */
function isValidCoordinates(coords) {
  if (!coords) return false;
  return (
    typeof coords.x === 'number' && Number.isFinite(coords.x) &&
    typeof coords.y === 'number' && Number.isFinite(coords.y) &&
    typeof coords.z === 'number' && Number.isFinite(coords.z)
  );
}

/**
 * Compute the distance between the bot position and a target point
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} targetPoint Target world coordinates
 * @returns {number} Euclidean distance in blocks
 */
function computeBotDistance(bot, targetPoint) {
  const botPos = bot.entity?.position || new Vec3(0, 0, 0);
  if (typeof botPos.distanceTo === 'function') {
    return botPos.distanceTo(targetPoint);
  }
  return Math.hypot(botPos.x - targetPoint.x, botPos.y - targetPoint.y, botPos.z - targetPoint.z);
}

/**
 * Aim the bot view toward a point without throwing on failure
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} targetPoint Target point to look at
 * @returns {Promise<boolean>} True if lookAt succeeded
 */
async function lookAtPointSafely(bot, targetPoint) {
  if (typeof bot.lookAt !== 'function') return false;
  try {
    await bot.lookAt(targetPoint);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clear timeout and abort listener after an async block operation
 * @param {any} timerId Active timeout identifier
 * @param {AbortSignal|null} abortSignal External abort signal
 * @param {Function|null} abortHandler Attached abort event handler
 */
function releaseOperationListeners(timerId, abortSignal, abortHandler) {
  if (timerId) {
    clearTimeout(timerId);
  }
  if (abortSignal && abortHandler) {
    abortSignal.removeEventListener('abort', abortHandler);
  }
}

/**
 * Check whether placing at destination overlaps the bot bounding box
 * @param {{ x: number, y: number, z: number }} botPos Bot physical position
 * @param {{ x: number, y: number, z: number }} blockPos Target block position
 * @returns {boolean} True if body collision is detected
 */
function checkBotBodyCollision(botPos, blockPos) {
  const botMinX = botPos.x - 0.3;
  const botMaxX = botPos.x + 0.3;
  const botMinY = botPos.y;
  const botMaxY = botPos.y + 1.8;
  const botMinZ = botPos.z - 0.3;
  const botMaxZ = botPos.z + 0.3;

  const blockMinX = blockPos.x;
  const blockMaxX = blockPos.x + 1;
  const blockMinY = blockPos.y;
  const blockMaxY = blockPos.y + 1;
  const blockMinZ = blockPos.z;
  const blockMaxZ = blockPos.z + 1;

  return (
    botMinX < blockMaxX &&
    botMaxX > blockMinX &&
    botMinY < blockMaxY &&
    botMaxY > blockMinY &&
    botMinZ < blockMaxZ &&
    botMaxZ > blockMinZ
  );
}

/**
 * Execute an asynchronous operation guarded by a timeout and an abort signal
 * @param {Function} operationFn Main asynchronous operation
 * @param {object} guards Guard options
 * @param {number} guards.timeoutMs Maximum duration in milliseconds
 * @param {AbortSignal} [guards.abortSignal] External abort signal
 * @param {Function} [guards.onCancel] Immediate cancellation callback
 * @param {string} guards.abortMessage Error message when aborted
 * @param {string} guards.timeoutMessage Error message when timed out
 * @returns {Promise<{ ok: boolean, reason?: string, error?: string }>} Guarded execution outcome
 */
async function runWithTimeoutAndAbort(operationFn, guards) {
  const { timeoutMs, abortSignal, onCancel, abortMessage, timeoutMessage } = guards;
  let timerId = null;
  let abortHandler = null;
  let isTimedOut = false;
  let isAborted = false;

  const triggerCancel = () => {
    if (typeof onCancel === 'function') {
      onCancel();
    }
  };

  try {
    const racePromises = [operationFn()];

    if (abortSignal) {
      const abortPromise = new Promise((_, reject) => {
        abortHandler = () => {
          isAborted = true;
          triggerCancel();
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
          triggerCancel();
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      });
      racePromises.push(timeoutPromise);
    }

    await Promise.race(racePromises);

    if (isAborted || abortSignal?.aborted) {
      triggerCancel();
      return { ok: false, reason: 'aborted', error: abortMessage };
    }
    return { ok: true };
  } catch (err) {
    triggerCancel();
    if (isAborted || abortSignal?.aborted) {
      return { ok: false, reason: 'aborted', error: abortMessage };
    }
    if (isTimedOut) {
      return { ok: false, reason: 'timeout', error: timeoutMessage };
    }
    return { ok: false, reason: 'error', error: String(err?.message || err) };
  } finally {
    releaseOperationListeners(timerId, abortSignal, abortHandler);
  }
}

/**
 * Validate target block state before starting a break operation
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} targetVec Integer block coordinates
 * @param {number} maxDistance Maximum allowed reach distance
 * @returns {{ valid: boolean, block?: object, blockCenter?: Vec3, errorResult?: object }} Precondition validation outcome
 */
function validateBreakPreconditions(bot, targetVec, maxDistance) {
  if (typeof bot.blockAt !== 'function') {
    return { valid: false, errorResult: createResult(false, 'invalid_target', null, 'Bot cannot inspect world blocks') };
  }

  const posPayload = { x: targetVec.x, y: targetVec.y, z: targetVec.z };
  const block = bot.blockAt(targetVec);
  if (!block) {
    return { valid: false, errorResult: createResult(false, 'invalid_target', null, 'Target block is not loaded') };
  }
  if (block.name === 'air') {
    return { valid: false, errorResult: createResult(false, 'air', { position: posPayload }, null) };
  }

  const isDiggable = Boolean(block.diggable);
  const canDig = typeof bot.canDigBlock === 'function' ? bot.canDigBlock(block) : isDiggable;
  if (!isDiggable || !canDig) {
    return {
      valid: false,
      errorResult: createResult(false, 'unbreakable', { position: posPayload, blockName: block.name }, null)
    };
  }

  const blockCenter = new Vec3(targetVec.x + 0.5, targetVec.y + 0.5, targetVec.z + 0.5);
  const distance = computeBotDistance(bot, blockCenter);
  if (distance > maxDistance) {
    return {
      valid: false,
      errorResult: createResult(false, 'out_of_reach', { position: posPayload, distance, maxDistance }, null)
    };
  }

  return { valid: true, block, blockCenter };
}

/**
 * Break a block at the given world coordinates with strict post-action verification
 * @param {object} bot Mineflayer bot instance
 * @param {{ x: number, y: number, z: number }} position Coordinates of the block to break
 * @param {object} [options={}] Mining options
 * @param {number} [options.maxDistance=4.5] Maximum reach distance
 * @param {number} [options.timeoutMs=0] Maximum mining duration in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function breakBlockAt(bot, position, options = {}) {
  if (!isValidCoordinates(position)) {
    return createResult(false, 'invalid_target', null, 'Target block position is invalid');
  }

  const maxDistance = typeof options.maxDistance === 'number' ? options.maxDistance : 4.5;
  const timeoutMs = options.timeoutMs || 0;
  const abortSignal = options.abortSignal;

  const targetVec = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
  const posPayload = { x: targetVec.x, y: targetVec.y, z: targetVec.z };

  if (abortSignal?.aborted) {
    return createResult(false, 'aborted', { position: posPayload }, 'Digging aborted before start');
  }

  const check = validateBreakPreconditions(bot, targetVec, maxDistance);
  if (!check.valid) {
    return check.errorResult;
  }

  const bestTool = getBestToolForBlock(bot, check.block);
  if (bestTool && typeof bot.equip === 'function') {
    await bot.equip(bestTool, 'hand').catch(() => {});
  } else if (!bestTool && bot.heldItem && isToolOrWeapon(bot.heldItem.name) && typeof bot.unequip === 'function') {
    await bot.unequip('hand').catch(() => {});
  }

  await lookAtPointSafely(bot, check.blockCenter);

  const cancelDigging = () => {
    if (typeof bot.stopDigging !== 'function') return false;
    try {
      bot.stopDigging();
      return true;
    } catch {
      return false;
    }
  };

  const execution = await runWithTimeoutAndAbort(
    async () => {
      if (typeof bot.dig !== 'function') {
        throw new TypeError('Bot cannot dig blocks');
      }
      await bot.dig(check.block);
    },
    {
      timeoutMs,
      abortSignal,
      onCancel: cancelDigging,
      abortMessage: 'Digging aborted by caller',
      timeoutMessage: 'Digging timed out'
    }
  );

  if (!execution.ok) {
    return createResult(false, execution.reason, { position: posPayload }, execution.error);
  }

  const afterBlock = bot.blockAt(targetVec);
  const broken = !afterBlock || afterBlock.name === 'air' || afterBlock.name !== check.block.name;
  if (broken) {
    return createResult(true, 'broken', { position: posPayload, blockName: check.block.name }, null);
  }

  return createResult(false, 'error', {
    position: posPayload,
    blockName: afterBlock.name
  }, 'Block remained intact after digging operation');
}

/**
 * Validate physical surroundings before placing a block against a reference face
 * @param {object} bot Mineflayer bot instance
 * @param {Vec3} refVec Reference block coordinates
 * @param {{ x: number, y: number, z: number }} faceVector Face normal vector
 * @param {{ x: number, y: number, z: number }} destPos Computed destination coordinates
 * @param {number} maxDistance Maximum reach distance
 * @returns {{ valid: boolean, refBlock?: object, faceCenter?: Vec3, errorResult?: object }} Physical validation outcome
 */
function validatePlaceEnvironment(bot, refVec, faceVector, destPos, maxDistance) {
  if (typeof bot.blockAt !== 'function') {
    return { valid: false, errorResult: createResult(false, 'invalid_target', null, 'Bot cannot inspect world blocks') };
  }

  const refBlock = bot.blockAt(refVec);
  if (!refBlock || refBlock.name === 'air') {
    return { valid: false, errorResult: createResult(false, 'invalid_target', null, 'Reference block does not exist or is air') };
  }

  const faceCenter = new Vec3(
    refVec.x + 0.5 + faceVector.x * 0.5,
    refVec.y + 0.5 + faceVector.y * 0.5,
    refVec.z + 0.5 + faceVector.z * 0.5
  );
  const reachDistance = computeBotDistance(bot, faceCenter);
  if (reachDistance > maxDistance) {
    return {
      valid: false,
      errorResult: createResult(false, 'out_of_reach', { position: destPos, distance: reachDistance, maxDistance }, null)
    };
  }

  const destBlock = bot.blockAt(new Vec3(destPos.x, destPos.y, destPos.z));
  const isOccupied = destBlock &&
    destBlock.name !== 'air' &&
    destBlock.name !== 'water' &&
    destBlock.name !== 'lava' &&
    destBlock.boundingBox !== 'empty';

  if (isOccupied) {
    return {
      valid: false,
      errorResult: createResult(false, 'occupied', { position: destPos, blockName: destBlock.name }, 'Destination position is already occupied')
    };
  }

  const botPos = bot.entity?.position || new Vec3(0, 0, 0);
  if (checkBotBodyCollision(botPos, destPos)) {
    return {
      valid: false,
      errorResult: createResult(false, 'body_collision', { position: destPos }, 'Destination intersects bot physical hitbox')
    };
  }

  return { valid: true, refBlock, faceCenter };
}

/**
 * Place an inventory block against a reference block face with physical safety checks
 * @param {object} bot Mineflayer bot instance
 * @param {string} itemName Name of the item to place
 * @param {{ x: number, y: number, z: number }} referencePosition Reference block coordinates
 * @param {{ x: number, y: number, z: number }} faceVector Target face normal vector
 * @param {object} [options={}] Placement options
 * @param {number} [options.maxDistance=4.5] Maximum reach distance
 * @param {number} [options.timeoutMs=0] Maximum placement duration in milliseconds
 * @param {AbortSignal} [options.abortSignal] External abort signal
 * @returns {Promise<{ success: boolean, reason: string, data: object|null, error: string|null }>} Normalized action result
 */
async function placeBlockOnFace(bot, itemName, referencePosition, faceVector, options = {}) {
  if (!isValidFaceVector(faceVector)) {
    return createResult(false, 'invalid_face', null, 'Face vector must be a unit normal along an axis');
  }
  if (!isValidCoordinates(referencePosition)) {
    return createResult(false, 'invalid_target', null, 'Reference coordinates are invalid');
  }

  const maxDistance = typeof options.maxDistance === 'number' ? options.maxDistance : 4.5;
  const timeoutMs = options.timeoutMs || 0;
  const abortSignal = options.abortSignal;

  const refVec = new Vec3(
    Math.floor(referencePosition.x),
    Math.floor(referencePosition.y),
    Math.floor(referencePosition.z)
  );
  const destPos = {
    x: refVec.x + faceVector.x,
    y: refVec.y + faceVector.y,
    z: refVec.z + faceVector.z
  };

  if (abortSignal?.aborted) {
    return createResult(false, 'aborted', { position: destPos }, 'Placement aborted before start');
  }

  const envCheck = validatePlaceEnvironment(bot, refVec, faceVector, destPos, maxDistance);
  if (!envCheck.valid) {
    return envCheck.errorResult;
  }

  const item = bot.inventory?.items?.().find(i => i.name === itemName);
  if (!item) {
    return createResult(false, 'missing_item', { itemName, position: destPos }, 'Item not found in bot inventory');
  }

  if (typeof bot.equip === 'function') {
    try {
      await bot.equip(item, 'hand');
    } catch (err) {
      return createResult(false, 'error', { itemName, position: destPos }, String(err?.message || err));
    }
  }

  await lookAtPointSafely(bot, envCheck.faceCenter);

  const execution = await runWithTimeoutAndAbort(
    async () => {
      if (typeof bot.placeBlock !== 'function') {
        throw new TypeError('Bot cannot place blocks');
      }
      await bot.placeBlock(envCheck.refBlock, new Vec3(faceVector.x, faceVector.y, faceVector.z));
    },
    {
      timeoutMs,
      abortSignal,
      abortMessage: 'Placement aborted by caller',
      timeoutMessage: 'Placement timed out'
    }
  );

  if (!execution.ok) {
    return createResult(false, execution.reason, { position: destPos }, execution.error);
  }

  const placedBlock = bot.blockAt(new Vec3(destPos.x, destPos.y, destPos.z));
  if (placedBlock && placedBlock.name !== 'air') {
    return createResult(true, 'placed', { position: destPos, blockName: placedBlock.name }, null);
  }

  return createResult(false, 'error', { position: destPos }, 'Block was not found at destination after placement');
}

module.exports = {
  VALID_FACES,
  isValidFaceVector,
  checkBotBodyCollision,
  breakBlockAt,
  placeBlockOnFace
};
