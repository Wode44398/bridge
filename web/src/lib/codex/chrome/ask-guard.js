// 切页只让 DOM 休眠，线程切换时上一张卡还可能在退场。
export function liveAsk(ui, cx, { active, qid, currentId, compact, dock, pop }) {
  return !!(active && qid && currentId === qid && ui.screen === 'chatgpt' &&
    !ui.settingsOpen && cx.view === 'threads' && !pop && !(compact && (cx.drawer || dock)));
}

export function choiceKey(e, age) {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return '';
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') return e.key;
  // 同一次长按或输入框里尚未松开的回车不能顺手批准新卡。
  if (e.repeat || age < 400) return '';
  return /^(Enter| |[1-9])$/.test(e.key) ? e.key : '';
}
