import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-ext-it-'));
process.env.BRIDGE_DATA_ROOT = dir;
after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} });   // 跳过时也不留目录
const accounts = await import('../pool/accounts.mjs');
const { createHome } = await import('../pool/homes.mjs');
const { _setHostFactoryForTest, _resetHostsForTest } = await import('../pool/hosts.mjs');
const { getAppServer, removeAppServer } = await import('../runtime/instances.mjs');
const { startMockResponses, writeMockConfig, MOCK_ENV, mockText, mockFunctionCall } = await import('../testing/mock-responses.mjs');
const { runCodexChat } = await import('../agents/codex.mjs');
const { deleteCodexThread } = await import('../threads/delete.mjs');
const { listTurns } = await import('../threads/ops.mjs');
const subagents = await import('../subagents/index.mjs');
const { stopAgent } = await import('../subagents/control.mjs');
const { updatePolicy, saveStrategy } = await import('@bridge/core/runtime/dispatch-policy.mjs');
const { turnFromHistory } = await import('../../../../web/src/lib/codex/turns.js');

const skip = process.env.BRIDGE_CODEX_IT === '1' ? false : '需要 BRIDGE_CODEX_IT=1 与本机 Codex';
const ID = 'cx-ext-a', work = path.join(dir, 'work');
const ctx = { kind: 'admin', key: 'admin-ext-it', allowCodex: true, shell: true, cwd: work, dataDir: dir, codexHist: path.join(dir, 'hist'), codexProjects: path.join(dir, 'projects.json') };
mkdirSync(work, { recursive: true });
writeFileSync(ctx.codexProjects, JSON.stringify({ projects: [{ id: 'p1', path: work }] }));

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, { events: [], writableEnded: false, writeHead() {}, end() { res.writableEnded = true; } });
  res.write = (chunk) => { for (const line of String(chunk).split('\n')) if (line.startsWith('data: ')) res.events.push(JSON.parse(line.slice(6))); };
  return res;
}
const until = async (fn, what) => { for (const end = Date.now() + 20_000; Date.now() < end;) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 40)); } assert.fail('没等到：' + what); };
const start = (o) => {
  const res = fakeRes();
  const done = runCodexChat({}, res, { message: '开始', codexModel: 'gpt-6.2-sol', codexAccount: ID, codexEffort: 'medium', codexSandbox: 'read-only', codexApproval: 'never', codexProject: { id: 'p1', name: 'p', path: work }, attachments: [], attachmentMeta: [], ctx, ...o });
  return { res, done };
};
const outputs = (body) => (body.input || []).filter((i) => i.type === 'function_call_output').map((i) => (typeof i.output === 'string' ? i.output : i.output.map((c) => c.text || '').join('')));

const call = (args, name='run_batch') => ({ items: [mockFunctionCall(name, args, undefined, { namespace: 'bridge_agents' })] });
const M = 'gpt-6.3-astra';
const { agentsOfTurn } = await import('../../../../web/src/lib/codex/agents/view.js');

test('同轮独立派发：混速、特殊强度、批量重放、单停和整体取消', { skip, timeout: 150_000 }, async (t) => {
  accounts._setRegistryFileForTest(path.join(dir, 'accounts.json'));
  _setHostFactoryForTest(a => getAppServer(a.id, { home:a.home, inherit:'pool', env:MOCK_ENV }));
  let batch, slow = false;
  let nest = false, resumeOnce = false;
  const seen = [], replies = [], parent = [];
  const mock = await startMockResponses({ script: b => {
    const input = JSON.stringify(b.input);
    const job = [...input.matchAll(/QA_WORK_(\d+)/g)].at(-1);
    if (job && nest && job[1] === '77' && !outputs(b).length) {
      return call({message:'QA_WORK_78',count:1,model:M});
    }
    if (job) {
      seen.push({ n: +job[1], tier: b.service_tier || 'default', mode: input.includes('persistent_mode'), ultra: input.includes('用户已开启独立 Ultra'), at: Date.now() });
      return { items:[mockText('worker-result-' + job[1])], delayMs: slow ? 9000 : 300 };
    }
    if (!input.includes('开始')) return {items:[mockText('ready')]};
    parent.push(b.service_tier);
    if (resumeOnce || !outputs(b).length) { resumeOnce=false;return call(batch); }
    const answer=outputs(b).at(-1);
    if (answer.includes('accepted=')) return call({batch_id:answer.match(/batch_id=([^ ]+)/)[1]},'wait_batch');
    replies.push(answer);
    return {items:[mockText('OK')]};
  } });
  t.after(async () => {
    for (const id of [ID,'local']) { try { getAppServer(id).killSync(); } catch {} await removeAppServer(id, {graceful:false}); }
    _setHostFactoryForTest(null); _resetHostsForTest(); await mock.close();
  });
  for (const id of [ID,'cx-ext-local']) {
    const home = createHome(id);
    writeMockConfig(home,{baseUrl:mock.baseUrl,model:M});
    const file=path.join(home,'models.json'), conf=path.join(home,'config.toml');
    writeFileSync(file, JSON.stringify({models:[{
      slug:M,display_name:M,description:'',default_reasoning_level:'medium',supported_reasoning_levels:['medium','high','max','ultra','persistent'].map(effort=>({effort,description:''})),
      shell_type:'shell_command',visibility:'list',supported_in_api:true,priority:1,base_instructions:'You are Codex.',supports_reasoning_summaries:false,
      support_verbosity:false,truncation_policy:{mode:'tokens',limit:10000},context_window:200000,effective_context_window_percent:95,experimental_supported_tools:[],
      service_tiers:['priority','ultrafast'].map(id=>({id,name:id,description:id})),additional_speed_tiers:['fast','ultrafast'],
    }]}));
    writeFileSync(conf,'model_catalog_json = '+JSON.stringify(file)+'\n'+readFileSync(conf,'utf8'));
    if(id===ID)accounts.upsertAccount({id,label:id,kind:'chatgpt',home});else getAppServer('local',{home,inherit:'pool',env:MOCK_ENV});
  }
  updatePolicy(ctx,{pool:'all'},{scope:'codex'});
  saveStrategy(ctx,{id:'s-00000000',overrides:{hard:{model:M,effort:'persistent',speed:'fast',ultra:true}}},{scope:'codex'});
  batch={message:'QA_WORK_{i}',tasks:[{model:M,speed:'standard'},{tier:'hard'},{model:M,speed:'ultrafast'}]};
  const first=start({codexModel:M});
  await first.done;
  const session=first.res.events.find(e=>e.type==='session')?.sessionId;
  assert.equal(seen.length,3,JSON.stringify({replies,errors:first.res.events.filter(e=>e.type==='error')}));
  assert.deepEqual(seen.sort((a,b)=>a.n-b.n).map(a=>a.tier),['default','priority','ultrafast']);
  assert.ok(seen[1].mode&&seen[1].ultra,JSON.stringify(seen));
  assert.ok(parent.every(x=>!x));
  const agents=(await subagents.listAgents(ctx,{session})).agents;
  assert.equal(agents.length,3);
  assert.ok(agents.every(a=>a.managed && a.status==='done'));
  const history=(await listTurns(ctx,{session,limit:1})).turns[0];
  assert.equal(agentsOfTurn(turnFromHistory(history)).length,3);
  assert.equal(first.res.events.filter(e=>e.tool?.kind==='subagent').length,3);
  assert.ok((await subagents.agentTurns(ctx,{session,agent:agents[0].id})).turns.length);
  batch={message:'QA_WORK_{i}',count:64,model:M};
  seen.length=0;
  const many=start({codexModel:M});await many.done;
  assert.equal(seen.length,64,replies.at(-1)?.slice(0,500));
  assert.equal(new Set(seen.map(a=>a.n)).size,64);
  const mass=many.res.events.find(e=>e.type==='session').sessionId;
  assert.equal((await subagents.listAgents(ctx,{session:mass})).agents.length,64);
  const replay = agentsOfTurn(turnFromHistory((await listTurns(ctx,{session:mass,limit:1})).turns[0]));
  assert.deepEqual(replay.map(a=>a.path), Array.from({length:64},(_,i)=>'/root/task_'+(i+1)));
  console.log('64 worker request spread (ms)',Math.max(...seen.map(a=>a.at))-Math.min(...seen.map(a=>a.at)));
  // 复用原线程改档，不能多建一条。
  seen.length=0;
  batch={message:'QA_WORK_70',tasks:[{agent_id:agents[0].id,speed:'ultrafast'}]};
  resumeOnce=true;
  const again=start({codexModel:M,sessionId:session});
  await again.done;
  assert.equal((await subagents.listAgents(ctx,{session})).agents.length,3);
  assert.equal(seen[0]?.tier,'ultrafast',replies.at(-1)?.slice(0,500));
  nest=true;
  batch={message:'QA_WORK_77',model:M,ultra:true,count:1};
  const nested=start({codexModel:M});
  await nested.done;
  const nestedId=nested.res.events.find(e=>e.type==='session').sessionId;
  assert.equal((await subagents.listAgents(ctx,{session:nestedId})).agents.length,2,JSON.stringify(seen));
  nest=false;
  batch={message:'QA_WORK_{i}',model:M,count:4,background:true};
  const bg=start({codexModel:M});
  await bg.done;
  assert.match(replies.at(-1),/finished=4.4 failed=0/);
  // 队列按会话限流。第 3 项只能在前两项之一交回名额后启动。
  accounts.setPoolSettings({behavior:{subagentLimit:'2'}});
  seen.length=0;
  batch={message:'QA_WORK_{i}',model:M,count:6};
  const bounded=start({codexModel:M});
  await bounded.done;
  assert.equal(seen.length,6);
  for (let i=2;i<seen.length;i++) assert.ok(seen[i].at-seen[i-2].at>=270, JSON.stringify(seen));
  accounts.setPoolSettings({behavior:{subagentLimit:'64'}});
  slow=true;
  batch={message:'QA_WORK_{i}',count:3,model:M};
  let gen;
  const stop=start({codexModel:M,onGen:g=>{gen=g}});
  const sid=await until(()=>stop.res.events.find(e=>e.type==='session')?.sessionId,'session');
  const rows=await until(async()=>{const a=(await subagents.listAgents(ctx,{session:sid})).agents;return a.length===3&&a.every(x=>x.canStop)&&a},'active');
  await stopAgent(ctx,{session:sid,agent:rows[0].id,expectedTurnId:rows[0].turnId});
  await until(async()=>(await subagents.listAgents(ctx,{session:sid})).agents.filter(x=>x.status==='running').length===2,'single stop');
  gen.abort.abort();
  await stop.done;
  await until(async()=>(await subagents.listAgents(ctx,{session:sid})).agents.every(x=>x.status!=='running'),'batch stop');
  const server=getAppServer(ID);
  const deleted=[],erase=server.deleteThread.bind(server);
  server.deleteThread=async id=>{const r=await erase(id);deleted.push(id);return r};
  await deleteCodexThread(ctx,session);
  await until(()=>agents.every(a=>deleted.includes(a.id)),'independent thread cleanup');
});
