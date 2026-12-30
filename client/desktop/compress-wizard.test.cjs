'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const { openCompressWizard, WIZARD_SOURCE } = require('./compress-wizard.cjs');

test('openCompressWizard rejects an empty selection without spawning anything', async () => {
  const r = await openCompressWizard([]);
  assert.equal(r.ok, false);
  if (process.platform === 'win32') assert.equal(r.error, 'no paths');
});

// 内嵌的 C# 一旦写坏，右键「压缩…」在真机上只会报一句 Add-Type 编译错误——这里先编一遍（不调 Invoke、不弹窗）。
test('embedded C# compiles under Windows PowerShell', { skip: process.platform !== 'win32' }, () => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'\n${WIZARD_SOURCE}\n'@`,
    "[Console]::Out.Write([BridgeCompressWizard].GetMethod('Run').ToString())",
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Run\(System\.String\[\], System\.String, Int32\)/);
});
