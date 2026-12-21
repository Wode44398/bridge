// 校验型下载：连接中途断掉不算成功。
//
// 以前「下载到本地」是 <a download> 直接交给浏览器：服务端已经按 Content-Length 发满整份，
// 一旦中间某段连接被掐断，浏览器/壳按收到的字节收尾，本地就留了一个同名但残缺的文件，界面
// 也不报错（MOV 的 moov 在开头，残缺文件在剪辑软件里还显示完整时长，只是画面全黑）。
// 手机 App 那条路有原生下载器负责续传重试，网页 / 桌面壳这条没有。
//
// 这里把字节先收齐再交给用户：收到的字节数与服务端声明的长度不一致就按 Range 从断点重取，
// 重试用尽仍不完整就报错——调用方据此提示失败，不会留下同名的残缺文件。

const RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;

function aborted(e) {
  return Boolean(e && (e.name === 'AbortError' || e.code === 20));
}

function totalFrom(headers) {
  const range = RANGE_RE.exec(String(headers.get('content-range') || '').trim());
  if (range) return range[3] === '*' ? 0 : Number(range[3]);
  const len = Number(headers.get('content-length'));
  return Number.isSafeInteger(len) && len >= 0 ? len : 0;
}

/**
 * 取完整份文件：中途断开按已收字节续取，长度对不上就重试。
 * → { blob, size }；取不完整抛错（message 里带已收 / 应有字节数）。
 *   maxBytes: 声明长度超过它就抛 READONLY 的 too-large（调用方退回浏览器原生下载）；
 *   maxAttempts: 总共允许多少次请求（默认 3）。
 */
export async function fetchWholeFile({ url, headers = {}, signal, onProgress, maxBytes = 0, maxAttempts = 3, fetchImpl = fetch } = {}) {
  const chunks = [];
  let received = 0;
  let total = 0;
  let lastError = null;
  let started = false;   // too-large 只对第一次声明的长度判：续传时长度不会再涨
  const limit = Math.max(1, Number(maxAttempts) || 1);

  for (let attempt = 1; attempt <= limit; attempt++) {
    const reqHeaders = received > 0 ? { ...headers, Range: `bytes=${received}-` } : headers;
    let res;
    try {
      res = await fetchImpl(url, { headers: reqHeaders, credentials: 'same-origin', cache: 'no-store', signal });
    } catch (e) {
      if (aborted(e)) throw e;
      lastError = e;
      continue;
    }
    if (res.status === 416 && received > 0) {
      // 断点已经越过文件尾（服务端文件变小了）：整份重来
      chunks.length = 0;
      received = 0;
      lastError = new Error('HTTP 416');
      continue;
    }
    if (!res.ok || !res.body) {
      lastError = new Error('HTTP ' + res.status);
      continue;
    }
    const declared = totalFrom(res.headers);
    if (res.status === 206 && received > 0) {
      const range = RANGE_RE.exec(String(res.headers.get('content-range') || '').trim());
      if (!range || Number(range[1]) !== received) {
        // 服务端没按断点回：丢掉已收的，下一次不带 Range 整份重取
        chunks.length = 0;
        received = 0;
        lastError = new Error('range mismatch');
        continue;
      }
    } else {
      // 200：要么本来就从 0 开始，要么服务端忽略了 Range——已收的作废，整份重收
      chunks.length = 0;
      received = 0;
    }
    if (!started) {
      started = true;
      if (maxBytes > 0 && declared > maxBytes) {
        const err = new Error('too large');
        err.code = 'too-large';
        err.total = declared;
        throw err;
      }
    }
    if (declared > 0) total = declared;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        if (onProgress) onProgress(received, total);
      }
    } catch (e) {
      if (aborted(e)) throw e;
      lastError = e;
      continue;
    }
    if (total > 0 && received === total) return { blob: new Blob(chunks), size: received };
    if (total === 0 && received > 0) return { blob: new Blob(chunks), size: received };   // 没声明长度：读到干净收尾就当完整
    lastError = new Error('incomplete ' + received + '/' + (total || '?'));
  }
  const err = new Error(received > 0 ? 'incomplete ' + received + '/' + (total || '?') : String(lastError && lastError.message || 'failed'));
  err.received = received;
  err.total = total;
  throw err;
}

/** 把取回的字节交给浏览器落盘（临时 URL，点完撤掉）。 */
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** 交回浏览器原生下载（大文件不攒内存：自带下载管理，服务端 Content-Disposition 定名）。 */
export function anchorDownload(url, name) {
  const a = document.createElement('a');
  a.href = url;
  if (name) a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// 攒 Blob 的上限：超过就退回浏览器原生下载，免得几百 MB 压在内存里。
export const DOWNLOAD_MAX = 300 * 1024 * 1024;
