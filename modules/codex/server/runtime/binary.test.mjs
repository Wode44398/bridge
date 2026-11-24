import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundledCodex, forgetResolvedCodex, locateCodex, resolveCodex, setExtraCandidate } from './binary.mjs';

function withCodexBin(value, fn) {
  const saved = process.env.CODEX_BIN;
  if (value == null) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = value;
  try { return fn(); } finally {
    if (saved == null) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = saved;
    forgetResolvedCodex();
  }
}

test('CODEX_BIN 只在文件存在时用', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-bin-test-'));
  try {
    const real = path.join(dir, 'codex.exe');
    writeFileSync(real, '');
    withCodexBin(real, () => assert.deepEqual(locateCodex(), { file: real, viaShell: false }));
    const cmd = path.join(dir, 'codex.cmd');
    writeFileSync(cmd, '');
    withCodexBin(cmd, () => assert.deepEqual(locateCodex(), { file: cmd, viaShell: true }));
    const gone = path.join(dir, 'deleted-hash', 'codex.exe');
    withCodexBin(gone, () => assert.notEqual(locateCodex().file, gone));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('下载器候选：排在 CODEX_BIN 与扩展包自带之后、本机安装之前；返回不存在的路径或抛错就跳过', { skip: bundledCodex() ? '扩展包自带了 codex，排在下载器前面' : false }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-bin-test-'));
  try {
    const downloaded = path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    writeFileSync(downloaded, '');
    withCodexBin(null, () => {
      setExtraCandidate(() => downloaded);
      assert.deepEqual(locateCodex(), { file: downloaded, viaShell: false, appServerArgs: ['app-server'] });
      assert.equal(resolveCodex().file, downloaded);
      // 下载版的独立 app-server 不认 app-server 子命令：带自己的启动参数
      setExtraCandidate(() => ({ file: downloaded, args: [] }));
      assert.deepEqual(locateCodex().appServerArgs, []);
      setExtraCandidate(() => ({ path: downloaded }));
      assert.equal(locateCodex().file, downloaded, '也接受 { path } 形状');
      setExtraCandidate(() => path.join(dir, 'missing'));
      assert.notEqual(locateCodex().file, path.join(dir, 'missing'));
      setExtraCandidate(() => { throw new Error('x'); });
      assert.ok(locateCodex().file);
    });
    const explicit = path.join(dir, 'explicit.exe');
    writeFileSync(explicit, '');
    withCodexBin(explicit, () => {
      setExtraCandidate(() => downloaded);
      assert.equal(locateCodex().file, explicit, 'CODEX_BIN 优先');
    });
  } finally {
    setExtraCandidate(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
