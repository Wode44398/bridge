import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { pendingQuestions } from '@bridge/core/runtime/questions.mjs';
import { bridgeToolEvent } from '../runtime/bridge-tool-event.mjs';
import { dayDirs } from '../subagents/homes.mjs';
import { callHandler, threadSpec } from './hub.mjs';
import { threadTooling } from './index.mjs';
import { compareTools, withToolUpdates } from './updates.mjs';
import { toolRollout, copyToolRollout } from './rollout.mjs';

const id = '01a20999-0000-7000-8000-00000000aa56';
const admin = { kind: 'admin', key: 'admin', shell: true, cwd: tmpdir() };
const tool = (name, properties = {}) => ({ type: 'function', name, inputSchema: { type: 'object', properties } });
const ns = (name, tools) => ({ type: 'namespace', name, tools });
const call = tool('call', { op: { type: 'string' }, args: { type: 'object' } });
const old = [ns('bridge', [call, tool('manual')]), ns('bridge_old', [tool('expired')])];
const makeGen = () => ({
  agent: 'codex', sessionId: id, turnId: 'turn', ctxKey: admin.key, cwd: admin.cwd, approvalPolicy: 'on-request',
  events: [], subscribers: new Set(), abort: new AbortController(), done: false,
});
const req = (name, input, op = 'codex.tools.call') => ({
  id: 7, method: 'item/tool/call',
  params: { threadId: id, turnId: 'turn', callId: 'c7', namespace: 'bridge', tool: 'call', arguments: { op, args: { name, input } } },
});

test('逐工具比较：新增、参数变化、下线；原生补空值、键顺序和无关命名空间不触发更新', () => {
  const persisted = structuredClone(old);
  persisted[0].tools[0].outputSchema = null;
  persisted[0].tools[0].inputSchema.properties = { args: { type: 'object' }, op: { type: 'string' } };
  persisted.push(ns('special', [tool('other')]));
  assert.equal(compareTools(persisted, old).changed, false);
  const next = [ns('bridge', [call, tool('manual', { topic: { type: 'string' } }), tool('new')])];
  const delta = compareTools(persisted, next);
  assert.deepEqual([delta.added, delta.updated, delta.removed, delta.canCall], [1, 1, 1, true]);
  assert.deepEqual([...delta.changes.keys()], ['bridge.manual', 'bridge.new']);
  assert.equal(compareTools([], next).canCall, false);
  assert.equal(compareTools(old, []).canCall, false);
  assert.equal(withToolUpdates(null, makeGen(), compareTools(old, old)), null);
});

test('旧清单经 bridge.call 查询新定义、实际调用仍按目标工具审批；伪造、跨轮和关闭后拒绝', async (t) => {
  const gen = makeGen();
  const spec = await threadSpec(admin);
  const context = withToolUpdates(null, gen, compareTools(old, spec.dynamicTools));
  assert.match(context['bridge.toolUpdates'].value, /bridge_terminal\.terminal/);
  const run = callHandler(admin, () => gen);
  const definition = await run(req('bridge.manual', undefined, 'codex.tools.describe'));
  assert.equal(definition.result.success, true);
  assert.ok(JSON.parse(definition.result.contentItems[0].text).inputSchema.properties.topic);
  const terminal = req('bridge_terminal.terminal', { action: 'status' });
  const pending = run(terminal);
  const card = gen.events.find(e => e.type === 'perm_request');
  assert.equal(card.preview.namespace, 'bridge_terminal');
  assert.equal(card.preview.tool, 'terminal');
  pendingQuestions.get(card.qid).settle({ decision: 'deny' });
  assert.equal((await pending).result.success, false);
  assert.equal((await run(req('bridge_other.unknown', {}))).result.success, false);
  assert.equal((await run(req('bridge_terminal.terminal', []))).result.success, false);
  assert.equal((await callHandler(admin, makeGen)(terminal)).result.success, false);
  const event = bridgeToolEvent(req('bridge_search.web_search', { query: 'test' }).params);
  assert.equal(event.namespace, 'bridge_search');
  assert.deepEqual(event.args, { query: 'test' });
  const env = process.env.BRIDGE_CODEX_HUB;
  t.after(() => { if (env == null) delete process.env.BRIDGE_CODEX_HUB; else process.env.BRIDGE_CODEX_HUB = env; });
  process.env.BRIDGE_CODEX_HUB = '0';
  assert.equal((await run(req('bridge.manual', {}))).result.success, false);
  const disabled = await threadTooling(admin, { cwd: admin.cwd, resume: true, tooling: 'hub2', threadId: id });
  assert.equal(disabled.tooling, null);
  assert.equal(disabled.params.config?.mcp_servers?.bridge_local_pc, undefined);
});

test('增量清单尊重成员权限和模型中心的工具范围', async () => {
  const user = { ...admin, key: 'u:updates', kind: 'user', shell: false, user: { id: 'updates' } };
  const spec = await threadSpec(user);
  const gen = { ...makeGen(), ctxKey: user.key };
  const delta = compareTools(old, spec.dynamicTools);
  withToolUpdates(null, gen, delta);
  assert.equal(delta.changes.has('bridge_terminal.terminal'), false);
  assert.equal((await callHandler(user, () => gen)(req('bridge_terminal.terminal', {}))).result.success, false);
  const hub = await threadSpec(admin, { viaHub: true });
  assert.equal(compareTools(old, hub.dynamicTools).changes.has('bridge_agents.run_agent'), false);
  const stale = req('', {});
  Object.assign(stale.params, { namespace: 'bridge_agents', tool: 'run_agent', arguments: {} });
  const result = await callHandler(admin, () => ({ ...makeGen(), accountId: 'hub' }))(stale);
  assert.match(result.result.contentItems[0].text, /当前会话已使用模型中心/);
});

test('原生副本保留压缩记录的全部字节、分页关系和非 bridge 工具；首行编号不符、目标重名、源文件变动均拒绝', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'codex-tools-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(home, 'sessions', dayDirs(id)[1]);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-01-02T03-04-05-' + id + '.jsonl.zst');
  const other = ns('private', [tool('custom')]);
  const payload = { id, history_mode: 'paginated', history_base: { thread_id: 'base' }, dynamic_tools: [...old, other] };
  const tail = JSON.stringify({ type: 'response_item', payload: { text: '资料'.repeat(90000) } }) + '\n';
  const write = () => writeFileSync(file, zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session_meta', payload }) + '\n' + tail)));
  write();
  const source = await toolRollout(home, id);
  const fresh = '137c62d0-5ad7-4a32-b588-27db561e07ab';
  const next = [ns('bridge', [call])];
  const output = await copyToolRollout(source, fresh, next, true);
  const text = readFileSync(output, 'utf8');
  const header = JSON.parse(text.split('\n', 1)[0]).payload;
  assert.deepEqual(header.dynamic_tools, [other, ...next]);
  assert.deepEqual(header.history_base, payload.history_base);
  assert.equal(header.forked_from_id, id);
  assert.equal(header.id, fresh);
  assert.equal(text.slice(text.indexOf('\n') + 1), tail);
  assert.deepEqual((await toolRollout(home, id)).tools, payload.dynamic_tools);
  await assert.rejects(copyToolRollout(source, id, next, true));
  payload.id = fresh;
  write();
  await assert.rejects(toolRollout(home, id));
  await assert.rejects(copyToolRollout(source, '24c44307-354d-44b1-93f0-2317632dace6', next, true));
});
