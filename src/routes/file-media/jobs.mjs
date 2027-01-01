// 目录列表会在预算用尽时先返回 pending，正常发完响应后仍要把已排队的元数据算完。
export function responseSignal(res) {
  const controller = new AbortController();
  if (res?.destroyed) controller.abort();
  else res?.once?.('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

export class BusyError extends Error {}

// 唤醒队首时直接移交名额。先减计数再等它从 await 处恢复，会让新请求也拿到同一个名额。
export function mediaGate(limit, maxQueue = Infinity) {
  let active = 0;
  const waiting = new Set();
  return async (run, signal) => {
    signal?.throwIfAborted();
    if (active < limit) active++;
    else {
      if (waiting.size >= maxQueue) throw new BusyError('busy');
      await new Promise((resolve, reject) => {
        const next = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          waiting.delete(next);
          reject(signal.reason);
        };
        waiting.add(next);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      signal?.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); next(); }
      else active--;
    }
  };
}

const pending = new Map();

// 多个查看器可能在等同一次抽帧或探测。只取消最后一位等候者离开时仍在运行的任务。
export function sharedMediaJob(key, run, signal, jobs = pending) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  let job = jobs.get(key);
  if (!job || job.controller.signal.aborted) {
    // 刚取消又重试，等前一轮进程关闭并清理同名临时文件再开工。
    const previous = job?.promise;
    const controller = new AbortController();
    job = { controller, waiters: 0 };
    job.promise = Promise.resolve(previous).catch(() => {}).then(() => {
      controller.signal.throwIfAborted();
      return run(controller.signal);
    }).finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
    jobs.set(key, job);
  }
  job.waiters++;
  if (!signal) return job.promise;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (--job.waiters === 0) job.controller.abort();
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    job.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}
