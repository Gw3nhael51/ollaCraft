const test = require('node:test');
const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadProgress } = require('../src/core/progress');
const config = require('../src/infrastructure/config');
const recovery = require('../src/agent/recovery');

const STEP_MS = 30 * 1000;

/**
 * Build a bot standing still on open ground
 * @returns {object} Mock bot
 */
function createBot() {
  return {
    version: '1.20.4', registry: mcData, health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    entity: { position: new Vec3(0, 65, 0) },
    inventory: { slots: new Array(46).fill(null), items: () => [], emptySlotCount: () => 30 },
    findBlock: () => null, findBlocks: () => [], recipesFor: () => [], chat() {}, stopDigging() {}, clearControlStates() {},
    blockAt: (pos) => (pos.y < 65
      ? { name: 'stone', boundingBox: 'block', position: pos }
      : { name: 'air', boundingBox: 'empty', position: pos }),
    pathfinder: { setGoal() {} }
  };
}

/**
 * Build a minimal game state
 * @param {string} [objective='iron_chestplate'] Current objective
 * @returns {object} State
 */
function createState(objective = 'iron_chestplate') {
  return {
    currentObjective: objective, base: {}, milestones: {}, stronghold: { throws: [] }, endPortal: {}, actionHistory: [],
    waypoints: { home: { x: 60, y: 65, z: 0, dimension: 'overworld' } },
    lastActionResult: null, recovery: null, stages: null, metrics: {}, progressFile: null, reconnect: null
  };
}

/**
 * Run failing or idle cycles without net movement
 * @param {object} bot Mock bot
 * @param {object} state Game state
 * @param {number} from First timestamp
 * @param {number} count Number of cycles
 * @param {Function} [pace] Called with the cycle index to move the bot a little
 * @returns {number} Last timestamp
 */
function idle(bot, state, from, count, pace = () => {}) {
  let now = from;
  for (let i = 0; i < count; i++) {
    now += STEP_MS;
    pace(i);
    recovery.recordOutcome(bot, state, { action: 'explore', target: `spot${i}` }, { success: true, message: 'moved' }, now);
  }
  return now;
}

test('a bot pacing in place is reported stuck within the window, even when its actions succeed', () => {
  const bot = createBot();
  const state = createState();
  const cycles = config.STUCK.windowMs / STEP_MS;
  idle(bot, state, 0, cycles, i => { bot.entity.position = new Vec3(i % 2 ? 5 : 0, 65, 0); });
  assert.doesNotMatch(recovery.detectStuck(bot, state).reason || '', /immobile/);
  idle(bot, state, cycles * STEP_MS, 1);
  assert.match(recovery.detectStuck(bot, state).reason, /immobile/);
});

test('real movement, useful work and a pause all reset the clock', () => {
  for (const reset of ['move', 'work', 'pause']) {
    const bot = createBot();
    const state = createState();
    let now = idle(bot, state, 0, 6);
    if (reset === 'move') bot.entity.position = new Vec3(40, 65, 0);
    if (reset === 'pause') now += 60 * 60 * 1000;
    const decision = reset === 'work' ? { action: 'mine', target: 'log' } : { action: 'explore', target: 'none' };
    recovery.recordOutcome(bot, state, decision, { success: true, message: 'ok' }, now + STEP_MS);
    assert.doesNotMatch(recovery.detectStuck(bot, state).reason || '', /immobile/, reset);
  }
});

test('each failed way out is left out: dig, pillar, detour, waypoint, then the stage is postponed', () => {
  const bot = createBot();
  const state = createState();
  let now = idle(bot, state, 0, 8);
  const seen = [];
  for (let i = 0; i < 5; i++) {
    const verdict = recovery.detectStuck(bot, state);
    assert.equal(verdict.stuck, true);
    const { decision } = recovery.forceRecovery(bot, state, verdict.reason);
    seen.push(`${decision.action}:${decision.target}`);
    now = idle(bot, state, now, 3);
  }
  assert.deepEqual(seen, ['unstuck:dig', 'unstuck:pillar', 'explore:relocate', 'goto:home', 'explore:relocate']);
  assert.ok(state.stages.postponed.iron_chestplate);

  // Leaving the spot makes every method available again
  bot.entity.position = new Vec3(40, 65, 0);
  now = idle(bot, state, now, 1);
  assert.deepEqual(state.recovery.monitor.tried, []);
});

test('a required stage is never postponed by the ladder, and portal work is given more time', () => {
  const bot = createBot();
  const state = createState('raw_iron');
  let now = idle(bot, state, 0, 8);
  for (let i = 0; i < 5; i++) {
    recovery.forceRecovery(bot, state, 'immobile');
    now = idle(bot, state, now, 3);
  }
  assert.deepEqual(state.stages.postponed, {});
  assert.ok(state.stages.blocked.raw_iron);

  const portal = createState('nether_portal');
  idle(bot, portal, 0, 8);
  assert.doesNotMatch(recovery.detectStuck(bot, portal).reason || '', /immobile/);
});

test('once every way out failed the bot reconnects, saves first and never loops', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const progressFile = path.join(dir, 'progress.json');
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));

  let quits = 0;
  const bot = createBot();
  bot.quit = () => {
    assert.ok(JSON.parse(fs.readFileSync(progressFile, 'utf8')).reconnect.at, 'saved before leaving');
    quits += 1;
  };
  const state = { ...createState(), progressFile };
  const exhaust = (target) => {
    let now = idle(bot, target, 0, 8);
    for (let i = 0; i < 6; i++) {
      recovery.forceRecovery(bot, target, 'immobile');
      now = idle(bot, target, now, 3);
    }
  };
  exhaust(state);
  assert.equal(quits, 1);

  // The next process reads the date back: still stuck, it says so and does not leave again
  const restarted = createState();
  loadProgress(restarted, progressFile);
  exhaust(restarted);
  assert.equal(quits, 1);
  assert.equal(lines.filter(l => /is still stuck/.test(l)).length, 1);

  // Long after, it may try again, and reports that the bot moves
  restarted.reconnect = { ...restarted.reconnect, at: Date.now() - config.STUCK.reconnectEveryMs - 1, pending: true };
  bot.entity.position = new Vec3(40, 65, 0);
  idle(bot, restarted, 0, 1);
  assert.equal(lines.filter(l => /moves again/.test(l)).length, 1);
  exhaust(restarted);
  assert.equal(quits, 2);
});

test('without a saved date the bot never leaves the server by itself', () => {
  const bot = createBot();
  bot.quit = () => assert.fail('would restart in a loop');
  const state = createState();
  let now = idle(bot, state, 0, 8);
  for (let i = 0; i < 7; i++) {
    recovery.forceRecovery(bot, state, 'immobile');
    now = idle(bot, state, now, 3);
  }
  assert.equal(state.reconnect, null);
});
