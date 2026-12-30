'use strict';

const fs = require('node:fs');
const path = require('node:path');

function rotate(file, generations) {
  for (let index = generations; index >= 1; index -= 1) {
    const source = index === 1 ? file : `${file}.${index - 1}`;
    const target = `${file}.${index}`;
    try { fs.rmSync(target, { force: true }); } catch {}
    try {
      if (fs.existsSync(source)) fs.renameSync(source, target);
    } catch { /* rotation is best-effort; the current log must remain writable */ }
  }
}

function appendRotatingLog(file, entry, options = {}) {
  const maxBytes = Math.max(1, Math.floor(Number(options.maxBytes) || 8 * 1024 * 1024));
  const generations = Math.max(0, Math.floor(Number(options.generations) || 0));
  const text = String(entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch {}
  if (size > 0 && size + Buffer.byteLength(text) > maxBytes) rotate(file, generations);
  fs.appendFileSync(file, text);
}

module.exports = { appendRotatingLog };
