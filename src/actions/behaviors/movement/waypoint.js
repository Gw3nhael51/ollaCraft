const { goals } = require('mineflayer-pathfinder');
const { getDimension, getWaypoint, listWaypoints } = require('../../../core/progress');

// Long trips are cut into legs: chunks further away are not loaded, so the pathfinder cannot plan through them
const LEG_DISTANCE = 40;
const LEG_TIMEOUT_MS = 30000;

/**
 * Walk one leg towards a destination, returning how much closer the bot got
 * @param {object} bot Mineflayer bot instance
 * @param {{ x: number, y: number, z: number }} destination Target coordinates
 * @param {object} [options={}] Travel options
 * @param {number} [options.radius=4] Distance at which the destination counts as reached
 * @param {boolean} [options.ignoreY=false] Only match the horizontal position (unknown altitude)
 * @param {number} [options.legDistance=LEG_DISTANCE] Maximum length of one leg
 * @param {number} [options.timeoutMs=LEG_TIMEOUT_MS] Maximum duration of one leg
 * @returns {Promise<{ arrived: boolean, progressed: boolean, remaining: number, error: string|null }>} Leg outcome
 */
async function travelTowards(bot, destination, options = {}) {
  const radius = options.radius ?? 4;
  const legDistance = options.legDistance ?? LEG_DISTANCE;
  const timeoutMs = options.timeoutMs ?? LEG_TIMEOUT_MS;
  const ignoreY = Boolean(options.ignoreY);

  const horizontalTo = () => Math.hypot(destination.x - bot.entity.position.x, destination.z - bot.entity.position.z);
  // With a known altitude, digging down or climbing counts as progress too
  const distanceTo = () => (ignoreY
    ? horizontalTo()
    : Math.hypot(horizontalTo(), destination.y - bot.entity.position.y));
  const hasArrived = () => {
    const closeEnough = horizontalTo() <= radius + 1;
    return ignoreY ? closeEnough : closeEnough && Math.abs(destination.y - bot.entity.position.y) <= radius + 3;
  };

  const startDistance = horizontalTo();
  const startTotal = distanceTo();
  if (hasArrived()) return { arrived: true, progressed: false, remaining: startTotal, error: null };

  const pos = bot.entity.position;
  const verticalGap = ignoreY ? 0 : destination.y - pos.y;
  const needsSteppedAscent = !ignoreY && verticalGap > 16 && startDistance <= legDistance + 8;
  let goal;
  if (startDistance > legDistance + 8) {
    const scale = legDistance / startDistance;
    goal = new goals.GoalNearXZ(
      Math.round(pos.x + (destination.x - pos.x) * scale),
      Math.round(pos.z + (destination.z - pos.z) * scale),
      3
    );
  } else if (ignoreY) {
    goal = new goals.GoalNearXZ(Math.round(destination.x), Math.round(destination.z), Math.max(1, radius));
  } else if (needsSteppedAscent && typeof goals.GoalY === 'function') {
    // Climb in short vertical legs instead of asking pathfinder for a 100-block vertical route at once
    goal = new goals.GoalY(Math.round(Math.min(destination.y, pos.y + 12)));
  } else {
    goal = new goals.GoalNear(Math.round(destination.x), Math.round(destination.y), Math.round(destination.z), Math.max(1, radius));
  }

  let navTimer = null;
  let error = null;
  try {
    const gotoPromise = bot.pathfinder.goto(goal);
    const timeoutPromise = new Promise((_, reject) => {
      navTimer = setTimeout(() => reject(new Error('Travel leg timeout')), timeoutMs);
    });
    await Promise.race([gotoPromise, timeoutPromise]);
  } catch (err) {
    error = err.message;
  } finally {
    if (navTimer) clearTimeout(navTimer);
    bot.pathfinder.setGoal?.(null);
    bot.clearControlStates?.();
  }

  // If pathfinder failed to climb towards a high waypoint, pillar up directly with lava-safe checks
  if (needsSteppedAscent && startTotal - distanceTo() < 3) {
    const { tryPillarUp } = require('./navigate');
    const pillared = await tryPillarUp(bot, Math.min(20000, timeoutMs));
    if (pillared) error = null;
  }

  const remaining = distanceTo();
  return {
    arrived: hasArrived(),
    progressed: startTotal - remaining >= 3,
    remaining,
    error
  };
}

/**
 * Parse a coordinate string into an integer destination, supporting labeled (x/y/z) or 2D/3D numbers
 * @param {string|object} target Coordinate string or position object
 * @returns {{ x: number, y: number|null, z: number, ignoreY: boolean }|null} Parsed coordinates or null
 */
function parseCoordinatesTarget(target) {
  if (target && typeof target === 'object' && Number.isFinite(target.x) && Number.isFinite(target.z)) {
    const hasY = target.y !== null && target.y !== undefined && Number.isFinite(Number(target.y));
    return {
      x: Math.round(Number(target.x)),
      y: hasY ? Math.round(Number(target.y)) : null,
      z: Math.round(Number(target.z)),
      ignoreY: !hasY || Boolean(target.ignoreY)
    };
  }
  if (typeof target !== 'string') return null;
  const text = target.trim();
  if (!text) return null;

  // Match labeled coordinates in any order (e.g. "x=71 z:90 y=66")
  const labeled = {};
  for (const match of text.matchAll(/\b([xyz])\s*[:=]?\s*(-?\d+(?:\.\d+)?)/gi)) {
    labeled[match[1].toLowerCase()] = Number(match[2]);
  }
  if (Number.isFinite(labeled.x) && Number.isFinite(labeled.z)) {
    const hasY = Number.isFinite(labeled.y);
    return {
      x: Math.round(labeled.x),
      y: hasY ? Math.round(labeled.y) : null,
      z: Math.round(labeled.z),
      ignoreY: !hasY
    };
  }

  // Reject bare strings that contain alphabetic words other than commas/spaces so waypoint names are preserved
  const stripped = text.replace(/[,;]/g, ' ').trim();
  if (!/^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){1,2}$/.test(stripped)) {
    return null;
  }
  const nums = stripped.split(/\s+/).map(Number);
  if (nums.length === 3 && nums.every(Number.isFinite)) {
    return { x: Math.round(nums[0]), y: Math.round(nums[1]), z: Math.round(nums[2]), ignoreY: false };
  }
  if (nums.length === 2 && nums.every(Number.isFinite)) {
    return { x: Math.round(nums[0]), y: null, z: Math.round(nums[1]), ignoreY: true };
  }
  return null;
}

/**
 * Travel back to a memorized milestone location, player destination, or raw coordinates, one leg per call
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string|object} target Waypoint name, 'player_destination', or coordinate payload
 * @returns {Promise<{ success: boolean, message: string }>} Travel result
 */
async function skillGoto(bot, state, target) {
  const dimension = getDimension(bot);

  if (target === 'player_destination') {
    const dest = state?.playerDestination;
    if (!dest || !Number.isFinite(dest.x) || !Number.isFinite(dest.z)) {
      if (state) state.playerDestination = null;
      return { success: false, message: 'No active player destination.' };
    }
    if (dest.dimension && dest.dimension !== dimension) {
      state.playerDestination = null;
      return {
        success: false,
        message: `Player destination is in ${dest.dimension} but bot is in ${dimension}; order cleared.`
      };
    }

    const coordLabel = `${dest.x} ${dest.ignoreY ? '' : `${dest.y} `}${dest.z}`.replace(/\s+/g, ' ');
    console.log(`[GOTO] Heading to player destination (${coordLabel})...`);
    const leg = await travelTowards(bot, dest, { radius: 4, ignoreY: Boolean(dest.ignoreY) });

    if (leg.arrived) {
      state.playerDestination = null;
      bot.chat(`Arrivé en ${coordLabel} !`);
      return { success: true, message: `Arrived at player destination (${coordLabel}).` };
    }
    if (leg.progressed) {
      dest.failedLegs = 0;
      return { success: true, message: `Moved closer to ${coordLabel}: ${Math.round(leg.remaining)} blocks remaining.` };
    }

    dest.failedLegs = (dest.failedLegs || 0) + 1;
    if (dest.failedLegs >= 5) {
      state.playerDestination = null;
      bot.chat(`Impossible d'atteindre ${coordLabel}, je reprends ma progression.`);
      return { success: false, message: `Aborted player destination (${coordLabel}) after repeated stalls.` };
    }
    return {
      success: false,
      message: `No progress towards ${coordLabel} (${leg.error || 'path blocked'}), ${Math.round(leg.remaining)} blocks remaining.`
    };
  }

  const parsedCoords = parseCoordinatesTarget(target);
  if (parsedCoords) {
    const travelPoint = {
      x: parsedCoords.x,
      y: parsedCoords.ignoreY ? Math.round(bot.entity?.position?.y ?? 64) : parsedCoords.y,
      z: parsedCoords.z
    };
    const coordLabel = `${parsedCoords.x} ${parsedCoords.ignoreY ? '' : `${parsedCoords.y} `}${parsedCoords.z}`.replace(/\s+/g, ' ');
    console.log(`[GOTO] Heading to coordinates (${coordLabel})...`);
    const leg = await travelTowards(bot, travelPoint, { radius: 4, ignoreY: parsedCoords.ignoreY });
    if (leg.arrived) {
      return { success: true, message: `Arrived at (${coordLabel}).` };
    }
    if (leg.progressed) {
      return { success: true, message: `Moved closer to (${coordLabel}): ${Math.round(leg.remaining)} blocks remaining.` };
    }
    return {
      success: false,
      message: `No progress towards (${coordLabel}) (${leg.error || 'path blocked'}), ${Math.round(leg.remaining)} blocks remaining.`
    };
  }

  const name = typeof target === 'string' ? target.toLowerCase().trim() : '';
  const waypoint = getWaypoint(state, name);
  if (!waypoint) {
    const known = listWaypoints(state).map(wp => wp.name).join(', ') || 'none';
    return { success: false, message: `Unknown waypoint '${target}'. Known waypoints: ${known}.` };
  }

  if (waypoint.dimension !== dimension) {
    return {
      success: false,
      message: `Waypoint '${name}' is in ${waypoint.dimension} but you are in ${dimension}. Travel through a portal first.`
    };
  }

  console.log(`[GOTO] Heading to waypoint '${name}' at (${waypoint.x}, ${waypoint.y}, ${waypoint.z})...`);
  const leg = await travelTowards(bot, waypoint, { radius: 4 });
  if (leg.arrived) {
    return { success: true, message: `Arrived at waypoint '${name}' (${waypoint.x}, ${waypoint.y}, ${waypoint.z}).` };
  }
  if (leg.progressed) {
    return { success: true, message: `Moved closer to waypoint '${name}': ${Math.round(leg.remaining)} blocks remaining.` };
  }
  return {
    success: false,
    message: `No progress towards waypoint '${name}' (${leg.error || 'path blocked'}), ${Math.round(leg.remaining)} blocks remaining.`
  };
}

module.exports = { skillGoto, travelTowards, parseCoordinatesTarget, LEG_DISTANCE };
