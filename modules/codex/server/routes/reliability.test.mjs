import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const dir = mkdtempSync(join(tmpdir(), 'cx-settings-'));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
Object.assign(process.env, {
  BRIDGE_DATA_ROOT: dir, BRIDGE_USERS_ROOT: join(dir, 'members'), CODEX_HOME: join(dir, 'home'),
  BRIDGE_MODULES_SKIP: 'agy,studio,dimensio', CODEX_BIN: process.execPath,
});
writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 1, vaultPath: dir, token: 'codex-recovery-test-only' }));
const { loadModules } = await import('@bridge/core/modules/registry.mjs');
await loadModules();
const { registerCodexSettingsRoutes } = await import('./settings.mjs');
const { records, openStore, closeStore } = await import('../recovery/state.mjs');
const router = new Map();
registerCodexSettingsRoutes({ on(method, path, fn) { router.set(method + ' ' + path, fn); } }, { identify: req => req.identity });

const host = { kind: 'admin' };
const member = { kind: 'user', user: 'reader', tier: 'pro', agents: ['codex'] };
async function request(identity, body, path = body === undefined ? 'settings' : 'reliability') {
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
  req.identity = identity;
  req.url = '/api/codex/' + path;
  req.headers = {};
  const res = {
    writeHead(status) { this.status = status; },
    end(text) { this.writableEnded = true; this.data = text.startsWith('{') ? JSON.parse(text) : text; },
  };
  await router.get((body === undefined ? 'GET ' : 'POST ') + req.url)(req, res);
  return res;
}

test('恢复开关按当前账号落盘，不能借此写号池、改别人的设置或重开已取消的任务', async () => {
  assert.equal((await request(host)).data.effective.reliability.autoResumeOnNetwork, true);
  assert.equal((await request(member)).data.effective.reliability.autoResumeOnNetwork, false);
  assert.equal((await request({ kind: 'share' }, { autoResumeOnRestart: true })).status, 401);
  assert.equal((await request({ ...member, agents: [] }, { autoResumeOnRestart: true })).status, 403);
  assert.equal((await request(member, { goalsEnabled: true })).status, 400);
  assert.equal((await request(member, { autoResumeOnNetwork: true, key: 'admin' })).status, 400);
  const changed = await request(member, { autoResumeOnNetwork: true });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.settings, undefined);
  assert.equal((await request(member)).data.effective.reliability.autoResumeOnNetwork, true);
  openStore(join(dir, 'recoveries.json'), { wake() {}, abandoned() {} });
  records.set('owner', { sessionId: 'owner', key: 'admin', reason: 'network' });
  records.set('member', { sessionId: 'member', key: 'u:reader', reason: 'network' });
  try {
    assert.equal((await request(host, { autoResumeOnNetwork: false })).status, 200);
    assert.equal(records.has('owner'), false);
    assert.equal(records.has('member'), true);
    assert.equal((await request(host, { autoResumeOnNetwork: true })).status, 200);
    assert.equal(records.has('owner'), false);
  } finally { closeStore(); }
});

test('缓存临期选择由管理员保存，成员不能设置自动压缩', async () => {
  const patch = { behavior: { cacheExpiry: 'compact', cacheMinutes: '30' } };
  assert.equal((await request(member, patch, 'settings')).status, 403);
  assert.equal((await request(host, patch, 'settings')).status, 200);
  const data = (await request(host)).data.settings.behavior;
  assert.equal(data.cacheExpiry, 'compact');
  assert.equal(data.cacheMinutes, '30');
});
