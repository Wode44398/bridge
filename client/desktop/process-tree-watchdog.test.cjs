'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const watchdog = path.join(__dirname, 'process-tree-watchdog.cjs');

function waitForExit(child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => reject(new Error(`process ${child.pid} did not exit`)), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`target ${pid} is still alive`);
}

function spawnTarget() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

test('watchdog disarm leaves a live target alone', async () => {
  const target = spawnTarget();
  const guard = spawn(process.execPath, [watchdog, String(target.pid)], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  try {
    guard.stdin.end('disarm\n');
    await waitForExit(guard);
    assert.equal(isAlive(target.pid), true);
  } finally {
    try { target.kill(); } catch {}
    await waitForExit(target).catch(() => {});
  }
});

test('watchdog kills the target when its parent pipe closes armed', async () => {
  const target = spawnTarget();
  const guard = spawn(process.execPath, [watchdog, String(target.pid)], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  try {
    guard.stdin.end();
    await waitForExit(guard);
    await waitUntilDead(target.pid);
  } finally {
    try { target.kill(); } catch {}
    await waitForExit(target).catch(() => {});
  }
});
