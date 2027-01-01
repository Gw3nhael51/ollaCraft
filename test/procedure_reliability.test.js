const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.20.4');
const state = require('../src/core/state');
const { getFormatSchema } = require('../src/agent/ollama');
const { cleanTargetIdentifier, runManagerCycle } = require('../src/agent/manager');
const { handleSurvivalRequest } = require('../src/agent/loop');
const { IDENTIFIER_MAX_LENGTH } = require('../src/procedures/schema');
const { ProcedureMemory } = require('../src/procedures/memory');
const { ProcedureFailureLog, evaluateObjectiveCoverage } = require('../src/procedures/matcher');
const { createDefaultRegistry } = require('../src/procedures/registry');
const { validateProcedure } = require('../src/procedures/validator');

const LONG_ID = 'craft_iron_chestplate_from_raw_iron';

/**
 * Build a one-step crafting procedure
 * @param {string} id Identifier
 * @param {object} [extra={}] Fields overriding the default ones
 * @returns {object} Procedure
 */
function craftProcedure(id, extra = {}) {
  return {
    id, version: 1, name: 'Craft a chestplate', status: 'experimental',
    steps: [{ id: 'step_1', action: 'craft_recipe', parameters: { recipe: 'iron_chestplate' } }],
    metadata: { tags: ['iron_chestplate'], confidenceScore: 0.5 },
    ...extra
  };
}

test('a long procedure name fits in the model output and is never cut', () => {
  assert.ok(LONG_ID.length > 32);
  assert.equal(getFormatSchema('joueur').properties.target.maxLength, IDENTIFIER_MAX_LENGTH);
  assert.equal(getFormatSchema('manager').properties.suggestedTarget.maxLength, IDENTIFIER_MAX_LENGTH);

  const previous = state.procedureMemory;
  try {
    state.procedureMemory = new ProcedureMemory();
    state.procedureMemory.register(craftProcedure(LONG_ID));
    assert.equal(cleanTargetIdentifier(LONG_ID), LONG_ID);
  } finally {
    state.procedureMemory = previous;
  }
});

test('a procedure crafting from raw iron without smelting is refused', () => {
  const registry = createDefaultRegistry();
  const invalid = validateProcedure(craftProcedure(LONG_ID), registry);
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some(error => error.code === 'MISSING_SMELTING_STEP'));

  const withIngots = craftProcedure(LONG_ID, {
    preconditions: [{ type: 'inventory_item', item: 'iron_ingot', operator: 'gte', count: 8 }]
  });
  assert.ok(!validateProcedure(withIngots, registry).errors.some(error => error.code === 'MISSING_SMELTING_STEP'));
  assert.ok(!validateProcedure(craftProcedure('craft_iron_chestplate'), registry).errors.some(error => error.code === 'MISSING_SMELTING_STEP'));
});

test('a stored procedure without smelting is set aside and its file is kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'procedures-'));
  const file = path.join(dir, `${LONG_ID}.json`);
  fs.writeFileSync(file, JSON.stringify(craftProcedure(LONG_ID)));
  fs.writeFileSync(path.join(dir, 'craft_iron_chestplate.json'), JSON.stringify(craftProcedure('craft_iron_chestplate')));
  const before = fs.readFileSync(file, 'utf8');

  const memory = new ProcedureMemory({ storageDir: dir });
  assert.equal(await memory.loadAll(), 1);
  assert.equal(memory.get(LONG_ID), null);
  assert.ok(memory.setAside.has(LONG_ID));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.rmSync(dir, { recursive: true });
});

test('a procedure failing twice is left out, then gets a single new chance after the delay', () => {
  const memory = new ProcedureMemory();
  memory.register(craftProcedure('craft_iron_chestplate'));
  const failureLog = new ProcedureFailureLog();
  const coverage = () => evaluateObjectiveCoverage(memory, 'iron_chestplate', null, { failureLog }).status;

  failureLog.record('craft_iron_chestplate', false);
  assert.equal(coverage(), 'experimental_available');
  failureLog.record('craft_iron_chestplate', false);
  assert.notEqual(coverage(), 'experimental_available');

  const later = Date.now() + 31 * 60 * 1000;
  assert.equal(failureLog.isExcluded('craft_iron_chestplate', later), false);
  failureLog.record('craft_iron_chestplate', false, later);
  assert.equal(failureLog.isExcluded('craft_iron_chestplate', later + 1000), true);
  failureLog.record('craft_iron_chestplate', true, later);
  assert.equal(failureLog.isExcluded('craft_iron_chestplate', later + 1000), false);
});

test('a procedure the model names wrongly stops being assigned after two misses', async () => {
  const saved = { ...state };
  const slots = new Array(46).fill(null);
  const bot = {
    version: '1.20.4', registry: mcData, health: 20, food: 20, game: { dimension: 'overworld' }, entities: {},
    entity: { position: new Vec3(0, 64, 0) }, inventory: { slots, items: () => [], emptySlotCount: () => 30 },
    findBlock: () => null, findBlocks: () => [], recipesFor: () => [], chat() {}, stopDigging() {}, clearControlStates() {},
    blockAt: (pos) => ({ name: 'air', boundingBox: 'empty', position: pos }), pathfinder: { setGoal() {} }
  };
  try {
    const memory = new ProcedureMemory();
    memory.register(craftProcedure('craft_iron_chestplate'));
    Object.assign(state, {
      isSurviving: true, currentObjective: 'iron_chestplate', manualObjective: true, procedureMemory: memory,
      procedureFailures: new ProcedureFailureLog(), recovery: null, actionHistory: [], managerSubGoal: null, stages: null, progressFile: null
    });
    for (let i = 0; i < 2; i++) {
      await runManagerCycle(bot);
      assert.equal(state.managerSubGoal.procedureId, 'craft_iron_chestplate', `assignment ${i + 1}`);
      state.recovery = { ...(state.recovery || {}), failures: new Map(), forcedQueue: [{ action: 'procedure', target: 'craft_iron_chest', qty: 1 }] };
      await handleSurvivalRequest(bot, state.survivalSessionId, { scheduleNext: false, runManagerFn: async () => {}, askOllamaFn: async () => null });
      assert.equal(state.lastActionResult.success, false);
    }
    await runManagerCycle(bot, { askOllamaFn: async () => null, enableProcedureGeneration: false });
    assert.notEqual(state.managerSubGoal?.procedureId, 'craft_iron_chestplate');
  } finally {
    Object.assign(state, saved);
  }
});
