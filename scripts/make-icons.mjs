/**
 * Generates the PWA icons as PNGs with no image dependency.
 *
 * A minimal PNG encoder (zlib stored blocks + CRC32) is enough here because the
 * mark is flat colour: a rounded square in the brand green with a white "L".
 * Replacing these with a designed icon is a drop-in file swap.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const BG = [0x1f, 0x5f, 0x4f];
const FG = [0xff, 0xff, 0xff];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, maskable) {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = maskable ? size : Math.round(size * 0.22);
  // A maskable icon needs its content inside the safe zone (the middle 80%).
  const inset = maskable ? Math.round(size * 0.1) : 0;
  const glyphBox = size - inset * 2;

  const set = (x, y, rgb, a = 255) => {
    const i = (y * size + x) * 4;
    pixels[i] = rgb[0]; pixels[i + 1] = rgb[1]; pixels[i + 2] = rgb[2]; pixels[i + 3] = a;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Rounded-rect test for the non-maskable variant.
      let inside = true;
      if (!maskable) {
        const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
        const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
        inside = dx * dx + dy * dy <= radius * radius;
      }
      set(x, y, BG, inside ? 255 : 0);
    }
  }

  // An "L": a vertical stroke and a foot, drawn from the safe-zone box.
  const stroke = Math.round(glyphBox * 0.13);
  const left = inset + Math.round(glyphBox * 0.32);
  const top = inset + Math.round(glyphBox * 0.24);
  const bottom = inset + Math.round(glyphBox * 0.74);
  const right = inset + Math.round(glyphBox * 0.68);

  for (let y = top; y < bottom; y++) for (let x = left; x < left + stroke; x++) set(x, y, FG);
  for (let y = bottom - stroke; y < bottom; y++) for (let x = left; x < right; x++) set(x, y, FG);

  // PNG scanlines each carry a filter byte; 0 = none.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync('public/icons', { recursive: true });
writeFileSync('public/icons/icon-192.png', png(192, false));
writeFileSync('public/icons/icon-512.png', png(512, false));
writeFileSync('public/icons/icon-maskable-512.png', png(512, true));
console.log('Wrote icon-192.png, icon-512.png, icon-maskable-512.png');
