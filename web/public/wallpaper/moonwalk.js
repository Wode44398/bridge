// 壁纸「走月」——一张壁纸管明暗两个主题。零依赖，WebGL2。
//
// 一片沙丘、一颗月光石珠子、一条首尾相接的路：珠子从这边的涡心走出来，翻过沙脊，走进另一边的涡心，再走回来，十分钟一趟。
//   明 = 低太阳照着珠子，珠子在沙上投下影子和一团聚起来的光；暗 = 天黑透了，珠子自己亮起来照着沙，照到哪边哪边亮。
// 珠子走过的地方纹路是新的，走远了就慢慢被风抹浅。走到哪只由钟点决定，所以几台设备上是同一颗珠子在同一个地方。
//
// 画法：沙面贵（每个像素要沿沟的截面走两三遍才知道照不照得到），但它和镜头无关、变化又慢，所以当「底片」来拍：
//   静的时候每秒只拍几张，两张之间渐变；镜头的视差靠把底片重投影；珠子单独每帧画。天色在动、手指在划的时候才逐帧拍。
//   沟不是贴图：路径图里每个像素只记「离最近那条沟多远、在路上的什么位置」，截面、影子、深浅都现算，放多大都不糊。
//
// 与宿主（Home.svelte / DesktopHome.svelte）的接口和月桥、月尘、弦渡同一套：
//   canvas#canvas                                               宿主直接读这块画布
//   window.__fluxFrame()                                        每画完一帧、同一任务内调用（玻璃借此拷背景）
//   wallpaperPropertyListener.applyGeneralProperties({ fps })   宿主降帧（被盖住 1、失焦 20、Infinity = 不限）
//   parent.__bootIntro                                          开机入场：active 时每帧照它的 cam 推镜，画出第一帧把 ready 置 true
//   parent.__wpTheme() / parent.__wpSky()                       挂上时是明是暗 / 跟着时间变化时此刻的天色
//   window.dualWallpaper.setTheme(m, { instant })               换主题：把入夜或天亮演一遍；instant = 直接落到位
//   window.dualWallpaper.setSky(t, { up, instant })             天色停在昼夜之间（0 昼 … 1 夜）
//   window.dualWallpaper.setParallax(on, amp) / tilt(x, y)      视差开关与幅度 / 输入（-1..1，宿主从指针、陀螺仪算好送进来）
//   window.onthemecross = (dark) => {}                          天色过半的那一刻（宿主在这一刻换图标的明暗）
// 单独调试：moonwalk.html?theme=dark；?t=0.3 停在昼夜之间；?s=0.18 珠子停在路上某处；?q=0|1|2 画质档；?prof=1 量各步的 GPU 时间；dualWallpaper.set({ lapse: 24 }) 快进（每秒多走 24 秒）。
(function () {
'use strict';

const PI = Math.PI, TAU = PI * 2;
const PERIOD = 600;                 // 走一趟多少秒
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const sst = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], len = (a) => Math.hypot(a[0], a[1], a[2]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/* ================================================================
   样子：材质、光、构图
   ================================================================ */
const LOOK = {
  db: .11, dc: .15,                                   // 沟底比沙面低多少、脊比沙面高多少（道宽 = 1）
  wind: .28, decay: 3,                                // 旧纹被风抹到剩多少、抹得多快
  R: .74,                                             // 珠子半径
  alb: [.80, .772, .725], grain: 1, crumble: .45, glint: .8,
  sunEl: 16, sunI: 2.7, sunTint: [.915, .775], skyI: .56, skyDay: [.55, .69, .95], skyDusk: [.36, .38, .54], skyNight: [.0050, .0069, .0130],
  lampI: 7.6, lamp: [1, .962, .895], moon: [.62, .74, 1], moonI: .045, moonDir: [-.85, -.10, .17],     // 月亮压得低、从左边贴着沙面扫过来：平地不亮，沟沿自己亮一道边
  expDay: 1.12, expNight: 1.2, aper: 1.25, halo: 1,
};
// 构图按宽高比一组一组定，中间的插值。dunes：[高, 迎风坡斜率, 背风坡斜率, 脊的利度, 朝向°, 脊线摆幅, 摆的波长, 相位, 半长, 往后挪多少, 中心]
const LAYOUTS = [
  { a: .46, axis: 76, pitch: 40, dist: 50, fov: 38, tx: 0, ty: 1, sunAz: 60, outer: [9, 10, 22], warp: [[-9, 4, 8, .6, -.4], [8, -5, 8, -.5, .6], [2, 8, 7, .3, .4]],
    dunes: [[4.2, .2, .62, 5, -24, 3.0, 4.6, 1.0, 26, 1.5, 0], [4.2, .2, .6, 5, -20, 2.6, 6, 2.6, 28, 18, 2], [4, .18, .5, 3, -12, 4, 13, .6, 50, 44, 8]] },
  { a: 1.0, axis: 48, pitch: 38, dist: 50, fov: 31, tx: 0, ty: .5, sunAz: 60, outer: [9, 10, 22], warp: [[-9, 4, 8, .6, -.4], [8, -5, 8, -.5, .6], [2, 8, 7, .3, .4]],
    dunes: [[4.2, .2, .62, 5, -25, 3.2, 4.9, 1.5, 26, 1.1, -1.5], [4.2, .2, .6, 5, -21, 2.8, 6.5, 2.6, 28, 17.5, 3], [4, .18, .5, 3, -12, 4, 13, .6, 50, 42, 8]] },
  { a: 1.6, axis: 30, pitch: 33, dist: 46, fov: 24, tx: 0, ty: 0, sunAz: 62, outer: [9, 10, 22], warp: [[-9, 4, 8, .6, -.4], [8, -5, 8, -.5, .6], [2, 8, 7, .3, .4]],
    dunes: [[4.2, .2, .62, 5, -26, 3.4, 5.2, 1.9, 26, .6, -3], [4.2, .2, .6, 5, -22, 3, 7, 2.6, 28, 17, 4], [4, .18, .5, 3, -12, 4, 13, .6, 50, 40, 8]] },
  { a: 2.4, axis: 20, pitch: 31, dist: 52, fov: 22, tx: 1, ty: 0, sunAz: 64, outer: [9, 10, 22], warp: [[-9, 4, 8, .6, -.4], [8, -5, 8, -.5, .6], [2, 8, 7, .3, .4]],
    dunes: [[4.2, .2, .62, 5, -29, 3.4, 5.4, 1.9, 26, .4, -3], [4.2, .2, .6, 5, -22, 3, 7, 2.6, 30, 16, 5], [4, .18, .5, 3, -12, 4, 13, .6, 50, 38, 8]] },
  { a: 4.2, axis: 9, pitch: 30, dist: 60, fov: 15, tx: 2, ty: .5, sunAz: 66, outer: [9, 10, 22], warp: [[-9, 4, 8, .6, -.4], [8, -5, 8, -.5, .6], [2, 8, 7, .3, .4]],
    dunes: [[4.0, .2, .62, 5, -33, 3.2, 5.4, 1.9, 24, .2, -2], [4.0, .2, .6, 5, -20, 3, 7.5, 2.6, 34, 14.5, 7], [4, .18, .5, 3, -12, 4, 13, .6, 50, 36, 8]] },
];
const N_TURN = 8;                   // 每个涡几道

function layoutAt(aspect) {
  const L = LAYOUTS; let i = 0; while (i < L.length - 2 && aspect > L[i + 1].a) i++;
  const A = L[i], B = L[i + 1], k = clamp((aspect - A.a) / (B.a - A.a), 0, 1), m = (x, y) => (Array.isArray(x) ? x.map((v, j) => m(v, y[j])) : lerp(x, y, k)), o = {};
  for (const key in A) o[key] = m(A[key], B[key]);
  // 近坡放大外侧轨迹，竖屏上珠子会在画面外走过一段。只收拢路径的横向跨度，
  // 不缩放球体；镜头稍微退后，给两边的视差也留出余量。
  o.tx -= .62 * sst(.74,.46,aspect) + 1.02 * sst(2.15,1.6,aspect) * sst(.42,.68,aspect);
  o.axis += 2.6 * sst(.815,.46,aspect);
  o.dist *= 1 + .036*sst(1.85,1.55,aspect) + .068*sst(1,.68,aspect);
  o.span = clamp(.78 + (aspect - .46) * (aspect < .46 ? 1.88 : .83), .5, 1);
  // 超宽屏：横向视角封顶，收窄竖向视角（不收的话两边拉得变形）
  const ty = Math.tan(o.fov * PI / 360), tx = ty * aspect; if (tx > .5) o.fov = Math.atan(.5 / aspect) * 360 / PI;
  return o;
}

/* ================================================================
   着色器
   ================================================================ */
const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;
const VS_QUAD = HEAD + `
layout(location=0) in vec2 aPos; out vec2 vUv;
void main(){ vUv = aPos*0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

// —— 地形：几道错开的沙丘 ——  r = 高度，gb = 梯度，a = 开阔度（周围比自己高多少）
const FS_RELIEF = HEAD + `
in vec2 vUv; out vec4 o; uniform vec3 uDom; uniform vec4 uD0[3], uD1[3], uD2[3];
float ridge(vec2 p, vec4 a0, vec4 a1, vec4 a2){
  vec2 q = vec2(a1.x*p.x + a1.y*p.y, -a1.y*p.x + a1.x*p.y - a2.z);
  float a = q.x*a1.w + a2.x, y0 = a1.z*sin(a), dy = a1.z*a1.w*cos(a);
  float n = (y0 - q.y)/sqrt(1.0 + dy*dy), k = a0.w, e = (q.x - a2.w)/a2.y;
  float A = a0.y*(n < -25.0 ? 0.4*n - 7.5 : n*(1.0 + 0.012*n)), B = -a0.z*n;      // 迎风坡缓而略凸（远处接成直坡一直降下去），背风坡陡、收在休止角上
  float h = a0.x*exp(-e*e) + min(A, B) - log(1.0 + exp(-k*abs(A - B)))/k;
  return h*0.9 > 20.0 ? h : log(1.0 + exp(0.9*h))/0.9;
}
float relief(vec2 p){ float h = -1.0; for (int i = 0; i < 3; i++){ float r = ridge(p, uD0[i], uD1[i], uD2[i]); h = max(h, r) + log(1.0 + exp(-1.6*abs(h - r)))/1.6; } return h; }
void main(){
  vec2 p = (vUv*2.0 - 1.0)/uDom.z + uDom.xy; const float e = 0.05; float h = relief(p);
  vec2 g = vec2(relief(p + vec2(e, 0.0)) - relief(p - vec2(e, 0.0)), relief(p + vec2(0.0, e)) - relief(p - vec2(0.0, e)))/(2.0*e);
  float oc = 0.0; for (int i = 0; i < 16; i++){ float a = float(i)*2.399963, r = 0.8 + 5.5*sqrt(float(i)/16.0); oc += max((relief(p + r*vec2(cos(a), sin(a))) - h)/r, 0.0); }
  o = vec4(h, g, exp(-oc/16.0*2.6));
}`;

// —— 路径图 ——  r = 离最近那条沟的中线多远（带符号），g = 那一点在路上的位置（负 = 外圈更早的旧纹），b = 法线朝向，a = 道宽和弯度（整数部分 = 道宽 ×1000，小数部分 = 弯度）
// 外圈：两个涡外面的等距线，越远越浅
const FS_OUTER = HEAD + `
in vec2 vUv; out vec4 o; uniform float uPG; uniform vec4 uC; uniform vec3 uOut;
float D(vec2 p){ float a = length(p - uC.xy), b = length(p - uC.zw); return min(a, b) - log(1.0 + exp(-0.55*abs(a - b)))/0.55; }
void main(){ vec2 p = (vUv*2.0 - 1.0)*uPG; float d = D(p); vec2 g = vec2(D(p + vec2(0.05, 0.0)) - D(p - vec2(0.05, 0.0)), D(p + vec2(0.0, 0.05)) - D(p - vec2(0.0, 0.05)))/0.1; float gl = max(length(g), 0.35);
  float L = d - uOut.x, k = floor(L + 0.5), f = smoothstep(uOut.x + 1.0, uOut.x + 4.0, d)*(1.0 - smoothstep(uOut.y, uOut.z, d));
  o = vec4((L - k)/gl, -1.0 - f, atan(g.y, g.x), floor(1000.0/gl) + 0.49); gl_FragDepth = 0.99; }`;
// 路：一段段画上去，按距离做深度测试，每个像素留下最近的那段
const VS_ROAD = HEAD + `
layout(location=0) in vec2 aPos; layout(location=1) in vec4 aA; layout(location=2) in vec4 aB;   // x0 y0 x1 y1 | 路上的位置 ×2、道宽和弯度
out vec2 vP; flat out vec4 vA, vB; uniform float uPG;
void main(){ vec2 t = aA.zw - aA.xy; t /= max(length(t), 1e-5); vec2 p = mix(aA.xy, aA.zw, aPos.x*0.5 + 0.5) + t*(aPos.x*0.12) + vec2(-t.y, t.x)*aPos.y*1.8; vP = p; vA = aA; vB = aB; gl_Position = vec4(p/uPG, 0.0, 1.0); }`;
const FS_ROAD = HEAD + `
in vec2 vP; flat in vec4 vA, vB; out vec4 o;
void main(){ vec2 t = vA.zw - vA.xy; float l = max(length(t), 1e-5); t /= l; float a = clamp(dot(vP - vA.xy, t), 0.0, l); vec2 r = vP - vA.xy - t*a; float dd = length(r); vec2 n = vec2(-t.y, t.x); float f = a/l, w = floor(vB.z)*0.001;
  if (dd > w*1.5) discard; o = vec4(dot(r, n) < 0.0 ? -dd : dd, mix(vB.x, vB.y, f), atan(n.y, n.x), vB.z); gl_FragDepth = clamp(dd/w*0.6, 0.0, 0.98); }`;

// —— 可平铺的沙粒噪声 ——  图 0：小坑洼、沙粒、两份白噪声；图 1：前两样的梯度
const FS_NOISE = HEAD + `
in vec2 vUv; layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
uint hash(uvec2 v){ v = v*1664525u + 1013904223u; v.x += v.y*1664525u; v.y += v.x*1664525u; v ^= v >> 16u; v.x += v.y*1664525u; v.y += v.x*1664525u; v ^= v >> 16u; return v.x; }
float h2(vec2 i, float per, uint s){ i = mod(i, per); return float(hash(uvec2(i) + uvec2(s*131u, s*977u)))/4294967295.0; }
float vn(vec2 p, float per, uint s){ vec2 i = floor(p), f = fract(p), u = f*f*f*(f*(f*6.0 - 15.0) + 10.0);
  return mix(mix(h2(i, per, s), h2(i + vec2(1, 0), per, s), u.x), mix(h2(i + vec2(0, 1), per, s), h2(i + vec2(1, 1), per, s), u.x), u.y); }
float lump(vec2 u){ float a = 0.0, w = 0.5, p = 12.0; for (uint k = 0u; k < 4u; k++){ a += w*vn(u*p, p, k + 3u); w *= 0.55; p *= 2.0; } return a; }
float grain(vec2 u){ return vn(u*170.0, 170.0, 31u)*0.6 + vn(u*300.0, 300.0, 37u)*0.4; }
void main(){ const float e = 1.0/1024.0;
  o0 = vec4(lump(vUv), grain(vUv), h2(floor(vUv*512.0), 512.0, 77u), h2(floor(vUv*512.0), 512.0, 91u));
  vec2 dl = vec2(lump(vUv + vec2(e, 0)) - lump(vUv - vec2(e, 0)), lump(vUv + vec2(0, e)) - lump(vUv - vec2(0, e)))/(2.0*e);
  vec2 dg = vec2(grain(vUv + vec2(e, 0)) - grain(vUv - vec2(e, 0)), grain(vUv + vec2(0, e)) - grain(vUv - vec2(0, e)))/(2.0*e);
  o1 = vec4(dl/60.0*0.5 + 0.5, dg/420.0*0.5 + 0.5); }`;

// —— 沙丘自己的大影子（俯视图）——  r = 太阳照不照得到，g = 月亮照不照得到
const FS_SHADOW = HEAD + `
in vec2 vUv; out vec4 o; uniform vec3 uDom, uSun, uMoon; uniform sampler2D uRelief;
float march(vec2 p, float h, vec3 l){ float ll = max(length(l.xy), 1e-3), sl = l.z/ll, res = 1.0, t = 0.25; vec2 d = l.xy/ll;
  for (int i = 0; i < 44; i++){ vec2 q = p + d*t; float g = h + sl*t - textureLod(uRelief, (q - uDom.xy)*uDom.z*0.5 + 0.5, 0.0).r; res = min(res, g/(0.045*t + 0.02)*0.5 + 0.5); if (res < 0.0 || t > 40.0) break; t += 0.14 + t*0.075; }
  res = clamp(res, 0.0, 1.0); return res*res*(3.0 - 2.0*res); }
void main(){ vec2 p = (vUv*2.0 - 1.0)/uDom.z + uDom.xy; float h = textureLod(uRelief, vUv, 0.0).r + 0.12; o = vec4(march(p, h, uSun), march(p, h, uMoon), 0.0, 1.0); }`;
// —— 珠子的光被沙丘挡住没有 ——  极坐标：每个方向上从近到远的最大仰角，主着色器取一次就够
const FS_HORIZON = HEAD + `
in vec2 vUv; out vec4 o; uniform vec3 uDom, uEye; uniform sampler2D uRelief; uniform float uRMax;
void main(){ float a = vUv.x*6.28318530718, R = vUv.y*vUv.y*uRMax, m = -1e3; vec2 d = vec2(cos(a), sin(a));
  for (int i = 0; i < 36; i++){ float r = R*(float(i) + 0.5)/36.0; if (r < 0.9) continue; m = max(m, (textureLod(uRelief, (uEye.xy + d*r - uDom.xy)*uDom.z*0.5 + 0.5, 0.0).r + 0.1 - uEye.z)/r); }
  o = vec4(m, 0.0, 0.0, 1.0); }`;

// 手指扫过的足迹。两个单调截面分别取并集，最后才把差值还原成沙脊。
// 这样每个采样点都可以有圆头，转弯、折返、交叉时没有接缝，也不会叠出一串小土堆。
const VS_STROKE = HEAD + `
layout(location=0) in vec2 aPos;
layout(location=1) in vec4 aSeg;
layout(location=2) in vec4 aInk;
uniform vec3 uSD;
out vec2 vP;
flat out vec4 vSeg, vInk;
void main(){
  vec2 d = aSeg.zw - aSeg.xy;
  vec2 t = dot(d,d) > 1e-10 ? normalize(d) : vec2(1, 0);
  float pad = 2.1 * max(aInk.x, aInk.y);
  vP = mix(aSeg.xy, aSeg.zw, aPos.x * 0.5 + 0.5) + (t*aPos.x + vec2(-t.y,t.x)*aPos.y)*pad;
  vSeg = aSeg; vInk = aInk;
  gl_Position = vec4((vP - uSD.xy)*uSD.z, 0.0, 1.0);
}`;
const FS_STROKE = HEAD + `
in vec2 vP;
flat in vec4 vSeg, vInk;
out vec4 o;
void main(){
  vec2 ab = vSeg.zw - vSeg.xy;
  float t = clamp(dot(vP-vSeg.xy, ab) / max(1e-8,dot(ab,ab)),0.0,1.0);
  float x = length(vP - mix(vSeg.xy,vSeg.zw,t)) / mix(vInk.x,vInk.y,t);
  float k = mix(vInk.z,vInk.w,t);
  float cut = 1.0 - smoothstep(0.09,1.02,x);
  float bank = 1.0 - smoothstep(0.85,1.98,x);
  // 刚挤起的窄脊向外摊开，沟底回填一点。前两层留给长时风蚀，后两层只留很短一瞬。
  // 每层都随离开中心单调递减。先对各层求并集，侧脊最后做差，短段圆头才不会残留在沟底。
  float fresh = 1.0 - smoothstep(0.94,1.38,x);
  o = k > 0.0 ? k*vec4(cut, bank, fresh, cut)
               : vec4(smoothstep(0.65,1.78,x));
}`;

const SAND = `
#define PI 3.14159265359
#define TAU 6.28318530718
uniform vec3 uCam, uDom; uniform sampler2D uRelief, uN0, uN1, uShadow, uHorizon, uCaus, uPath, uStk;
uniform vec3 uSun, uSunC, uSkyC, uMoon, uMoonC, uBall, uLampC, uAlb; uniform vec4 uStkD;
uniform float uPG, uBend, uSNow, uSTot, uWind, uDecay, uDb, uDc, uTop, uRMax, uR, uReach, uLit, uGrain, uCrumble, uGlint;
vec2 dom(vec2 p){ return (p - uDom.xy)*uDom.z*0.5 + 0.5; }
// 这一点最近的沟：u = 横向位置（道宽为 1），g = u 的梯度，s = 在路上的位置。
// 图里存的是格子中心的值，到格子里的任意一点按直线外推：沟的边缘不受图的分辨率限制
void laneIn(vec2 p, ivec2 i, ivec2 sz, out float u, out vec2 g, out float s){
  i = clamp(i, ivec2(0), sz - 1); vec4 m = texelFetch(uPath, i, 0);
  // 格子里按圆弧外推（弯度也存了）：涡心的急弯处方向才是连续转过去的，不会一格一个朝向
  vec2 q = p - ((vec2(i) + 0.5)/vec2(sz)*2.0 - 1.0)*uPG, n = vec2(cos(m.b), sin(m.b)); float w = floor(m.a)*0.001, k = (fract(m.a) - 0.49)*8.163*uBend, a = dot(q, vec2(n.y, -n.x)); k /= max(1.0 - k*m.r, 0.35);
  u = (m.r + dot(q, n) - 0.5*k*a*a)/w; float b = m.b + k*a; g = vec2(cos(b), sin(b))/w; s = m.g < 0.0 ? m.g : mod(m.g + a, uSTot);
}
void laneAt(vec2 p, out float u, out vec2 g, out float s){ ivec2 sz = textureSize(uPath, 0); laneIn(p, ivec2(floor((p/uPG*0.5 + 0.5)*vec2(sz))), sz, u, g, s); }
// 主着色用：靠近两条沟的分界时，把相邻的三个格子也比一遍，分界就落在像素上而不是格子上
void laneFine(vec2 p, out float u, out vec2 g, out float s){
  ivec2 sz = textureSize(uPath, 0); vec2 f = (p/uPG*0.5 + 0.5)*vec2(sz); ivec2 i = ivec2(floor(f)); laneIn(p, i, sz, u, g, s); if (abs(u) < 0.3) return;
  vec2 r = fract(f); ivec2 d = ivec2(r.x < 0.5 ? -1 : 1, r.y < 0.5 ? -1 : 1); for (int k = 1; k < 4; k++){ float u1, s1; vec2 g1; laneIn(p, i + ivec2((k & 1)*d.x, (k >> 1)*d.y), sz, u1, g1, s1); if (abs(u1) < abs(u) - 0.002){ u = u1; g = g1; s = s1; } }
}
// 路上这一处的沟此刻多深：珠子刚走过是 1，之后被风慢慢抹浅
float ampOf(float s){
  if (s < 0.0) return uWind*(-s - 1.0);
  float age = fract((uSNow - s)/uSTot), back = (age > 0.5 ? age - 1.0 : age)*uSTot;
  return abs(back) < 1.2 ? mix(uWind, 1.0, smoothstep(-0.75, 0.2, back)) : uWind + (1.0 - uWind)*exp(-age*uDecay);
}
float gA[7], gE[2], gG[2], gW[2];   // 本沟和两边各三道沟的深浅；左右两边和邻沟之间多出来的空当、邻沟的沙隔着空当还能堆过来多少、挤近了的话挤到多近
float wall(float x){ const float x0 = 0.56, a = 1.0/(2.0*x0 - x0*x0); return (x < x0 ? a*x*x : a*x0*x0 + 2.0*a*x0*(x - x0)) - 0.13*smoothstep(0.78, 1.0, x); }
// 横截面：沟底是珠子压出的圆弧，两壁到沙子的休止角为止成直坡，壁顶是和邻沟共用的脊，塌掉一点尖。
// 两道沟分开的地方（涡和涡相接的尖角）脊也分成两条，各自往空当里落：从哪一道沟算过来高度都一样，不会错开一条缝
float prof(float u){
  int sd = u < 0.0 ? 0 : 1, st = u < 0.0 ? -1 : 1; float a = abs(u), e = gE[sd], G = gG[sd], w = gW[sd], A, B, x;
  if (a < 0.5*w){ A = gA[3]; B = gA[3 + st]*G; x = a*2.0/w; }
  else if (a < 0.5 + e && e > 0.0) return uDc*0.5*(gA[3]*wall(max(2.0 - 2.0*a, 0.0)) + gA[3 + st]*wall(clamp(2.0*(a - e), 0.0, 1.0)));
  else { a -= w + e; if (a < 0.0){ A = gA[3 + st]; B = gA[3]*G; x = min(-2.0*a/w, 1.0); } else { int k = a > 0.5 ? 2 : 1; a -= float(k - 1); A = gA[3 + st*k]; B = gA[3 + st*(a > 0.0 ? k + 1 : k - 1)]; x = min(abs(a)*2.0, 1.0); } }
  return mix(-uDb*A, uDc*0.5*(A + B), wall(x));
}
// 往一边走一道，那边是哪条沟、隔多远
void side(int sd, vec2 c, vec2 q, vec2 gL, float s0){
  int st = sd == 0 ? -1 : 1; vec2 d = q*float(st); float u, s; vec2 g; laneAt(c + d, u, g, s); float gap = 1.0 - u*(dot(g, d) < 0.0 ? -1.0 : 1.0);
  if (gap < 0.4 || s*s0 < 0.0){ gE[sd] = 1.5; gG[sd] = 0.0; gW[sd] = 1.0; gA[3 + st] = gA[3 + 2*st] = gA[3 + 3*st] = 0.0; return; }
  gE[sd] = max(gap - 1.0, 0.0); gW[sd] = min(gap, 1.0); gG[sd] = wall(max(1.0 - 2.0*gE[sd], 0.0))/wall(1.0); gA[3 + st] = ampOf(s);
  laneAt(c + d*(max(gap, 1.0) + 1.0), u, g, s); gA[3 + 2*st] = s*s0 < 0.0 ? 0.0 : ampOf(s)*(1.0 - smoothstep(0.2, 0.45, abs(u))); gA[3 + 3*st] = gA[3 + 2*st];
}
// 侧脊的截面积与压下去的沙量相抵。两层都取自同一张图，风蚀时高度一起回落。
vec2 stk(vec2 p){
  vec2 uv = (p - uStkD.xy)*uStkD.z;
  vec4 m = textureLod(uStk, uv*0.5 + 0.5, 0.0);
  m *= 1.0 - smoothstep(0.97,1.0,max(abs(uv.x),abs(uv.y)));
  float height = 0.068*m.g - 0.169*m.r + .022*(m.b-m.a) - .018*m.a;
  return vec2(height, min(1.0,m.g));
}
float pressed(float h, vec2 sk){ return h*(1.0-sk.g) + sk.r; }
float crossHeight(float u, vec2 p, bool lanes, bool hand){
  float h = lanes ? prof(u) : 0.0;
  return hand ? pressed(h,stk(p)) : h;
}
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y)*p3.z); }
`;

const VS_GROUND = HEAD + `
layout(location=0) in vec2 aPos; out vec3 vP; uniform vec3 uCam, uDom; uniform mat3 uCamRot; uniform vec2 uTan, uMarg; uniform mat4 uVP; uniform sampler2D uRelief; uniform float uTop;
void main(){ vec3 d = uCamRot*vec3(aPos*uTan*uMarg, -1.0); float t = d.z < -0.03 ? min((uTop - uCam.z)/d.z, 400.0) : 400.0;
  vec2 p = clamp(uCam.xy + d.xy*t, uDom.xy - 0.995/uDom.z, uDom.xy + 0.995/uDom.z); vP = vec3(p, textureLod(uRelief, (p - uDom.xy)*uDom.z*0.5 + 0.5, 0.0).r + uTop); gl_Position = uVP*vec4(vP, 1.0); }`;

const fsGround = (st) => HEAD + SAND + `
in vec3 vP; out vec4 o;
float oren(vec3 n, vec3 l, vec3 v){ float nl = dot(n, l), nv = max(dot(n, v), 0.0); if (nl <= 0.0) return 0.0; float s = dot(l, v) - nl*nv, t = s > 0.0 ? max(nl, nv) : 1.0; return nl*(0.76 + 0.36*s/max(t, 1e-3)); }
void main(){
  vec3 v = normalize(uCam - vP); vec2 p = vP.xy; vec4 R = texture(uRelief, dom(p)); vec2 gB = R.yz; const mat2 M = mat2(0.8, 0.6, -0.6, 0.8);
  vec4 w1 = texture(uN1, p*0.021 + 0.37); float w0 = texture(uN0, p*0.021 + 0.37).g;
  vec4 nA = texture(uN0, p*0.105), nB = texture(uN1, p*0.105); float fG = texture(uN0, M*p*0.31 + 0.21).g; vec4 fB = texture(uN1, M*p*0.31 + 0.21);
  // 纹路不是尺子画的：整体轻轻晃，脊上一小块一小块地塌。晃的是位置：相邻两条沟的朝向可能相反，只挪横向坐标会在脊上错开
  vec2 pw = p + (w1.rg - 0.5)*0.50 + ((nB.rg - 0.5)*0.46 + (fB.rg - 0.5)*0.16)*uCrumble;
  float u0, s0; vec2 gL; laneFine(pw, u0, gL, s0);
  { vec2 q = gL/dot(gL, gL), c = pw - q*u0; gA[3] = ampOf(s0); side(0, c, q, gL, s0); side(1, c, q, gL, s0); }
  // 指尖拾取的是沙面，网格顶点在它上方 uTop 处。沿视线找落点，让背坡的沟也贴着指腹。
  float rz = -v.z + dot(gB, v.xy), rl = -dot(gL, v.xy);
  float rate = max(-rz,0.08), flatT = uTop / rate;
  // 侧壁会有小块沙粒滑落，位移钉在世界坐标上，换视角不闪动。
  vec2 grainOffset = ((w1.rg-.5)*.23 + (nB.rg-.5)*.18 + (fB.rg-.5)*.065) * uCrumble;
  vec2 ps = p + grainOffset;
  vec2 sk = vec2(0.0), gS = vec2(0.0);
  if (uStkD.w > 0.0) sk = stk(ps - v.xy*flatT);
  bool hand = sk.g > 0.0005;
  float dt = (uTop + (hand ? max(uDb,0.14) : uDb))/rate/${st.pom}.0, t = 0.0, z = uTop, h = 0.0, u, hz, dh, oL = 0.0, oR = 0.0;
  bool lanes = max(max(max(gA[1], gA[2]), max(gA[3], gA[4])), gA[5]) > 0.004;
  if (lanes || hand){
    float hp = prof(u0), zp = z;
    for (int i = 0; i < ${st.pom}; i++){
      h = crossHeight(u0 + rl*t, ps - v.xy*t, lanes, hand);
      z = uTop + rz*t;
      if (z <= h) break;
      zp = z; hp = h; t += dt;
    }
    t -= dt*clamp((h-z)/max(h-z+zp-hp,1e-4),0.0,1.0);
  } else t = flatT;
  u = u0 + rl*t;
  vec2 pp = p - v.xy*t;
  ps = pp + grainOffset;
  hz = lanes ? prof(u) : 0.0;
  dh = lanes ? (prof(u + 0.025) - prof(u - 0.025))/0.05 : 0.0;
  if (lanes){
    oL = max((prof(u - 0.28) - hz)/0.28, (prof(u - 0.55) - hz)/0.55);
    oR = max((prof(u + 0.28) - hz)/0.28, (prof(u + 0.55) - hz)/0.55);
  }
  if (hand){
    sk = stk(ps);
    const float e = 0.074;
    vec2 dx = stk(ps+vec2(e,0.0))-stk(ps-vec2(e,0.0));
    vec2 dy = stk(ps+vec2(0.0,e))-stk(ps-vec2(0.0,e));
    gS = (vec2(dx.r,dy.r) - hz*vec2(dx.g,dy.g))/(2.0*e);
    dh *= 1.0-sk.g;
    oL *= 1.0-sk.g; oR *= 1.0-sk.g;
    hz = pressed(hz,sk);
  }
  float amp = (1.0-sk.g)*gA[3]*(1.0-smoothstep(0.5,1.0,abs(u)));
  float dep = clamp((max(oL, 0.0) + max(oR, 0.0))*1.1, 0.0, 1.0);
  // 小坑洼和沙粒
  float dis = smoothstep(0.05, 0.6, max(amp, sk.g)); const mat2 Mt = mat2(0.8, -0.6, 0.6, 0.8);
  vec2 dn = (nB.rg*2.0 - 1.0)*0.189*(0.6 + 0.8*dis) + Mt*(fB.rg*2.0 - 1.0)*0.186*(0.7 + 0.8*dis) + ((nB.ba*2.0 - 1.0)*0.374 + Mt*(fB.ba*2.0 - 1.0)*0.546)*uGrain;
  // 沟底被压紧，脊上是松沙；近处可见粗细不同的细粒，阴面仍读得到截面。
  float ridgeSand = smoothstep(0.0, .067, sk.r);
  float packedSand = smoothstep(0.0, .125, -sk.r);
  dn *= 1.0 + .70*ridgeSand - .23*packedSand;
  gS *= 1.0 + .75*ridgeSand*(nA.r-.5);
  vec3 n = normalize(vec3(-(gB + dh*gL + dn + gS), 1.0)); vec3 pos = vec3(pp, R.x + dot(gB, pp - p) + hz);
  // 灰白的沙，掺一点深色的和半透明的粒
  vec3 alb = uAlb*(0.90 + 0.20*nA.g)*(0.94 + 0.12*w0)*(0.93 + 0.14*fG); alb *= mix(vec3(1.0), vec3(0.72, 0.69, 0.66), smoothstep(0.80, 1.0, nA.b)*0.55*uGrain); alb = mix(alb, vec3(0.97, 0.95, 0.90), smoothstep(0.80, 1.0, nA.a)*0.35*uGrain);
  alb *= 1.0 + (.065 + .27*(nA.r-.5) + .14*(fG-.5))*ridgeSand - .038*packedSand;
  // 沟里见到的天少；珠子坐着的地方暗一圈
  float ao = R.a*(1.0 - 0.36*(max(oL, 0.0) + max(oR, 0.0)) - clamp(-sk.r*2.55, 0.0, 0.34)); vec3 bv = pos - uBall; float bd = length(bv);
  // 光源在珠子内，夜里仍有一圈接触遮蔽。把漫反射补光也压进同一片阴影。
  float seat = 1.0 - smoothstep(.00,.44,bd/uR-1.0);
  float cont = 1.0 - .67*clamp(pow(uR/bd, 3.0)*max(dot(n, -bv/bd), 0.0), 0.0, 1.0);
  cont=mix(cont,1.0,uLit*.72);
  vec3 col = alb*uSkyC*ao*cont*(0.60 + 0.40*n.z + 0.30*dot(n, vec3(-0.35, 0.55, 0.0)));
  vec2 sh = texture(uShadow, dom(pp)).rg;
  if (uSunC.r > 0.0){
    float vis = sh.r, sz = uSun.z - dot(gB, uSun.xy), sl = dot(gL, uSun.xy);
    if (vis > 0.0 && sz > 0.0){ float st = min((uDc + 0.02 - hz)/sz, hand ? 1.65 : 3.0/max(abs(sl), 1e-3))/${st.sun}.0, q = st*0.6; if (lanes || hand) for (int i = 0; i < ${st.sun}; i++){ vis = min(vis, (hz + sz*q - crossHeight(u + sl*q,ps + uSun.xy*q,lanes,hand))/(0.05*q + 0.007) + 0.35); q += st; }
    }
    vis = clamp(vis, 0.0, 1.0);
    // 珠子的影子，和穿过珠子聚起来的那团光（按折射算好的表：离珠心多远、偏离光轴多少）
    float ax = -dot(bv, uSun); vec3 ca = vec3(0.0);
    if (ax > 0.0 && uLit < 1.0){ float hr = length(bv + uSun*ax)/uR, so = 0.048 + 0.038*ax; vis *= smoothstep(1.0 - so, 1.0 + so, hr); ca = vec3(0.71, 0.52, 0.29)*texture(uCaus, vec2(hr/1.6, (ax/uR - 0.6)/7.4)).r*(1.0 - uLit); }
    float dif = oren(n, uSun, v); col += alb*uSunC*(dif*(vis + ca*sh.r) + alb*sh.r*0.11*(1.0 - 0.6*vis*dif)*(1.0 - 0.25*dep));   // 后一项：被照亮的沙反过来照亮暗处
  }
  col += alb*uMoonC*max(dot(n, uMoon), 0.0)*mix(0.25, 1.0, sh.g);
  if (uLampC.r > 0.0){
    vec3 lv = -bv; float d2 = dot(lv, lv), d = sqrt(d2); vec3 l = lv/d; float at = smoothstep(uReach, uReach*0.55, d)/pow(7.0 + d2, 0.78);
    float dh2 = length(bv.xy), ang = atan(bv.y, bv.x)/TAU, hor = texture(uHorizon, vec2(ang - floor(ang), sqrt(clamp(dh2/uRMax, 0.0, 1.0)))).r;
    float tv = smoothstep(-0.5, 0.5, ((pos.z + 0.08 - uBall.z)/max(dh2, 0.5) - hor)*dh2/(uR*0.9) + 0.35), vis = tv;
    float lz = l.z - dot(gB, l.xy), ll = dot(gL, l.xy), T = min(d - uR*0.7, 3.0/max(abs(ll), 1e-3)); if (lz > 0.0) T = min(T, (uDc + 0.03 - hz)/lz);
    if (hand) T = min(T,1.65);
    if (T > 0.0 && vis > 0.0){ float st = T/${st.lamp}.0, q = st*0.6, pen = uR/d; if (lanes || hand) for (int i = 0; i < ${st.lamp}; i++){ vis = min(vis, (hz + lz*q - crossHeight(u + ll*q,ps + l.xy*q,lanes,hand))/(pen*q + 0.008) + 0.55); q += st; }
    }
    vis = clamp(vis, 0.0, 1.0);
    // 光源有大小：贴近时背过去的一面也还能照到一点
    float wr = clamp(uR/d*0.6, 0.0, 0.5), dif = mix(oren(n, l, v), max((dot(n, l) + wr)/(1.0 + wr), 0.0), 0.35);
    // 邻近沙脊会把珠光散回沟里，背光壁只压暗，不截成一条死黑的缝。
    if (hand) col += alb*uLampC*at*tv*(.024*packedSand + .009*ridgeSand)*(1.0-vis);
    vec3 far = mix(vec3(1.0), vec3(0.90, 0.975, 1.10), smoothstep(1.5, 11.0, d)); col += alb*uLampC*far*(at*dif*vis + alb*0.05*exp(-d*0.42)/(1.0 + 0.25*d2)*(1.0 - 0.3*dep)*mix(0.25, 1.0, tv));
    // 沙粒反光：贴着沙面、只在照得到的地方、极少
    vec2 gc = floor(pp*46.0); if (hash12(gc) > 0.985){ vec3 rn = normalize(n + (vec3(hash12(gc + 7.1), hash12(gc + 3.7), hash12(gc + 1.3)) - 0.5)*1.3); col += uLampC*at*vis*pow(max(dot(rn, normalize(l + v)), 0.0), 140.0)*smoothstep(0.5, 0.15, length(fract(pp*46.0) - 0.5))*1.6*uGlint; }
  }
  col *= 1.0 - seat*(.66-.26*uLit);
  o = vec4(min(col, vec3(60.0)), length(uCam - pos));
}`;

// —— 底片的虚化 ——  远处和脚下各虚一点，中间一段完全清楚
const fsDof = (n) => HEAD + `
in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uPx, uMaxUv; uniform float uFocus, uAper, uRad;
float coc(float d){ float c = (1.0 - uFocus/max(d, 1.0))*uAper; return clamp(abs(c) - 0.10, 0.0, 1.0)*uRad; }
void main(){ vec2 uv = vUv*uMaxUv; vec4 c = textureLod(uTex, uv, 0.0); float R = coc(c.a);
  if (R > 0.7){ vec3 a = c.rgb; float w = 1.0; for (int i = 0; i < ${n}; i++){ float g = float(i)*2.399963, r = sqrt((float(i) + 0.5)/${n}.0)*R; vec4 s = textureLod(uTex, min(uv + vec2(cos(g), sin(g))*r*uPx, uMaxUv - uPx), 0.0); float k = smoothstep(r - 1.5, r + 0.5, coc(s.a)); a += s.rgb*k; w += k; } c.rgb = a/w; }
  o = c; }`;

const TONE = `
uniform float uExp;
vec3 tone(vec3 x){ x = max(x*uExp, 0.0); const float A = 0.22, B = 0.30, C = 0.10, D = 0.20, E = 0.01, F = 0.30, w = 0.7951; vec3 y = ((x*(A*x + C*B) + D*E)/(x*(A*x + B) + D*F)) - E/F; return pow(clamp(y/w, 0.0, 1.0), vec3(1.0/2.2)); }
`;
// —— 出片：两张底片之间渐变、按镜头此刻的位置重投影、加空气和光晕、调色 ——
const FS_OUT = HEAD + TONE + `
in vec2 vUv; out vec4 o; uniform sampler2D uA, uB; uniform vec4 uLA, uLB;   // 底片画在贴图的哪一块（占比 xy）、边长留了多少余量 z
uniform float uMix, uMoved, uFocus, uHazeD, uAspect; uniform vec3 uC0, uC1, uHaze, uZoom, uGlowC; uniform mat3 uR0, uR1; uniform vec2 uTan, uGlow; uniform float uGlowR;
uniform sampler2D uBead;
uniform vec4 uRect;
uniform float uBlur, uDepth;
float ign(vec2 p){ return fract(52.9829189*fract(dot(p, vec2(0.06711056, 0.00583715)))); }
vec2 uvOf(vec2 n, vec4 L){ return clamp(n/L.z*0.5 + 0.5, 0.001, 0.999)*L.xy; }
void main(){
  vec2 n1 = ((vUv*2.0 - 1.0) - uZoom.xy)/uZoom.z + uZoom.xy, n0 = n1;
  if (uMoved > 0.5) for (int i = 0; i < 3; i++){ float d = textureLod(uA, uvOf(n0, uLA), 0.0).a; vec3 w = uC0 + normalize(uR0*vec3(n0*uTan, -1.0))*d - uC1, q = transpose(uR1)*w; n0 += n1 - q.xy/(-q.z)/uTan; }
  vec4 c = textureLod(uA, uvOf(n0, uLA), 0.0); if (uMix > 0.0) c = mix(c, textureLod(uB, uvOf(n0, uLB), 0.0), uMix);
  vec2 uvB = (n1-uRect.xy)/uRect.zw*.5+.5;
  if (max(abs(uvB.x-.5),abs(uvB.y-.5))<.5){
    vec4 bead=textureLod(uBead,uvB,0.);
    // 与底片相同的弥散圈。连同覆盖率做预乘卷积，远近两层不露亮边。
    if(uBlur>.001){
      vec4 sum=bead;
      for(int i=0;i<16;i++){
        float a=float(i)*2.399963, r=sqrt((float(i)+.5)/16.)*uBlur;
        sum+=textureLod(uBead,uvB+r*vec2(cos(a),sin(a)),0.);
      }
      bead=sum/17.;
    }
    c.a=mix(c.a,uDepth,bead.a);
    c.rgb=c.rgb*(1.-bead.a)+bead.rgb;
  }
  c.rgb = mix(c.rgb, uHaze, 1.0 - exp(-max(c.a - uFocus, 0.0)*uHazeD));
  float r = length((n1 - uGlow)*vec2(uAspect, 1.0))/uGlowR; float g0 = 1.0 + r*r*0.14; c.rgb += uGlowC*(0.30*exp(-r*r*0.20) + 0.13/(g0*sqrt(g0)));
  vec3 y = tone(c.rgb); y += (ign(gl_FragCoord.xy) - 0.5)/255.0; o = vec4(y, 1.0);
}`;

// 珠子与沙面的辐亮度使用同一空间。先生成一块带覆盖率的线性近景，
// 景深、空气和曝光留给出片着色器，避免在已经虚化的背景上再贴一个锐利的圆。
const FS_BALL = HEAD + `
in vec2 vUv;
out vec4 o;
uniform sampler2D uRelief, uFilmA, uFilmB;
uniform float uSunOn, uR, uLit, uMix, uPix;
uniform vec2 uTan;
uniform vec3 uDom, uBall, uCam, uC0, uSun, uSunC, uSkyC, uMoon, uMoonC, uAxis, uLamp;
uniform vec4 uRect, uLA, uLB;
uniform mat3 uCamRot, uR0, uRoll;
float heightAt(vec2 p){ return textureLod(uRelief,(p-uDom.xy)*uDom.z*.5+.5,0.0).r; }
vec4 film(vec3 p){
  vec3 q = transpose(uR0)*(p-uC0);
  vec2 a = q.xy / max(.1,-q.z) / uTan;
  vec2 uv = clamp(a/uLA.z*.5+.5,.001,.999);
  vec4 f = textureLod(uFilmA,uv*uLA.xy,0.0);
  if(uMix>0.0) f=mix(f,textureLod(uFilmB,clamp(a/uLB.z*.5+.5,.001,.999)*uLB.xy,0.0),uMix);
  return f;
}
float h13(vec3 p){ p=fract(p*.1031); p+=dot(p,p.zyx+31.32); return fract((p.x+p.y)*p.z); }
float stone(vec3 p){
  vec3 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(mix(h13(i),h13(i+vec3(1,0,0)),f.x),mix(h13(i+vec3(0,1,0)),h13(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(h13(i+vec3(0,0,1)),h13(i+vec3(1,0,1)),f.x),mix(h13(i+vec3(0,1,1)),h13(i+vec3(1,1,1)),f.x),f.y),f.z);
}
// 射线先与局部切平面相交，再向坡面收敛。命中点直接读这一帧的沙色、沟纹、投影和手迹。
vec3 environment(vec3 a,vec3 d) {
  float up=dot(d,uAxis);
  vec3 sky=uSkyC*mix(1.22,.64,smoothstep(-.08,.94,d.z)) + .035*uSunC*uSunOn*pow(max(dot(d,uSun),0.0),10.0);
  sky+=uMoonC*(.25+.7*pow(max(dot(d,uMoon),0.0),13.0));
  float start=max(.04,dot(a-uBall,uAxis)+uR-.11);
  float t=clamp(start/max(-up,.05),.04,14.);
  for(int i=0;i<3;i++){
    vec3 q=a+d*t;
    float gap=q.z-heightAt(q.xy);
    t=clamp(t+.8*gap/max(.19,-up),.02,16.);
  }
  vec3 q=a+d*t;
  float land=(1.0-smoothstep(.10,.65,q.z-heightAt(q.xy)))*(1.0-smoothstep(11.,16.,t));
  vec3 sunlit=film(q).rgb;
  return mix(sky,sunlit,land);
}
void main(){
  vec2 ndc=uRect.xy+(vUv*2.-1.)*uRect.zw;
  vec3 rd=normalize(uCamRot*vec3(ndc*uTan,-1.0));
  vec3 oc=uBall-uCam;
  float b=dot(oc,rd);
  // 用最近点距离求交，小球远离镜头时不会因为两个大数相减在外沿跳点。
  vec3 lateral=rd*b-oc;
  float d=length(lateral)/uR;
  float aa=max(.001, .62*fwidth(d));
  float cov=1.-smoothstep(1.-aa,1.+aa,d);
  if(cov<=0.){ o=vec4(0.); return; }
  float cosV=sqrt(max(0.,1.-d*d));
  vec3 n=normalize(lateral/uR-rd*cosV), p=uBall+n*uR;
  vec4 behind=film(p);
  // 同一个深度场裁掉被近处沙脊挡住的球面；只在接触处附着几粒细沙。
  float grain=h13(floor(p*58.0))-.5;
  float gap=behind.a-length(p-uC0);
  float bite = dot(n,uAxis);
  cov *= smoothstep(-.032,.052,gap + .024*grain);
  if(cov<=0.){ o=vec4(0.); return; }
  vec3 body=uRoll*n;
  float cloud=stone(body*2.1+2.3), silk=stone(body*5.+cloud*1.7);
  float strata=dot(body,normalize(vec3(.55,-.26,.72)))+.45*(cloud-.5)+.13*(silk-.5);
  float layer=1.-smoothstep(.012,.13,abs(strata+.04));
  float marble=.58*cloud+.32*silk+.1*stone(body*12.);
  float occ=1.-smoothstep(-.96,-.28,bite);
  vec3 reflected=environment(p,reflect(rd,n));
  vec3 inside=refract(rd,n,1./1.48);
  float chord=-2.*dot(inside,n);
  vec3 exitN=normalize(n+chord*inside), outDir=refract(inside,-exitN,1.48);
  if(dot(outDir,outDir)<.1) outDir=reflect(inside,exitN);
  vec3 through=environment(uBall+exitN*uR,outDir);
  vec3 base=film(uBall-uAxis*uR*.8).rgb;
  float mu=dot(n,uSun), side=clamp(.5+.5*mu,0.,1.);
  float grazing=pow(1.-cosV,5.);
  float fresnel=.048+.78*grazing;
  vec3 sand=mix(base,behind.rgb,.36);
  float down=1.-smoothstep(-.95,.12,bite);
  vec3 scatter = uSkyC*vec3(.73,.86,1.03)*(.42+.30*n.z) + sand*(.11+.46*down);
  scatter+=uSunC*uSunOn*(vec3(.65,.78,.93)*.19*side*side + vec3(1.,.69,.39)*.25*pow(max(-mu,0.),3.5));
  // 石内的薄层附着在材料上，明暗随滚动改变；镜面亮点由世界光向决定。
  float adularescence=pow(max(dot(n,normalize(-rd+vec3(-.41,.04,.48))),0.),8.);
  scatter+=vec3(.16,.38,.60)*adularescence*(.22+layer*.55)*(.38*uSkyC+.09*uSunC*uSunOn);
  vec3 transmitted=through*exp(-vec3(.44,.66,.94)*chord);
  vec3 diffuse=mix(scatter,transmitted,.24+.22*silk);
  diffuse*=.76+.35*marble+.09*layer;
  float hv=max(dot(n,normalize(uSun-rd)),0.);
  vec3 spec=uSunC*uSunOn*(pow(hv,min(850.,uPix*uPix*1.7))*3.8+pow(hv,68.)*.19);
  spec+=uMoonC*(.2+pow(max(dot(n,normalize(uMoon-rd)),0.),180.)*1.8);
  vec3 col=mix(diffuse,reflected,fresnel)+spec;
  // 夜里保留石皮的掠射暗边与内含物，靠朝下的透光照亮脚下，而不是把整枚珠子截成白斑。
  float core=pow(max(0.,dot(n,normalize(-rd-uAxis*.38))),1.6);
  float shell=smoothstep(.0,.60,cosV);
  vec3 em=uLamp*(vec3(.20,.23,.30)*(.17+.83*shell)+vec3(1.49,1.23,.96)*core);
  float strata2 = 1.-smoothstep(.009,.048,abs(strata-.095));
  float veil = smoothstep(.32,.69,marble);
  em*=.49+.53*veil+.24*layer+.075*strata2;
  em*=mix(vec3(.86,.92,1.02),vec3(1.08,1.0,.87),cloud);
  em+=vec3(.15,.18,.2)*pow(max(0.,dot(n,normalize(-rd+vec3(-.49,.24,.55)))),85.);
  col+=uSkyC*(.13*layer+.055*strata2)*(.35+.65*cosV);
  col+=em*uLit*(1.-.73*grazing);
  col*=1.-(.64-.28*uLit)*occ;
  col=mix(col,behind.rgb,.45*(1.-smoothstep(.01,.155,gap))*smoothstep(.16,.42,grain));
  o=vec4(col*cov,cov);
}`;

/* ================================================================
   一个能随时改道的补间：从此刻的位置和速度出发，走到目标时速度为零。
   用三次的：五次的两头更「黏」，一头一尾各有一秒看不出在动
   ================================================================ */
class Param {
  constructor(v) { this.v = v; this.vel = 0; this.moving = false; }
  set(v) { this.v = v; this.vel = 0; this.moving = false; }
  to(b, T) { const a = this.v, D = b - a, u = this.vel * T; this.c = [a, u, 3 * D - 2 * u, u - 2 * D]; this.b = b; this.T = T; this.t = 0; this.moving = true; }
  update(dt) {
    if (!this.moving) return;
    this.t += dt; const x = this.t / this.T, c = this.c; if (x >= 1) { this.set(this.b); return; }
    this.v = c[0] + x * (c[1] + x * (c[2] + x * c[3])); this.vel = (c[1] + x * (2 * c[2] + x * 3 * c[3])) / this.T;
  }
}

/* ================================================================
   引擎
   ================================================================ */
function create(canvas, opt = {}) {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: false });
  const fail = (m) => { console.warn('[走月] ' + m); if (opt.onFail) opt.onFail(m); return null; };
  if (!gl) return fail('no webgl2');
  const FLOAT = !!gl.getExtension('EXT_color_buffer_float'); gl.getExtension('EXT_color_buffer_half_float'); gl.getExtension('OES_texture_float_linear');
  const PAR = gl.getExtension('KHR_parallel_shader_compile'), ANI = gl.getExtension('EXT_texture_filter_anisotropic');
  const coarse = matchMedia('(pointer: coarse)').matches, reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const Q = Object.assign({}, LOOK, opt.look || {});
  gl.disable(gl.DITHER);

  /* ---------- 着色器：后台编译 ---------- */
  const begin = (vs, fs) => { const p = gl.createProgram(), s = [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].map(([t, src]) => { const x = gl.createShader(t); gl.shaderSource(x, src); gl.compileShader(x); gl.attachShader(p, x); return x; }); gl.linkProgram(p); return { p, s, u: null }; };
  const finish = (pr) => {
    if (!gl.getProgramParameter(pr.p, gl.LINK_STATUS)) throw new Error(pr.s.map((x) => gl.getShaderInfoLog(x)).join('\n') + gl.getProgramInfoLog(pr.p));
    pr.u = []; const n = gl.getProgramParameter(pr.p, gl.ACTIVE_UNIFORMS); for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(pr.p, i); pr.u.push([a.name.replace('[0]', ''), gl.getUniformLocation(pr.p, a.name), a.type]); }
  };
  const STEPS = coarse ? { pom: 7, sun: 8, lamp: 9 } : { pom: 13, sun: 14, lamp: 15 };
  const PR = { relief: begin(VS_QUAD, FS_RELIEF), outer: begin(VS_QUAD, FS_OUTER), road: begin(VS_ROAD, FS_ROAD), noise: begin(VS_QUAD, FS_NOISE), shadow: begin(VS_QUAD, FS_SHADOW), horizon: begin(VS_QUAD, FS_HORIZON),
    stroke: begin(VS_STROKE, FS_STROKE), ground: begin(VS_GROUND, fsGround(STEPS)), dof: begin(VS_QUAD, fsDof(coarse ? 16 : 28)), out: begin(VS_QUAD, FS_OUT), ball: begin(VS_QUAD, FS_BALL) };
  function use(pr, o) {
    gl.useProgram(pr.p); let unit = 0;
    for (const [k, l, t] of pr.u) { const v = o[k]; if (t === gl.SAMPLER_2D) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v || null); gl.uniform1i(l, unit++); continue; } if (v === undefined) continue;
      if (t === gl.FLOAT) gl.uniform1f(l, v); else if (t === gl.FLOAT_VEC2) gl.uniform2fv(l, v); else if (t === gl.FLOAT_VEC3) gl.uniform3fv(l, v); else if (t === gl.FLOAT_VEC4) gl.uniform4fv(l, v); else if (t === gl.FLOAT_MAT3) gl.uniformMatrix3fv(l, false, v); else if (t === gl.FLOAT_MAT4) gl.uniformMatrix4fv(l, false, v); }
  }

  /* ---------- 贴图与网格 ---------- */
  const mkTex = (w, h, fmt, o = {}) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texStorage2D(gl.TEXTURE_2D, o.mip ? 1 + Math.floor(Math.log2(w)) : 1, fmt, w, h); const f = o.near ? gl.NEAREST : gl.LINEAR; gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, o.mip ? gl.LINEAR_MIPMAP_LINEAR : f); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, o.rs || gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, o.rt || gl.CLAMP_TO_EDGE); return t; };
  const mkRT = (w, h, fmt, o = {}) => { const tex = mkTex(w, h, fmt, o), fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0); let rb = null; if (o.depth) { rb = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, rb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb); } return { tex, fb, rb, w, h, ok: gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE }; };
  const freeRT = (r) => { if (!r) return; gl.deleteTexture(r.tex); gl.deleteFramebuffer(r.fb); if (r.rb) gl.deleteRenderbuffer(r.rb); };
  const quad = gl.createVertexArray(), qb = gl.createBuffer(); gl.bindVertexArray(quad); gl.bindBuffer(gl.ARRAY_BUFFER, qb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const GX = 200, GY = 150, grid = gl.createVertexArray(); gl.bindVertexArray(grid);
  { const v = new Float32Array((GX + 1) * (GY + 1) * 2), ix = new Uint16Array(GX * GY * 6); let k = 0; for (let j = 0; j <= GY; j++) for (let i = 0; i <= GX; i++) { v[k++] = i / GX * 2 - 1; v[k++] = j / GY * 2 - 1; } k = 0; for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) { const a = j * (GX + 1) + i; ix[k++] = a; ix[k++] = a + 1; ix[k++] = a + GX + 1; ix[k++] = a + 1; ix[k++] = a + GX + 2; ix[k++] = a + GX + 1; }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STATIC_DRAW); }
  gl.bindVertexArray(null);
  const full = () => { gl.bindVertexArray(quad); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); };
  const pass = (pr, rt, o) => { gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fb); gl.viewport(0, 0, rt.w, rt.h); use(pr, o); full(); };

  const DOM = [0, 10, 1 / 52], PG = 34, RMAX = 40;       // 沙地范围（中心、1/半边长）、路径图的半边长、珠光最远照多远
  let T = null;
  function makeStatics() {
    const sN = coarse ? 512 : 768; let path = mkRT(1024, 1024, FLOAT ? gl.RGBA32F : gl.RGBA16F, { near: true, depth: true }); path.f32 = FLOAT && path.ok; if (!path.ok) { freeRT(path); path = mkRT(1024, 1024, gl.RGBA16F, { near: true, depth: true }); path.f32 = false; }
    T = { bead: mkRT(coarse ? 144 : 192, coarse ? 144 : 192, gl.RGBA16F), relief: mkRT(1024, 1024, gl.RGBA16F), path, shadow: mkRT(sN, sN, gl.RGBA8), horizon: mkRT(512, 128, gl.RGBA16F, { rs: gl.REPEAT }), stk: null, caus: causTex(), n0: null, n1: null };
    if (!T.relief.ok || !T.bead.ok) throw new Error('no float render target');     // 画不出来就留着页面底色，别淡入一张黑的
    const NN = 1024, o = { rs: gl.REPEAT, rt: gl.REPEAT, mip: true }; T.n0 = mkTex(NN, NN, gl.RGBA8, o); T.n1 = mkTex(NN, NN, gl.RGBA8, o); const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, T.n0, 0); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, T.n1, 0); gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]); gl.viewport(0, 0, NN, NN); use(PR.noise, {}); full(); gl.deleteFramebuffer(fb);
    for (const t of [T.n0, T.n1]) { gl.bindTexture(gl.TEXTURE_2D, t); gl.generateMipmap(gl.TEXTURE_2D); if (ANI) gl.texParameterf(gl.TEXTURE_2D, ANI.TEXTURE_MAX_ANISOTROPY_EXT, coarse ? 2 : 6); }
  }
  // 平行光穿过玻璃球之后，在离球心各个距离、偏离光轴各个半径上有多亮（1 = 没有球时）
  function causTex() {
    const w = 96, h = 64, nI = 1.46, nb = 1600, a = new Float32Array(w * h), bins = new Float32Array(w * 2);
    for (let j = 0; j < h; j++) { const Z = .6 + (j + .5) / h * 7.4; bins.fill(0);
      for (let i = 0; i < nb; i++) { const b = (i + .5) / nb, ti = Math.asin(b), tr = Math.asin(b / nI), a2 = 2 * tr - ti; if (Z < Math.cos(a2)) continue; const F = .037 + .963 * Math.pow(1 - Math.cos(ti), 5), x = Math.abs(Math.sin(a2) - Math.tan(2 * (ti - tr)) * (Z - Math.cos(a2))) / 1.6 * w; if (x < w * 2 - 1) bins[x | 0] += b / nb * (1 - F) * (1 - F); }
      const sg = .7 + Z * .7; for (let i = 0; i < w; i++) { let s = 0, q = 0; for (let k = -7; k <= 7; k++) { const x = Math.abs(i + k); if (x >= w * 2) continue; const g = Math.exp(-k * k / (2 * sg * sg)), r0 = x / w * 1.6, r1 = (x + 1) / w * 1.6; s += g * bins[x] * 2 / (r1 * r1 - r0 * r0); q += g; } a[j * w + i] = Math.min(24, s / q); } }
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.FLOAT, a); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); return t;
  }

  /* ---------- 路：两个双臂螺旋，点对称，在中点首尾相接成一条闭合的线 ---------- */
  // 沿一条臂走进涡心，过了心就在另一条臂上往外走，走到中点正好接上另一个涡进去的那条臂
  const RAW = (() => {
    const N = N_TURN, D = 2 * N - 1, to = PI * N, rot = -PI - to, ti = to - PI, pts = [], push = (r, a) => pts.push([-D / 2 + r * Math.cos(a), r * Math.sin(a)]), st = (t) => .11 / Math.max(.35, t / PI);
    for (let t = ti; t > 0; t -= st(t)) push(t / PI, t + rot); for (let t = 0; t < to; t += st(t)) push(t / PI, t + rot + PI);
    const half = pts.length; for (let i = 0; i < half; i++) pts.push([-pts[i][0], -pts[i][1]]);
    // 涡心那个弯比珠子还小，走不出来：把路抹顺一点
    const n = pts.length; let a = pts; for (let it = 0; it < 3; it++) a = a.map((_, i) => { let x = 0, y = 0, w = 0; for (let k = -5; k <= 5; k++) { const q = a[(i + k + n) % n], g = 1 - Math.abs(k) / 6; x += q[0] * g; y += q[1] * g; w += g; } return [x / w, y / w]; });
    return { p: a, n, c: D / 2 };
  })();
  let ROAD = null, LAY = null, relKey = '', roadKey = '';
  const roadBuf = [gl.createBuffer(), gl.createBuffer()], roadVAO = gl.createVertexArray(); gl.bindVertexArray(roadVAO); gl.bindBuffer(gl.ARRAY_BUFFER, qb); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  roadBuf.forEach((b, i) => { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, RAW.n * 16, gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(i + 1); gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(i + 1, 1); }); gl.bindVertexArray(null);
  function buildRoad() {
    const a = LAY.axis * PI / 180, ca = Math.cos(a), sa = Math.sin(a), n = RAW.n, W = LAY.warp;
    // 规整的螺旋拧成有机一点的形状：求逆，几步就够（拧得不大）
    const inv = (u, v) => { const qx = u * ca - v * sa, qy = u * sa + v * ca; let x = qx, y = qy; for (let i = 0; i < 6; i++) { let ex = x - qx, ey = y - qy; for (const w of W) { const g = Math.exp(-((x - w[0]) ** 2 + (y - w[1]) ** 2) / (w[2] * w[2])); ex += w[3] * g; ey += w[4] * g; } x -= ex; y -= ey; } return [x * LAY.span, y]; };
    const P = RAW.p.map((q) => inv(q[0], q[1])), S = new Float64Array(n + 1), pit = new Float32Array(n); for (let i = 0; i < n; i++) { const p = P[i], q = P[(i + 1) % n]; S[i + 1] = S[i] + Math.hypot(q[0] - p[0], q[1] - p[1]); }
    // 每一处的道宽：在规整的螺旋上横着走 1，落到沙上是多少（隔几个点算一次，中间插值）
    const J = 8; for (let i = 0; i < n; i += J) { const p = RAW.p[(i - 1 + n) % n], q = RAW.p[(i + 1) % n], l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1, nx = -(q[1] - p[1]) / l * .5, ny = (q[0] - p[0]) / l * .5, m = RAW.p[i], A = inv(m[0] - nx, m[1] - ny), B = inv(m[0] + nx, m[1] + ny), u = P[(i - 1 + n) % n], v = P[(i + 1) % n], wl = Math.hypot(v[0] - u[0], v[1] - u[1]) || 1; pit[i] = Math.abs(((B[1] - A[1]) * (v[0] - u[0]) - (B[0] - A[0]) * (v[1] - u[1])) / wl); }
    for (let i = 0; i < n; i++) if (i % J) { const i0 = i - i % J, i1 = (i0 + J) % n >= n - n % J && i0 + J >= n ? 0 : Math.min(i0 + J, n - 1); pit[i] = lerp(pit[i0], pit[i1 % J ? 0 : i1], (i % J) / J); }
    // 珠子是真的在滚：沿路把每一小段的转动乘起来，闭合时差的那一点角度匀到全程里
    const rolls = new Float32Array((n + 1) * 4); let q = [0, 0, 0, 1]; for (let i = 0; i <= n; i++) { rolls.set(q, i * 4); if (i === n) break; const p = P[i], r = P[(i + 1) % n], dx = r[0] - p[0], dy = r[1] - p[1], l = Math.hypot(dx, dy) || 1e-6, h = l / Q.R / 2, s = Math.sin(h), ax = -dy / l * s, ay = dx / l * s, w = Math.cos(h); q = [w * q[0] + ax * q[3] + ay * q[2], w * q[1] + ay * q[3] - ax * q[2], w * q[2] + ax * q[1] - ay * q[0], w * q[3] - ax * q[0] - ay * q[1]]; const m = Math.hypot(...q); q = q.map((x) => x / m); }
    { let [x, y, z, w] = q; if (w < 0) { x = -x; y = -y; z = -z; w = -w; } const m = Math.hypot(x, y, z); if (m > 1e-6) { const th = Math.atan2(m, w); for (let i = 0; i <= n; i++) { const k = -th * S[i] / S[n], c = Math.cos(k), f = Math.sin(k) / m, a = x * f, b = y * f, d = z * f, o = i * 4, X = rolls[o], Y = rolls[o + 1], Z = rolls[o + 2], V = rolls[o + 3]; rolls[o] = c * X + a * V + b * Z - d * Y; rolls[o + 1] = c * Y + b * V + d * X - a * Z; rolls[o + 2] = c * Z + d * V + a * Y - b * X; rolls[o + 3] = c * V - a * X - b * Y - d * Z; } } }
    ROAD = { P, S, n, tot: S[n], rolls, c1: inv(-RAW.c, 0), c2: inv(RAW.c, 0) };
    const A = new Float32Array(n * 4), B = new Float32Array(n * 4); for (let i = 0; i < n; i++) { const p = P[i], r = P[(i + 1) % n]; A.set([p[0], p[1], r[0], r[1]], i * 4); B.set([S[i], S[i + 1], pit[i], pit[(i + 1) % n]], i * 4); }
    // 弯度：法线朝向沿路变得多快（前后各取两个点）
    const dir = (i) => { const p = P[(i + n) % n], q = P[(i + 1 + n) % n]; return Math.atan2(q[1] - p[1], q[0] - p[0]); };
    for (let i = 0; i < n; i++) { let d = dir(i + 2) - dir(i - 2); d -= TAU * Math.round(d / TAU); const ds = (S[i] - S[Math.max(i - 1, 0)] || S[1]) * 4, k = clamp(d / ds, -3.8, 3.8); B[i * 4 + 2] = Math.round(pit[i] * 1000) + .49 + k / 8.163; }
    [A, B].forEach((d, i) => { gl.bindBuffer(gl.ARRAY_BUFFER, roadBuf[i]); gl.bufferSubData(gl.ARRAY_BUFFER, 0, d); });
    const t = T.path; gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0, 0, t.w, t.h); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
    use(PR.outer, { uPG: PG, uC: [...ROAD.c1, ...ROAD.c2], uOut: LAY.outer }); full(); use(PR.road, { uPG: PG }); gl.bindVertexArray(roadVAO); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n); gl.disable(gl.DEPTH_TEST);
  }
  const segOf = (s) => { const R = ROAD; s = ((s % R.tot) + R.tot) % R.tot; let a = 0, b = R.n; while (b - a > 1) { const m = (a + b) >> 1; if (R.S[m] <= s) a = m; else b = m; } return [a, (s - R.S[a]) / Math.max(R.S[a + 1] - R.S[a], 1e-6)]; };
  // 轨道按时钟继续走。外力只改变接触点，相机、受光、阴影与压痕都使用同一颗珠子。
  let push = null, lastBead = null, orientation = [0,0,0,1], hoverPoint = null;
  const movingBead = () => push && (push.owner == null || !push.still);
  const quat = (q) => { const l = Math.hypot(...q) || 1; return q.map(x => x/l); };
  function spin([x,y,z,w], [i,j,k,l]) {
    return quat([w*i+x*l+y*k-z*j, w*j+y*l+z*i-x*k, w*k+z*l+x*j-y*i, w*l-x*i-y*j-z*k]);
  }
  function restingPoint(x,y) {
    const e=.06, n=norm([relief(x-e,y)-relief(x+e,y), relief(x,y-e)-relief(x,y+e), 2*e]);
    return {foot:[x,y], axis:n, c:add([x,y,relief(x,y)],mul(n,Q.R-Q.db-.058))};
  }
  function oriented(b, q) {
    const [X,Y,Z,W]=q;
    // 逆旋转把光照点映回随球滚动的矿物纹理，亮点仍在世界光源一侧。
    b.rotation=q;
    b.roll=new Float32Array([1-2*(Y*Y+Z*Z),2*(X*Y-W*Z),2*(X*Z+W*Y),
      2*(X*Y+W*Z),1-2*(X*X+Z*Z),2*(Y*Z-W*X),
      2*(X*Z-W*Y),2*(Y*Z+W*X),1-2*(X*X+Y*Y)]);
    return b;
  }
  function railAt(ph) {
    const [i,t]=segOf(ph*ROAD.tot), p=ROAD.P[i], q=ROAD.P[(i+1)%ROAD.n];
    const b=restingPoint(lerp(p[0],q[0],t),lerp(p[1],q[1],t));
    const o=i*4, r=ROAD.rolls;
    const sign=r[o]*r[o+4]+r[o+1]*r[o+5]+r[o+2]*r[o+6]+r[o+3]*r[o+7]<0?-1:1;
    b.base=quat([0,1,2,3].map(k=>lerp(r[o+k],r[o+4+k]*sign,t)));
    return oriented(b,spin(b.base,orientation));
  }
  const ballAt = ph => push ? push.pose : railAt(ph);
  function projectBead(b,c) {
    const v=sub(b.c,c.pos), z=Math.max(1,dot(v,c.f));
    return {x:(1+dot(v,c.r)/(z*c.tan[0]))*cssW*.5, y:(1-dot(v,c.u)/(z*c.tan[1]))*cssH*.5,
      r:Q.R*cssH*.5/(z*c.tan[1])};
  }
  // 屏幕上抓住的是球面，不能直接拿这条射线与地面的交点作球心。
  // 先估计接触点，再用局部坡度和当前镜头迭代校正投影误差。
  function targetFoot(x,y,c) {
    const r=lastBead.r;
    const u=clamp(x,r+4,cssW-r-4),v=clamp(y,r+8,cssH-r-8);
    let a=u,b=v+r*.6, hit;
    for(let i=0;i<4;i++){
      const p=pick(a,b,c);
      if(!p || Math.abs(p[0]-DOM[0])>49 || Math.abs(p[1]-DOM[1])>49) break;
      hit=p;
      const q=projectBead(restingPoint(p[0],p[1]),c);
      a+=u-q.x; b+=v-q.y;
      if(Math.abs(u-q.x)+Math.abs(v-q.y)<.25) break;
    }
    return hit;
  }
  function beginPush(id,x,y,touch) {
    if(!lastBead || paused || !running || intro?.active || push?.owner!=null) return false;
    const {x:bx,y:by,r,pose}=lastBead;
    if(Math.hypot(bx-x,by-y) > Math.max(r*(touch?1.42:1.14),touch?27:12)) return false;
    const phase=phaseAt(Date.now()), home=railAt(phase), prior=push;
    push={owner:id,pose,x:pose.foot[0],y:pose.foot[1],vx:0,vy:0,home:home.foot,
      u:bx,v:by,ox:bx-x,oy:by-y,stamp:performance.now(),trail:!!prior?.trail,age:0,coast:0,still:true,
      phase:prior?.phase??phase,movedAt:-Infinity};
    STK.pts.delete(id);
    if(alone && !touch && id!=='hover') canvas.style.cursor='grabbing';
    wake();
    return true;
  }
  function movePush(x,y) {
    const p=push;
    if(!Number.isFinite(x+y)) return;
    const u=x+p.ox,v=y+p.oy;
    if(Math.hypot(u-p.u,v-p.v)>.4) { p.movedAt=performance.now(); p.still=false; }
    p.u=u; p.v=v;
    wake();
  }
  function releasePush(id,cancelled=false) {
    if(!push || push.owner!==id) return;
    const p=push;
    p.owner=null;
    if(alone) canvas.style.cursor='';
    p.still=false;
    p.age=0;
    // 快速甩手有时在两帧之间已经结束。给最后的推力留极短的作用时间，不把球瞬移到松手点。
    p.coast=!cancelled && performance.now()-p.movedAt<65 ? .036 : 0;
    if(cancelled) p.vx=p.vy=0;
    wake();
  }
  function rollTo(p,x,y) {
    const prev=p.pose;
    if(Math.hypot(x-prev.foot[0],y-prev.foot[1])<1e-6) return;
    const next=restingPoint(x,y), delta=sub(next.c,prev.c);
    const axis=cross(norm(add(prev.axis,next.axis)),delta), d=len(axis);
    const angle=d/(2*Q.R), k=d>1e-8?Math.sin(angle)/d:0;
    p.pose=oriented(next,spin([...mul(axis,k),Math.cos(angle)],prev.rotation));
    // 实际滚过的球底在沙面压出连续浅槽。静止时不重复堆沙。
    STK.segs.push(...prev.foot,x,y,.47,.47,.97,.97);
    p.trail=true;
  }
  function advancePush(now,ms,c) {
    const p=push;
    if(!p) return;
    const home=railAt(phaseAt(ms));
    const dt=Math.min(.10,Math.max(0,(now-p.stamp)*.001));
    p.stamp=now;
    if(!dt) return;
    const aim=p.owner!=null || p.coast>0;
    if (p.still && aim && (p.movedAt===-Infinity || Math.hypot(p.u-lastBead.x,p.v-lastBead.y)<.25)) {
      p.home=home.foot; return;
    }
    const target=aim && targetFoot(p.u,p.v,c);
    // 回弹后段逐渐改在随轨道移动的参考系中收敛。快进、跨圈与低帧率时
    // 也不会在超时的一帧跳回去或把空中跨过的一段画成直沟。
    const steps=Math.ceil(dt*180), h=dt/steps;
    const settle = t => sst(1.20,1.92,t);
    // 轨道本身的速度也要带回来，否则在接近轨道时会拖在目标后面再跳一下。
    const hx=(home.foot[0]-p.home[0])/dt, hy=(home.foot[1]-p.home[1])/dt;
    const hv=Math.min(1,4/(Math.hypot(hx,hy)||1));
    for(let i=0;i<steps;i++){
      const held=target && (p.owner!=null || p.coast>0);
      const gx=held?target[0]:lerp(p.home[0],home.foot[0],(i+1)/steps);
      const gy=held?target[1]:lerp(p.home[1],home.foot[1],(i+1)/steps);
      const dx=gx-p.x, dy=gy-p.y;
      const w = held ? 43 : reduced ? 12 : 6.5, damping = held ? .91 : reduced ? 1 : .68;
      const slope=held?0:7*sst(.1,3,Math.hypot(dx,dy));
      p.vx+=(w*w*dx-2*w*damping*(p.vx-(held?0:hx*hv))+p.pose.axis[0]*slope)*h;
      p.vy+=(w*w*dy-2*w*damping*(p.vy-(held?0:hy*hv))+p.pose.axis[1]*slope)*h;
      const speed=Math.hypot(p.vx,p.vy), cap=held?94:Math.max(32,94-350*p.age);
      if(speed>cap){p.vx*=cap/speed;p.vy*=cap/speed;}
      p.x+=h*p.vx; p.y+=h*p.vy;
      if(!held && p.age>1.19){
        const from=settle(p.age+i*h),to=settle(p.age+(i+1)*h);
        const k=to===1 ? 1 : (to-from)/(1-from);
        p.x=lerp(p.x,gx,k); p.y=lerp(p.y,gy,k);
        p.vx=lerp(p.vx,hx*hv,k); p.vy=lerp(p.vy,hy*hv,k);
      }
      // 在每个积分子步检查行程，低帧率下先冲出再折返也保留转折点。
      const d=Math.hypot(p.x-p.pose.foot[0],p.y-p.pose.foot[1]);
      if(i+1<steps && d>.22){
        const pt=projectBead(restingPoint(p.x,p.y),c);
        if(pt.x>pt.r && pt.x<cssW-pt.r && pt.y>pt.r && pt.y<cssH-pt.r) rollTo(p,p.x,p.y);
      }
      p.coast=Math.max(0,p.coast-h);
    }
    // 窄屏或上坡时刹在可见沙地里，不让惯性把发光体推到屏幕外。
    const at=projectBead(restingPoint(p.x,p.y),c);
    if(at.x<at.r || at.x>cssW-at.r || at.y<at.r || at.y>cssH-at.r) {
      const fix=targetFoot(at.x,at.y,c);
      if(fix) {
        if((p.x-fix[0])*p.vx>0) p.vx*=-.08;
        if((p.y-fix[1])*p.vy>0) p.vy*=-.08;
        p.x=fix[0]; p.y=fix[1];
      }
    }
    rollTo(p,p.x,p.y);
    p.home=home.foot;
    if(p.owner!=null) {
      p.still=Math.hypot(p.vx,p.vy)<.012 && now-p.movedAt>170;
      return;
    }
    p.age+=dt;
    if(p.coast<=0 && ((Math.hypot(p.x-p.home[0],p.y-p.home[1])<.009 && Math.hypot(p.vx-hx,p.vy-hy)<.12) || p.age>=1.92)){
      rollTo(p,...p.home);
      const [x,y,z,w]=home.base;
      orientation=spin([-x,-y,-z,w],p.pose.rotation);
      push=null; force=true;
    }
  }
  // 地形的 JS 版（珠子的高度、它照不照得到太阳、手指点在哪），式子和 FS_RELIEF 一字不差
  const relief = (x, y) => { let h = -1; for (const d of LAY.dunes) { const an = d[4] * PI / 180, c = Math.cos(an), s = Math.sin(an), qx = c * x + s * y, qy = -s * x + c * y - d[9], a = qx / d[6] + d[7], dy = d[5] / d[6] * Math.cos(a), n = (d[5] * Math.sin(a) - qy) / Math.sqrt(1 + dy * dy), e = (qx - d[10]) / d[8], A = d[1] * (n < -25 ? .4 * n - 7.5 : n * (1 + .012 * n)), B = -d[2] * n; let r = d[0] * Math.exp(-e * e) + Math.min(A, B) - Math.log(1 + Math.exp(-d[3] * Math.abs(A - B))) / d[3]; r = r * .9 > 20 ? r : Math.log(1 + Math.exp(.9 * r)) / .9; h = Math.max(h, r) + Math.log(1 + Math.exp(-1.6 * Math.abs(h - r))) / 1.6; } return h; };
  function buildRelief() { const a = new Float32Array(12), b = new Float32Array(12), c = new Float32Array(12); LAY.dunes.forEach((d, i) => { const an = d[4] * PI / 180; a.set([d[0], d[1], d[2], d[3]], i * 4); b.set([Math.cos(an), Math.sin(an), d[5], 1 / d[6]], i * 4); c.set([d[7], d[8], d[9], d[10]], i * 4); }); pass(PR.relief, T.relief, { uDom: DOM, uD0: a, uD1: b, uD2: c }); }

  /* ---------- 状态 ---------- */
  const S = { mode: 'light', t: new Param(0), up: true, slow: false, parallax: false, amp: 1, ptr: { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, last: -1e9 }, quality: coarse ? 0 : 1, shift: 0, lapse: 0, fix: null, eco: true };
  let wasDark = false, hostFps = Infinity, paused = false;
  const phaseAt = (ms) => (S.fix != null ? S.fix : (((ms / 1000 + S.shift) / PERIOD) % 1 + 1) % 1);
  function setTheme(m, o = {}) {
    const dark = m === 'dark'; S.mode = dark ? 'dark' : 'light';
    // 路上掉头：太阳原路退回去，不换到另一边升起来
    if (o.instant || S.t.v < .02 || S.t.v > .98) S.up = dark;
    if (o.instant) { S.t.set(dark ? 1 : 0); wasDark = dark; force = true; return; }
    const far = Math.abs((dark ? 1 : 0) - S.t.v); S.t.to(dark ? 1 : 0, reduced ? .5 : Math.max(1.2, (dark ? 4.2 : 3.9) * Math.pow(far, .7)));
  }
  function setSky(t, o = {}) {
    t = clamp(+t || 0, 0, 1); S.mode = 'sky'; const far = Math.abs(t - S.t.v) > .03; if (o.instant || !far || S.t.v < .02 || S.t.v > .98) S.up = o.up !== false;
    if (o.instant) { S.t.set(t); wasDark = t > .5; force = true; return; } if (far) { S.t.to(t, reduced ? .5 : 3.6); return; }
    // 宿主每隔一会儿送一次，多数时候没变；变了也只挪一点点：下一张底片整张重拍、照常渐变过去
    if (S.t.moving || Math.abs(t - S.t.v) > 1e-5) { S.t.set(t); if (tiles) for (const q of tiles) q.last = -99; }
  }
  function scrub(t, up = true) { S.mode = 'scrub'; S.up = up; S.t.set(clamp(t, 0, 1)); wasDark = t > .5; force = true; }

  // 天色 → 光。黄昏太阳往左后方沉，清晨从右边升起来
  function lightAt(t) {
    const el = lerp(Q.sunEl, -6, clamp(t / .60, 0, 1)), az = (LAY.sunAz + (S.up ? 34 : -46) * t) * PI / 180, er = el * PI / 180, sun = [Math.cos(er) * Math.cos(az), Math.cos(er) * Math.sin(az), Math.sin(er)];
    const low = 1 - sst(1, Q.sunEl * .9, el), up = sst(-1, 3.5, el), night = sst(.26, 1, t), lit = sst(.21, .70, t);
    return { sun, night, lit, sunC: mul([1, lerp(Q.sunTint[0], .60, low), lerp(Q.sunTint[1], .36, low)], Q.sunI * up * lerp(1, .85, low)), sky: mul(mix3(mix3(Q.skyDay, Q.skyDusk, sst(.04, .40, t)), Q.skyNight, sst(.30, .97, t)), Q.skyI),
      moon: norm(Q.moonDir), moonC: mul(Q.moon, Q.moonI * night), lampC: mul(Q.lamp, Q.lampI * lit), reach: lerp(2, 48, sst(.21, .97, t)), exp: lerp(Q.expDay, Q.expNight, night) * 2.2 };
  }

  /* ---------- 尺寸、镜头 ---------- */
  let cssW = 0, cssH = 0, W = 0, H = 0, FW = 0, FH = 0, raw = null, films = [], dynK = 1, liveK = coarse ? .75 : 1, liveCap = 1, wasLive = false, BASE = null, sizing = 0, settleT = 0, ampT = 0;
  const BUDGET = [2.3e6, 3.6e6, 9e6]; let OS = 1.1;     // OS：底片四周多拍的余量，视差幅度调大时跟着放宽
  const host = canvas.parentElement || document.body;
  function resize(settled) {
    const r = document.documentElement.getBoundingClientRect(); if (r.width !== cssW || r.height !== cssH) resetInput(); cssW = Math.max(2, r.width); cssH = Math.max(2, r.height); const dpr = Math.min(window.devicePixelRatio || 1, 2.5), area = cssW * cssH;
    OS = 1.1 + .07 * sst(1.1, .6, cssW / cssH) + .13 * clamp(S.amp - 1, 0, 1);     // 竖屏脚下离镜头近、横移得多，余量也多留些

    // 拖窗口边框时尺寸逐帧在变，改画布和重新分配底片都贵：这时先降一截分辨率，停下来再补成原样
    const drag = !settled && sizing > 0; let k = Math.min(dpr, Math.sqrt(BUDGET[S.quality] / area)) * dynK; if (drag) k = Math.min(k, Math.sqrt(1.1e6 / area));
    const w = Math.max(2, Math.round(cssW * k)), h = Math.max(2, Math.round(cssH * k));
    if (w !== W || h !== H) { W = w; H = h; canvas.width = W; canvas.height = H; }
    // 低分屏上沙面多拍一点再缩下来，沟沿才不起锯齿
    const ss = drag || coarse ? 1 : clamp(1.45 / k, 1, 1.4), fk = Math.min(ss, Math.sqrt(BUDGET[S.quality] * 1.25 / (w * h))); const fw = Math.ceil(w * OS * Math.max(1, fk) / 8) * 8, fh = Math.ceil(h * OS * Math.max(1, fk) / 8) * 8;
    if (!raw || fw > raw.w || fh > raw.h || (settled && raw.w * raw.h > fw * fh * 1.4)) { const aw = drag ? Math.ceil(fw / 256) * 256 + 256 : fw, ah = drag ? Math.ceil(fh / 256) * 256 + 256 : fh; freeRT(raw); films.forEach((f) => freeRT(f.rt)); const fmt = gl.RGBA16F; raw = mkRT(aw, ah, fmt, { depth: true }); films = [0, 1, 2].map(() => ({ rt: mkRT(aw, ah, fmt), sx: 1, sy: 1, os: OS, epoch: -1, seq: 0 })); }
    FW = fw; FH = fh;
    LAY = opt.layout ? Object.assign(layoutAt(cssW / cssH), opt.layout) : layoutAt(cssW / cssH);
    const k1 = JSON.stringify(LAY.dunes), k2 = JSON.stringify([LAY.axis, LAY.span, LAY.warp, LAY.outer]); if (k1 !== relKey) { relKey = k1; buildRelief(); shKey = ''; } if (k2 !== roadKey) { roadKey = k2; buildRoad(); }
    BASE = cameraAt(0, 0); force = true; show = null; job = null; tiles = null; lastBoxes = []; epoch++;
  }
  function cameraAt(x, y) {
    const pit = (LAY.pitch + y * 1.25) * PI / 180, az = (-90 + x * 2.4) * PI / 180, tgt = [LAY.tx, LAY.ty, .4], back = [Math.cos(az) * Math.cos(pit), Math.sin(az) * Math.cos(pit), Math.sin(pit)], pos = add(tgt, mul(back, LAY.dist)), f = mul(back, -1), r = norm(cross(f, [0, 0, 1])), u = cross(r, f), ty = Math.tan(LAY.fov * PI / 360);
    return { pos, f, r, u, tan: [ty * cssW / cssH, ty], rot: new Float32Array([...r, ...u, ...back]), focus: LAY.dist };
  }
  function vpOf(c, k) { const n = 2, F = 260, a = 1 / (c.tan[0] * k), b = 1 / (c.tan[1] * k), z = (F + n) / (n - F), w = 2 * F * n / (n - F), { r, u, f, pos } = c, tx = -dot(r, pos), ty = -dot(u, pos), tz = dot(f, pos); return new Float32Array([a * r[0], b * u[0], z * -f[0], f[0], a * r[1], b * u[1], z * -f[1], f[1], a * r[2], b * u[2], z * -f[2], f[2], a * tx, b * ty, z * tz + w, -tz]); }

  /* ---------- 拍一张底片 ---------- */
  let shKey = '', curHaze = null;
  function sceneAt(ph) {
    // 离轨时不在空轨上继续压出新谷，归位的最后一程再把纹路交还给时钟。
    if(push){
      const dist=Math.hypot(push.x-push.home[0],push.y-push.home[1]);
      const delta=push.phase-ph;
      ph += (delta-Math.round(delta))*sst(.04,1.2,dist);
    }
    const L = lightAt(S.t.v), b = ballAt(ph), key = L.sun.map((x) => x.toFixed(4)).join() + (L.sunC[0] > 0) + (L.moonC[0] > 0);
    if (key !== shKey) { shKey = key; pass(PR.shadow, T.shadow, { uDom: DOM, uRelief: T.relief.tex, uSun: L.sun, uMoon: L.moon }); }
    return { L, b, ph };
  }
  const uniforms = (sc) => { const { L, b } = sc; return { uDom: DOM, uRelief: T.relief.tex, uN0: T.n0, uN1: T.n1, uShadow: T.shadow.tex, uHorizon: T.horizon.tex, uCaus: T.caus, uPath: T.path.tex, uStk: T.stk ? T.stk.tex : T.n0, uStkD: [...DOM, STK.live ? 1 : 0], uPG: PG, uBend: T.path.f32 ? 1 : 0, uRMax: RMAX,
    uSun: L.sun, uSunC: L.sunC, uSkyC: L.sky, uMoon: L.moon, uMoonC: L.moonC, uBall: b.c, uLampC: L.lampC, uAlb: Q.alb, uSNow: sc.ph * ROAD.tot, uSTot: ROAD.tot, uWind: Q.wind, uDecay: Q.decay, uDb: Q.db, uDc: Q.dc, uTop: Q.dc, uR: Q.R, uReach: L.reach, uLit: L.lit, uGrain: Q.grain, uCrumble: Q.crumble, uGlint: Q.glint }; };
  function shootBegin(sc) { if (sc.L.lampC[0] > 0) pass(PR.horizon, T.horizon, { uDom: DOM, uRelief: T.relief.tex, uEye: add(sc.b.c, [0, 0, .25]), uRMax: RMAX }); }
  // 底片上的一块（像素矩形；不给就是整张）
  function shade(sc, w, h, os, r) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, raw.fb); gl.viewport(0, 0, w, h); gl.enable(gl.SCISSOR_TEST); if (r) gl.scissor(r[0], r[1], r[2], r[3]); else gl.scissor(0, 0, w, h);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
    use(PR.ground, Object.assign(uniforms(sc), { uCam: BASE.pos, uCamRot: BASE.rot, uTan: [BASE.tan[0] * os, BASE.tan[1] * os], uMarg: [1.1, 1.06 + 5 * Math.cos(LAY.pitch * PI / 180) / (LAY.dist * BASE.tan[1] * os)], uVP: vpOf(BASE, os) })); gl.bindVertexArray(grid); gl.drawElements(gl.TRIANGLES, GX * GY * 6, gl.UNSIGNED_SHORT, 0); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST);
  }
  // 同一行里挨着的小块并成一条：少画几次
  const runs = (list) => { const out = []; for (const t of list) { const p = out[out.length - 1]; if (p && p.j === t.j && p.i1 === t.i) { p.i1++; p.r[2] = t.x1 - p.r[0]; } else out.push({ j: t.j, i1: t.i + 1, r: [t.x0, t.y0, t.x1 - t.x0, t.y1 - t.y0] }); } return out.map((o) => o.r); };
  // 冲洗到某张底片上：它上次冲洗之后原片哪几块变过，就洗哪几块（虚化会把块外的颜色带进来，边上多洗一圈）
  function develop(film, w, h, os, dirty) {
    const rt = film.rt, m = Math.ceil(h * .0115) + 2; gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fb); gl.viewport(0, 0, w, h);
    use(PR.dof, { uTex: raw.tex, uPx: [1 / raw.w, 1 / raw.h], uMaxUv: [w / raw.w, h / raw.h], uFocus: BASE.focus, uAper: Q.aper, uRad: h * .0115 });
    if (dirty) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(dirty[0]-m, dirty[1]-m, dirty[2]+2*m, dirty[3]+2*m);
      full(); gl.disable(gl.SCISSOR_TEST);
    } else if (film.epoch !== epoch || !tiles) full(); else { gl.enable(gl.SCISSOR_TEST); for (const r of runs(tiles.filter((t) => t.raw > film.seq))) { gl.scissor(Math.max(0, r[0] - m), Math.max(0, r[1] - m), r[2] + 2 * m, r[3] + 2 * m); full(); } gl.disable(gl.SCISSOR_TEST); }
    film.sx = w / rt.w; film.sy = h / rt.h; film.os = os; film.epoch = epoch; film.seq = seq;
  }

  /* ---------- 哪几块该重拍 ---------- */
  // 平时画面里真在变的只有珠子附近（影子、焦散、刚压出来的沟）；夜里珠光照到的地方也在变，但越远变得越慢。
  // 把底片切成小块，各块按「离珠子多近、照不照得到」决定隔几张重拍一次；正好在沙脊影子边上的（珠子翻脊那几秒这条边走得很快）每张都拍；
  // 其余的只是旧纹在慢慢变浅，轮着来
  let COLS = 10, ROWS = 6, tiles = null, seq = 0, epoch = 0, shot = 0;
  function makeTiles() { const u = Math.sqrt(FW * FH / 66); COLS = clamp(Math.round(FW / u), 4, 18); ROWS = clamp(Math.round(FH / u), 4, 18); tiles = []; for (let j = 0; j < ROWS; j++) for (let i = 0; i < COLS; i++) { const x0 = Math.floor(FW * i / COLS), x1 = Math.floor(FW * (i + 1) / COLS), y0 = Math.floor(FH * j / ROWS), y1 = Math.floor(FH * (j + 1) / ROWS), ps = [[.5, .5], [.15, .25], [.85, .75]].map(([u, v]) => { const nx = ((i + u) / COLS * 2 - 1) * OS, ny = ((j + v) / ROWS * 2 - 1) * OS; return pick((nx + 1) / 2 * cssW, (1 - ny) / 2 * cssH, BASE); }).filter(Boolean); tiles.push({ i, j, x0, x1, y0, y1, ps, last: -99, raw: 0, lit: false, nth: (i * 7 + j * 5) % 24 }); } }
  const filmXY = (p) => { const v = sub(p, BASE.pos), z = Math.max(dot(v, BASE.f), 1); return [(dot(v, BASE.r) / z / BASE.tan[0] / OS + 1) / 2 * FW, (dot(v, BASE.u) / z / BASE.tan[1] / OS + 1) / 2 * FH]; };
  // 珠子自己那一块，和它的影子落到的几块（底片像素的矩形）
  function ballBoxes(sc) {
    const c = sc.b.c, L = sc.L, box = (x, y, r, top) => { const v = [[r, r], [-r, r], [r, -r], [-r, -r]].map(([u, w]) => filmXY([x + u, y + w, relief(x + u, y + w)])); if (top) v.push(filmXY([c[0], c[1], c[2] + 1.4])); const X = v.map((q) => q[0]), Y = v.map((q) => q[1]); return [Math.min(...X) - 8, Math.min(...Y) - 8, Math.max(...X) + 8, Math.max(...Y) + 8]; }, out = [box(c[0], c[1], 2, true)];
    // 影子落在哪要真走过去看：珠子在沙脊上时，影子会一部分搭在近坡、一部分越过沙谷落到对面。球心和球边一圈各追一条光；擦着脊过去的不算挡住，接着往前追
    if (L.sun[2] > 0 && L.lit < 1) { const hl = Math.hypot(L.sun[0], L.sun[1]), sx = -L.sun[1] / hl * Q.R, sy = L.sun[0] / hl * Q.R; for (const [u, h] of RAYS) for (let k = .5, on = false; k < 30; k += .6) { const x = c[0] + sx * u - L.sun[0] * k, y = c[1] + sy * u - L.sun[1] * k, g = c[2] + h * Q.R - L.sun[2] * k - relief(x, y); if (g < .1 && !on) out.push(box(x, y, 2.2)); on = g < .1; if (g < -.45) break; } }
    return out;
  }
  const RAYS = [[0, 0], [0, 1], [0, -1], [0, .5], [0, -.5], [1, 0], [-1, 0], [.7, .7], [-.7, .7], [.7, -.7], [-.7, -.7]];
  let lastBoxes = [];
  function dueRects(sc) {
    if (!tiles) makeTiles(); shot++; const boxes = ballBoxes(sc), lamp = sc.L.lit > 0, c = sc.b.c, eye = c[2] + .5, hit = (t, bs) => bs.some((b) => t.x1 > b[0] && t.x0 < b[2] && t.y1 > b[1] && t.y0 < b[3]), on = [];
    for (const t of tiles) {
      let every = 24; const near = hit(t, boxes) || hit(t, lastBoxes); if (near) every = 1;
      else if (lamp) { let best = 99, edge = false; for (const p of t.ps) { const d = Math.hypot(p[0] - c[0], p[1] - c[1]); if (d > 26) continue; let gap = 9; for (let i = 1; i < 6 && gap > -1; i++) { const k = i / 6; gap = Math.min(gap, lerp(eye, p[2] + .3, k) - relief(lerp(c[0], p[0], k), lerp(c[1], p[1], k))); } if (gap > -.35) best = Math.min(best, d); if (Math.abs(gap) < .55 && d < 18) edge = true; } const lit = best < 99; if (lit !== t.lit) { t.lit = lit; every = 1; } else every = edge ? 1 : lit ? (best < 6 ? 1 : best < 11 ? 2 : 3) : 12; }
      else if (STK.live) every = 4; if (STK.live && every > 2 && now() - STK.last < 12000) every = 2;
      if (shot - t.last >= every || (every === 24 && shot % 24 === t.nth)) { t.last = shot; t.raw = seq + 1; on.push(t); }
    }
    seq++;
    lastBoxes = boxes; return runs(on);
  }
  const now = () => performance.now();

  /* ---------- 手指在沙上划 ---------- */
  const SETTLE_INTERVAL = 110;
  const STK = { dirty: null, scene: null, refresh: 0, live: false, pts: new Map(), segs: [], last: -1e9, faded: 0, ball: null };
  const strokeVAO = gl.createVertexArray(), strokeBuffer = gl.createBuffer();
  gl.bindVertexArray(strokeVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, qb);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, strokeBuffer);
  for (const i of [1, 2]) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 32, (i - 1) * 16);
    gl.vertexAttribDivisor(i, 1);
  }
  function clearSand() {
    resetInput();
    push=null; orientation=[0,0,0,1];
    STK.pts.clear(); STK.segs.length = 0; STK.ball = STK.dirty = null;
    STK.live = false; STK.last = -1e9;
    if (T?.stk) { freeRT(T.stk); T.stk = null; }
    force = true; wake();
  }
  function strokeStep(now, sc) {
    if (!STK.live && !STK.segs.length) return;
    if (!T.stk) {
      T.stk = mkRT(1536, 1536, gl.RGBA16F);
      if (!T.stk.ok) { freeRT(T.stk); T.stk = null; STK.segs.length = 0; return; }
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    }
    const t = T.stk;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0, 0, t.w, t.h);
    if (now - STK.last >= 45000 && !STK.segs.length) {
      STK.live = false; STK.ball = null;
      freeRT(T.stk); T.stk = null;
      return;
    }
    gl.enable(gl.BLEND);
    // 以实际经过的时间计风蚀。隔一小段时间再更新半精度贴图，慢放、降帧和后台恢复时不积误差。
    if (!STK.live) STK.faded = now;
    if (now - STK.faded >= SETTLE_INTERVAL) {
      const k = Math.exp(-(now - STK.faded) / 7400), fall = Math.exp(-(now - STK.faded) / 320);
      STK.faded = now;
      gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR); gl.blendColor(k, k, fall, fall);
      use(PR.stroke, { uSD: [0, 0, 1] });
      gl.vertexAttrib4f(1, -1, 0, 1, 0); gl.vertexAttrib4f(2, 1, 1, 0, 0);
      full();
    }
    use(PR.stroke, { uSD: DOM });
    if (STK.segs.length) {
      gl.blendEquation(gl.MAX);
      gl.bindVertexArray(strokeVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, strokeBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(STK.segs), gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, STK.segs.length / 8);
      gl.blendEquation(gl.FUNC_ADD);
      STK.live = true; STK.last = now; STK.segs.length = 0;
    }
    // 只抹掉珠子实际碾过的一段。珠心会随斜坡法线倾斜，接触点才是路径中心。
    if (push?.trail) {
      STK.ball=sc.b.foot;
      gl.disable(gl.BLEND);
      return;
    }
    const c = sc.b.foot, p = STK.ball || c;
    // 用接触区的剩余高度上限压平，而不是每帧乘透明度，静止不动也不会越擦越宽。
    gl.blendEquation(gl.MIN);
    const near = Math.hypot(c[0]-p[0], c[1]-p[1]) < 3 ? p : c;
    gl.vertexAttrib4f(1, near[0], near[1], c[0], c[1]);
    gl.vertexAttrib4f(2, .53, .53, 0, 0);
    full();
    gl.blendEquation(gl.FUNC_ADD);
    STK.ball = c;
    gl.disable(gl.BLEND);
  }
  // 屏幕上一点 → 沙面上一点
  function pick(x, y, cam) { const c = cam || camNow || BASE, d = norm(add(add(mul(c.r, (x / cssW * 2 - 1) * c.tan[0]), mul(c.u, (1 - y / cssH * 2) * c.tan[1])), c.f)); if (d[2] > -.03) return null; let t = (6 - c.pos[2]) / d[2], pt = t; for (let i = 0; i < 90; i++) { const p = add(c.pos, mul(d, t)), g = p[2] - relief(p[0], p[1]); if (g < .01) { let a = pt, b = t; for (let k = 0; k < 8; k++) { const m = (a + b) / 2, q = add(c.pos, mul(d, m)); if (q[2] < relief(q[0], q[1])) b = m; else a = m; } return add(c.pos, mul(d, b)); } pt = t; t += clamp(g * .7, .05, 1.5); } return null; }
  // 屏幕空间先沿轨迹补点再投到地面。直接连两次射线命中点会切穿山脊，
  // 快划时两个命中点可能相距半屏，不能按世界距离一刀丢掉整段。
  function imprint(g, x, y, weight) {
    const hit = pick(x, y), a = g.hit;
    g.hit = hit;
    if (!hit) return;
    const d = a ? Math.hypot(hit[0] - a[0], hit[1] - a[1]) : Infinity;
    if (d < .006) { g.hit = a; return; }
    if (d > 4) { g.run = 0; g.r = .30; g.k = .22; return; }
    g.run += d;
    // 指腹先压进沙里。深度随路程连续变化，不随系统投递了多少个事件而变化。
    const push = sst(0, 1.1, g.run);
    const s = 1 - Math.exp(-d / 1.35);
    g.load += (weight - g.load) * s;
    const r = lerp(.30, .55 * (.76 + .24*g.load), push);
    const k = lerp(.22, .38 + .62*g.load, push);
    // 光圈与深度在不同尺寸下不同，按接触点在主镜头里的实际像素半径留出余量。
    const [u,v] = filmXY(hit);
    const pad = 1.3 * FH / (Math.max(2,dot(sub(hit,BASE.pos),BASE.f)) * BASE.tan[1] * OS) + 6;
    const box = STK.dirty || (STK.dirty = [FW,FH,0,0]);
    box[0] = Math.min(box[0], Math.floor(u-pad)); box[1] = Math.min(box[1], Math.floor(v-pad));
    box[2] = Math.max(box[2], Math.ceil(u+pad)); box[3] = Math.max(box[3], Math.ceil(v+pad));
    STK.segs.push(a[0], a[1], hit[0], hit[1], g.r, r, g.k, k);
    g.r = r; g.k = k;
    STK.last = performance.now();
  }
  function trace(g, x, y, weight) {
    const ax = g.ax, ay = g.ay, bx = g.x, by = g.y;
    const span = Math.hypot(bx - ax, by - ay) + Math.hypot(x - bx, y - by);
    const n = Math.max(1, Math.ceil(span / clamp(cssH / 132, 3, 9)));
    for (let i = 1; i <= n; i++) {
      const t = i / n, a = 1 - t;
      imprint(g, a*a*ax + 2*a*t*bx + t*t*x, a*a*ay + 2*a*t*by + t*t*y, weight);
    }
    g.ax = x; g.ay = y;
  }
  function stroke(id, x, y, down, stamp = performance.now(), pressure = 0) {
    if (!running || paused || !Number.isFinite(x + y) || x < -24 || y < -24 || x > cssW + 24 || y > cssH + 24) {
      STK.pts.delete(id); return;
    }
    const g = STK.pts.get(id);
    if (down || !g) {
      STK.pts.set(id, { x, y, ax: x, ay: y, stamp, hit: pick(x, y), run: 0, r: .30, k: .22, load: 1, weight: 1, moved: false });
      return;
    }
    const d = Math.hypot(x - g.x, y - g.y);
    // 正式主页向下拉会打开命令面板，留出它识别方向的起手距离。
    const threshold = !alone && String(id).startsWith('t') ? 9 : 1.8;
    if (d < (g.moved ? .75 : threshold)) return;
    const dt = stamp - g.stamp, speed = dt > .5 ? d / dt : 0;
    // 轻扫浅些、慢划饱满些。圆角只借走最后几像素，密采样不滞后，稀采样不截断。
    g.weight = clamp(1.05 - .46*sst(.18, 2.8, speed) + (pressure > 0 ? (pressure-.5)*.36 : 0), .54, 1.14);
    const back = Math.min(.5, 3.5/d);
    trace(g, lerp(x, g.x, back), lerp(y, g.y, back), g.weight);
    g.x = x; g.y = y; g.stamp = stamp; g.moved = true;
  }
  function endStroke(id, x, y, stamp) {
    const g = STK.pts.get(id);
    if (!g) return;
    if (Number.isFinite(x + y)) stroke(id, x, y, false, stamp);
    if (g.moved && STK.pts.has(id)) trace(g, g.x, g.y, g.weight);
    STK.pts.delete(id); wake();
  }

  /* ---------- 出帧 ---------- */
  // show：正在放的两张底片（a → b，t0 → t1）；job：正在拍的下一张。天色在动、手指在划、刚换尺寸时直接逐帧拍，不排队
  let show = null, job = null, force = true, camNow = null, first = true, running = false, raf = 0, timer = 0, fullRaw = false, area = 0, lastNow = 0, lastDraw = 0, bootT = 0, frames = 0, fpsT = 0, fps = 0, slowN = 0, perfN = 0, skipPerf = 12, vs = 1000 / 60, shots = 0;
  const intro = (() => { try { const w = window.parent !== window ? window.parent : window; return w.__bootIntro || null; } catch { return null; } })();
  const GAP = () => (coarse ? 260 : S.t.v > .26 ? 150 : 220);     // 隔多久拍一张
  const isLive = (now) => movingBead() || S.t.moving || force || S.lapse !== 0 || now - STK.last < 260 || STK.pts.size > 0 && now - STK.last < 900 || (intro && intro.active) || sizing > 0;
  const freeFilm = () => films.find((f) => (!show || (f !== show.a && f !== show.b)) && (!job || f !== job.film));

  // 保留手指以外的高清底片。每一笔的第一帧和风蚀更新时同步整张，
  // 其余帧只更新划过的矩形；这样抬手那一帧也没有从低清切回高清的跳变。
  function shootNow(ms, zoom) {
    const now = performance.now(), box = STK.dirty;
    STK.dirty = null;
    const handOnly = !movingBead() && !force && !sizing && !S.t.moving && !S.lapse && !(intro && intro.active);
    // 风蚀会改变整张纹理，不能只刷新手指附近；局部帧必须沿用与地平线贴图配套的光源位置。
    const fresh = now - STK.refresh < SETTLE_INTERVAL && (!STK.live || now - STK.faded < SETTLE_INTERVAL);
    if (handOnly && fresh && STK.scene && fullRaw && show && show.a === show.b && !job) {
      if (!box) return;
      const rect = [box[0], box[1], box[2]-box[0], box[3]-box[1]];
      const sc = STK.scene;
      prof('strokes', () => strokeStep(now, sc));
      prof('ground', () => shade(sc, FW, FH, OS, rect));
      prof('dof', () => develop(show.a, FW, FH, OS, rect));
      // 下次切回轮换底片前，其余两张也要认出这一次的局部改动。
      for (const f of films) if (f !== show.a) f.epoch = -1;
      shots++;
      return;
    }
    STK.refresh = now;
    // 按下时不预先降档，避免整片沙子忽然变糊。连续掉帧后才启用动态画质。
    const sc = sceneAt(phaseAt(ms)), os = zoom < 1 ? OS / zoom : OS;
    const k = S.t.moving || (movingBead() && liveCap < 1) || intro?.active ? liveK : 1;
    const w = Math.max(8, Math.round(FW * k)), h = Math.max(8, Math.round(FH * k));
    const f = show ? show.a : films[0]; epoch++; f.epoch = -1;
    STK.scene = sc;
    prof('strokes', () => strokeStep(now, sc)); prof('horizon', () => shootBegin(sc)); prof('ground', () => shade(sc, w, h, os)); prof('dof', () => develop(f, w, h, os)); show = { a: f, b: f, t0: 0, t1: 1 }; job = null; shots++;
    fullRaw = k === 1 && os === OS; seq++; if (tiles) for (const t of tiles) { t.last = shot; t.raw = seq; } f.seq = seq;
  }
  // 拍下一张：分几帧做完，每帧只做一小份
  function shootStep(now, ms) {
    if (!job) {
      const film = freeFilm(), at = (show.t1 > now ? show.t1 : now) + GAP(), sc = sceneAt(phaseAt(ms + at - now)); if (!fullRaw) { epoch++; fullRaw = true; tiles = null; lastBoxes = []; }
      job = { film, at, sc, q: dueRects(sc), done: false }; prof('strokes', () => strokeStep(now, sc)); prof('horizon', () => shootBegin(sc)); area += job.q.reduce((a, r) => a + r[2] * r[3], 0) / (FW * FH); return;
    }
    if (job.q.length) { const j = job; let a = 0; prof('ground', () => { while (j.q.length && (a === 0 || a + j.q[0][2] * j.q[0][3] < FW * FH * (coarse ? .2 : .5))) { const r = j.q.shift(); a += r[2] * r[3]; shade(j.sc, FW, FH, OS, r); } }); }
    else if (!job.done) { const j = job; prof('dof', () => develop(j.film, FW, FH, OS)); job.done = true; shots++; }
    if (job.done && now >= show.t1) { show = { a: show.b, b: job.film, t0: now, t1: Math.max(job.at, now + 90) }; job = null; }
  }
  function draw(now, ms) {
    const cam = intro && intro.active ? intro.cam : null; let zoom = [0, 0, 1]; if (cam) zoom = [cam.cx / cssW * 2 - 1, 1 - cam.cy / cssH * 2, 2.4 / (2.4 + cam.Z * (1 - cam.e))];
    const moved = Math.abs(S.ptr.x) + Math.abs(S.ptr.y) > .002;
    const c = moved ? cameraAt(S.ptr.x * S.amp, S.ptr.y * S.amp) : BASE;
    camNow=c;
    advancePush(now,ms,c);
    if (isLive(now) || !show) { shootNow(ms, zoom[2]); force = false; } else shootStep(now, ms);
    const sc = { L: lightAt(S.t.v), b: ballAt(phaseAt(ms)), ph: phaseAt(ms) }, L = sc.L;
    lastBead={...projectBead(sc.b,c),pose:sc.b,home:push?projectBead(railAt(sc.ph),c):null};
    const haze = mul(L.sky, lerp(1.15, .4, L.night)), hazeD = lerp(.010, .020, L.night), bv = sub(sc.b.c, c.pos), bz = dot(bv, c.f), br = Q.R / bz / c.tan[1], dist = len(bv);
    // 珠子被沙丘挡住多少：光晕跟着弱
    let see = 1; const back = norm(mul(bv, -1)); for (let d = .8; d < 22; d += .8) { const p = add(sc.b.c, mul(back, d)); see = Math.min(see, clamp((p[2] - relief(p[0], p[1])) / (Q.R * 1.4) + .5, 0, 1)); }
    let sunOn = 0; if (L.sun[2] > 0) { sunOn = 1; const hl = Math.hypot(L.sun[0], L.sun[1]); for (let d = .6; d < 30; d += .5) sunOn = Math.min(sunOn, clamp((sc.b.c[2] + d * L.sun[2] / hl - relief(sc.b.c[0] + d * L.sun[0] / hl, sc.b.c[1] + d * L.sun[1] / hl)) / (Q.R * 1.6) + .5, 0, 1)); }
    const f = show.a === show.b ? 0 : clamp((now - show.t0) / (show.t1 - show.t0), 0, 1), A = show.a, B = show.b;
    // 与沙面用同一个投影中心，先在未推镜的坐标中合成，再由出片层统一推镜。
    const center = [dot(bv, c.r) / bz / c.tan[0], dot(bv, c.u) / bz / c.tan[1]];
    const half = 1.50 * br, rect = [...center, half * cssH / cssW, half];
    const blur = clamp(Math.abs(1 - BASE.focus / dist)*Q.aper - .10, 0, 1) * .0115 / half;
    const film = { uLA: [A.sx,A.sy,A.os,0], uLB: [B.sx,B.sy,B.os,0], uC0: BASE.pos, uR0: BASE.rot, uTan: BASE.tan, uMix: f, uRect: rect };
    gl.disable(gl.BLEND);
    prof('ball', () => pass(PR.ball,T.bead,{
      ...film, uFilmA: A.rt.tex, uFilmB: B.rt.tex, uDom: DOM, uRelief: T.relief.tex,
      uCam: c.pos, uCamRot: c.rot, uRoll: sc.b.roll, uBall: sc.b.c, uAxis: sc.b.axis,
      uR: Q.R, uSun: L.sun, uSunC: L.sunC, uSkyC: L.sky, uMoon: L.moon, uMoonC: L.moonC,
      uLit: L.lit, uLamp: Q.lamp, uSunOn: sunOn, uPix: H * br * .5,
    }));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
    prof('out', () => {
      use(PR.out,{ ...film, uA:A.rt.tex, uB:B.rt.tex, uBead:T.bead.tex, uBlur: Math.min(.139,blur), uDepth:dist,
        uMoved:moved?1:0, uFocus:BASE.focus, uHazeD:hazeD, uAspect:cssW/cssH, uC1:c.pos, uR1:c.rot, uHaze:haze, uZoom:zoom,
        uGlow:center, uGlowR:br, uGlowC:mul(Q.lamp,L.lit*.105*Q.halo*see), uExp:L.exp });
      full();
    });
  }

  /* ---------- 循环：不出帧的 vsync 不进来 ---------- */
  function wantFps(now) { if (intro && intro.active) return 240; const p = S.ptr, act = isLive(now) || Math.hypot(p.vx, p.vy) > .002 || now - p.last < 900 || now - bootT < 1200; return Math.min(act || !S.eco ? (coarse ? 60 : 120) : 30, hostFps); }
  function plan() { if (!running || paused || raf || timer) return; const now = performance.now(), wait = 1000 / wantFps(now) - (now - lastDraw) - vs * 1.2; if (wait > vs) timer = setTimeout(() => { timer = 0; if (running && !paused && !raf) raf = requestAnimationFrame(tick); }, wait); else { raf = requestAnimationFrame(tick); chained = true; } }
  const wake = () => { if (timer) { clearTimeout(timer); timer = 0; } plan(); };
  function advance(now) {
    const dt = clamp((now - lastNow) / 1000, 0, .1); lastNow = now; const k = S.slow ? .2 : 1; S.t.update(dt * k); S.shift += dt * S.lapse; const dk = S.t.v > .5; if (dk !== wasDark) { wasDark = dk; try { if (window.onthemecross) window.onthemecross(dk); } catch {} }
    const p = S.ptr, w = 4.2, tx = S.parallax ? p.tx : 0, ty = S.parallax ? p.ty : 0; let n = Math.max(1, Math.ceil(dt / .012)); for (let i = 0; i < n; i++) { const h = dt / n; p.vx += (w * w * (tx - p.x) - 2 * w * p.vx) * h; p.vy += (w * w * (ty - p.y) - 2 * w * p.vy) * h; p.x += p.vx * h; p.y += p.vy * h; } if (Math.abs(p.x) + Math.abs(p.y) + Math.abs(p.vx) + Math.abs(p.vy) < 1e-4 && !tx && !ty) p.x = p.y = p.vx = p.vy = 0;
  }
  // vsync 间隔从相邻两次 RAF 量（60 / 90 / 120Hz 都可能，也可能中途切换），取中位数，偶尔掉一帧不带偏
  const vsW = []; let lastRaf = 0, chained = false; const seeRaf = (ts) => { const d = ts - lastRaf; lastRaf = ts; if (chained && d > 2 && d < 60) { vsW.push(d); if (vsW.length > 9) vsW.shift(); vs = vsW.slice().sort((a, b) => a - b)[vsW.length >> 1]; } };
  function tick(ts) { raf = 0; seeRaf(ts); chained = false; if (!running || paused) return; try { const now = performance.now(), cap = wantFps(now); if (now - lastDraw >= 1000 / cap - vs * .6) render(now); } finally { plan(); } }
  function render(now) {
    const gap = now - lastDraw; if (gap > 700) force = true;     // 从后台回来：手上的底片是老的，珠子已经走远了，当场重拍
    // 逐帧拍的时候跟不上：先降这种时候的分辨率，再不行整体降一档；跟得上就慢慢升回来，不超过上次跟不上的那一级。
    // 要在画之前降：改画布尺寸会清空它，画完再改，这一帧交出去就是黑的。宿主限了帧（失焦 20 帧）时间隔本来就长，不算
    const live = isLive(now); if (live && wasLive && !STK.pts.size && !sizing && gap < 700 && wantFps(now) >= 60 && skipPerf-- <= 0) {
      perfN++; if (gap > 22.5) slowN++; if (perfN >= 14) { if (slowN >= 8) { if (liveK > .42) { liveCap = liveK * .95; liveK = Math.max(.42, liveK * .82); } else if (dynK > .6) { dynK *= .86; resize(true); } skipPerf = 4; } else if (!slowN && liveK < liveCap) liveK = Math.min(liveCap, liveK * 1.12); perfN = slowN = 0; }
    }
    wasLive = live; advance(now); draw(now, Date.now()); lastDraw = now;
    try { if (window.__fluxFrame) window.__fluxFrame(); } catch {}
    frames++; if (now - fpsT > 1000) { fps = frames * 1000 / (now - fpsT); frames = 0; fpsT = now; } if (first) { first = false; if (intro) intro.ready = true; if (opt.onFirstFrame) opt.onFirstFrame(); }
  }
  // 各步的 GPU 时间（?prof=1）
  const TQ = opt.prof ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null, PF = {}; const qs = [];
  function prof(name, fn) { if (!TQ) return fn(); const q = gl.createQuery(); gl.beginQuery(TQ.TIME_ELAPSED_EXT, q); fn(); gl.endQuery(TQ.TIME_ELAPSED_EXT); qs.push([name, q]); while (qs.length && gl.getQueryParameter(qs[0][1], gl.QUERY_RESULT_AVAILABLE)) { const [k, x] = qs.shift(), ms = gl.getQueryParameter(x, gl.QUERY_RESULT) / 1e6; gl.deleteQuery(x); (PF[k] = PF[k] || []).push(ms); if (PF[k].length > 240) PF[k].shift(); } }

  /* ---------- 输入 ---------- */
  // 陀螺仪放在桌上不动时送来的一直是同一个值：目标真挪了才算在动
  const tilt = (x, y) => { x = clamp(+x || 0, -1.2, 1.2); y = clamp(+y || 0, -1.2, 1.2); if (Math.abs(x - S.ptr.tx) > .004 || Math.abs(y - S.ptr.ty) > .004) { S.ptr.last = performance.now(); S.ptr.tx = x; S.ptr.ty = y; wake(); } };
  const alone = !!opt.self || (() => { try { return parent === window; } catch { return true; } })(), src = alone ? window : (() => { try { return parent; } catch { return null; } })();
  // 主页中的壁纸不收事件，所以在父窗口监听，控件上起手的动作仍由控件处理。
  const BUSY = 'button,a,input,textarea,select,label,[role="button"],[role="dialog"],[role="menu"],[role="toolbar"],[contenteditable]';
  // 事件来自父窗口时按 iframe 的显示矩形还原壁纸坐标，主页变形中也用同一套比例。
  const projectTouch = e => {
    const r = (alone ? canvas : window.frameElement).getBoundingClientRect();
    return [(e.clientX-r.left)*cssW/(r.width||1),(e.clientY-r.top)*cssH/(r.height||1)];
  };
  const free = e => {
    try {
      const t=e.target;
      if(!alone && t?.hasAttribute?.('data-wallpaper-preview')) return true;
      if(!alone && !window.frameElement.parentElement.contains(t)) return false;
      return !(t && t.closest && t.closest(BUSY));
    } catch { return false; }
  };
  function put(id,e,down,ts) {
    if(!running || paused) return;
    const [x,y]=projectTouch(e);
    if(push?.owner===id) { if(!down) movePush(x,y); return; }
    if(down){
      if(x<0 || y<0 || x>cssW || y>cssH) return;
      if(beginPush(id,x,y,id.startsWith('t'))) return;
    } else {
      const g=STK.pts.get(id);
      if(!g) return;
      // 用整段和圆的最近距离检测擦碰，避免两次触摸采样刚好跨过珠子。
      if(lastBead && push?.owner==null){
        const {x:bx,y:by,r}=lastBead;
        const dx=x-g.x,dy=y-g.y;
        const a=clamp(((bx-g.x)*dx+(by-g.y)*dy)/Math.max(.0001,dx*dx+dy*dy),0,1);
        const u=g.x+dx*a,v=g.y+dy*a;
        if(Math.hypot(u-bx,v-by)<r+2 && beginPush(id,u,v,id.startsWith('t'))){ movePush(x,y); return; }
      }
    }
    stroke(id,x,y,down,ts,e.pressure||e.force||0);
    wake();
  }
  const pointerId = e => 'p'+e.pointerId;
  // 光标穿过珠子时沿首次接触的法线给一次冲量。停在珠子上准备按住时不提前把它推远。
  function brush(e) {
    if (!running || paused || !lastBead || e.pointerType!=='mouse' || !free(e)) { hoverPoint=null; return; }
    const [x,y]=projectTouch(e), t=e.timeStamp, prev=hoverPoint;
    hoverPoint={x,y,t};
    const b=lastBead;
    if(alone) canvas.style.cursor=Math.hypot(x-b.x,y-b.y)<b.r+2?'grab':'';
    if(!prev || reduced || push || t-prev.t>160) return;
    const from=prev.entry || prev;
    if(t-from.t>210) return;
    if(Math.hypot(x-b.x,y-b.y)<=b.r){
      if(Math.hypot(from.x-b.x,from.y-b.y)>b.r) hoverPoint.entry=from;
      return;
    }
    const dx=x-from.x, dy=y-from.y, d=Math.hypot(dx,dy);
    const speed=d/Math.max(3,t-from.t);
    if(speed<.055 || d<.25 || d>Math.max(124,cssW*.35)) return;
    const px=b.x-from.x, py=b.y-from.y;
    if(Math.hypot(px,py)<=b.r) return;
    const along=(dx*px+dy*py)/d, off=(dx*py-dy*px)/d;
    const half=Math.sqrt(Math.max(0,b.r*b.r-off*off)), near=along-half;
    if(half<.1*b.r || near<0 || near>d) return;
    const ux=(px-near*dx/d)/b.r, uy=(py-near*dy/d)/b.r;
    const target=targetFoot(b.x+ux*b.r,b.y+uy*b.r,camNow);
    if(!target || !beginPush('hover',b.x,b.y,false)) return;
    const wx=target[0]-push.x, wy=target[1]-push.y;
    const impulse=(6+17*sst(.06,1.6,speed))*half/b.r;
    const k=impulse/Math.max(.1,Math.hypot(wx,wy));
    push.vx=wx*k; push.vy=wy*k;
    releasePush('hover');
  }
  function endInput(id,e,cancelled=false) {
    // 很快的一拨可能只有按下和松开两个点，最后这一段也要扫过球面。
    if(!cancelled && STK.pts.has(id)) put(id,e,false,e.timeStamp);
    if(push?.owner===id) {
      if(!cancelled) movePush(...projectTouch(e));
      releasePush(id,cancelled);
    } else if(cancelled) STK.pts.delete(id);
    else if(STK.pts.has(id)) endStroke(id,...projectTouch(e),e.timeStamp);
  }
  const onDown=e=>{
    hoverPoint=null;
    if(e.pointerType==='touch' || e.button!==0 || !free(e)) return;
    put(pointerId(e),e,true,e.timeStamp);
    if(push?.owner===pointerId(e)) {
      try { e.target.setPointerCapture(e.pointerId); } catch {}
    }
  };
  const onUp=e=>{
    if(e.pointerType!=='touch') endInput(pointerId(e),e,e.type!=='pointerup');
  };
  const onMove=e=>{
    if(e.pointerType==='touch') return;
    const id=pointerId(e);
    if(alone && push?.owner!==id) tilt(e.clientX/innerWidth*2-1,e.clientY/innerHeight*2-1);
    if(!(e.buttons&1)) {
      endInput(id,e,true);
      brush(e);
      return;
    }
    if(!STK.pts.has(id) && push?.owner!==id) return;
    for(const v of e.getCoalescedEvents?.()||[]) put(id,v,false,v.timeStamp);
    put(id,e,false,e.timeStamp);
  };
  // 只在按中珠子的这一指起手时保留竖向拖动。其余空白处的下拉和所有控件仍归主页。
  function catchContact(e) {
    if(e.touches.length!==1 || !lastBead || !free(e)) return;
    const t=e.changedTouches[0];
    if(t && beginPush('t'+t.identifier,...projectTouch(t),true)) e.stopPropagation();
  }
  function onTouch(e) {
    for(const t of e.changedTouches){
      const id='t'+t.identifier;
      if(e.type==='touchcancel' || (!alone && e.defaultPrevented)) endInput(id,t,true);
      else if(e.type==='touchend') endInput(id,t);
      else if(e.type==='touchstart'){
        if(STK.pts.size<5 && free(t)) put(id,t,true,e.timeStamp);
      }else put(id,t,false,e.timeStamp);
    }
    const live=new Set(Array.from(e.touches,t=>'t'+t.identifier));
    for(const id of STK.pts.keys()) if(id.startsWith?.('t') && !live.has(id)) STK.pts.delete(id);
    const owner=push?.owner;
    if(owner?.startsWith('t') && !live.has(owner)) releasePush(owner,true);
  }
  function resetInput() {
    hoverPoint=null; STK.pts.clear();
    if(push?.owner!=null) releasePush(push.owner,true);
    if(alone) canvas.style.cursor='';
  }
  const leave=e=>{
    if(e.pointerType==='touch') return;
    hoverPoint=null; endInput(pointerId(e),e,true);
    if(alone) tilt(0,0);
  };
  const EV = [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['lostpointercapture', onUp],
    ['touchstart', onTouch], ['touchmove', onTouch], ['touchend', onTouch], ['touchcancel', onTouch], ['blur', resetInput]];
  // 正式主页先接管下拉等手势。等事件冒泡后再判断，壁纸不拦截页面的触摸。
  const EO = { passive: true, capture: alone };
  function detach() {
    try {
      for (const [k, f] of EV) src.removeEventListener(k, f, EO);
      src.removeEventListener('touchstart',catchContact,true);
      src.document.removeEventListener('pointerleave', leave);
    } catch {}
    window.removeEventListener('pagehide', detach);
    resetInput();
  }
  if (src && opt.input !== false) {
    try {
      for (const [k, f] of EV) src.addEventListener(k, f, EO);
      if(!alone) src.addEventListener('touchstart',catchContact,{passive:true,capture:true});
      src.document.addEventListener('pointerleave', leave);
      window.addEventListener('pagehide', detach);
    } catch { detach(); }
  }
  if (alone) S.parallax = true;

  // 尺寸变了当场补画一帧：改画布宽高会清空它，等下一个 RAF 就会闪一帧底色
  const paintNow = () => { const now = performance.now(); lastNow = now; draw(now, Date.now()); lastDraw = now; try { if (window.__fluxFrame) window.__fluxFrame(); } catch {} };
  const ro = new ResizeObserver((es) => {
    if (!running) return; const b = es[es.length - 1]?.contentRect; if (b && (b.width < 2 || b.height < 2)) return;     // 宿主把主页藏起来时量出来是 0：别跟着缩，露面时原样就在
    if (Math.abs(b.width - cssW) < .5 && Math.abs(b.height - cssH) < .5) return; clearTimeout(settleT); settleT = setTimeout(() => { sizing = 0; if (!running) return; resize(true); paintNow(); if (!paused) wake(); }, 200);
    resize(false); sizing++; paintNow(); if (!paused) wake();
  });
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); running = false; cancelAnimationFrame(raf); clearTimeout(timer); }); canvas.addEventListener('webglcontextrestored', () => location.reload());

  const api = {
    S, Q, setTheme(m, o) { setTheme(m, o); wake(); }, setSky(t, o) { setSky(t, o); wake(); }, scrub(t, up) { scrub(t, up); wake(); }, tilt, stroke, endStroke, clearSand, wake,
    get bead() {
      if(!lastBead) return null;
      const {x,y,r,home}=lastBead;
      return {x,y,r,homeX:home?.x??x,homeY:home?.y??y,mode:push ? push.owner!=null ? 'held':'return' : 'rail'};
    },
    get dark() { return S.t.v > .5; }, get progress() { return S.t.v; }, get stats() { return { fps: +fps.toFixed(1), W, H, film: [FW, FH], liveK: +liveK.toFixed(2), dynK: +dynK.toFixed(2), shots, area: +(area / Math.max(shots, 1)).toFixed(3), float: FLOAT, live: isLive(performance.now()) }; }, get road() { return ROAD; }, get layout() { return LAY; },
    prof() { const o = {}; for (const k in PF) { const a = PF[k].slice().sort((x, y) => x - y); o[k] = [+a[a.length >> 1].toFixed(2), +a[Math.floor(a.length * .95)].toFixed(2), a.length]; } return o; },
    setParallax(on, amp) { S.parallax = !!on; if (amp != null) { const was = S.amp; S.amp = clamp(+amp || 0, 0, 2); if (running && Math.max(was, 1) !== Math.max(S.amp, 1)) { clearTimeout(ampT); ampT = setTimeout(() => { if (!running) return; resize(true); paintNow(); wake(); }, 260); } } if (!on) S.ptr.tx = S.ptr.ty = 0; S.ptr.last = performance.now(); wake(); },
    setFps(v) { v = Number(v); hostFps = v > 0 ? v : Infinity; const p = hostFps <= 1; if (p === paused) { wake(); return; } paused = p; if (paused) { resetInput(); push=null; lastBead=null; STK.ball=null; } if (!running) return; cancelAnimationFrame(raf); raf = 0; clearTimeout(timer); timer = 0; if (!p) { lastNow = performance.now(); force = true; render(lastNow); plan(); } },
    set(o) { for (const k of ['slow', 'eco', 'shift', 'lapse', 'fix']) if (k in o) S[k] = o[k]; if ('quality' in o && o.quality !== S.quality) { S.quality = o.quality; dynK = liveK = liveCap = 1; if (running) resize(true); } if (o.look) { Object.assign(Q, o.look); shKey = ''; } if (o.layout !== undefined) { opt.layout = o.layout; if (running) resize(true); } force = true; wake(); },
    snap() { gl.finish(); },
    // 核对用：分块渐变出来的这一帧，和同一刻整张重拍的一帧差多少（0..255）
    check() { const ms = Date.now(), n = performance.now(), px = () => { const a = new Uint8Array(W * H * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; }; draw(n, ms); const A = px(), keep = [show, job, fullRaw]; force = true; const k = liveK; liveK = 1; draw(n, ms); liveK = k; const B = px(); let sum = 0, mx = 0, big = 0, at = 0, x0 = W, x1 = 0, y0 = H, y1 = 0; for (let i = 0; i < A.length; i += 4) { const d = Math.abs(A[i] - B[i]); sum += d; if (d > mx) { mx = d; at = i / 4; } if (d > 6) { big++; const x = (i / 4) % W, y = H - 1 - ((i / 4 / W) | 0); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } } wake(); return { mean: +(sum / (W * H)).toFixed(3), max: mx, at: [at % W, H - 1 - Math.floor(at / W)], over6: +(big / (W * H) * 100).toFixed(3) + '%', box: big ? [x0, y0, x1, y1] : null }; }, destroy() { disposed = true; detach(); clearTimeout(ampT); clearTimeout(settleT); running = false; cancelAnimationFrame(raf); clearTimeout(timer); ro.disconnect(); },
  };

  let disposed = false;
  const list = Object.values(PR), t0 = performance.now();
  (function boot() {
    if (disposed) return;
    if (PAR && !list.every((p) => gl.getProgramParameter(p.p, PAR.COMPLETION_STATUS_KHR))) { requestAnimationFrame(boot); return; }
    try { list.forEach(finish); makeStatics(); } catch (e) { fail(String(e.message || e)); return; }
    api.compileMs = Math.round(performance.now() - t0); running = true; bootT = lastNow = performance.now(); resize(true); render(performance.now()); ro.observe(document.documentElement); plan();
  })();
  return api;
}

/* ================================================================
   挂到页面上
   ================================================================ */
window.MoonwalkEngine = { create, LOOK, LAYOUTS, layoutAt, PERIOD };
const canvas = document.getElementById('canvas');
if (!canvas || window.__moonwalkManual) return;
const q = new URLSearchParams(location.search);
const host = (() => { try { return parent !== window ? parent : null; } catch { return null; } })();
const ask = (k) => { try { return host && host[k] ? host[k]() : null; } catch { return null; } };
let theme = q.get('theme'); if (theme !== 'light' && theme !== 'dark') theme = ask('__wpTheme'); if (theme !== 'light' && theme !== 'dark') theme = 'light';
let sky = !q.has('theme') && !q.has('t') ? ask('__wpSky') : null; if (sky && isFinite(sky.t)) theme = sky.t > .5 ? 'dark' : 'light'; else sky = null;
// 第一帧出来之前露出的是这一页的底色：按主题铺成和画面接近的颜色，不闪黑也不闪白
document.documentElement.style.background = document.body.style.background = { light: '#c9ccd0', dark: '#0c0f14' }[theme];
let booting = false; try { booting = !!(host && host.__bootIntro && host.__bootIntro.active); } catch {}
if (booting) canvas.style.transition = 'none';
const json = (k) => { try { return JSON.parse(q.get(k)); } catch { return null; } };
// 没有 WebGL2 或着色器初始化失败时，让宿主已铺好的同主题壁纸接替。
// 异步编译失败也要撤销输入监听与换场接口，避免在静态背景上等待过半回调。
let wp, failed = false;
function revealStill() {
  failed = true;
  wp?.destroy();
  window.dualWallpaper = null;
  window.wallpaperPropertyListener = { applyUserProperties() {}, applyGeneralProperties() {} };
  if (!host) return;
  // Chromium 在深色宿主下会把只声明浅色的透明 iframe 画成白色。允许跟随宿主，切换明暗后也能透出底图。
  document.documentElement.style.colorScheme = 'light dark';
  document.documentElement.style.background = document.body.style.background = 'transparent';
  try { if (host.__bootIntro?.active) host.__bootIntro.ready = true; } catch {}
}
try {
  wp = create(canvas, { onFirstFrame() { canvas.style.opacity = '1'; }, onFail: revealStill,
    prof: q.get('prof') === '1', look: json('look'), layout: json('layout') });
} catch (e) { console.warn('[走月]', e); revealStill(); }
if (failed) wp?.destroy();
else if (wp) {
  wp.setTheme(theme, { instant: true }); if (sky) wp.setSky(sky.t, { up: sky.up, instant: true });
  if (q.has('t')) wp.scrub(Number(q.get('t')), q.get('up') !== '0'); if (q.has('s')) wp.set({ fix: Number(q.get('s')) }); if (q.has('q')) wp.set({ quality: clamp(Number(q.get('q')) | 0, 0, 2) });
  window.dualWallpaper = wp;
  window.wallpaperPropertyListener = { applyUserProperties() {}, applyGeneralProperties(p) { if (p && 'fps' in p) wp.setFps(p.fps); } };
}
})();
