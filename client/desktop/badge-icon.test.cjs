'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { badgeIcon, pngRgba, crc32 } = require('./badge-icon.cjs');

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 把自己编的 PNG 解回像素，验证画出来的东西真的对（只支持本模块产出的形状：RGBA/无滤波）。
function decode(png) {
  assert.deepEqual(png.subarray(0, 8), SIG);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(png[24], 8, 'bit depth');
  assert.equal(png[25], 6, 'color type RGBA');
  let offset = 8;
  const idat = [];
  while (offset < png.length) {
    const len = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('latin1');
    const data = png.subarray(offset + 8, offset + 8 + len);
    const crc = png.readUInt32BE(offset + 8 + len);
    assert.equal(crc, crc32(png.subarray(offset + 4, offset + 8 + len)), `${type} CRC`);
    if (type === 'IDAT') idat.push(data);
    offset += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = (x, y) => {
    const i = y * (width * 4 + 1) + 1 + x * 4;
    return [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]];
  };
  return { width, height, filterOf: (y) => raw[y * (width * 4 + 1)], px };
}

test('产出的是结构合法、CRC 正确的 PNG', () => {
  const img = decode(badgeIcon({ kind: 'run', count: 1 }));
  assert.equal(img.width, 32);
  assert.equal(img.height, 32);
  for (let y = 0; y < img.height; y += 1) assert.equal(img.filterOf(y), 0);
});

test('角标是圆的：四角透明、中心不透明', () => {
  const img = decode(badgeIcon({ kind: 'run', count: 1 }));
  for (const [x, y] of [[0, 0], [31, 0], [0, 31], [31, 31]]) {
    assert.equal(img.px(x, y)[3], 0, `角 (${x},${y}) 应当透明`);
  }
  assert.equal(img.px(16, 2)[3] > 200, true, '圆顶应当不透明');
});

test('两种状态颜色可区分：跑=蓝、等回答=琥珀', () => {
  // 取圆内、字模外的一点看底色。
  const at = (png) => decode(png).px(5, 16);
  const run = at(badgeIcon({ kind: 'run', count: 1 }));
  const ask = at(badgeIcon({ kind: 'ask' }));
  assert.deepEqual(run.slice(0, 3), [26, 115, 232]);
  assert.deepEqual(ask.slice(0, 3), [249, 171, 0]);
  assert.notDeepEqual(run, ask);
});

test('数字会变，超过 9 显示 9+，同输入字节完全一致（确定性）', () => {
  const one = badgeIcon({ kind: 'run', count: 1 });
  const two = badgeIcon({ kind: 'run', count: 2 });
  const ten = badgeIcon({ kind: 'run', count: 10 });
  const many = badgeIcon({ kind: 'run', count: 47 });
  assert.notDeepEqual(one, two);
  assert.notDeepEqual(two, ten);
  assert.deepEqual(ten, many, '>9 一律 9+，不该再变');
  assert.deepEqual(one, badgeIcon({ kind: 'run', count: 1 }));
});

test('像素缓冲长度不符时直接报错，不产出坏图', () => {
  assert.throws(() => pngRgba(2, 2, Buffer.alloc(8)), /size mismatch/);
});
