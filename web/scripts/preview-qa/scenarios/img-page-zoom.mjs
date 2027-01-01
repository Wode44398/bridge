// 滑轨弹簧未落定也要能认领新一页，后续手势不该被上一轮挡住。
// 触屏：滑到下一张后隔不同时长（滑轨还在回弹 / 刚停 / 停稳）做捏合与双击；捏合两指先后落下、先后抬起各种次序；
//       手势中途有第二根手指碰一下之后，查看器不能从此不认手势。
// 电脑：方向键 / 箭头钮 / 缩略图条翻页后滚轮、+ 键、双击都要能放大（指针停在箭头钮上滚轮也算）。
const SETUP = String.raw`(() => { window.__pz = {
  idx: () => __pvqa.pv.preview.index,
  s() { const st = __pvqa.imgState(); return st ? { i: st.index, s: st.effScale, cx: st.cx, cy: st.cy } : null; },
}; return true; })()`;
const S = (ctx) => ctx.eval(`__pz.s()`);
const touchOnly = (cfg) => !!cfg.touch;
const desk = (cfg) => !cfg.touch;
const tp = (list) => list.map((p) => ({ x: p.x, y: p.y, id: p.id, radiusX: 4, radiusY: 4, force: 1 }));
const send = (ctx, type, list) => ctx.pg.send('Input.dispatchTouchEvent', { type, touchPoints: tp(list) });

async function openSeq(ctx, n = 8, start = 0) {
  const items = ctx.gallery('序列').slice(0, n);
  await ctx.open(items, start);
  await ctx.eval(SETUP);
  await ctx.waitFor(`__pvqa.itemPainted(${start})`, 30000, '出图');
  await ctx.sleep(1200);   // 邻页预载
  return items;
}
const swipeNext = (ctx) => ctx.g.swipe({ x: ctx.cfg.w * 0.8, y: ctx.cfg.h * 0.55 }, { x: ctx.cfg.w * 0.2, y: ctx.cfg.h * 0.55 }, { ms: 160, steps: 8 });
const swipePrev = (ctx) => ctx.g.swipe({ x: ctx.cfg.w * 0.2, y: ctx.cfg.h * 0.55 }, { x: ctx.cfg.w * 0.8, y: ctx.cfg.h * 0.55 }, { ms: 160, steps: 8 });
// 两指先后落下（gap 毫秒）再张开
async function pinchStaggered(ctx, c, scale, { radius = 50, gap = 40, steps = 10, ms = 260, liftFirst = 0 } = {}) {
  const a = (r) => ({ x: c.x - r, y: c.y, id: 1 }), b = (r) => ({ x: c.x + r, y: c.y, id: 2 });
  await send(ctx, 'touchStart', [a(radius)]);
  await ctx.sleep(gap);
  await send(ctx, 'touchStart', [a(radius), b(radius)]);
  for (let i = 1; i <= steps; i++) { const r = radius * (1 + ((scale - 1) * i) / steps); await send(ctx, 'touchMove', [a(r), b(r)]); await ctx.sleep(ms / steps); }
  const r1 = radius * scale;
  if (liftFirst === 1) { await send(ctx, 'touchEnd', [b(r1)]); await ctx.sleep(40); }
  else if (liftFirst === 2) { await send(ctx, 'touchEnd', [a(r1)]); await ctx.sleep(40); }
  await send(ctx, 'touchEnd', []);
}

export default [
  {
    id: 'pz-touch-interrupt',
    title: '取消捏合、翻页、下拉都不提交动作；捏小回弹中横滑不会卡在缩小态',
    tags: ['img', 'touch', 'regress'], only: touchOnly,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      await openSeq(ctx, 5, 2);
      const mid = { x: w / 2, y: h / 2, id: 1 };
      const pair = (r) => [{ ...mid, x: mid.x - r }, { ...mid, x: mid.x + r, id: 2 }];
      const check = async (name) => {
        await ctx.sleep(900);
        const s = await S(ctx);
        ctx.assert(name, s && s.i === 2 && Math.abs(s.s - 1) < .01 && Math.abs(s.cx - w / 2) <= 1 && Math.abs(s.cy - h / 2) <= 1, s);
      };
      for (const [name, from, to] of [
        ['翻页中断', [{ ...mid, x: w * .85 }], [{ ...mid, x: w * .15 }]],
        ['下拉中断', [mid], [{ ...mid, y: h * .83 }]],
        ['捏合中断', pair(85), pair(42)],
      ]) {
        await send(ctx, 'touchStart', from);
        await send(ctx, 'touchMove', to);
        await ctx.sleep(80);
        await send(ctx, 'touchCancel', []);
        await check(name);
      }
      await send(ctx, 'touchStart', pair(85));
      await send(ctx, 'touchMove', pair(68));
      await ctx.sleep(60);
      const small = await S(ctx);
      ctx.assert('确实捏到适应比例以下', small && small.s < .94, small);
      await send(ctx, 'touchEnd', []);
      await send(ctx, 'touchStart', [mid]);
      await send(ctx, 'touchMove', [{ ...mid, x: mid.x - 22 }]);
      await ctx.sleep(130);
      await send(ctx, 'touchEnd', []);
      await check('短横滑落回原图后复位');
    },
  },
  {
    id: 'pz-touch-after-swipe',
    title: '触屏：滑到下一张后（隔 60 / 150 / 300 / 600 / 1500ms）捏合与双击都能放大',
    tags: ['img', 'touch', 'zoom', 'regress'], only: touchOnly, timeout: 180000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      const c = { x: Math.round(w / 2), y: Math.round(h * 0.5) };
      await openSeq(ctx, 14);
      const out = [];
      let at = 0;
      for (const [kind, gap] of [['pinch', 1500], ['dbl', 1500], ['pinch', 600], ['pinch', 300], ['pinch', 150], ['pinch', 60], ['dbl', 300], ['dbl', 150], ['dbl', 60], ['pinchStag', 150], ['pinchStag', 400]]) {
        await swipeNext(ctx); at++;
        await ctx.sleep(gap);
        if (kind === 'pinch') await ctx.g.pinch(c, 2, { radius: 50, ms: 260, steps: 10 });
        else if (kind === 'pinchStag') await pinchStaggered(ctx, c, 2, { gap: 50 });
        else await ctx.g.doubleTap(c.x, c.y);
        await ctx.sleep(900);
        const s = await S(ctx);
        out.push({ kind, gap, at, i: s?.i, s: s?.s });
        ctx.assert(`${kind}@${gap}ms：在第 ${at} 张上放大了`, s && s.i === at && s.s > 1.4, s);
        // 还原，下一轮从 1 倍开始
        if (s && s.s > 1.01) { await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(700); }
        const r = await S(ctx);
        ctx.assert(`${kind}@${gap}ms：双击还原`, r && Math.abs(r.s - 1) < 0.01, r);
      }
      ctx.metric('afterSwipe', out);
      await ctx.shot('end');
    },
  },
  {
    id: 'pz-touch-finger-order',
    title: '触屏：两指先后落下 / 先后抬起各种次序都能捏合，之后单指手势照常',
    tags: ['img', 'touch', 'zoom', 'regress'], only: touchOnly, timeout: 120000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      const c = { x: Math.round(w / 2), y: Math.round(h * 0.5) };
      await openSeq(ctx, 8);
      for (const liftFirst of [0, 1, 2]) {
        await swipeNext(ctx);
        await ctx.sleep(700);
        const i0 = await ctx.eval(`__pz.idx()`);
        await pinchStaggered(ctx, c, 2, { gap: 60, liftFirst });
        await ctx.sleep(900);
        const s = await S(ctx);
        ctx.assert(`先抬第 ${liftFirst || '全部'} 指：捏合放大`, s && s.i === i0 && s.s > 1.4, s);
        await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(700);
        const r = await S(ctx);
        ctx.assert(`先抬第 ${liftFirst || '全部'} 指：之后双击还原`, r && Math.abs(r.s - 1) < 0.01, r);
      }
      // 翻页手势中途第二根手指碰一下（没形成捏合）：先抬主指、后抬副指——之后手势不能失灵
      const i1 = await ctx.eval(`__pz.idx()`);
      const a = { x: w * 0.8, y: h * 0.55, id: 1 }, b = { x: w * 0.5, y: h * 0.3, id: 2 };
      await send(ctx, 'touchStart', [a]);
      for (let k = 1; k <= 4; k++) { await send(ctx, 'touchMove', [{ ...a, x: a.x - k * 20 }]); await ctx.sleep(16); }
      await send(ctx, 'touchStart', [{ ...a, x: a.x - 80 }, b]);
      await ctx.sleep(30);
      await send(ctx, 'touchEnd', [b]);   // 主指先抬
      await ctx.sleep(60);
      await send(ctx, 'touchEnd', []);
      await ctx.sleep(900);
      const mid = await S(ctx);
      ctx.metric('afterStray', { from: i1, ...mid });
      await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(800);
      const z = await S(ctx);
      ctx.assert('杂指之后双击还能放大', z && z.s > 1.4, z);
      await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(700);
      const i2 = await ctx.eval(`__pz.idx()`);
      await swipePrev(ctx); await ctx.sleep(900);
      ctx.assert('杂指之后还能翻页', (await ctx.eval(`__pz.idx()`)) === i2 - 1, { from: i2, to: await ctx.eval(`__pz.idx()`) });
    },
  },
  {
    id: 'pz-touch-sloppy-pinch',
    title: '触屏：第一根手指先滑出一小段（横 / 竖各 20px）第二根才落下，仍然是捏合，不翻页、不关闭',
    tags: ['img', 'touch', 'zoom', 'regress'], only: touchOnly, timeout: 120000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      const c = { x: Math.round(w / 2), y: Math.round(h * 0.5) };
      await openSeq(ctx, 6, 2);
      for (const [name, ax, ay] of [['横', -1, 0], ['竖', 0, 1]]) {
        const a0 = { x: c.x - 50, y: c.y, id: 1 }, b0 = { x: c.x + 50, y: c.y, id: 2 };
        await send(ctx, 'touchStart', [a0]);
        let a = a0;
        for (let k = 1; k <= 4; k++) { a = { ...a0, x: a0.x + ax * k * 5, y: a0.y + ay * k * 5 }; await send(ctx, 'touchMove', [a]); await ctx.sleep(12); }
        await send(ctx, 'touchStart', [a, b0]);
        for (let k = 1; k <= 10; k++) { await send(ctx, 'touchMove', [{ ...a, x: a.x - k * 6 }, { ...b0, x: b0.x + k * 6 }]); await ctx.sleep(24); }
        await send(ctx, 'touchEnd', []);
        await ctx.sleep(900);
        const s = await S(ctx);
        const open = await ctx.eval(`!!__pvqa.pv.preview.open`);
        ctx.assert(`${name}向先滑 20px 再落第二指：放大了、没翻页、没关闭`, open && s && s.i === 2 && s.s > 1.4, { open, ...s });
        await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(700);
        const r = await S(ctx);
        ctx.assert(`${name}向：还原后居中`, r && Math.abs(r.s - 1) < 0.01 && Math.abs(r.cx - w / 2) <= 1, r);
      }
      // 滑得远了（80px）再落第二指：仍是翻页，不变成捏合
      const a0 = { x: w * 0.8, y: h * 0.55, id: 1 };
      await send(ctx, 'touchStart', [a0]);
      for (let k = 1; k <= 8; k++) { await send(ctx, 'touchMove', [{ ...a0, x: a0.x - k * 10 }]); await ctx.sleep(12); }
      await send(ctx, 'touchStart', [{ ...a0, x: a0.x - 80 }, { x: w * 0.3, y: h * 0.4, id: 2 }]);
      for (let k = 9; k <= 20; k++) { await send(ctx, 'touchMove', [{ ...a0, x: a0.x - k * 10 }, { x: w * 0.3, y: h * 0.4, id: 2 }]); await ctx.sleep(12); }
      await send(ctx, 'touchEnd', []);
      await ctx.sleep(900);
      const s2 = await S(ctx);
      ctx.assert('滑远了再落第二指：照常翻页', s2 && s2.i === 3 && Math.abs(s2.s - 1) < 0.01, s2);
    },
  },
  {
    id: 'pz-touch-back-forth',
    title: '触屏：来回翻（前进 3 张、后退 2 张）每一张都能双击放大并还原',
    tags: ['img', 'touch', 'zoom', 'regress'], only: touchOnly, timeout: 120000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      const c = { x: Math.round(w / 2), y: Math.round(h * 0.5) };
      await openSeq(ctx, 8);
      for (const dir of [1, 1, 1, -1, -1]) {
        if (dir > 0) await swipeNext(ctx); else await swipePrev(ctx);
        await ctx.sleep(500);
        await ctx.g.pinch(c, 2.2, { radius: 50, ms: 260, steps: 10 });
        await ctx.sleep(800);
        const s = await S(ctx);
        ctx.assert(`${dir > 0 ? '前进' : '后退'}后捏合放大`, s && s.s > 1.4, s);
        // 放大态直接翻走（顶到边缘继续滑）再回来看是否复位：这里只还原
        await ctx.g.doubleTap(c.x, c.y); await ctx.sleep(700);
      }
    },
  },
  {
    id: 'pz-touch-long-doubletap',
    title: '触屏：长截图 / 全景双击放到铺满屏幕（不止 4 倍），再双击还原',
    tags: ['img', 'touch', 'zoom'], only: touchOnly, timeout: 90000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      for (const [name, rel, axis] of [['长截图', '图片/超高-1080x8000.jpg', 'w'], ['全景', '图片/全景-12000x800.jpg', 'h']]) {
        await ctx.open([ctx.item(rel, { kind: 'image' })], 0);
        await ctx.eval(SETUP);
        await ctx.waitFor(`__pvqa.itemPainted(0)`, 30000, '出图');
        await ctx.sleep(500);
        await ctx.g.doubleTap(w / 2, h / 2);
        await ctx.sleep(900);
        const r = await ctx.eval(`(() => { const s = __pvqa.imgState(); return s && { s: s.effScale, w: s.rect.w, h: s.rect.h }; })()`);
        ctx.metric(name, r);
        ctx.assert(`${name}双击后铺满${axis === 'w' ? '屏宽' : '屏高'}`, r && (axis === 'w' ? r.w >= w - 2 : r.h >= h - 2), r);
        await ctx.g.doubleTap(w / 2, h / 2);
        await ctx.sleep(800);
        const b = await S(ctx);
        ctx.assert(`${name}再双击还原`, b && Math.abs(b.s - 1) < 0.01, b);
        await ctx.eval(`__pvqa.pv.closePreview()`);
        await ctx.sleep(400);
      }
    },
  },
  {
    id: 'pz-touch-fit-sharp',
    title: '触屏：适应窗口时预览档不够铺屏（折叠屏展开 / 平板）停稳后自动换高清；手机竖屏够用就不换',
    tags: ['img', 'touch', 'sharp'], only: touchOnly, timeout: 90000,
    async run(ctx) {
      const { w, dpr } = ctx.cfg;
      await openSeq(ctx, 6);
      await ctx.sleep(1500);
      const nat = () => ctx.eval(`(() => { const p = __pvqa.paintedAt().filter((x) => x.tag === 'img' && !x.blur && x.ready && x.op >= 0.99); return Math.max(0, ...p.map((x) => x.el.naturalWidth)); })()`);
      const n0 = await nat();
      const need = Math.round(w * dpr);
      ctx.metric('fit', { natural: n0, devicePx: need });
      // 样张 4032 宽、预览档 1280：设备像素超过预览档 15% 就该换
      if (need > 1280 * 1.15) ctx.assert('适应窗口时已换成高清', n0 >= need, { natural: n0, devicePx: need });
      else ctx.assert('预览档够用：不多拉一份高清', n0 > 0 && n0 <= 1280, { natural: n0, devicePx: need });
      // 连着翻页（每张只停 150ms）不给路过的每一张都拉高清
      await ctx.eval(`(() => { window.__hiReq = []; const po = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (/[?&]thumb=max/.test(e.name)) window.__hiReq.push(e.name.slice(-60)); }); po.observe({ type: 'resource', buffered: false }); window.__hiPo = po; return true; })()`);
      for (let k = 0; k < 3; k++) { await swipeNext(ctx); await ctx.sleep(150); }
      await ctx.sleep(1500);
      const reqs = await ctx.eval(`(() => { window.__hiPo.disconnect(); return window.__hiReq; })()`);
      ctx.metric('hiReqDuringFlick', reqs.length);
      ctx.assert('连翻 3 张：高清请求不超过 2 份（只给停下来的那张）', reqs.length <= 2, reqs, { level: 'goal' });
    },
  },
  {
    id: 'pz-desk-after-page',
    title: '电脑：方向键 / 箭头钮 / 缩略图条翻页后，滚轮、+ 键都能放大',
    tags: ['img', 'desk', 'zoom', 'regress'], only: desk, timeout: 120000,
    async run(ctx) {
      const { w, h } = ctx.cfg;
      await openSeq(ctx, 8);
      const c = { x: w / 2, y: h * 0.45 };
      const reset = async () => { await ctx.g.key('0'); await ctx.sleep(500); };
      // 方向键 → 滚轮
      await ctx.g.hover(c.x, c.y);
      await ctx.g.key('arrowright'); await ctx.sleep(120);
      await ctx.g.wheel(c.x, c.y, { dy: -120, ticks: 3 }); await ctx.sleep(600);
      let s = await S(ctx);
      ctx.assert('方向键翻页后滚轮放大', s && s.i === 1 && s.s > 1.2, s);
      await reset();
      // 方向键 → + 键
      await ctx.g.key('arrowright'); await ctx.sleep(60);
      await ctx.g.key('+'); await ctx.g.key('+'); await ctx.sleep(600);
      s = await S(ctx);
      ctx.assert('方向键翻页后 + 键放大', s && s.i === 2 && s.s > 1.2, s);
      await reset();
      // 箭头钮（指针留在钮上）→ 滚轮
      await ctx.g.hover(w / 2, h / 2, { steps: 3, ms: 60 });
      const ar = await ctx.g.tapSel('.vw-arrow.right', { within: ctx.ROOT_SEL });
      await ctx.sleep(200);
      await ctx.g.wheel(ar.x, ar.y, { dy: -120, ticks: 3 }); await ctx.sleep(600);
      s = await S(ctx);
      ctx.assert('点箭头钮翻页后指针不动直接滚轮也放大', s && s.i === 3 && s.s > 1.2, s, { level: 'goal' });
      await reset();
      // 缩略图条 → 滚轮
      await ctx.g.hover(c.x, c.y, { steps: 3, ms: 60 });
      await ctx.sleep(200);
      const cells = await ctx.eval(`[...document.querySelectorAll('.ig-cell')].map((b) => { const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, on: b.classList.contains('on') }; })`);
      const on = cells.findIndex((x) => x.on), nx = cells[on + 1];
      if (nx) { await ctx.g.tap(nx.x, nx.y); await ctx.sleep(300); }
      await ctx.g.wheel(c.x, c.y, { dy: -120, ticks: 3 }); await ctx.sleep(600);
      s = await S(ctx);
      ctx.assert('缩略图条翻页后滚轮放大', s && s.i === 4 && s.s > 1.2, s);
      await ctx.shot('end');
    },
  },
];
