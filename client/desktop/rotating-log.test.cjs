'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendRotatingLog } = require('./rotating-log.cjs');

test('appendRotatingLog keeps only the configured generations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-rotating-log-'));
  const file = path.join(dir, 'desktop.log');
  try {
    for (let index = 1; index <= 6; index += 1) {
      appendRotatingLog(file, `entry-${index}\n`, { maxBytes: 9, generations: 3 });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), 'entry-6\n');
    assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), 'entry-5\n');
    assert.equal(fs.readFileSync(`${file}.2`, 'utf8'), 'entry-4\n');
    assert.equal(fs.readFileSync(`${file}.3`, 'utf8'), 'entry-3\n');
    assert.equal(fs.existsSync(`${file}.4`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
