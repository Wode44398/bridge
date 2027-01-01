// 推珠测试要用真的投影和沙面，单独测一维弹簧看不出在背坡上跟不住手的问题。
// 在仓库根运行 node web/scripts/wallpaper-qa/moonwalk.mjs。只加载本地壁纸，不需要服务或账户。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { launchEdge } from '../../demokit/check/edge.mjs';
import { sharp } from '../../demokit/check/report.mjs';

const clock = readFileSync(new URL('../../demokit/clock/clock.js', import.meta.url), 'utf8');
const url = new URL('../../public/wallpaper/moonwalk.html', import.meta.url);

// 这段由 CDP 在壁纸文档内执行。位置和半径均为 CSS 像素。
function trial(hz, input) {
  const engine = window.dualWallpaper, clock = window.__demokitClock;
  const cv = document.getElementById('canvas');
  const ball = () => engine.bead;
  const speed = 1000 / hz;
  const advance = (ms) => {
    for (let i = 0; i < Math.ceil(ms / speed); i++) clock.step(speed);
  };
  function send(action, x, y, id = 7) {
    const active = action === 'start' || action === 'move';
    if (input === 'touch') {
      const point = new Touch({ identifier: id, target: cv, clientX: x, clientY: y, force: .5 });
      const touches = active ? [point] : [];
      cv.dispatchEvent(new TouchEvent('touch' + action, {
        touches, targetTouches: touches, changedTouches: [point], bubbles: true, cancelable: true,
      }));
    } else {
      const suffix = { start: 'down', end: 'up', move: 'move', cancel: 'cancel' }[action];
      cv.dispatchEvent(new PointerEvent('pointer' + suffix, {
        pointerId: id, pointerType: input, clientX: x, clientY: y, button: 0, buttons: active ? 1 : 0, bubbles: true,
      }));
    }
  }

  clock.setManual(true);
  engine.setParallax(false);
  engine.clearSand();
  engine.set({ fix: .5 });
  advance(160);
  const { x, y, r } = ball();
  const tx = innerWidth * .22, ty = innerHeight * .72;
  send('start', x, y);
  send('move', tx, ty);
  advance(800);
  const held = ball(), err = Math.hypot(held.x - tx, held.y - ty);
  send('end', tx, ty);
  const d = Math.hypot(tx - x, ty - y);
  let settled = 0, over = 0;
  for (let i = 1; i <= hz * 3; i++) {
    clock.step(speed);
    const b = ball();
    over = Math.max(over, -((b.x - x) * (tx - x) + (b.y - y) * (ty - y)) / (d * d));
    if (b.mode === 'rail') { settled = i * speed; break; }
  }

  // 系统可能把很短的一拨合并到只剩按下和抬手。
  send('start', x - Math.max(44, r * 2), y);
  send('end', x + 3 * r, y);
  advance(140);
  const mid = ball();
  send('start', mid.x, mid.y, 8);
  advance(360);
  const caught = ball(), drift = Math.hypot(caught.x - mid.x, caught.y - mid.y);
  send('cancel', caught.x, caught.y, 8);
  advance(2200);
  const cancelled = ball().mode;

  // 轨道仍在走，回到抬手前的旧位置也算失败。
  engine.set({ fix: null });
  advance(180);
  const moving = ball();
  send('start', moving.x, moving.y);
  send('move', innerWidth * .5, innerHeight * .5);
  advance(460);
  send('end', innerWidth * .5, innerHeight * .5);
  advance(2240);
  const last = ball();
  return {
    err, held: held.mode, settled, over, mid: mid.mode, nudge: Math.hypot(mid.x - x, mid.y - y),
    caught: caught.mode, drift, cancelled, final: last.mode, gl: cv.getContext('webgl2').getError(),
  };
}

// 透明的 computedStyle 不能证明宿主的底图真的能透出来。关掉子页 WebGL，逐个切换宿主配色、检查实拍像素。
async function checkStill(edge) {
  const page = await edge.newPage({ w: 300, h: 320, inject: [
    'if (window === parent) window.__moonwalkManual = true; else HTMLCanvasElement.prototype.getContext = () => null;',
  ] });
  try {
    await page.goto(url.href);
    await page.evaluate(`(async () => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
      f.src = location.href + '?theme=dark';
      const loaded = new Promise(resolve => f.onload = () => resolve(true));
      document.body.replaceChildren(f);
      await loaded;
    })()`, 10000);
    assert.equal(await page.evaluate("document.querySelector('iframe').contentWindow.dualWallpaper === null"), true);
    for (const [scheme, color] of [['dark', [25, 29, 34]], ['light', [191, 200, 209]]]) {
      await page.evaluate(`document.documentElement.style.colorScheme = '${scheme}'; document.body.style.background = 'rgb(${color})'`);
      const sample = await sharp()(await page.shot()).extract({ left: 145, top: 155, width: 10, height: 10 }).removeAlpha().raw().toBuffer();
      assert.ok(sample.every((v, i) => Math.abs(v - color[i % 3]) < 3), scheme + '：底图被遮挡');
    }
    assert.deepEqual(page.logs.filter(s => /^(error|exception):/.test(s)), []);
    console.log('无 WebGL 2 的深浅底图通过');
  } finally { await page.close(); }
}

const edge = await launchEdge();
const timeout = setTimeout(async () => { await edge.close(); process.exit(2); }, 180000);
try {
  await checkStill(edge);
  for (const [w, h, mobile] of [[393, 852, true], [752, 836, true], [1081, 704, false]]) {
    const page = await edge.newPage({ w, h, mobile, inject: [clock] });
    try {
      await page.goto(url.href + '?s=.5&theme=' + (mobile ? 'dark' : 'light'), {
        readyExpr: 'window.dualWallpaper?.bead', timeout: 20000,
      });
      const times = [];
      for (const hz of [30, 60, 120]) {
        const kind = mobile ? 'touch' : 'mouse';
        const r = await page.evaluate('(' + trial.toString() + ')(' + hz + ',"' + kind + '")');
        const detail = JSON.stringify({ w, hz, ...r });
        assert.ok(r.held === 'held' && r.err < 1, detail);
        assert.ok(r.settled > 300 && r.settled < 2200 && r.over < .15, detail);
        assert.ok(r.mid === 'return' && r.nudge > 8 && r.caught === 'held' && r.drift < 1, detail);
        assert.ok(r.cancelled === 'rail' && r.final === 'rail' && !r.gl, detail);
        times.push(r.settled);
      }
      assert.ok(Math.max(...times) - Math.min(...times) < 130, JSON.stringify(times));
      assert.deepEqual(page.logs.filter(s => /^(error|exception):/.test(s)), []);
      console.log(w + '×' + h + ' 通过，回轨时间（毫秒）', times.map(Math.round));
    } finally { await page.close(); }
  }
} finally {
  clearTimeout(timeout);
  await edge.close();
}
