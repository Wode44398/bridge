import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reliabilitySettings, saveReliability } from './reliability.mjs';

test('自动恢复按登录身份隔离，管理员默认开启，成员自主开启，局部修改不丢其他项', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cx-reliability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = { kind: 'admin', dataDir: dir };
  const b = { kind: 'user', dataDir: path.join(dir, 'user') };
  assert.equal(reliabilitySettings(a).autoResumeOnRestart, true);
  assert.equal(reliabilitySettings(b).autoContinueOnLimit, false);
  saveReliability(b, { autoResumeOnNetwork: true });
  saveReliability(b, { autoResumeOnRestart: true });
  saveReliability(a, { autoResumeOnNetwork: false });
  assert.deepEqual(reliabilitySettings(b), { autoResumeOnRestart: true, autoResumeOnNetwork: true, autoContinueOnLimit: false });
  assert.equal(reliabilitySettings(a).autoResumeOnNetwork, false);
  for (const invalid of [null, {}, [], { other: true }, { autoContinueOnLimit: 'false' }, { autoResumeOnRestart: false, foreign: true }]) {
    assert.throws(() => saveReliability(b, invalid), { status: 400 });
  }
  assert.equal(reliabilitySettings(b).autoResumeOnRestart, true);
  assert.throws(() => saveReliability({ ...b, kind: 'share' }, { autoResumeOnRestart: true }), { status: 403 });
});
