'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getLru, setLru } = require('./bounded-map.cjs');

test('setLru enforces the limit and getLru refreshes recency', () => {
  const map = new Map();
  setLru(map, 'a', 1, 2);
  setLru(map, 'b', 2, 2);
  assert.equal(getLru(map, 'a'), 1);
  setLru(map, 'c', 3, 2);
  assert.deepEqual([...map.keys()], ['a', 'c']);
  assert.equal(getLru(map, 'missing'), undefined);
});
