import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { relayHttp, relayUpgrade } from './loopback-relay.mjs';
import { acceptWebSocket } from './ws-server.mjs';

const host = '127.0.0.1';
const timeout = 5000;

async function listen(t, server) {
  // 升级后的 socket 不在 closeAllConnections 的管理范围内。
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t, { serve, upgrade, head, queued, prepare, ...options } = {}) {
  const origin = http.createServer(serve || ((_req, res) => res.end('ok')));
  if (upgrade) origin.on('upgrade', upgrade);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const target = { port: await listen(t, origin), agent, ...options };
  const server = http.createServer((req, res) => {
    prepare?.(req);
    relayHttp(req, res, target);
  });
  server.on('upgrade', (req, socket, bytes) => {
    relayUpgrade(req, socket, head ?? bytes, target);
    if (queued) socket.unshift(queued);
  });
  return listen(t, server);
}

function request(port, { path = '/', method = 'GET', headers, body = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, agent: false, path, method, headers, signal: AbortSignal.timeout(timeout) }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    for (const chunk of body) req.write(chunk);
    req.end();
  });
}

test('分块与定长正文都保留请求边界，成功请求复用连接，逐跳头不跨入口', { timeout }, async (t) => {
  const seen = [];
  const port = await fixture(t, {
    prepareHeaders: (headers) => { headers['x-forwarded-proto'] = 'https'; },
    responseHeaders: { 'strict-transport-security': 'max-age=31536000' },
    serve(req, res) {
      let body = '';
      req.on('data', (bytes) => { body += bytes; });
      req.on('end', () => {
        seen.push({ socket: req.socket, headers: req.headers, method: req.method, body });
        res.writeHead(200, { connection: 'keep-alive, X-Local', 'content-length': '2', 'x-local': 'origin', 'set-cookie': ['a=1', 'b=2'] });
        res.end('ok');
      });
    },
  });
  for (const method of ['GET', 'HEAD', 'DELETE', 'OPTIONS', 'POST', 'PATCH']) {
    const headers = { host: 'test.invalid:28443', connection: 'X-Local', 'x-local': 'client', 'transfer-encoding': 'chunked' };
    const r = await request(port, { method, headers, body: ['one', 'two'] });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-local'], undefined);
    assert.equal(r.headers['strict-transport-security'], 'max-age=31536000');
    assert.deepEqual(r.headers['set-cookie'], ['a=1', 'b=2']);
    const last = seen.at(-1);
    assert.equal(last.headers['x-local'], undefined);
    assert.equal(last.headers['x-forwarded-proto'], 'https');
    assert.equal(last.headers.host, headers.host);
    assert.equal(last.headers['transfer-encoding'], 'chunked');
    assert.equal(last.body, 'onetwo');
    assert.equal(last.method, method);
    assert.ok(last.socket === seen[0].socket, method);
  }
  const fixed = await request(port, { method: 'DELETE', headers: { 'content-length': '3' }, body: ['abc'] });
  assert.equal(fixed.body, 'ok');
  assert.equal(seen.at(-1).headers['content-length'], '3');
  assert.equal(seen.at(-1).body, 'abc');
  assert.equal((await request(port)).body, 'ok');
  assert.equal(seen.at(-1).body, '');
  assert.equal(seen.length, 8);
});

test('上传未完成时的提前答复仍能送达，取消上传及时关闭对应连接', { timeout }, async (t) => {
  const seen = [], uploading = Promise.withResolvers(), dropped = Promise.withResolvers();
  const port = await fixture(t, {
    serve(req, res) {
      seen.push(req.socket);
      if (req.url === '/cancel') {
        req.socket.once('close', dropped.resolve);
        req.once('data', uploading.resolve);
      } else if (req.url === '/short') {
        res.writeHead(413);
        res.end('too large');
      } else res.end('ok');
    },
  });
  const start = (path) => {
    const upload = http.request({ host, port, path, agent: false, method: 'POST', headers: { 'content-length': '8' } });
    upload.on('error', () => {});
    t.after(() => upload.destroy());
    upload.write('half');
    return upload;
  };
  const short = start('/short');
  const [reply] = await once(short, 'response');
  let data = '';
  for await (const chunk of reply) data += chunk;
  assert.equal(reply.statusCode, 413);
  assert.equal(data, 'too large');
  short.destroy();
  const cancel = start('/cancel');
  await uploading.promise;
  cancel.destroy();
  await dropped.promise;
  assert.equal((await request(port)).body, 'ok');
  assert.equal(new Set(seen).size, 3);
});

test('解析异常和断线只结束当前请求，失败连接不复用', { timeout }, async (t) => {
  const seen = [];
  let errors = 0;
  const port = await fixture(t, {
    prepare(req) { if (req.url === '/invalid') req.headers['content-length'] = 'invalid'; },
    onError: () => { errors++; },
    serve(req, res) {
      seen.push(req.socket);
      if (req.url === '/offline') res.destroy();
      else res.end('ok');
    },
  });
  assert.equal((await request(port, { path: '/invalid' })).status, 400);
  assert.equal(seen.length, 0);
  assert.equal((await request(port, { path: '/offline' })).status, 502);
  assert.equal((await request(port)).body, 'ok');
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.equal(errors, 2);
});

test('响应中断不会被补成成功，其他请求仍可正常收发', { timeout }, async (t) => {
  const opened = Promise.withResolvers();
  const port = await fixture(t, { serve(req, res) {
    if (req.url !== '/stream') { res.end('ok'); return; }
    res.write('first');
    opened.resolve(res);
  } });
  const res = await new Promise((resolve, reject) => {
    http.get({ host, port, agent: false, path: '/stream' }, resolve).on('error', reject);
  });
  const lost = once(res, 'error');
  res.resume();
  assert.equal((await request(port)).body, 'ok');
  (await opened.promise).destroy();
  await lost;
  assert.equal(res.complete, false);
  assert.equal((await request(port)).body, 'ok');
});

const key = 'dGhlIHNhbXBsZSBub25jZQ==';
const accept = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=';
const upgradeHeaders = {
  connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': key, 'sec-websocket-version': '13',
};

function handshake(port, headers = upgradeHeaders) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, headers, agent: false, signal: AbortSignal.timeout(timeout) });
    req.on('error', reject);
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on('upgrade', (res, socket, head) => {
      socket.on('error', reject);
      resolve({ status: res.statusCode, headers: res.headers, socket, head });
    });
    req.end();
  });
}

test('核对握手后才转发双方首帧，握手头和帧可以同批到达', { timeout }, async (t) => {
  const opened = Promise.withResolvers(), delivered = Promise.withResolvers();
  const clientFrame = Buffer.from([0x81, 0x81, 0x01, 0x02, 0x03, 0x04, 0x40]);
  const queued = Buffer.from([0x81, 0x81, 0x05, 0x06, 0x07, 0x08, 0x46]);
  const serverFrame = Buffer.from([0x81, 0x01, 0x42]);
  const port = await fixture(t, {
    head: clientFrame, queued,
    upgrade(_req, socket, head) {
      const received = [head];
      socket.on('data', (data) => {
        received.push(data);
        const body = Buffer.concat(received);
        if (body.length >= clientFrame.length + queued.length) delivered.resolve(body);
      });
      opened.resolve({ socket, received });
    },
  });
  const connecting = handshake(port, { ...upgradeHeaders, 'sec-websocket-protocol': 'vite-hmr' });
  const { socket, received } = await opened.promise;
  assert.equal(Buffer.concat(received).length, 0);
  socket.write(Buffer.concat([Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
    'Upgrade: websocket\r\nSec-WebSocket-Protocol: vite-hmr\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n'), serverFrame]));
  const connected = await connecting;
  assert.equal(connected.status, 101);
  assert.equal(connected.headers['sec-websocket-protocol'], 'vite-hmr');
  assert.deepEqual(await delivered.promise, Buffer.concat([clientFrame, queued]));
  const first = connected.head.length ? connected.head : (await once(connected.socket, 'data'))[0];
  assert.deepEqual(first, serverFrame);
  connected.socket.destroy();
});

test('握手请求缺少必要字段时直接返回受控错误，拒绝升级的服务仍可发回认证要求', { timeout }, async (t) => {
  let attempts = 0;
  const port = await fixture(t, {
    upgrade(_req, socket) {
      attempts++;
      socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nContent-Length: 0\r\n\r\n');
    },
  });
  const invalid = await handshake(port, { connection: 'Upgrade', upgrade: 'websocket' });
  assert.equal(invalid.status, 400);
  assert.equal(attempts, 0);
  const challenge = await handshake(port);
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers['www-authenticate'], 'Bearer');
  assert.equal(attempts, 1);
});

test('拒绝、错误握手回执、超时均不接通，之后仍能处理正常请求', { timeout }, async (t) => {
  for (const [reply, expected] of [
    ['HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', 403],
    ['HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n', 502],
    ['HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: invalid\r\n\r\n', 502],
    ['HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept +
      '\r\nSec-WebSocket-Protocol: unknown\r\n\r\n', 502],
    ['', 504],
  ]) {
    let received = 0;
    const port = await fixture(t, {
      head: Buffer.from('pending'), handshakeTimeout: reply ? 2000 : 100,
      upgrade(_req, socket, head) {
        received += head.length;
        socket.on('data', (chunk) => { received += chunk.length; });
        socket.on('end', () => socket.end());
        if (reply) socket.write(reply);
      },
    });
    assert.equal((await handshake(port)).status, expected);
    assert.equal((await request(port)).body, 'ok');
    assert.equal(received, 0);
  }
});

test('正常 WebSocket 可以和现有服务端双向通信', { timeout }, async (t) => {
  const port = await fixture(t, {
    upgrade(req, socket, head) {
      const peer = acceptWebSocket(req, socket, head, { pingMs: 0 });
      peer.onText = (text) => peer.send('echo:' + text);
    },
  });
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/echo');
  t.after(() => ws.close());
  await once(ws, 'open');
  const response = once(ws, 'message');
  ws.send('hello');
  assert.equal((await response)[0].data, 'echo:hello');
  ws.close();
  await once(ws, 'close');
});
