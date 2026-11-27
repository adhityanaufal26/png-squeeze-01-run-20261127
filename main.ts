// png-squeeze-01 entry: lossless PNG re-encoder.
// Decodes each stored RGBA screenshot, picks the best colour form (palette / grey /
// RGB / RGBA, with tRNS where legal), the best per-form filter strategy by zlib-6
// screening, then writes it with a custom lazy-LZ77 + dynamic-Huffman DEFLATE.
// Node 22, standard library only, no network, no clock reads, fully deterministic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const W = 1280, H = 720;

// ---------- CRC-32 / Adler-32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode (8-bit, non-interlaced) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) throw new Error('bad PNG signature');
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else { for (let i = 0; i < stride; i++) { const a = i >= ch ? samples[o + i - ch] : 0; const b = y > 0 ? samples[p + i] : 0; const c = y > 0 && i >= ch ? samples[p + i - ch] : 0; samples[o + i] = raw[src + i] + paeth(a, b, c); } }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) { lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2]; lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255; }
    for (let i = 0, d = 0; i < n; i++, d += 4) { const e = samples[i]; rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3]; }
  }
  return { width, height, rgba };
}

// ---------- PNG encode ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1); out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------- image analysis / forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else { for (let i = 0; i < n; i++) { const a = i >= bpp ? cur[i - bpp] : 0; const b = prev === null ? 0 : prev[i]; const c = prev !== null && i >= bpp ? prev[i - bpp] : 0; out[i] = cur[i] - paeth(a, b, c); } }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
// Filtered data for one choice. choice: fixed type 0-4, 'minsum', 'pairs', or 'brute'
// (brute: per-row zlib-4 cost with the previous 32 KiB as dictionary; palette-size data only).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    const before = choice === 'brute' ? raw.subarray(Math.max(0, at - 32768), at) : null;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- DEFLATE (custom lazy LZ77 + dynamic Huffman + block splitting) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCodeOf(len) {
  if (len < 11) return 257 + (len - 3);
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) count++;
  if (count === 0) return lengths;
  if (count === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    for (let i = 0; i < n; i++) if (lengths[i] === 0) { lengths[i] = 1; break; }
    return lengths;
  }
  const heapF = [], heapS = [];
  const heapPush = (f, s) => {
    heapF.push(f); heapS.push(s);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      [heapS[p], heapS[i]] = [heapS[i], heapS[p]];
      i = p;
    }
  };
  const heapPop = () => {
    const tf = heapF[0], ts = heapS[0];
    const lf = heapF.pop(), ls = heapS.pop();
    if (heapF.length > 0) {
      heapF[0] = lf; heapS[0] = ls;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        [heapF[m], heapF[i]] = [heapF[i], heapF[m]];
        [heapS[m], heapS[i]] = [heapS[i], heapS[m]];
        i = m;
      }
    }
    return [tf, ts];
  };
  const depth = new Uint8Array(n + 2 * count);
  const children = new Int32Array((n + 2 * count) * 2).fill(-1);
  for (let i = 0; i < n; i++) if (freq[i] > 0) heapPush(freq[i], i);
  let nodes = n;
  while (heapF.length > 1) {
    const [f1, s1] = heapPop();
    const [f2, s2] = heapPop();
    const id = nodes++;
    children[id * 2] = s1; children[id * 2 + 1] = s2;
    heapPush(f1 + f2, id);
  }
  const root = heapS[0];
  const stack = [root], stackD = [0];
  while (stack.length) {
    const node = stack.pop(), d = stackD.pop();
    depth[node] = d;
    if (node < n) continue;
    stack.push(children[node * 2]); stackD.push(d + 1);
    stack.push(children[node * 2 + 1]); stackD.push(d + 1);
  }
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (let i = 0; i < nodes; i++) if (depth[i] > maxLen) overflow++;
  for (let i = 0; i < n; i++) {
    const d = depth[i];
    if (d === 0) continue;
    blCount[d > maxLen ? maxLen : d]++;
  }
  if (overflow > 0) {
    do {
      let m = maxLen - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
  }
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  syms.sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let j = 0; j < blCount[len]; j++) lengths[syms[k++]] = len;
  }
  return lengths;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len) codes[i] = nextCode[len]++;
  }
  return { codes, lens: lengths };
}
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bitBuf = 0; this.bitCnt = 0; }
  writeBits(value, count) {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) { this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf >>>= 8; this.bitCnt -= 8; }
  }
  writeCode(code, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.writeBits(v, len);
  }
  align() { if (this.bitCnt > 0) { this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitCnt = 0; } }
  get bytes() { return this.buf.subarray(0, this.pos); }
}
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
function tokenize(data, maxChain, niceLen) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  const tokSym = new Int32Array(n), tokExtra = new Int32Array(n), tokDist = new Int32Array(n);
  let ntok = 0;
  const matchLen = (pos, cand, maxLen) => {
    let len = 0;
    const end = pos + maxLen;
    while (len < maxLen && ((pos + len) & 3) !== 0 && data[pos + len] === data[cand + len]) len++;
    if (((pos - cand) & 3) === 0) {
      while (pos + len + 4 <= end && u32[(pos + len) >>> 2] === u32[(cand + len) >>> 2]) len += 4;
    }
    while (len < maxLen && data[pos + len] === data[cand + len]) len++;
    return len;
  };
  const insertPos = (i) => {
    if (i + 2 >= n) return -1;
    const h = hashAt(i);
    const old = head[h];
    prev[i] = old; head[h] = i;
    return old;
  };
  const findMatch = (i, maxLen, first) => {
    if (i + 2 >= n) return [0, 0];
    let cand = first;
    let bestLen = 2, bestDist = 0, chain = 0;
    const limit = i - 32768;
    while (cand > limit && chain < maxChain) {
      const len = matchLen(i, cand, maxLen);
      if (len > bestLen) {
        bestLen = len; bestDist = i - cand;
        if (len >= niceLen) break;
      }
      cand = prev[cand];
      chain++;
    }
    return [bestLen, bestDist];
  };
  let i = 0;
  while (i < n) {
    const maxLen = Math.min(258, n - i);
    const oldHead = insertPos(i);
    if (maxLen < 3) { tokSym[ntok] = data[i]; tokExtra[ntok] = 0; tokDist[ntok] = 0; ntok++; i++; continue; }
    const [len1, dist1] = findMatch(i, maxLen, oldHead);
    if (len1 < 3) { tokSym[ntok] = data[i]; tokExtra[ntok] = 0; tokDist[ntok] = 0; ntok++; i++; continue; }
    let take = true;
    if (len1 < niceLen && i + 1 < n - 2) {
      const maxLen2 = Math.min(258, n - i - 1);
      const [len2] = findMatch(i + 1, maxLen2, head[hashAt(i + 1)]);
      if (len2 > len1) take = false;
    }
    if (!take) { tokSym[ntok] = data[i]; tokExtra[ntok] = 0; tokDist[ntok] = 0; ntok++; i++; continue; }
    const lc = lenCodeOf(len1);
    tokSym[ntok] = lc;
    tokExtra[ntok] = len1 - LEN_BASE[lc - 257];
    tokDist[ntok] = dist1;
    ntok++;
    for (let j = 1; j < len1; j++) insertPos(i + j);
    i += len1;
  }
  return { tokSym: tokSym.subarray(0, ntok), tokExtra: tokExtra.subarray(0, ntok), tokDist: tokDist.subarray(0, ntok), ntok };
}
function tokenBits(tokSym, tokDist, litLen, distLen) {
  let bits = 0;
  for (let t = 0; t < tokSym.length; t++) {
    const s = tokSym[t];
    if (s < 256) bits += litLen[s];
    else {
      bits += litLen[s] + LEN_EXTRA[s - 257];
      const dc = distCodeOf(tokDist[t]);
      bits += distLen[dc] + DIST_EXTRA[dc];
    }
  }
  bits += litLen[256];
  return bits;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function rleLengths(lens) {
  const seq = [];
  let i = 0;
  const total = lens.length;
  while (i < total) {
    const v = lens[i];
    let run = 1;
    while (i + run < total && lens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); seq.push([18, 7, take - 11]); left -= take; }
      if (left >= 3) { seq.push([17, 3, left - 3]); left = 0; }
      while (left > 0) { seq.push([0, 0, 0]); left--; }
    } else {
      seq.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); seq.push([16, 2, take - 3]); left -= take; }
      while (left > 0) { seq.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  return seq;
}
function trimLitDist(litLen, distLen) {
  let hlit = 29, hdist = 29;
  while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const total = hlit + 257 + (hdist + 1);
  const lens = new Uint8Array(total);
  lens.set(litLen.subarray(0, hlit + 257));
  lens.set(distLen.subarray(0, hdist + 1), hlit + 257);
  return { hlit, hdist, lens };
}
function dynamicHeaderBits(litLen, distLen) {
  const { lens } = trimLitDist(litLen, distLen);
  const seq = rleLengths(lens);
  const freq = new Uint32Array(19);
  for (const [s] of seq) freq[s]++;
  const clLen = huffmanLengths(freq, 7);
  let last = 18;
  while (last > 0 && clLen[CL_ORDER[last]] === 0) last--;
  const ncl = Math.max(4, last + 1);
  let bits = 5 + 5 + 4 + 3 * ncl;
  for (const [s, eb] of seq) bits += clLen[s] + eb;
  return bits;
}
function deflateCustom(data, maxChain, niceLen) {
  const n = data.length;
  const tok = tokenize(data, maxChain, niceLen);
  const { tokSym, tokExtra, tokDist, ntok } = tok;
  const layout = (blockBytes) => {
    const starts = new Int32Array(ntok + 1);
    let off = 0;
    for (let t = 0; t < ntok; t++) {
      starts[t] = off;
      off += tokSym[t] < 256 ? 1 : LEN_BASE[tokSym[t] - 257] + tokExtra[t];
    }
    starts[ntok] = off;
    const bounds = [0];
    let next = blockBytes;
    for (let t = 0; t < ntok; t++) {
      if (starts[t] >= next) { bounds.push(t); next += blockBytes; }
    }
    bounds.push(ntok);
    const blocks = [];
    for (let b = 0; b + 1 < bounds.length; b++) {
      const s = bounds[b], e = bounds[b + 1];
      const litFreq = new Uint32Array(288);
      const distFreq = new Uint32Array(32);
      for (let t = s; t < e; t++) {
        const sym = tokSym[t];
        litFreq[sym]++;
        if (sym >= 257) distFreq[distCodeOf(tokDist[t])]++;
      }
      litFreq[256] = 1;
      const litLen = huffmanLengths(litFreq, 15);
      let distLen = huffmanLengths(distFreq, 15);
      if (distFreq.every((f) => f === 0)) { distLen = new Uint8Array(32); distLen[0] = 1; }
      blocks.push({ s, e, litLen, distLen });
    }
    return blocks;
  };
  const estimate = (blocks) => {
    let dyn = 0, fix = 0;
    for (const blk of blocks) {
      const sub = tokSym.subarray(blk.s, blk.e);
      const subD = tokDist.subarray(blk.s, blk.e);
      dyn += dynamicHeaderBits(blk.litLen, blk.distLen) + tokenBits(sub, subD, blk.litLen, blk.distLen);
      fix += tokenBits(sub, subD, FIXED_LIT_LEN, FIXED_DIST_LEN);
    }
    return { dyn, fix, best: Math.min(dyn, fix), useFixed: fix <= dyn };
  };
  let bestBlocks = null, bestEst = null;
  for (const bs of [65536, 131072, 262144, 1 << 30]) {
    const blocks = layout(bs);
    const est = estimate(blocks);
    if (bestEst === null || est.best < bestEst.best) { bestEst = est; bestBlocks = blocks; }
  }
  const blocks = bestBlocks;
  const useFixed = bestEst.useFixed;
  const cap = Math.max(Math.floor(bestEst.best / 8) + 4096, Math.ceil(n * 1.2) + 1024);
  const w = new BitWriter(cap);
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    const last = b === blocks.length - 1 ? 1 : 0;
    if (useFixed) {
      w.writeBits(last, 1); w.writeBits(1, 2);
      const { codes } = canonicalCodes(FIXED_LIT_LEN);
      const { codes: dcodes } = canonicalCodes(FIXED_DIST_LEN);
      emitTokens(w, tokSym, tokExtra, tokDist, blk.s, blk.e, codes, FIXED_LIT_LEN, dcodes, FIXED_DIST_LEN);
    } else {
      w.writeBits(last, 1); w.writeBits(2, 2);
      emitDynamicHeader(w, blk.litLen, blk.distLen);
      const { codes } = canonicalCodes(blk.litLen);
      const { codes: dcodes } = canonicalCodes(blk.distLen);
      emitTokens(w, tokSym, tokExtra, tokDist, blk.s, blk.e, codes, blk.litLen, dcodes, blk.distLen);
    }
  }
  w.align();
  const body = w.bytes;
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
function emitTokens(w, tokSym, tokExtra, tokDist, s, e, litCode, litLen, distCode, distLen) {
  for (let t = s; t < e; t++) {
    const sym = tokSym[t];
    if (sym < 256) w.writeCode(litCode[sym], litLen[sym]);
    else {
      w.writeCode(litCode[sym], litLen[sym]);
      const eb = LEN_EXTRA[sym - 257];
      if (eb) w.writeBits(tokExtra[t], eb);
      const d = tokDist[t];
      const dc = distCodeOf(d);
      w.writeCode(distCode[dc], distLen[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb) w.writeBits(d - DIST_BASE[dc], deb);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}
function emitDynamicHeader(w, litLen, distLen) {
  const { hlit, hdist, lens } = trimLitDist(litLen, distLen);
  const seq = rleLengths(lens);
  const freq = new Uint32Array(19);
  for (const [s] of seq) freq[s]++;
  const clLen = huffmanLengths(freq, 7);
  const { codes: clCode } = canonicalCodes(clLen);
  let last = 18;
  while (last > 0 && clLen[CL_ORDER[last]] === 0) last--;
  const ncl = Math.max(4, last + 1);
  w.writeBits(hlit, 5);
  w.writeBits(hdist, 5);
  w.writeBits(ncl - 4, 4);
  for (let k = 0; k < ncl; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of seq) {
    w.writeCode(clCode[s], clLen[s]);
    if (eb) w.writeBits(ev, eb);
  }
}

// ---------- per-instance encode ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  forms.forEach((form, fi) => {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    const choices = form.colourType === 3
      ? (fi === 0 ? [0] : [0, 'minsum', 'brute'])
      : [0, 1, 2, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  });
  // Final compression with the custom DEFLATE. Effort is budgeted by data size, never the clock:
  // small filtered data (palette/grey) gets a long hash chain, large data a moderate one.
  const small = best.data.length <= 1000000;
  const stream = deflateCustom(best.data, small ? 4096 : 1024, small ? 258 : 128);
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
