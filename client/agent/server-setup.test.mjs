// 本机服务端初始化（server-setup.mjs）：向导与 CLI 共用的那只「写配置的手」。
//   node --test agent/server-setup.test.mjs
// 数据根指到临时目录（BRIDGE_CLIENT_HOME 必须在 import 之前设好：DATA_DIR 在模块加载时就算定了）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HOME = mkdtempSync(path.join(os.tmpdir(), 'bridge-server-setup-'));
process.env.BRIDGE_CLIENT_HOME = HOME;
const S = await import('./server-setup.mjs');
const CFG = path.join(HOME, 'data', 'config.json');
const read = () => JSON.parse(readFileSync(CFG, 'utf8'));
const reset = () => rmSync(path.join(HOME, 'data'), { recursive: true, force: true });
const WS = path.join(HOME, 'ws');

test.after(() => rmSync(HOME, { recursive: true, force: true }));

test('首次初始化：只写 config.json，不生成 dimensio\\.env，不写已退役的 relayHost 与空 key', () => {
  reset();
  const r = S.initServer({ workspace: WS, port: 8790, allowLan: true });
  const cfg = read();
  assert.equal(cfg.port, 8790);
  assert.equal(cfg.vaultPath, WS);
  assert.equal(cfg.bindHost, '0.0.0.0');
  assert.ok(cfg.token && cfg.token.length >= 24);
  assert.equal(r.token, cfg.token);
  assert.equal(cfg.usersRoot, path.join(HOME, 'data', 'users'));
  for (const k of ['relayHost', 'oauthToken', 'geminiApiKey', 'deepseekApiKey', 'model', 'vertexProject', 'anthropicApiKey', 'claudeAccounts']) {
    assert.ok(!(k in cfg), `不该写 ${k}`);
  }
  assert.equal(existsSync(S.HARNESS_ENV_PATH), false);
  assert.ok(existsSync(WS));
  assert.equal(S.isServerInitialized(), true);
});

test('重跑：令牌保留，手加的字段不丢，老向导的空值与 relayHost:{enabled:false} 收掉', () => {
  reset();
  mkdirSync(path.dirname(CFG), { recursive: true });
  writeFileSync(CFG, JSON.stringify({
    port: 8787, token: 'keep-me-0123456789abcdef', vaultPath: WS, model: '', oauthToken: '', geminiApiKey: '',
    deepseekApiKey: '', vertexProject: '', vertexLocation: 'global', vertexMediaLocation: 'us-central1',
    relayHost: { enabled: false }, publicOrigin: 'https://bridge.example.com', features: { multiUser: true },
  }));
  S.initServer({ workspace: WS, allowLan: false });
  const cfg = read();
  assert.equal(cfg.token, 'keep-me-0123456789abcdef');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.bindHost, '127.0.0.1');
  assert.equal(cfg.publicOrigin, 'https://bridge.example.com');
  assert.deepEqual(cfg.features, { multiUser: true });
  for (const k of ['relayHost', 'model', 'oauthToken', 'geminiApiKey', 'deepseekApiKey', 'vertexProject', 'vertexLocation', 'vertexMediaLocation']) {
    assert.ok(!(k in cfg), `该收掉 ${k}`);
  }
});

test('开着的中继配置（enabled:true / 带别的字段）原样保留：只收老向导写的那一种', () => {
  reset();
  mkdirSync(path.dirname(CFG), { recursive: true });
  writeFileSync(CFG, JSON.stringify({ token: 't'.repeat(24), vaultPath: WS, relayHost: { enabled: true } }));
  S.initServer({ workspace: WS });
  assert.deepEqual(read().relayHost, { enabled: true });
});

test('订阅令牌写进号池并设为当前号（S4）：填空号 / 追加 / 已在池里就只切过去；选了令牌就删掉按量 key', () => {
  reset();
  // 跳过 Claude 首启后，claude-account.mjs 会播种一个令牌为空的「默认账号」
  mkdirSync(path.dirname(CFG), { recursive: true });
  writeFileSync(CFG, JSON.stringify({
    token: 't'.repeat(24), vaultPath: WS, anthropicApiKey: 'sk-ant-api03-old',
    claudeAccounts: [{ id: 'a-blank', label: '默认账号', token: '' }], claudeActiveAccount: 'a-blank',
  }));
  S.initServer({ workspace: WS, claude: { kind: 'token', value: 'sk-ant-oat01-AAA' } });
  let cfg = read();
  assert.deepEqual(cfg.claudeAccounts, [{ id: 'a-blank', label: '默认账号', token: 'sk-ant-oat01-AAA' }]);
  assert.equal(cfg.claudeActiveAccount, 'a-blank');
  assert.ok(!('anthropicApiKey' in cfg));

  S.initServer({ workspace: WS, claude: { kind: 'token', value: 'sk-ant-oat01-BBB' } });
  cfg = read();
  assert.equal(cfg.claudeAccounts.length, 2);
  const b = cfg.claudeAccounts[1];
  assert.equal(b.token, 'sk-ant-oat01-BBB');
  assert.equal(b.label, '账号 2');
  assert.equal(cfg.claudeActiveAccount, b.id);

  S.initServer({ workspace: WS, claude: { kind: 'token', value: 'sk-ant-oat01-AAA' } });
  cfg = read();
  assert.equal(cfg.claudeAccounts.length, 2, '已在池里不重复加');
  assert.equal(cfg.claudeActiveAccount, 'a-blank');

  // 留空 = 不动
  S.initServer({ workspace: WS, claude: { kind: 'token', value: '' } });
  assert.equal(read().claudeActiveAccount, 'a-blank');
  const st = S.claudeAuthState(read());
  assert.equal(st.tokens, 2);
  assert.equal(st.activeHasToken, true);
});

test('号池规则与服务端 set-auth.mjs 同一份：账号上的其它字段保留；激活号找不到时按第一个算（与 claude-account.mjs 一致）', () => {
  reset();
  mkdirSync(path.dirname(CFG), { recursive: true });
  writeFileSync(CFG, JSON.stringify({
    token: 't'.repeat(24), vaultPath: WS, oauthToken: 'sk-ant-oat01-SEED',
    claudeAccounts: [{ id: 'a-1', label: '主号', token: '', note: '手加的备注' }, { id: 'a-2', label: '备用', token: 'sk-ant-oat01-X' }],
    claudeActiveAccount: 'a-gone',
  }));
  S.initServer({ workspace: WS, claude: { kind: 'token', value: 'sk-ant-oat01-NEW' } });
  const cfg = read();
  assert.deepEqual(cfg.claudeAccounts[0], { id: 'a-1', label: '主号', token: 'sk-ant-oat01-NEW', note: '手加的备注' });
  assert.equal(cfg.claudeActiveAccount, 'a-1');
  assert.equal(cfg.claudeAccounts.length, 2);
  // 向导比 set-auth 多做的：号池就位后删掉 oauthToken（它会被服务端设成全局令牌、顶替「用本机登录」的空令牌号）
  assert.ok(!('oauthToken' in cfg));
});

test('服务端的 applyClaudeToken：程序目录里有新版就用它；老版本纯脚本（会 process.exit）、坏文件、缺导出一律不载、回落', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bridge-app-'));
  const file = path.join(root, 'src', 'set-auth.mjs');
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    assert.equal(await S.loadServerTokenWriter(path.join(root, 'nope')), null);
    // 老版本：顶层就跑、没参数就退出——绝不能 import
    writeFileSync(file, "const token = (process.argv[2] || '').trim();\nif (!token) { console.error('Usage'); process.exit(1); }\n");
    assert.equal(await S.loadServerTokenWriter(root), null);
    // 有导出但没有「直接运行才动文件」的守卫：同样不载
    writeFileSync(file, 'export function applyClaudeToken(cfg) { return { cfg }; }\nprocess.exit(1);\n');
    assert.equal(await S.loadServerTokenWriter(root), null);
    // 语法坏了（守卫与导出都像样，import 时才炸）
    const root2 = mkdtempSync(path.join(os.tmpdir(), 'bridge-app-'));
    mkdirSync(path.join(root2, 'src'));
    writeFileSync(path.join(root2, 'src', 'set-auth.mjs'), 'export function applyClaudeToken( {\nconst isMain = false;\nif (isMain) {}\n');
    assert.equal(await S.loadServerTokenWriter(root2), null);
    rmSync(root2, { recursive: true, force: true });
    // 新版形态：载入并真的被 applyClaudeAuth 用上
    writeFileSync(file, [
      'export function applyClaudeToken(cfg, token) { cfg.viaServer = token; cfg.claudeAccounts = [{ id: "s", label: "", token }]; cfg.claudeActiveAccount = "s"; return { cfg }; }',
      'const isMain = false;',
      'if (isMain) { process.exit(1); }',
    ].join('\n'));
    const writer = await S.loadServerTokenWriter(root);
    assert.equal(typeof writer, 'function');
    const cfg = S.applyClaudeAuth({ anthropicApiKey: 'k', oauthToken: 'o' }, { kind: 'token', value: 'sk-ant-oat01-Z' }, { writer });
    assert.equal(cfg.viaServer, 'sk-ant-oat01-Z');
    assert.equal(cfg.claudeActiveAccount, 's');
    assert.ok(!('anthropicApiKey' in cfg) && !('oauthToken' in cfg));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// 对拍：本机有 claude-bridge 仓库时（BRIDGE_REPO_DIR，默认 ~/claude-bridge），回落实现与服务端 set-auth.mjs 逐个用例结果一致
const REPO = process.env.BRIDGE_REPO_DIR || path.join(os.homedir(), 'claude-bridge');
test('回落实现与服务端 set-auth.mjs 的 applyClaudeToken 对拍', { skip: !existsSync(path.join(REPO, 'src', 'set-auth.mjs')) && '本机没有 claude-bridge 仓库' }, async () => {
  const server = await S.loadServerTokenWriter(REPO);
  assert.equal(typeof server, 'function', '仓库里的 set-auth.mjs 应能安全载入');
  const cases = [
    {},
    { oauthToken: 'old' },
    { claudeAccounts: [{ id: 'a', label: '默认账号', token: '' }], claudeActiveAccount: 'a' },
    { claudeAccounts: [{ id: 'a', label: '甲', token: 'T1' }], claudeActiveAccount: 'a' },
    { claudeAccounts: [{ id: 'a', label: '甲', token: 'T1' }, { id: 'b', label: '乙', token: 'NEW' }], claudeActiveAccount: 'a' },
    { claudeAccounts: [{ id: 'a', label: '甲', token: '' }, { id: 'b', label: '乙', token: 'T2' }], claudeActiveAccount: 'zz' },
    { claudeAccounts: [{ id: '', label: '', token: 'T1', extra: 1 }, null, 'junk'], claudeActiveAccount: '' },
  ];
  // 新号的 id 是随机的：比较前把随机 id 换成占位
  const norm = (r) => {
    const s = JSON.stringify(r);
    const ids = [...new Set(s.match(/a-[0-9a-f]{8}/g) || [])];
    return ids.reduce((acc, id, i) => acc.split(id).join('<id' + i + '>'), s);
  };
  for (const c of cases) {
    const a = S._applyClaudeTokenFallback(structuredClone(c), 'NEW');
    const b = server(structuredClone(c), 'NEW');
    assert.equal(norm(a), norm(b), JSON.stringify(c));
  }
});

test('Anthropic API Key 写 anthropicApiKey；老调用方的 oauthToken 参数也认', () => {
  reset();
  S.initServer({ workspace: WS, claude: { kind: 'apiKey', value: 'sk-ant-api03-KEY1234' } });
  assert.equal(read().anthropicApiKey, 'sk-ant-api03-KEY1234');
  assert.equal(S.claudeAuthState(read()).apiKeyTail, '1234');
  S.initServer({ workspace: WS, oauthToken: 'sk-ant-oat01-LEGACY' });
  const cfg = read();
  assert.equal(cfg.claudeAccounts[0].token, 'sk-ant-oat01-LEGACY');
  assert.ok(!('anthropicApiKey' in cfg));
});

test('校验不过直接抛、一个字节都不写：相对路径 / 整个磁盘 / 端口越界', () => {
  reset();
  assert.throws(() => S.initServer({ workspace: 'relative\\dir' }), /绝对路径/);
  if (process.platform === 'win32') assert.throws(() => S.initServer({ workspace: 'C:\\' }), /整个磁盘/);
  if (process.platform === 'win32' && process.env.SystemRoot) {
    assert.throws(() => S.initServer({ workspace: path.join(process.env.SystemRoot, 'bridge') }), /系统目录/);
  }
  assert.throws(() => S.initServer({ workspace: WS, port: 80 }), /1024–65535/);
  assert.throws(() => S.initServer({ workspace: WS, port: 'abc' }), /1024–65535/);
  assert.equal(existsSync(CFG), false);
});

test('serverState 不带访问令牌（S9）；accessInfo 才有', () => {
  reset();
  S.initServer({ workspace: WS, port: 8791 });
  const st = S.serverState();
  assert.equal(st.initialized, true);
  assert.equal(JSON.stringify(st).includes(read().token), false);
  assert.equal(st.defaults.port, 8791);
  const info = S.accessInfo();
  assert.equal(info.token, read().token);
  assert.equal(info.local, 'http://127.0.0.1:8791/');
});

test('局域网地址：排除虚拟网卡与 fake-ip / 链路本地段，物理网卡在前（S12）', () => {
  const lan = S.lanAddresses({
    'vEthernet (Default Switch)': [{ family: 'IPv4', address: '172.24.192.1', internal: false }],
    'Tailscale': [{ family: 'IPv4', address: '100.101.1.2', internal: false }],
    '以太网': [{ family: 'IPv4', address: '192.168.1.185', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    'Clash': [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    'WLAN': [{ family: 'IPv4', address: '169.254.3.4', internal: false }, { family: 'IPv4', address: '10.0.0.8', internal: false }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  });
  assert.deepEqual(lan.map((x) => x.address), ['192.168.1.185', '10.0.0.8', '100.101.1.2']);
  assert.equal(lan[0].name, '以太网');
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('端口归属（S5）：自己 / 别的 bridge / 别的程序 / 空闲', async () => {
  const bridge = http.createServer((req, res) => {
    const mine = req.headers.authorization === 'Bearer mine-token';
    res.writeHead(mine ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mine ? { kind: 'admin' } : { kind: 'none', agents: ['claude'] }));
  });
  const other = http.createServer((req, res) => { res.writeHead(200); res.end('<html>hello</html>'); });
  const raw = net.createServer((sock) => sock.end());
  const [pb, po, pr] = await Promise.all([listen(bridge), listen(other), listen(raw)]);
  try {
    assert.equal((await S.probePort({ port: pb, token: 'mine-token', host: '127.0.0.1' })).status, 'self');
    assert.equal((await S.probePort({ port: pb, token: 'someone-else', host: '127.0.0.1' })).status, 'bridge');
    assert.equal((await S.probePort({ port: po, host: '127.0.0.1' })).status, 'other');
    assert.equal((await S.probePort({ port: pr, host: '127.0.0.1', timeoutMs: 400 })).status, 'other');
  } finally {
    bridge.close(); other.close(); raw.close();
  }
  // 刚关掉的端口：没人占
  assert.equal((await S.probePort({ port: pb, host: '127.0.0.1', timeoutMs: 400 })).status, 'free');
  const next = await S.suggestPort(pb, { host: '127.0.0.1', span: 5 });
  assert.ok(next > pb && next <= pb + 5);
});

test('端口探测：令牌只给认得出的 bridge；免鉴权实例不算自己；壳只在回环上试绑也认得出占着 0.0.0.0 的程序', async () => {
  // 别的 HTTP 程序（抓包代理、开发服务器）：记下收到的 Authorization，令牌一个字节都不该到它手里
  const seen = [];
  const sniffer = http.createServer((req, res) => { seen.push(req.headers.authorization || ''); res.writeHead(200); res.end('ok'); });
  // BRIDGE_NO_AUTH 的调试实例：谁问都回 admin
  const noAuth = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ kind: 'admin', agents: [] })); });
  // 连上不说话的 TCP 服务：超时
  const silent = net.createServer(() => {});
  const [ps, pn, pq] = await Promise.all([listen(sniffer), listen(noAuth), listen(silent)]);
  // 占着通配地址、什么都不回的程序：回环上试绑会成功（Windows 上两者不互斥），要靠连得上认出来
  const wild = net.createServer((sock) => sock.end());
  const pw = await new Promise((resolve) => wild.listen(0, '0.0.0.0', () => resolve(wild.address().port)));
  try {
    assert.equal((await S.probePort({ port: ps, token: 'secret-admin-token', host: '127.0.0.1' })).status, 'other');
    assert.deepEqual(seen.filter(Boolean), []);
    assert.equal((await S.probePort({ port: pn, token: 'mine-token', host: '127.0.0.1' })).status, 'bridge');
    assert.equal((await S.probePort({ port: pq, host: '127.0.0.1', timeoutMs: 300 })).status, 'other');
    assert.equal((await S.probePort({ port: pw, host: '127.0.0.1', timeoutMs: 400 })).status, 'other');
  } finally {
    sniffer.close(); noAuth.close(); silent.close(); wild.close();
  }
});
