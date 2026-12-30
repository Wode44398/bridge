'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const {
  readJson,
  writeJsonFileLocked,
  updateJsonFileLocked,
} = require('../agent/config-store.cjs');

function withTempConfig(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-config-store-'));
  const file = path.join(dir, 'client.json');
  return Promise.resolve(fn(file)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('locked updates are atomic and preserve unrelated fields', async () => {
  await withTempConfig((file) => {
    writeJsonFileLocked(file, { relay: { token: 'paired' }, notify: { tasks: true } });
    updateJsonFileLocked(file, {}, (cfg) => ({
      ...cfg,
      shortcuts: { ...(cfg.shortcuts || {}), 'quick-ask': 'Alt+Space' },
    }));
    assert.deepEqual(readJson(file), {
      relay: { token: 'paired' },
      notify: { tasks: true },
      shortcuts: { 'quick-ask': 'Alt+Space' },
    });
    assert.deepEqual(
      fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock')),
      [],
    );
  });
});

test('an invalid existing config is never replaced with an empty fallback', async () => {
  await withTempConfig((file) => {
    fs.writeFileSync(file, '{"relay":');
    assert.throws(
      () => updateJsonFileLocked(file, {}, (cfg) => ({ ...cfg, shortcuts: {} })),
      /拒绝覆盖损坏的 JSON/,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{"relay":');
  });
});

test('cross-process updates serialize without losing writes or corrupting JSON', async () => {
  await withTempConfig(async (file) => {
    writeJsonFileLocked(file, { count: 0 });
    const helper = require.resolve('../agent/config-store.cjs');
    const source = [
      'const store = require(process.argv[1]);',
      'const file = process.argv[2];',
      'for (let i = 0; i < 40; i += 1) {',
      '  store.updateJsonFileLocked(file, { count: 0 }, (cfg) => ({ ...cfg, count: Number(cfg.count || 0) + 1 }));',
      '}',
    ].join('\n');
    const run = () => new Promise((resolve, reject) => {
      execFile(process.execPath, ['-e', source, helper, file], { windowsHide: true }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    await Promise.all([run(), run(), run(), run()]);
    assert.equal(readJson(file).count, 160);
  });
});
