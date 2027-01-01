import { toolSpawn } from '../../runtime/member-box.mjs';
import { mediaGate, sharedMediaJob } from './jobs.mjs';

// 仅接受本地文件与自包含容器。放在每个文件输入的 -i 前，ffprobe 则放在文件名前。
// mov 同时覆盖 mp4、3gp、HEIF 和 AVIF，matroska 同时覆盖 WebM。
const FMT_WL = 'mov,matroska,avi,mpegts,mpeg,flv,asf,mp3,aac,flac,ogg,wav,w64,aiff,ape,wv,caf,amr,ac3,eac3,dts,truehd,h264,hevc,ivf,nut';
export const FF_INPUT_GUARD = Object.freeze(['-protocol_whitelist', 'file', '-format_whitelist', FMT_WL]);

const children = new Set();
process.once('exit', () => { for (const child of children) { try { child.kill('SIGKILL'); } catch {} } });

// 转码、缩略图和探测各有并发预算。中止时等进程真正关闭，再交还名额和删除输出。
export function runMediaProcess(cmd, args, { file, out = '', signal, timeout = 30000, onData, maxOut = 8 << 20 }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = toolSpawn(file, cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { out });
    children.add(child);
    const chunks = [];
    let size = 0, err = '', failure;
    const stop = (error) => {
      if (failure) return;
      failure = error;
      // 客户端断开时 stdout 可能因为背压而暂停，不能再等一个不会到来的 drain。
      child.stdout.destroy();
      try { child.kill('SIGKILL'); } catch {}
    };
    const cancel = () => stop(signal.reason);
    const timer = timeout && setTimeout(() => stop(new Error(cmd + ' timeout')), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      if (onData) {
        try { onData(chunk, child.stdout); } catch (error) { stop(error); }
        return;
      }
      size += chunk.length;
      if (size > maxOut) return stop(new Error(cmd + ' output too large'));
      chunks.push(chunk);
    });
    child.stderr.on('data', (d) => { if (err.length < 1500) err += d; });
    child.stdout.on('error', stop);
    child.stderr.on('error', stop);
    child.on('error', stop);
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      children.delete(child);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(cmd + ' exit ' + code + ' ' + err.trim().slice(0, 140)));
      else resolve(Buffer.concat(chunks));
    });
  });
}

const toolGate = mediaGate(2, 16);
export function runTool(cmd, args, options) {
  return toolGate(() => runMediaProcess(cmd, args, options), options.signal);
}

// 列表、缩略图、播放器与章节读取共用一次 ffprobe。保留原始流顺序，各自按是否接受内嵌封面选流。
const probes = new Map();
export async function probeMedia(file, stat, signal) {
  signal?.throwIfAborted();
  const key = stat ? `${file}|${stat.mtimeMs}|${stat.size}` : file;
  if (probes.has(key)) return probes.get(key);
  return sharedMediaJob('probe:' + key, async (jobSignal) => {
    const out = await runTool('ffprobe', [
      '-v', 'error', '-show_chapters',
      '-show_entries', 'format=duration,bit_rate:format_tags:stream=index,codec_type,codec_name,profile,level,width,height,avg_frame_rate,r_frame_rate,color_transfer:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', ...FF_INPUT_GUARD, file,
    ], { file, signal: jobSignal, timeout: 15000 });
    const data = JSON.parse(String(out));
    // 章节与标签来自文件，个别超长结果只用于本次请求，避免按条数缓存放大内存开销。
    if (out.length <= 64 << 10) {
      if (probes.size >= 300) probes.delete(probes.keys().next().value);
      probes.set(key, data);
    }
    return data;
  }, signal);
}
