// 两个入口各自决定目标、Host 和来源头。正文边界、连接回收和升级握手必须使用同一套规则。
import http from 'node:http';
import { createHash } from 'node:crypto';

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'http2-settings']);
const tokens = (s) => String(s || '').toLowerCase().split(',').map((v) => v.trim());

function endToEnd(headers) {
  const out = { ...headers };
  for (const name of HOP) delete out[name];
  for (const name of tokens(headers.connection)) delete out[name];
  return out;
}

function requestHeaders(req, target, upgrade) {
  const headers = endToEnd(req.headers);
  const length = req.headers['content-length'], encoding = req.headers['transfer-encoding'];
  // Node 已按收到的长度或分块解出正文。Connection 中的字段名不能改变下一跳看到的边界。
  if (length != null) {
    if (encoding != null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) throw new Error('invalid length');
    headers['content-length'] = length;
  }
  if (encoding != null) {
    // Node 对 GET / DELETE 等方法不会自动选择分块。保留分块之前的其他传输编码。
    const codings = tokens(encoding);
    if (codings.pop() !== 'chunked' || codings.includes('chunked') || codings.includes('')) throw new Error('invalid encoding');
    headers['transfer-encoding'] = encoding;
  }
  if (req.headers.host) headers.host = req.headers.host;
  target.prepareHeaders?.(headers, req);
  if (upgrade) {
    if (req.method !== 'GET' || encoding != null || Number(length || 0) !== 0 ||
        !tokens(req.headers.connection).includes('upgrade') || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        !/^[A-Za-z0-9+/]{22}==$/.test(headers['sec-websocket-key']) ||
        !['13', '8'].includes(headers['sec-websocket-version'])) throw new Error('invalid handshake');
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  return headers;
}

function options(req, target, headers, upgrade) {
  return { host: '127.0.0.1', port: target.port, path: req.url, method: req.method, headers,
    agent: upgrade ? false : target.agent };
}

export function relayHttp(req, res, target) {
  if (req.aborted || res.destroyed) return;
  let up, reply, stopped = false;
  function stop(status) {
    if (stopped) return;
    stopped = true;
    // 完整读完的响应可能已把 socket 交给了下一个请求，下游这时断线不能再销毁它。
    if (up && !(reply?.readableEnded && up.writableFinished)) {
      req.unpipe(up);
      reply?.destroy();
      up.destroy();
    }
    if (status) target.onError?.();
    if (!status || res.destroyed || res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
    res.end(status === 400 ? 'Bad Request' : target.unavailable || 'bridge unavailable');
  }
  req.once('aborted', () => stop());
  req.on('error', () => stop(400));
  res.on('error', () => stop());
  res.once('close', () => { if (!res.writableFinished) stop(); });
  let headers;
  try { headers = requestHeaders(req, target, false); } catch { stop(400); return; }
  try { up = http.request(options(req, target, headers, false)); } catch { stop(502); return; }
  up.on('error', () => stop(502));
  up.once('close', () => { if (!reply) stop(502); });
  up.once('upgrade', (_reply, socket) => { socket.destroy(); stop(502); });
  up.once('response', (r) => {
    reply = r;
    r.on('error', () => stop(502));
    r.once('aborted', () => stop(502));
    if (stopped) { r.destroy(); return; }
    if (r.statusCode < 200 || r.statusCode > 599) { stop(502); return; }
    // 上游可能提前拒绝上传。保留其回复，但不能把尚未写完的连接放回池中。
    if (!up.writableFinished) {
      up.shouldKeepAlive = false;
      r.once('end', () => {
        if (!up.writableFinished) { req.unpipe(up); up.destroy(); req.resume(); }
      });
    }
    try {
      res.writeHead(r.statusCode, r.statusMessage, { ...endToEnd(r.headers), ...target.responseHeaders });
      res.flushHeaders();
      r.pipe(res);
    } catch { stop(502); }
  });
  if (headers['transfer-encoding'] || Number(headers['content-length'])) req.pipe(up);
  else if (req.readableEnded) up.end();
  else {
    // 解析器可能截断过长的头列表。未拿到正文边界时，绝不把未知字节写入持久连接。
    req.once('data', () => stop(400));
    req.once('end', () => { if (!stopped) up.end(); });
    req.resume();
  }
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function upgradeResponse(request, reply) {
  const headers = endToEnd(reply.headers);
  const accept = createHash('sha1').update(request['sec-websocket-key'] + GUID).digest('base64');
  const protocol = headers['sec-websocket-protocol'];
  if (reply.statusCode !== 101 || reply.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !tokens(reply.headers.connection).includes('upgrade') || headers['sec-websocket-accept'] !== accept ||
      reply.headers['transfer-encoding'] != null || Number(reply.headers['content-length'] || 0) !== 0 ||
      (protocol && !String(request['sec-websocket-protocol'] || '').split(',').some((p) => p.trim() === protocol))) return null;
  const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
  for (const [name, values] of Object.entries(headers)) {
    for (const value of [].concat(values)) lines.push(name + ': ' + value);
  }
  return lines.join('\r\n') + '\r\n\r\n';
}

export function relayUpgrade(req, socket, head, target) {
  if (socket.destroyed) return;
  // 握手期间的首帧可能在 head，也可能尚在读缓冲区；收到并核对 101 后才接通两端。
  socket.pause();
  let up, peer, settled = false;
  const timer = setTimeout(() => reject(504), target.handshakeTimeout ?? 30_000);
  timer.unref();
  function close() {
    clearTimeout(timer);
    settled = true;
    peer?.destroy();
    up?.destroy();
    socket.destroy();
  }
  function reject(status, headers = {}) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    target.onError?.();
    peer?.destroy();
    up?.destroy();
    if (!socket.writable) { socket.destroy(); return; }
    const lines = ['HTTP/1.1 ' + status + ' ' + (http.STATUS_CODES[status] || 'Connection failed'),
      'Connection: close', 'Content-Length: 0'];
    // 上游拒绝握手时仍应能指引客户端重定向、认证或稍后重试，不能照搬正文的长度和编码。
    for (const name of ['location', 'www-authenticate', 'retry-after', 'set-cookie', 'sec-websocket-version']) {
      if (headers[name] != null) for (const value of [].concat(headers[name])) lines.push(name + ': ' + value);
    }
    socket.end(lines.join('\r\n') + '\r\n\r\n', 'latin1');
    socket.destroySoon();
  }
  socket.on('error', close);
  socket.once('close', close);
  socket.once('end', close);
  let headers;
  try { headers = requestHeaders(req, target, true); } catch { reject(400); return; }
  try { up = http.request(options(req, target, headers, true)); } catch { reject(502); return; }
  up.on('error', () => reject(502));
  up.once('close', () => reject(502));
  up.once('response', (r) => {
    r.on('error', () => reject(502));
    if (r.statusCode >= 300 && r.statusCode <= 599) reject(r.statusCode, endToEnd(r.headers));
    else reject(502);
  });
  up.once('upgrade', (r, client, bytes) => {
    if (settled || socket.destroyed) { client.destroy(); return; }
    peer = client;
    peer.on('error', close);
    const response = upgradeResponse(headers, r);
    if (!response) { reject(502); return; }
    clearTimeout(timer);
    settled = true;
    peer.once('close', close);
    socket.setNoDelay(true);
    peer.setNoDelay(true);
    socket.write(response, 'latin1');
    if (bytes.length) socket.write(bytes);
    if (head?.length) peer.write(head);
    peer.pipe(socket);
    socket.pipe(peer);
  });
  up.end();
}
