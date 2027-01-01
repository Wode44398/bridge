// 走真实中枢和 Studio 的进程内 MCP。引用不存在的作品，在创建任务、访问上游之前即失败。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-media-'));
after(() => rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  BRIDGE_DATA_ROOT: dir, BRIDGE_USERS_ROOT: path.join(dir, 'users'), BRIDGE_MODULES_SKIP: 'codex,agy,dimensio',
  BRIDGE_VERTEX_RELAY: '', BRIDGE_MODULES_BUILTIN: '1',
});
writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 1, vaultPath: dir, token: 'codex-media-test-only' }));
const { moduleClaudeMcp, loadModules } = await import('@bridge/core/modules/registry.mjs');
await loadModules();
const { setStudioHostSettings } = await import('@bridge/core/runtime/studio-settings.mjs');
const { moduleGroups } = await import('./groups/modules.mjs');
const { callHandler, namespaceSpec } = await import('./hub.mjs');
const ctx = { kind: 'admin', key: 'admin', allowStudio: true, cwd: dir, media: path.join(dir, 'media') };
const group = () => moduleGroups(ctx).find((g) => g.key === 'media');
const set = (patch) => assert.equal(setStudioHostSettings(patch).ok, true);
const missing = { prompt: 'test', continueFrom: '00000000-0000-4000-8000-000000000001' };
const generation = () => ({
  agent: 'codex', sessionId: 'thread', turnId: 'turn', ctxKey: ctx.key, cwd: dir, approvalPolicy: 'never',
  events: [], subscribers: new Set(), abort: new AbortController(),
});

test('Studio 工厂按调用方独立开关，保留身份与种类限制，新线程清单不沿用旧设置', async () => {
  assert.ok(moduleClaudeMcp(ctx).media);
  assert.equal(group(), undefined);
  for (const claudeMedia of [true, false]) for (const codexMedia of [true, false]) {
    set({ claudeMedia, codexMedia });
    assert.equal(!!moduleClaudeMcp(ctx).media, claudeMedia);
    assert.equal(!!group(), codexMedia);
  }
  set({ claudeMedia: false, codexMedia: true });
  assert.equal(moduleClaudeMcp(ctx, { agent: 'other' }).media, undefined);
  assert.equal(moduleGroups({ ...ctx, allowStudio: false }).some((g) => g.key === 'media'), false);
  const names = async () => (await namespaceSpec(group(), ctx, dir)).tools.map((t) => t.name).sort();
  assert.ok((await names()).includes('generate_video'));
  set({ agentVideo: false, agentMusic: false, agentSpeech: false });
  assert.deepEqual(await names(), ['generate_image', 'list_media_models']);
  const gen = generation();
  const call = (tool, args) => callHandler(ctx, () => gen)({ method: 'item/tool/call', params: {
    threadId: 'thread', turnId: 'turn', callId: 'call_1', namespace: 'bridge_media', tool, arguments: args,
  } });
  const list = await call('list_media_models', {});
  assert.match(list.result.contentItems[0].text, /【图像】/);
  assert.doesNotMatch(list.result.contentItems[0].text, /【(视频|配音|音乐)】/);
  const res = await call('generate_image', { ...missing, agent: 'claude', callId: 'forged' });
  assert.equal(res.result.success, false);
  assert.match(res.result.contentItems[0].text, /continueFrom/);
  assert.deepEqual(gen.events.map((e) => [e.type, e.callId]), [['gen_media_start', 'call_1'], ['gen_media_error', 'call_1']]);
  assert.equal(gen.events[0].id, gen.events[1].id);
  set({ agentImage: false });
  assert.equal(group(), undefined);
});

test('已实例化的媒体工具在执行时复核 Codex 权限，参数不能改用 Claude 的授权', async () => {
  set({ claudeMedia: true, codexMedia: true, agentImage: true });
  const gen = generation();
  const { instance } = group().build({ ctx, getGen: () => gen, callId: 'c' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'media-test', version: '1' });
  try {
    await instance.connect(b);
    await client.connect(a);
    set({ codexMedia: false });
    const result = await client.callTool({ name: 'generate_image', arguments: { ...missing, agent: 'claude' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Codex/);
    assert.deepEqual(gen.events, []);
  } finally {
    await client.close();
    await instance.close();
  }
});
