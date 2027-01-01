import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpSession } from './cdp.mjs';
import { decodePng, encodePng } from './png-scale.mjs';

// 假页面按 Chromium 的规矩出真 PNG：不带 clip = 当前视口、设备像素；带 clip = 从【文档原点】算的一块 × scale，
// 此刻不在视口里的部分是白底。文档第 y 行、第 x 列的颜色由坐标定，看图就知道截的是哪一块。
const color = (x, y) => [20 + (Math.floor(y / 10) % 100) * 2, 20 + (Math.floor(x / 10) % 100) * 2, 7];
function page({ w = 400, h = 300, dpr = 1, sx = 0, sy = 0, mode = 'headless', renderScale = 1 } = {}) {
  const b = new CdpSession();
  const clips = [];
  b.viewport = { width: w, height: h };
  b.activeTargetId = 't1';
  const p = { sx, sy };
  b.measure = async () => ({ w, h, dpr, sx: p.sx, sy: p.sy });
  if (mode === 'shell') { b.desktopBroker = 'http://127.0.0.1:1/x'; b.shellMetrics = true; }
  if (mode === 'web') b.webBridge = { connected: true };
  b.send = async (method, params) => {
    assert.equal(method, 'Page.captureScreenshot');
    clips.push(params.clip || null);
    const c = params.clip || { x: p.sx, y: p.sy, width: w, height: h, scale: renderScale };
    const k = dpr * c.scale;
    const W = Math.ceil(c.width * k), H = Math.ceil(c.height * k);
    const data = new Uint8Array(W * H * 3);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const x = c.x + (i + 0.5) / k, y = c.y + (j + 0.5) / k;
      const seen = x >= p.sx && x < p.sx + w && y >= p.sy && y < p.sy + h;
      data.set(seen ? color(x, y) : [255, 255, 255], (j * W + i) * 3);
    }
    return { data: encodePng({ width: W, height: H, channels: 3, data }).toString('base64') };
  };
  return { b, p, clips };
}
// 图上每个取样点（色块正中）都该是视口里 rect 那块、滚动后的内容
function assertShows(buf, { sx, sy }, [x, y, w, h], msg) {
  const im = decodePng(buf);
  const kx = im.width / w, ky = im.height / h;
  for (let v = 5; v < h; v += 40) for (let u = 5; u < w; u += 40) {
    const o = (Math.floor(v * ky) * im.width + Math.floor(u * kx)) * im.channels;
    const want = color(x + u + sx, y + v + sy);
    const got = [...im.data.subarray(o, o + 3)];
    assert.ok(want.every((n, i) => Math.abs(n - got[i]) <= 3), `${msg}：(${u}, ${v}) 应是 ${want}，图上是 ${got}`);
  }
}

for (const mode of ['headless', 'shell', 'web']) {
  test(`滚动后的整屏截图与局部放大是眼前这一屏（${mode}）`, async () => {
    for (const dpr of [1, 1.5, 2]) {
      const { b, p } = page({ dpr, mode });
      for (const [sx, sy] of [[0, 0], [0, 430], [120, 2290]]) {
        Object.assign(p, { sx, sy });
        const s = await b.screenshot();
        assert.deepEqual([s.frame.imgW, s.frame.imgH, s.frame.k], [400, 300, 1], '出图仍是 CSS 像素 1:1');
        assertShows(s.buf, p, [0, 0, 400, 300], `整屏 dpr ${dpr} 滚到 ${sx},${sy}`);
        const z = await b.screenshot({ region: [100, 60, 200, 160] });
        assert.deepEqual([z.zoom.css, z.zoom.width, z.zoom.height], [[100, 60, 200, 160], 200 * dpr, 160 * dpr], '放大图按设备像素、报的是视口坐标');
        assertShows(z.buf, p, [100, 60, 200, 160], `局部 dpr ${dpr} 滚到 ${sx},${sy}`);
        assert.deepEqual(b.frameToCss(100, 60), { x: 100, y: 60, k: 1 }, '点击坐标仍按视口算，不带滚动量');
      }
    }
  });
}

test('视口宽过出图上限：缩过的整屏图、按图给的局部、点击坐标都对得上滚动后的画面', async () => {
  for (const mode of ['headless', 'shell']) {
    const { b, p } = page({ w: 1960, h: 600, sy: 1230, mode });
    const s = await b.screenshot();
    assert.deepEqual([s.frame.imgW, s.frame.imgH], [1568, 480]);
    assertShows(s.buf, p, [0, 0, 1960, 600], `缩图 ${mode}`);
    const z = await b.screenshot({ region: [80, 40, 160, 80] });
    assert.deepEqual(z.zoom.css, [100, 50, 200, 100]);
    assertShows(z.buf, p, [100, 50, 200, 100], `缩图上的局部 ${mode}`);
    assert.deepEqual([b.frameToCss(80, 40).x, b.frameToCss(80, 40).y], [100, 50]);
  }
});

test('桌面壳：视口以内一律不带 clip（带了页面里的显卡画布会从画面里消失），无头照旧让 Chromium 缩', async () => {
  const shell = page({ dpr: 1.5, sy: 430, mode: 'shell' });
  await shell.b.screenshot();
  await shell.b.screenshot({ region: [10, 10, 100, 100] });
  assert.deepEqual(shell.clips, [null, null]);
  const head = page({ dpr: 1.5, sy: 430 });
  await head.b.screenshot();
  assert.equal(head.clips.length, 1);
  assert.equal(head.clips[0].y, 430);
});

test('视口 × DPR 不是整数（393 × 1.5）：出图仍是整整的 CSS 尺寸，长视口底部不错位', async () => {
  for (const mode of ['headless', 'shell']) {
    const { b, p } = page({ w: 393, h: 1501, dpr: 1.5, sy: 430, mode });
    const s = await b.screenshot();
    assert.deepEqual([s.frame.imgW, s.frame.imgH], [393, 1501], mode);
    assertShows(s.buf, p, [0, 0, 393, 1501], mode);
    const z = await b.screenshot({ region: [100, 1380, 200, 100] });
    assertShows(z.buf, p, [100, 1380, 200, 100], `局部 ${mode}`);
  }
});

test('桌面壳：整屏图大到本地解码会卡住服务时，交给 Chromium 裁', async () => {
  const { b, p, clips } = page({ w: 400, h: 300, dpr: 1, sy: 430, mode: 'shell' });
  b.measure = async () => ({ w: 400, h: 300, dpr: 1, sx: p.sx, sy: p.sy });
  await b.screenshot({ region: [0, 0, 100, 100] });
  assert.equal(clips.at(-1), null);
  b.measure = async () => ({ w: 4000, h: 4000, dpr: 3, sx: 0, sy: 430 });
  b.send = async (method, params) => { clips.push(params.clip || null); return { data: encodePng({ width: 1568, height: 1568, channels: 3, data: new Uint8Array(1568 * 1568 * 3) }).toString('base64') }; };
  await b.screenshot();
  assert.equal(clips.at(-1).y, 430);
});

test('桌面壳把页面缩在小面板里渲染（旧壳）：整屏图不够细就改用 clip 截，出图尺寸不缩水', async () => {
  const { b, p, clips } = page({ dpr: 1.5, sy: 430, mode: 'shell', renderScale: 0.4 });
  const s = await b.screenshot();
  assert.deepEqual([s.frame.imgW, s.frame.imgH], [400, 300]);
  assertShows(s.buf, p, [0, 0, 400, 300], '旧壳');
  assert.equal(clips[0], null);
  assert.equal(clips[1].y, 430);
});

test('元素截图：桌面壳里整个在视口内的不带 clip，超出视口的才带', async () => {
  const { b, p, clips } = page({ dpr: 1.5, sy: 430, mode: 'shell' });
  const send = b.send;
  let box = { left: 40, top: 50, width: 200, height: 100 };
  b.send = async (method, params) => {
    if (method === 'Runtime.evaluate') return { result: { objectId: 'o1' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: { ...box, sx: p.sx, sy: p.sy, vw: 400, vh: 300, dpr: 1.5 } } };
    if (method === 'Runtime.releaseObjectGroup') return {};
    return send(method, params);
  };
  const inside = await b.elementShot({ selector: '#a' });
  assert.deepEqual([inside.element.css, inside.element.width, inside.element.height], [[40, 50, 200, 100], 300, 150]);
  assertShows(inside.buf, p, [40, 50, 200, 100], '元素');
  assert.deepEqual(clips, [null]);
  box = { left: -0.3, top: 200, width: 200, height: 100.4 };
  await b.elementShot({ selector: '#a' });
  assert.equal(clips.at(-1), null, '越界不到一像素不算超出');
  box = { left: 0, top: 0, width: 200, height: 900 };
  await b.elementShot({ selector: '#b' });
  assert.equal(clips.at(-1).y, 430);
});
