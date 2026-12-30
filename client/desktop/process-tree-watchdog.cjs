'use strict';

const { spawnSync } = require('node:child_process');

const targetPid = Number(process.argv[2]);
if (!Number.isInteger(targetPid) || targetPid <= 0 || targetPid === process.pid) process.exit(2);

let disarmed = false;
let finished = false;

function finish() {
  if (finished) return;
  finished = true;
  if (!disarmed) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
      } else {
        process.kill(targetPid, 'SIGTERM');
      }
    } catch {}
  }
  process.exit(0);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (String(chunk).includes('disarm')) disarmed = true;
});
process.stdin.once('end', finish);
process.stdin.once('close', finish);
process.stdin.once('error', finish);
process.stdin.resume();
