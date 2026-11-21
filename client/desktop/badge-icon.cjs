'use strict';

// 任务栏角标（overlay icon）的图片就地生成：零依赖手写 PNG。
//
// 为什么不放几张 PNG 资源：角标要显示「在跑几轮」，数字是动态的；主进程里又没有
// canvas（sharp 是 bridge 运行时的依赖，壳不该去 require 它）。一个 3×5 点阵字模 +
// 一个最小 PNG 编码器（zlib 是 node 内建）就够了，还顺带是确定性的、可单测。

const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, crc]);
}

// pixels = RGBA，长度必须是 width*height*4。
function pngRgba(width, height, pixels) {
  if (pixels.length !== width * height * 4) throw new Error('pixel buffer size mismatch');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // color type: RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;  // filter: none
    pixels.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 3×5 点阵字模。够小够清楚，缩放用最近邻保持锐利（角标只有 16~32px，抗锯齿反而糊）。
const GLYPHS = {
  0: ['111', '101', '101', '101', '111'],
  1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'],
  5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'],
  7: ['111', '001', '001', '001', '001'],
  8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
  '?': ['111', '001', '010', '000', '010'],
};

const COLORS = {
  run: { fill: [26, 115, 232], glyph: [255, 255, 255] },    // 蓝：有任务在跑
  ask: { fill: [249, 171, 0], glyph: [32, 33, 36] },        // 琥珀：在等你回答（深色字才够对比）
};

function put(pixels, size, x, y, rgb, alpha) {
  if (x < 0 || y < 0 || x >= size || y >= size || alpha <= 0) return;
  const i = (y * size + x) * 4;
  const a = Math.min(255, Math.round(alpha));
  // 直接覆盖（后画的在上），角标本身是从透明底往上叠。
  pixels[i] = rgb[0]; pixels[i + 1] = rgb[1]; pixels[i + 2] = rgb[2];
  pixels[i + 3] = Math.max(pixels[i + 3], a);
}

function drawDisc(pixels, size, cx, cy, radius, rgb) {
  const r2 = radius * radius;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // 3×3 超采样求覆盖率 → 边缘平滑，圆看起来才是圆的。
      let hit = 0;
      for (let sy = 0; sy < 3; sy += 1) {
        for (let sx = 0; sx < 3; sx += 1) {
          const dx = x + (sx + 0.5) / 3 - cx;
          const dy = y + (sy + 0.5) / 3 - cy;
          if (dx * dx + dy * dy <= r2) hit += 1;
        }
      }
      if (hit) put(pixels, size, x, y, rgb, (hit / 9) * 255);
    }
  }
}

function drawGlyphs(pixels, size, text, scale, rgb) {
  const chars = [...String(text)].filter((ch) => GLYPHS[ch]);
  if (!chars.length) return;
  const gap = Math.max(1, Math.round(scale / 2));
  const width = chars.length * 3 * scale + (chars.length - 1) * gap;
  const height = 5 * scale;
  let x0 = Math.round((size - width) / 2);
  const y0 = Math.round((size - height) / 2);
  for (const ch of chars) {
    const rows = GLYPHS[ch];
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        if (rows[row][col] !== '1') continue;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            put(pixels, size, x0 + col * scale + dx, y0 + row * scale + dy, rgb, 255);
          }
        }
      }
    }
    x0 += 3 * scale + gap;
  }
}

// kind='ask' → 琥珀「?」；kind='run' → 蓝底数字（>9 显示 9+）。
function badgeIcon({ kind = 'run', count = 1, size = 32 } = {}) {
  const palette = COLORS[kind] || COLORS.run;
  const pixels = Buffer.alloc(size * size * 4, 0);
  const c = size / 2;
  drawDisc(pixels, size, c, c, size / 2 - 0.5, [255, 255, 255]);      // 白圈：任何任务栏配色下都看得见
  drawDisc(pixels, size, c, c, size / 2 - 2.4, palette.fill);
  const n = Math.max(1, Math.round(Number(count) || 1));
  const text = kind === 'ask' ? '?' : (n > 9 ? '9+' : String(n));
  drawGlyphs(pixels, size, text, text.length > 1 ? Math.round(size / 11) : Math.round(size / 8), palette.glyph);
  return pngRgba(size, size, pixels);
}

module.exports = Object.freeze({ badgeIcon, pngRgba, crc32, GLYPHS });
