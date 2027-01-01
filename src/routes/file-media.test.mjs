// 子进程用手动关闭的桩，稳定覆盖「已发送终止信号、尚未退出」和探测尚未完成的时序。
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { registerHooks } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-file-media-'));
process.env.BRIDGE_DATA_ROOT = path.join(tmp, 'data');
const ws = path.join(tmp, 'workspace');
fs.mkdirSync(ws);
after(() => { delete globalThis.__mediaSpawn; fs.rmSync(tmp, { recursive: true, force: true }); });

const started = [];
const active = new Set();
let failSpawn = false;
globalThis.__mediaSpawn = (file, cmd, args) => {
  if (failSpawn) { failSpawn = false; throw new Error('spawn failed'); }
  const child = Object.assign(new EventEmitter(), {
    cmd, args, file, stdout: new PassThrough(), stderr: new PassThrough(), killed: false,
    kill() { this.killed = true; },
    finish(data = '', code = 0) {
      if (!active.delete(this)) return;
      if (data) this.stdout.write(data);
      this.stdout.end();
      this.stderr.end();
      this.emit('close', code);
    },
  });
  active.add(child);
  started.push(child);
  return child;
};
afterEach(() => {
  const open = active.size;
  for (const child of active) child.finish('', 1);
  started.length = 0;
  failSpawn = false;
  assert.equal(open, 0, '应回收所有媒体进程');
});

const hooks = registerHooks({
  resolve(s, ctx, next) {
    if (ctx.parentURL?.endsWith('/file-media/tools.mjs') && s.endsWith('/member-box.mjs')) {
      return { shortCircuit: true, url: 'data:text/javascript,export const toolSpawn = globalThis.__mediaSpawn' };
    }
    return next(s, ctx);
  },
});
const { FF_INPUT_GUARD, handleMediaMeta, handleMediaPeaks } = await import('./file-media.mjs');
const { handleStream } = await import('./file-video.mjs');
const { handleFilesMeta } = await import('./file-meta.mjs');
const { imageThumb } = await import('./file-preview.mjs');
const { rasterize } = await import('./file-thumb.mjs');
const { videoHdr } = await import('./video-hdr.mjs');
const { BusyError, mediaGate } = await import('./file-media/jobs.mjs');
const { probeMedia } = await import('./file-media/tools.mjs');
hooks.deregister();

function sample(name) {
  const file = path.join(ws, name);
  fs.writeFileSync(file, 'sample');
  return file;
}
function request(handler, file, query = '') {
  const url = new URL('http://localhost/?' + query);
  url.searchParams.set('ws', ws);
  url.searchParams.set('path', file ? path.basename(file) : '');
  const res = Object.assign(new EventEmitter(), {
    status: 0, body: '', headers: {}, destroyed: false,
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(status) { assert.ok(!this.destroyed); this.headersSent = true; this.status = status; },
    write(chunk) { this.body += chunk; return !this.backpressure; },
    end(body = '') { this.body += body; this.writableFinished = true; this.emit('close'); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  res.done = handler({ headers: {} }, res, url, () => ({ kind: 'admin' }));
  return res;
}
const metadata = JSON.stringify({
  format: { duration: '5.24', bit_rate: '100000', tags: { title: '随拍' } },
  streams: [
    { codec_type: 'audio' },
    { codec_type: 'video', codec_name: 'h264', profile: 'High', level: 42, color_transfer: 'smpte2084',
      width: 320, height: 240, side_data_list: [{ rotation: -90 }], avg_frame_rate: '24/1' },
  ],
});
function assertGuard(child) {
  const i = child.cmd === 'ffprobe' ? child.args.length - 1 : child.args.indexOf('-i');
  assert.deepEqual(child.args.slice(i - FF_INPUT_GUARD.length, i), FF_INPUT_GUARD);
  assert.equal(child.args[i + (child.cmd === 'ffprobe' ? 0 : 1)], child.file);
}

test('同一版本的播放器、媒体标签、HDR 与列表只探测一次，单个请求断开不影响其余使用者', async () => {
  assert.deepEqual(FF_INPUT_GUARD.slice(0, 3), ['-protocol_whitelist', 'file', '-format_whitelist']);
  for (const fmt of ['mov', 'matroska', 'avi', 'mpegts', 'mpeg', 'flv', 'asf', 'mp3', 'aac', 'flac', 'ogg', 'wav', 'amr']) {
    assert.ok(FF_INPUT_GUARD[3].split(',').includes(fmt));
  }
  const file = sample('随拍 #1+短片.mp4');
  const gone = request(handleStream, file, 'probe=1');
  const view = request(handleStream, file, 'probe=1');
  const meta = request(handleMediaMeta, file);
  const hdr = videoHdr(file, fs.statSync(file));
  await tick();
  gone.destroy();
  await gone.done;
  assert.equal(started.length, 1);
  const [probe] = started;
  assert.equal(probe.cmd, 'ffprobe');
  assert.equal(probe.killed, false);
  assertGuard(probe);
  probe.finish(metadata);
  assert.equal(await hdr, 'pq');
  await Promise.all([view.done, meta.done]);
  assert.equal(gone.status, 0);
  assert.equal(JSON.parse(view.body).mseCodecs, 'avc1.64002a');
  const details = JSON.parse(meta.body);
  assert.deepEqual([details.title, details.fps, details.width, details.hasAudio], ['随拍', 24, 240, true]);
  const list = request(handleFilesMeta);
  await list.done;
  assert.deepEqual(JSON.parse(list.body).items[path.basename(file)], { dur: 5.2, w: 240, h: 320 });
  assert.equal(started.length, 1);
  fs.appendFileSync(file, 'new');
  const updated = request(handleMediaMeta, file);
  await tick();
  assert.equal(started.length, 2);
  started[1].finish(metadata);
  await updated.done;
  assert.equal(updated.status, 200);
});

test('转码在检测编码器前占位，取消不再启动后续步骤，背压时断开也能清理', async () => {
  const file = sample('录像.mp4');
  const a = request(handleStream, file);
  const b = request(handleStream, file);
  const busy = request(handleStream, file);
  await busy.done;
  await tick();
  assert.equal(busy.status, 503);
  assert.equal(started.length, 1);
  assert.ok(started[0].args.includes('lavfi'));
  a.destroy();
  await a.done;
  assert.equal(started[0].killed, false);
  const c = request(handleStream, file);
  started[0].finish();
  await tick();
  assert.equal(started.length, 2);
  c.destroy();
  await c.done;
  started[1].finish(metadata);
  await tick();
  assert.equal(started.length, 3);
  const encoder = started[2];
  assertGuard(encoder);
  assert.ok(encoder.args.includes('h264_nvenc'));
  b.backpressure = true;
  encoder.stdout.write('video');
  assert.equal(b.status, 200);
  assert.ok(encoder.stdout.isPaused());
  b.destroy();
  assert.equal(encoder.killed, true);
  const next = request(handleStream, file);
  const closing = request(handleStream, file);
  await closing.done;
  assert.equal(closing.status, 503);
  encoder.finish('', 1);
  await b.done;
  await tick();
  started[3].finish('video');
  await next.done;
  assert.equal(next.body, 'video');
});

test('原画封装保留四路，启动失败、非零退出、提前断开都不占用后续名额', async () => {
  const file = sample('原画.webm');
  const remux = () => request(handleStream, file, 'remux=1&t=2');
  failSpawn = true;
  const failed = remux();
  await failed.done;
  assert.equal(failed.status, 500);
  const views = Array.from({ length: 4 }, remux);
  const busy = remux();
  await busy.done;
  assert.equal(busy.status, 503);
  assert.equal(started.length, 4);
  for (const child of started) assertGuard(child);
  views[0].destroy();
  assert.equal(started[0].killed, true);
  started[0].finish('', 1);
  started[1].finish('', 1);
  started[2].finish('part');
  started[3].finish('part');
  await Promise.all(views.map((r) => r.done));
  assert.deepEqual(views.map((r) => r.status), [0, 500, 200, 200]);
  const retry = Array.from({ length: 4 }, remux);
  assert.equal(started.length, 8);
  for (const child of started.slice(4)) child.finish('part');
  await Promise.all(retry.map((r) => r.done));
});

test('队列取消腾出位置，正在运行的探测在进程关闭后才腾出位置，重试重新探测', async () => {
  const calls = Array.from({ length: 4 }, (_, i) => {
    const ac = new AbortController();
    const file = sample('列表-' + i + '.mkv');
    return { ac, file, done: probeMedia(file, fs.statSync(file), ac.signal) };
  });
  await tick();
  assert.equal(started.length, 2);
  for (const c of [calls[2], calls[0]]) {
    c.ac.abort();
    await assert.rejects(c.done, { name: 'AbortError' });
  }
  assert.equal(started[0].killed, true);
  assert.equal(started.length, 2);
  const retry = probeMedia(calls[0].file, fs.statSync(calls[0].file));
  started[0].finish('', 1);
  await tick();
  assert.equal(started[2].file, calls[3].file);
  started[1].finish(metadata);
  started[2].finish(metadata);
  await tick();
  assert.equal(started[3].file, calls[0].file);
  started[3].finish(metadata);
  await Promise.all([calls[1].done, calls[3].done, retry]);
  assert.equal(started.length, 4);
});

test('中止波形后重试不命中失败缓存；音频、HEIF 与视频抽帧都使用相同输入限制', async () => {
  const audio = sample('录音.flac');
  const first = request(handleMediaPeaks, audio);
  await tick();
  first.destroy();
  await first.done;
  assert.ok(started[0].killed);
  const retry = request(handleMediaPeaks, audio);
  started[0].finish('', 1);
  await tick();
  assertGuard(started[1]);
  started[1].finish(Buffer.from([1, 0, 2, 0]));
  await retry.done;
  assert.deepEqual(JSON.parse(retry.body), { peaks: [1] });
  for (const ext of ['flac', 'heic', 'avif']) {
    const work = fs.mkdtempSync(path.join(tmp, 'raster-'));
    const result = rasterize(sample('封面.' + ext), ext, work);
    const child = started.at(-1);
    assertGuard(child);
    fs.writeFileSync(child.args.at(-1), 'frame');
    child.finish();
    assert.equal(await result, path.join(work, 'ff.png'));
  }
  const video = sample('封面.ogv');
  const res = new EventEmitter();
  const poster = imageThumb(video, fs.statSync(video), true, undefined, res);
  await tick();
  started.at(-1).finish(metadata);
  await tick();
  const frame = started.at(-1);
  assert.equal(frame.cmd, 'ffmpeg');
  assertGuard(frame);
  res.emit('close');
  assert.ok(frame.killed);
  frame.finish('', 1);
  assert.equal(await poster, null);
});

test('有界队列满时拒绝新任务，取消排队与任务失败后均可复用名额', async () => {
  const gate = mediaGate(1, 1);
  const hold = Promise.withResolvers();
  const running = gate(() => hold.promise);
  const ac = new AbortController();
  const queued = gate(() => assert.fail('已取消的任务不应执行'), ac.signal);
  await assert.rejects(gate(() => {}), BusyError);
  ac.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  const next = gate(() => 42);
  hold.reject(new Error('failure'));
  await assert.rejects(running, /failure/);
  assert.equal(await next, 42);
  assert.equal(await gate(() => 43), 43);
});
