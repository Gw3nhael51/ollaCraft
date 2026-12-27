const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Vec3 } = require('vec3');
const { skillUnstuck } = require('../src/actions/behaviors/movement/navigate');

const SRC_DIR = path.join(__dirname, '..', 'src');

/**
 * List every JavaScript file of a directory, recursively
 * @param {string} dir Directory to walk
 * @returns {string[]} Absolute file paths
 */
function listSources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('unstuck does not crash when the bot stands in lava and reports it honestly', async () => {
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), isInLava: true, isInWater: false, onGround: false },
    blockAt: (pos) => ({ name: 'lava', position: pos, boundingBox: 'empty' }),
    findBlock: () => null,
    findBlocks: () => [],
    inventory: { items: () => [] },
    entities: {},
    pathfinder: { setGoal: () => {} },
    clearControlStates: () => {},
    setControlState: () => {},
    lookAt: async () => {},
    look: async () => {},
    waitForTicks: async () => {}
  };
  const result = await skillUnstuck(bot);
  assert.equal(result.success, false);
});

test('every name destructured from a local module is really exported', () => {
  const missing = [];
  for (const file of listSources(SRC_DIR)) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [, names, target] of source.matchAll(/const\s*\{([^}]+)\}\s*=\s*require\('(\.[^']+)'\)/g)) {
      const resolved = require.resolve(path.resolve(path.dirname(file), target));
      if (path.basename(resolved) === 'index.js' && path.dirname(resolved) === SRC_DIR) continue;
      const exported = require(resolved);
      for (const name of names.split(',').map(part => part.trim().split(':')[0].trim()).filter(Boolean)) {
        if (!(name in exported)) missing.push(`${path.relative(SRC_DIR, file)}: ${name}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});
