'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePageKey,
  minSizeForPage,
  buildPageUrl,
  computePageBounds,
  pageKeyForAgentFunc,
  pickBestPageRecord,
} = require('./page-windows.cjs');

test('normalizePageKey accepts builtins, aliases and valid plugin app keys', () => {
  assert.equal(normalizePageKey('claude'), 'claude');
  assert.equal(normalizePageKey('AGY'), 'agy');
  assert.equal(normalizePageKey('vertex'), 'studio');
  assert.equal(normalizePageKey('gemini'), 'studio');
  assert.equal(normalizePageKey('dimensio'), 'harness');
  assert.equal(normalizePageKey('codex'), 'chatgpt');
  assert.equal(normalizePageKey('files'), 'files');
  assert.equal(normalizePageKey('app:my-plugin:board'), 'app:my-plugin:board');

  assert.equal(normalizePageKey(''), '');
  assert.equal(normalizePageKey('home'), '');
  assert.equal(normalizePageKey('settings'), '');
  assert.equal(normalizePageKey('app:bad/id:x'), '');
  assert.equal(normalizePageKey('javascript:alert(1)'), '');
});

test('buildPageUrl encodes page key cleanly', () => {
  assert.equal(buildPageUrl('http://127.0.0.1:8787/', 'claude'), 'http://127.0.0.1:8787/?page=claude');
  assert.equal(buildPageUrl('https://bridge.example.com', 'app:demo:calc'), 'https://bridge.example.com/?page=app%3Ademo%3Acalc');
  assert.equal(buildPageUrl('http://127.0.0.1:8787', 'home'), '');
});

test('computePageBounds restores saved position and cascades additional instances inside workArea', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const first = computePageBounds({
    key: 'claude',
    saved: { x: 200, y: 120, width: 1100, height: 780, maximized: true },
    workArea,
    cascadeIndex: 0,
  });
  assert.equal(first.x, 200);
  assert.equal(first.y, 120);
  assert.equal(first.width, 1100);
  assert.equal(first.height, 780);
  assert.equal(first.maximized, true);

  const second = computePageBounds({
    key: 'claude',
    saved: { x: 200, y: 120, width: 1100, height: 780, maximized: true },
    workArea,
    cascadeIndex: 1,
  });
  assert.equal(second.x, 236);
  assert.equal(second.y, 156);
  assert.equal(second.maximized, false);

  const offscreen = computePageBounds({
    key: 'files',
    saved: { x: 5000, y: 5000, width: 900, height: 650, maximized: false },
    anchorBounds: { x: 100, y: 80, width: 1380, height: 900 },
    workArea,
    cascadeIndex: 0,
  });
  assert.equal(offscreen.x, 136);
  assert.equal(offscreen.y, 116);
  assert.deepEqual({ w: offscreen.minWidth, h: offscreen.minHeight }, { w: minSizeForPage('files').width, h: minSizeForPage('files').height });
});

test('pageKeyForAgentFunc and pickBestPageRecord pick most recently focused live window', () => {
  assert.equal(pageKeyForAgentFunc('agy'), 'agy');
  assert.equal(pageKeyForAgentFunc('codex'), 'chatgpt');
  assert.equal(pageKeyForAgentFunc('dimensio'), 'harness');
  assert.equal(pageKeyForAgentFunc(''), 'claude');

  const live = (destroyed = false) => ({ isDestroyed: () => destroyed });
  const r1 = { id: 'pg-1', key: 'claude', win: live(false), createdAt: 10, lastFocusedAt: 100 };
  const r2 = { id: 'pg-2', key: 'claude', win: live(false), createdAt: 20, lastFocusedAt: 200 };
  const r3 = { id: 'pg-3', key: 'claude', win: live(true), createdAt: 30, lastFocusedAt: 300 };
  assert.equal(pickBestPageRecord([r1, r2, r3], 'claude'), r2);
  assert.equal(pickBestPageRecord([r3], 'claude'), null);
});
