// png-squeeze: a lossless PNG re-encoder for screenshots.
//
// Strategy, per image (1280x720 RGBA, 8-bit):
//   1. Decode the stored PNG (any filter, colour types 0/2/3/4/6) to RGBA.
//   2. Analyse the pixels once: count distinct colours (up to 257), test for
//      grey (r == g == b everywhere) and for alpha use.
//   3. Pick the smallest colour type that holds the image exactly:
//        <= 256 colours  -> palette (type 3) + tRNS when any alpha < 255
//        grey            -> type 0, or type 4 when alpha is used
//        opaque          -> type 2 (RGB)
//        otherwise       -> type 6 (RGBA)
//      Palette entries are ordered by luminance so neighbouring indices
//      filter smoothly.
//   4. Filter every row with the best of the five PNG filters, chosen by the
//      minimum sum of absolute values of the signed filtered bytes (the
//      classic minimum-sum-of-absolute-differences heuristic).
//   5. Deflate the filtered stream with several zlib settings (level 9,
//      default/filtered strategies, memLevel 8/9) and keep the smallest
//      output. The choice is by size only, with a fixed preference order,
//      so two runs always write the same bytes.
//   6. Emit only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8, no interlace.
//
// No clock, no randomness, no environment input: the output is a pure
// function of the input bytes. Only Node built-ins are used.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

/* ------------------------------------------------------------------ */
/* CRC32 (PNG chunk checksums)                                         */
/* ------------------------------------------------------------------ */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/* ------------------------------------------------------------------ */
/* PNG decoding (8-bit, non-interlaced, colour types 0/2/3/4/6)        */
/* ------------------------------------------------------------------ */

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  while (pos + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'TRNS') {
      trns = data;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || !(colorType in CHANNELS)) {
    throw new Error(`unsupported PNG: bitDepth ${bitDepth}, colour type ${colorType}, interlace ${interlace}`);
  }
  const channels = CHANNELS[colorType];
  let total = 0;
  for (const p of idatParts) total += p.length;
  const compressed = new Uint8Array(total);
  let at = 0;
  for (const p of idatParts) {
    compressed.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(compressed);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? cur[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      cur[x] = v;
    }
    prev.set(cur);
    const dst = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, dst);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = cur[x * 3];
        rgba[dst + x * 4 + 1] = cur[x * 3 + 1];
        rgba[dst + x * 4 + 2] = cur[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else {
      // colour type 3: index into PLTE, alpha from tRNS (default 255).
      if (plte === null) throw new Error('palette PNG without PLTE');
      for (let x = 0; x < width; x++) {
        const i = cur[x];
        rgba[dst + x * 4] = plte[i * 3];
        rgba[dst + x * 4 + 1] = plte[i * 3 + 1];
        rgba[dst + x * 4 + 2] = plte[i * 3 + 2];
        rgba[dst + x * 4 + 3] = trns !== null && i < trns.length ? trns[i] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Analysis and colour-type choice                                     */
/* ------------------------------------------------------------------ */

interface Analysis {
  distinct: number;
  grey: boolean;
  opaque: boolean;
  palette: number[] | null; // distinct RGBA colours as 32-bit keys, when <= 256
}

function analyse(rgba: Uint8Array): Analysis {
  const seen = new Map<number, number>();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, 1);
    }
  }
  const distinct = seen.size;
  return { distinct, grey, opaque, palette: distinct <= 256 ? [...seen.keys()] : null };
}

/** Luminance order (then r, g, b, a) so neighbouring palette indices filter smoothly. */
function sortPalette(keys: number[]): number[] {
  return keys.slice().sort((p, q) => {
    const lp = 0.299 * ((p >>> 24) & 0xff) + 0.587 * ((p >>> 16) & 0xff) + 0.114 * ((p >>> 8) & 0xff);
    const lq = 0.299 * ((q >>> 24) & 0xff) + 0.587 * ((q >>> 16) & 0xff) + 0.114 * ((q >>> 8) & 0xff);
    if (lp !== lq) return lp - lq;
    if (p !== q) return (p >>> 0) - (q >>> 0);
    return 0;
  });
}

/* ------------------------------------------------------------------ */
/* Filtering: per-row choice among the five PNG filters.               */
/*                                                                     */
/* mode 'msad': each row takes the filter with the minimum sum of      */
/* absolute values of the signed filtered bytes. mode 0..4: every row  */
/* takes that one filter. Which mode wins is decided by actually       */
/* deflating each candidate and keeping the smallest, because the      */
/* per-row heuristic is not a reliable predictor of the deflated size. */
/* ------------------------------------------------------------------ */

function filterRows(raw: Uint8Array, width: number, height: number, bpp: number, mode: number | 'msad'): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const prev = new Uint8Array(rowBytes);
  const cand = new Uint8Array(rowBytes);
  let outPos = 0;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * rowBytes, (y + 1) * rowBytes);
    const filters = mode === 'msad' ? [0, 1, 2, 3, 4] : [mode];
    let bestFilter = filters[0];
    let bestScore = Infinity;
    let bestRow: Uint8Array | null = null;
    for (const f of filters) {
      let score = 0;
      for (let x = 0; x < rowBytes; x++) {
        const left = x >= bpp ? row[x - bpp] : 0;
        const up = prev[x];
        const upLeft = x >= bpp ? prev[x - bpp] : 0;
        let v: number;
        if (f === 0) v = row[x];
        else if (f === 1) v = row[x] - left;
        else if (f === 2) v = row[x] - up;
        else if (f === 3) v = row[x] - ((left + up) >> 1);
        else v = row[x] - paeth(left, up, upLeft);
        const s = v & 0xff;
        cand[x] = s;
        score += s > 127 ? 256 - s : s;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
        bestRow = cand.slice();
      }
    }
    out[outPos++] = bestFilter;
    out.set(bestRow as Uint8Array, outPos);
    outPos += rowBytes;
    prev.set(row);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Encoding                                                            */
/* ------------------------------------------------------------------ */

const DEFLATE_TRIES: Array<Record<string, number>> = [
  { level: 9 },
  { level: 9, strategy: 1 },
  { level: 9, memLevel: 9 },
  { level: 9, strategy: 1, memLevel: 9 },
];

/** Try the adaptive filter choice and each fixed filter, deflate every
 *  candidate once at level 9, and return the filtered stream of the
 *  smallest; that winner is then deflated with every setting. */
function filterBest(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const modes: Array<number | 'msad'> = ['msad', 0, 1, 2, 3, 4];
  let best: Uint8Array | null = null;
  let bestSize = Infinity;
  for (const mode of modes) {
    const filtered = filterRows(raw, width, height, bpp, mode);
    const size = deflateSync(filtered, { level: 9 }).length;
    if (size < bestSize) {
      bestSize = size;
      best = filtered;
    }
  }
  return best as Uint8Array;
}

function deflateBest(filtered: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const opts of DEFLATE_TRIES) {
    const out = deflateSync(filtered, opts);
    if (best === null || out.length < best.length) best = out;
  }
  return best as Uint8Array;
}

function ihdr(width: number, height: number, colorType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const info = analyse(rgba);
  const chunks: Uint8Array[] = [];
  let colorType: number;
  let raw: Uint8Array;
  let bpp: number;

  if (info.palette !== null) {
    // Palette image.
    const sorted = sortPalette(info.palette);
    const indexOf = new Map<number, number>();
    sorted.forEach((key, i) => indexOf.set(key, i));
    colorType = 3;
    bpp = 1;
    raw = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
      raw[p] = indexOf.get(key) as number;
    }
    const plte = new Uint8Array(sorted.length * 3);
    const trns = new Uint8Array(sorted.length);
    let lastOpaque = -1;
    sorted.forEach((key, i) => {
      plte[i * 3] = (key >>> 24) & 0xff;
      plte[i * 3 + 1] = (key >>> 16) & 0xff;
      plte[i * 3 + 2] = (key >>> 8) & 0xff;
      trns[i] = key & 0xff;
      if ((key & 0xff) !== 255) lastOpaque = i;
    });
    chunks.push(chunk('IHDR', ihdr(width, height, colorType)));
    chunks.push(chunk('PLTE', plte));
    if (lastOpaque >= 0) chunks.push(chunk('TRNS', trns.subarray(0, lastOpaque + 1)));
  } else if (info.grey) {
    if (info.opaque) {
      colorType = 0;
      bpp = 1;
      raw = new Uint8Array(width * height);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p++) raw[p] = rgba[i];
    } else {
      colorType = 4;
      bpp = 2;
      raw = new Uint8Array(width * height * 2);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) {
        raw[p] = rgba[i];
        raw[p + 1] = rgba[i + 3];
      }
    }
    chunks.push(chunk('IHDR', ihdr(width, height, colorType)));
  } else if (info.opaque) {
    colorType = 2;
    bpp = 3;
    raw = new Uint8Array(width * height * 3);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
      raw[p] = rgba[i];
      raw[p + 1] = rgba[i + 1];
      raw[p + 2] = rgba[i + 2];
    }
    chunks.push(chunk('IHDR', ihdr(width, height, colorType)));
  } else {
    colorType = 6;
    bpp = 4;
    raw = rgba;
    chunks.push(chunk('IHDR', ihdr(width, height, colorType)));
  }

  const filtered = filterBest(raw, width, height, bpp);
  const compressed = deflateBest(filtered);
  chunks.push(chunk('IDAT', compressed));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  const body = concat(chunks);
  const out = new Uint8Array(8 + body.length);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  out.set(body, 8);
  return out;
}

/* ------------------------------------------------------------------ */
/* Main: /input/<id>/image.png -> /output/<id>/image.png               */
/* ------------------------------------------------------------------ */

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
