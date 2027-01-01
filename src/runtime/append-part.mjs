// 「追加写」分块协议的收件逻辑：对话附件 /api/upload-chunk 与 /api/files/upload 不带 off 的老路共用。
//
// 网络栈可能从头重放刚断开的 POST；只关写流会把已经写入的半段留在文件里。
// 同一个临时文件同一时刻只让一个请求写入，写流关闭后再回滚或转正，
// 等待者接手前重查末段结果。带 at 的客户端也能安全重放已收到的段。
import path from 'node:path';
import { createWriteStream, statSync, truncateSync, rmSync } from 'node:fs';
import { sweepStaleParts } from './paths.mjs';

const inflight = new Map();
const finished = new Map();
const TTL = 3600_000;
const MAX_RECEIPTS = 8192; // 文件夹批传很容易超过几百个文件，仍给回执保留空间上限

function rememberFinished(key, signature, payload, bytes) {
  const now = Date.now();
  finished.delete(key);
  finished.set(key, { signature, payload, bytes, at: now });
  for (const [k, v] of finished) {
    if (now - v.at < TTL && finished.size <= MAX_RECEIPTS) break;
    finished.delete(k);
  }
}

export function intParam(url, key) {
  const raw = url.searchParams.get(key);
  if (raw == null) return null;
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : NaN;
}

const rollback = (part, size) => {
  try { if (size > 0) truncateSync(part, size); else rmSync(part, { force: true }); } catch {}
};

// 看到重复请求也要收完整个请求体。过早响应会让反代在浏览器仍在上传时关闭连接，
// 客户端只看见网络错误，还会继续重试。代理转为分块传输后也不依赖 Content-Length。
function replay(req, max, expected, json) {
  return new Promise((resolve) => {
    let n = 0;
    req.on('data', (buf) => { n += buf.length; if (n > max) resolve({ code: 413, msg: 'too large' }); });
    req.once('end', () => resolve(expected(n) ? { code: 200, json } : { code: 409, json: { error: 'overlap' } }));
    req.once('error', () => resolve({ gone: true }));
    req.once('close', () => { if (!req.readableEnded) resolve({ gone: true }); });
  });
}

// finalize 必须同步改名并返回回执。不等 HTTP 回写，客户端在收完最后一块后也可能断线。
export async function appendPart(req, { part, max, at, size, last, target }, finalize) {
  if (Number.isNaN(at) || Number.isNaN(size)) { req.resume(); return { code: 400, msg: 'bad at/size' }; }
  const key = process.platform === 'win32' ? part.toLowerCase() : part;
  const prev = inflight.get(key);
  // 迟到的旧段不能顶掉下一段，也不能截掉已经确认的后续段。
  if (prev && at !== prev.at) {
    req.resume();
    return { code: 409, json: { error: 'another chunk in progress' } };
  }
  const me = { req, at, done: null };
  let settle;
  me.done = new Promise((r) => { settle = r; });
  inflight.set(key, me);
  try {
    if (prev) {
      // 已收全的请求只差刷盘，不打断它。未收全的旧连接可能一直挂着。
      if (!prev.req.complete) prev.req.destroy();
      await prev.done;
    }
    if (req.destroyed) return { gone: true };
    const signature = JSON.stringify([target, at, size]);
    const done = finished.get(key);
    if (done && Date.now() - done.at < TTL) {
      if (last && done.signature === signature) return replay(req, max, (n) => n === done.bytes, done.payload);
      req.resume();
      return { code: 409, json: { error: 'upload already completed' } };
    }
    const r = await receive(req, part, max, at, last);
    if (r.repeated) return replay(req, max, (n) => at + n <= r.have, { ok: true });
    if (!r.ok) return r;
    if (!last) return { code: 200, json: { ok: true } };
    if (size != null && r.size !== size) {
      rollback(part, 0);
      return { code: 409, json: { error: 'size mismatch', have: r.size, want: size } };
    }
    try {
      const payload = finalize();
      if (!payload) { rollback(part, 0); return { code: 400, msg: 'bad folder path' }; }
      rememberFinished(key, signature, payload, r.bytes);
      return { code: 200, json: payload };
    } catch {
      rollback(part, 0);
      return { code: 500, msg: 'finalize error' };
    }
  } finally {
    if (inflight.get(key) === me) inflight.delete(key);
    settle();
  }
}

async function receive(req, part, max, at, last) {
  if (req.destroyed) return { ok: false, gone: true };   // 排队时已被更新的请求顶替
  let existing = 0;
  try { existing = statSync(part).size; } catch {}
  if (!existing) sweepStaleParts(path.dirname(part));    // 首段：顺手清掉这里没人认领的旧 .part
  const declared = Number(req.headers['content-length']);
  const hasDeclared = Number.isSafeInteger(declared) && declared >= 0;
  if (at != null && at !== existing) {
    // 同一上传 id 的内容固定，已确认的旧段重放只重发回执，不占用下一段的写锁。
    if (!last && at < existing) return { repeated: true, have: existing };
    req.resume();
    return { code: 409, json: { error: at > existing ? 'gap' : 'overlap', have: existing } };
  }
  const tooLarge = () => { rollback(part, 0); req.resume(); return { code: 413, msg: 'too large' }; };
  if (existing > max || (hasDeclared && existing + declared > max)) return tooLarge();

  const writer = createWriteStream(part, { flags: 'a' });
  let received = 0;
  const outcome = await new Promise((resolve) => {
    const count = (c) => {
      received += c.length;
      if (existing + received > max) { req.unpipe(writer); writer.destroy(); resolve('overflow'); }
    };
    req.on('data', count);
    writer.once('close', () => req.off('data', count));
    // 裸 pipe 遇到断线不会结束写流：没收完就关了的请求在这里收口
    req.on('close', () => { if (!req.readableEnded) { writer.destroy(); resolve('aborted'); } });
    req.on('error', () => { writer.destroy(); resolve('aborted'); });
    writer.on('error', () => resolve('write-error'));
    writer.on('finish', () => resolve('ok'));
    req.pipe(writer);
  });
  // 等句柄真正关掉再截断，免得还在排队的写落在截断之后
  if (!writer.closed) await new Promise((r) => writer.once('close', r));

  if (outcome === 'overflow') return tooLarge();
  if (outcome === 'ok') {
    let size = -1;
    try { size = statSync(part).size; } catch {}
    if (size === existing + received && (!hasDeclared || received === declared)) return { ok: true, size, bytes: received };
    rollback(part, existing);
    return { ok: false, code: 400, msg: 'short body' };
  }
  rollback(part, existing);
  if (outcome === 'write-error') { req.resume(); return { ok: false, code: 500, msg: 'write error' }; }
  return { ok: false, gone: true };
}
