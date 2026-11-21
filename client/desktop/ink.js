// 壳自带本地页面（boot / connect / server-setup / console）的共用小脚本，与 ink.css 配套。<head> 里在 page-i18n.js 之后引入。
//   · 月桥标记：<span class="mark" data-mark></span> 自动填入应用图标（data-mark="live" 带一颗沿拱桥走的小红点，启动页用）；
//   · WCO 拖拽带：主窗口是 frameless + 窗控叠层时，顶部 40px 可拖动（系统边框形态下不出现、不吃点击）；
//   · 窗控按钮配色与窗口底色跟着深浅色走（BridgeDesktop.chrome.setOverlay）：深色页面配象牙色 glyph，
//     拖拽改尺寸时新露出的那一条是页面底色，不闪白；
//   · 预览：?theme=light|dark 强制配色，?still=1 落定动画（build/serve-desktop.mjs 下做设计验收用）。
// 零外部依赖、零网络请求。
(function () {
  'use strict';
  const doc = document.documentElement;
  let q;
  try { q = new URLSearchParams(location.search); } catch { q = new URLSearchParams(''); }
  const forced = q.get('theme');
  if (forced === 'light' || forced === 'dark') doc.dataset.theme = forced;
  if (q.get('still')) doc.classList.add('still');

  // 应用图标（与安装包 / 任务栏 / 安卓 / 官网同一枚：一道拱、一条水面、一道渐隐的倒影）
  let seq = 0;
  function markSvg(live) {
    const id = 'ink-mark-' + (++seq);
    return '<svg viewBox="0 0 52 52" aria-hidden="true">'
      + '<defs><linearGradient id="' + id + 'a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#282521"/><stop offset="1" stop-color="#0F0E0C"/></linearGradient>'
      + '<linearGradient id="' + id + 'b" x1="0" y1="55" x2="0" y2="75.4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F3EEE4" stop-opacity=".58"/><stop offset="1" stop-color="#F3EEE4" stop-opacity=".12"/></linearGradient></defs>'
      + '<rect width="52" height="52" rx="11.6" fill="url(#' + id + 'a)"/>'
      + '<rect x=".5" y=".5" width="51" height="51" rx="11.1" fill="none" stroke="#fff" stroke-opacity=".08"/>'
      + '<g transform="translate(-9.1 -9.1) scale(.65)" fill="none" stroke="#F3EEE4">'
      + '<path id="' + id + 'p" d="M35 55A19 19 0 0 1 73 55" stroke-width="7.4"/>'
      + '<path d="M23 55H85" stroke-width="2.2" stroke-linecap="round"/>'
      + '<path d="M72.651 58.625A19 19 0 0 1 35.349 58.625" stroke="url(#' + id + 'b)" stroke-width="2.8" stroke-linecap="round"/>'
      + (live
        ? '<circle r="2" fill="#E4553A" stroke="none"><animateMotion dur="2.3s" repeatCount="indefinite" calcMode="spline" keyPoints="0;1" keyTimes="0;1" keySplines="0.4 0 0.6 1"><mpath href="#' + id + 'p"/></animateMotion></circle>'
        : '')
      + '</g></svg>';
  }
  function fillMarks(root) {
    for (const el of (root || document).querySelectorAll('[data-mark]')) {
      if (!el.firstElementChild) el.innerHTML = markSvg(el.dataset.mark === 'live' && !doc.classList.contains('still'));
    }
  }

  const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  const isDark = () => (doc.dataset.theme ? doc.dataset.theme === 'dark' : Boolean(mq && mq.matches));
  function syncChrome() {
    const bd = window.BridgeDesktop;
    if (!bd || !bd.chrome || typeof bd.chrome.setOverlay !== 'function') return;
    const dark = isDark();
    try {
      Promise.resolve(bd.chrome.setOverlay({ color: '#00000000', symbolColor: dark ? '#ebe5d8' : '#5b5b57', bg: dark ? '#100f0d' : '#f2f0eb' })).catch(() => {});
    } catch { /* 老壳没有这条通道 */ }
  }
  if (mq && mq.addEventListener) mq.addEventListener('change', syncChrome);

  function wcoBand() {
    const w = navigator.windowControlsOverlay;
    if (!w) return;
    const band = document.createElement('div');
    band.className = 'wco-drag';
    document.body.prepend(band);
    // WCO 几何在文档解析早期常为 visible=false，必须听 geometrychange
    const update = () => {
      band.style.display = w.visible ? 'block' : 'none';
      doc.classList.toggle('wco', Boolean(w.visible));
    };
    w.addEventListener('geometrychange', update);
    addEventListener('load', update);
    update();
  }

  // 复制到剪贴板，按钮上短暂显示「已复制」再换回 back（字典键；文案走 PageI18n，切语言时就地重渲染）
  async function copy(text, btn, back = '复制') {
    try {
      await navigator.clipboard.writeText(String(text || ''));
      const L = window.PageI18n;
      if (btn && L) {
        L.text(btn, '已复制');
        clearTimeout(btn.__copyTimer);
        btn.__copyTimer = setTimeout(() => L.text(btn, back), 1500);
      }
      return true;
    } catch { return false; }
  }

  function ready() { fillMarks(document); wcoBand(); syncChrome(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();

  window.Ink = Object.freeze({ isDark, fillMarks, syncChrome, copy });
})();
