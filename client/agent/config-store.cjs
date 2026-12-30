'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const waitCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(waitCell, 0, 0, Math.max(1, Math.round(ms)));
}

function readJson(file, fallback = {}) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function readJsonForUpdate(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`拒绝覆盖损坏的 JSON：${file}（${error.message}）`);
  }
}

function acquireFileLock(file, { timeoutMs = 3000, staleMs = 30_000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      return () => {
        try { fs.closeSync(fd); } catch {}
        try { fs.rmSync(lock, { force: true }); } catch {}
      };
    } catch (error) {
      // Windows may surface a concurrently-held/deleting lock as EPERM or EACCES
      // instead of EEXIST. Treat those as contention and let the bounded retry
      // distinguish a transient race from a real permissions problem.
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) throw new Error(`等待配置锁超时：${lock}`);
      sleepSync(Math.min(25, Math.max(1, deadline - Date.now())));
    }
  }
}

function writeTextAtomicUnlocked(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function writeTextFileLocked(file, text, options) {
  const release = acquireFileLock(file, options);
  try {
    writeTextAtomicUnlocked(file, String(text));
  } finally {
    release();
  }
}

function writeJsonFileLocked(file, value, options) {
  writeTextFileLocked(file, JSON.stringify(value, null, 2), options);
  return value;
}

function updateJsonFileLocked(file, fallback, mutate, options) {
  const release = acquireFileLock(file, options);
  try {
    const current = readJsonForUpdate(file, fallback);
    const next = mutate(current);
    if (next === undefined) throw new Error('配置更新函数没有返回新值');
    writeTextAtomicUnlocked(file, JSON.stringify(next, null, 2));
    return next;
  } finally {
    release();
  }
}

module.exports = Object.freeze({
  acquireFileLock,
  readJson,
  writeTextFileLocked,
  writeJsonFileLocked,
  updateJsonFileLocked,
});
