// Draws the app icons (web/public/icons/*.png) from the VibMngr mark in web/index.html:
// a #6d5efc rounded square with a white "M" stroke on a 32-unit grid.
// No dependencies: a tiny rasteriser plus a PNG writer on node:zlib. Run: node scripts/make-icons.mjs
import { deflateSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = join(import.meta.dirname, '..', 'web', 'public', 'icons');
const PURPLE = [0x1b, 0x1a, 0x17];
const WHITE = [0xf4, 0xf2, 0xec];
const SEGS = [[[9, 8], [16, 24]], [[16, 24], [23, 8]]]; // a "V", 32-unit grid
const HALF_STROKE = 1.5; // stroke-width 3, round caps and joins

function segDist(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function inGlyph(x, y, scale) { // x, y on the 32-unit grid; scale shrinks the glyph around the centre
  const gx = 16 + (x - 16) / scale, gy = 16 + (y - 16) / scale;
  for (const [a, b] of SEGS) if (segDist(gx, gy, a, b) <= HALF_STROKE) return true;
  return false;
}
function inBackground(x, y, radius) { // rounded square 0..32 with corner radius (0 = full square)
  const cx = Math.max(radius - x, 0, x - (32 - radius)), cy = Math.max(radius - y, 0, y - (32 - radius));
  return x >= 0 && x <= 32 && y >= 0 && y <= 32 && Math.hypot(cx, cy) <= radius;
}

/** Draws one icon. radius 8 matches the favicon; maskable and Apple icons fill the square (the system rounds them). */
function draw(size, { radius, glyphScale }) {
  const S = 4; // 4x4 samples per pixel for smooth edges
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) {
    raw[py * (size * 4 + 1)] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const x = ((px + (sx + 0.5) / S) / size) * 32, y = ((py + (sy + 0.5) / S) / size) * 32;
        if (inBackground(x, y, radius)) { bg++; if (inGlyph(x, y, glyphScale)) fg++; }
      }
      const a = bg / (S * S), g = bg ? fg / bg : 0;
      const o = py * (size * 4 + 1) + 1 + px * 4;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.round(PURPLE[c] * (1 - g) + WHITE[c] * g);
      raw[o + 3] = Math.round(a * 255);
    }
  }
  return png(size, size, raw);
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(w, h, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const icons = [
  ['icon-192.png', 192, { radius: 5, glyphScale: 1 }],
  ['icon-512.png', 512, { radius: 5, glyphScale: 1 }],
  ['icon-maskable-512.png', 512, { radius: 0, glyphScale: 0.8 }], // glyph inside the 80% safe zone
  ['apple-touch-icon.png', 180, { radius: 0, glyphScale: 1 }],
];
mkdirSync(out, { recursive: true });
for (const [name, size, opts] of icons) {
  writeFileSync(join(out, name), draw(size, opts));
  console.log(`wrote web/public/icons/${name} (${size} x ${size})`);
}
