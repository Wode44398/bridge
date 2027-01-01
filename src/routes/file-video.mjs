import path from 'node:path';
import { statSync } from 'node:fs';
import { requireReadCtx } from '../runtime/identity.mjs';
import { boxed } from '../runtime/member-box.mjs';
import { safeJoin } from '../runtime/http-file.mjs';
import { bad, scopeCtx } from './file-core.mjs';
import { BusyError, mediaGate, responseSignal, sharedMediaJob } from './file-media/jobs.mjs';
import { FF_INPUT_GUARD, probeMedia, runMediaProcess } from './file-media/tools.mjs';
import { hdrKind, SDR_TAGS, videoHdr, withTonemap } from './video-hdr.mjs';

const STREAM_VIDEO_EXT = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', '3gp']);
const streamGate = mediaGate(2, 0);
const remuxGate = mediaGate(4, 0);

const H264_PROFILE_HEX = {
  'Constrained Baseline': '4240',
  Baseline: '4200',
  Main: '4D40',
  High: '6400',
  'High 10': '6E10',
};
const HEVC_PROFILE = {
  Main: { p: 1, c: 6 },
  'Main 10': { p: 2, c: 4 },
};

function mseCodecString(video) {
  const level = video.level > 0 ? video.level : 0;
  if (video.codec_name === 'h264') {
    const profile = H264_PROFILE_HEX[video.profile];
    if (!profile || !level) return null;
    return 'avc1.' + profile + level.toString(16).padStart(2, '0');
  }
  if (video.codec_name === 'hevc') {
    const profile = HEVC_PROFILE[video.profile];
    if (!profile || !level) return null;
    return `hvc1.${profile.p}.${profile.c}.L${level}.B0`;
  }
  return null;
}

let nvencReady;
function nvencAvailable(signal) {
  if (nvencReady !== undefined) return nvencReady;
  return sharedMediaJob('nvenc', async (jobSignal) => {
    try {
      // 固定的内置色块用于检查编码器，无需访问用户文件。
      await runMediaProcess('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-',
      ], { file: '', signal: jobSignal, timeout: 10000 });
      nvencReady = true;
    } catch {
      jobSignal.throwIfAborted();
      nvencReady = false;
    }
    return nvencReady;
  }, signal);
}

async function metaOf(file, stat, signal) {
  const parsed = await probeMedia(file, stat, signal);
  const streams = parsed.streams || [];
  const video = streams.find((stream) => stream.codec_type === 'video') || {};
  return {
    duration: parseFloat(parsed.format?.duration) || 0,
    width: video.width || 0,
    height: video.height || 0,
    vcodec: video.codec_name || '',
    bitrate: parseInt(parsed.format?.bit_rate, 10) || 0,
    hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
    mseCodecs: mseCodecString(video),
    hdr: hdrKind(video.color_transfer),   // 'pq' | 'hlg' | ''：流畅档按它决定要不要做色调映射
  };
}

export async function handleStream(req, res, url, identify) {
  let ctx = requireReadCtx(identify, req, res);
  if (!ctx) return;
  ctx = scopeCtx(ctx, url.searchParams.get('ws'), res);
  if (!ctx) return;
  const file = safeJoin(ctx.cwd, url.searchParams.get('path') || '');
  if (!file) return bad(res, 403, 'forbidden');
  let stat;
  try { stat = statSync(file); } catch { return bad(res, 404, 'not found'); }
  if (stat.isDirectory()) return bad(res, 400, 'is a directory');
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!STREAM_VIDEO_EXT.has(ext)) return bad(res, 415, 'not a video');

  const signal = responseSignal(res);
  const probe = url.searchParams.get('probe') === '1';
  const remux = url.searchParams.get('remux') === '1';
  try {
    if (probe) {
      const metadata = await metaOf(file, stat, signal);
      if (signal.aborted) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=3600' });
      return res.end(JSON.stringify(metadata));
    }
    // 在第一次等待前占位，编码器与 HDR 探测期间也算在转码预算里。
    const gate = remux ? remuxGate : streamGate;
    await gate(() => sendStream(file, stat, remux, url, res, signal), signal);
  } catch (error) {
    if (signal.aborted || res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (error instanceof BusyError) {
      res.setHeader('Retry-After', '3');
      return bad(res, 503, probe ? 'media tools busy' : 'transcoder busy');
    }
    // stderr 可能包含服务器上的绝对路径。
    const code = probe ? 'probe_failed' : 'transcode_failed';
    console.warn('[file-video]', code, String(error?.message || error).slice(0, 300));
    bad(res, 500, code);
  }
}

async function sendStream(file, stat, remux, url, res, signal) {
  let time = parseFloat(url.searchParams.get('t') || '0');
  if (!Number.isFinite(time) || time < 0) time = 0;

  let args;
  if (remux) {
    args = [
      '-hide_banner', '-loglevel', 'error',
      ...(time > 0.1 ? ['-ss', String(time)] : []),
      ...FF_INPUT_GUARD, '-i', file,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1',
    ];
  } else {
    // 沙箱里没有显卡设备，用 CPU 编
    const nvenc = !boxed(file) && await nvencAvailable(signal);
    // HDR 源（PQ / HLG）缩完再做色调映射，不然 8 位 BT.709 的流畅档整片发灰；探测失败当 SDR，不挡转码
    const hdr = await videoHdr(file, stat, signal);
    const videoEncoder = nvenc
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '26', '-maxrate', '6M', '-bufsize', '12M']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '6M', '-bufsize', '12M'];
    args = [
      '-hide_banner', '-loglevel', 'error',
      '-hwaccel', 'auto',
      ...(time > 0.1 ? ['-ss', String(time)] : []),
      ...FF_INPUT_GUARD, '-i', file,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn',
      '-vf', withTonemap("scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", hdr),
      '-pix_fmt', 'yuv420p',
      ...(hdr ? SDR_TAGS : []),
      ...videoEncoder,
      '-profile:v', 'high', '-level', '4.2', '-g', '120',
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1',
    ];
  }

  let started = false;
  await runMediaProcess('ffmpeg', args, {
    file, signal, timeout: 0,   // 播放器可长期暂停，对流不设整段超时
    onData(chunk, source) {
      if (!started) {
        started = true;
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
      }
      if (!res.write(chunk)) {
        source.pause();
        res.once('drain', () => source.resume());
      }
    },
  });
  if (!started) throw new Error('empty stream');
  if (!signal.aborted) res.end();
}
