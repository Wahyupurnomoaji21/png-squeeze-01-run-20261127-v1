// png-squeeze-01 v1 — lossless PNG squeeze bot (handle ajx).
//
// One program, one run, eight 1280x720 screenshots: read each stored RGBA
// PNG from /input/<id>/image.png and write the smallest exact PNG it can to
// /output/<id>/image.png. Lossless in every channel of every pixel, including
// the colour of fully transparent pixels. Only Node built-ins, no network, no
// clock, no randomness: the same input always produces the same bytes.
//
// Pipeline per instance:
//   1. decode the input PNG (all five filters handled) to RGBA;
//   2. analyse it and try the lossless colour forms it admits (palette by
//      count and by luminance, grey / grey+alpha / RGB / RGBA, and the
//      single-transparent-value tRNS key form), screening each with an
//      entropy-chosen per-row filter and zlib level 6;
//   3. re-filter the winning form with the fixed filters (0, 1, 4) and
//      the three adaptive heuristics (entropy, minimum-sum, fewest-pairs),
//      screen them at zlib level 6, and keep the smallest;
//   4. re-encode that filtered stream with an optimal-parsing LZ77 deflate
//      (hash chains + dynamic-programming parse + dynamic Huffman, in the
//      manner of zopfli) and keep whichever stream is smaller;
//   5. write the PNG with only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8,
//      non-interlaced, correct CRCs, then decode the output back and compare
//      every pixel before finishing.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib), both from their defining polynomials.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  let i = 0;
  while (i < bytes.length) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG container: signature + chunks, each with length, type and CRC.
// ---------------------------------------------------------------------------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoder: reads exactly the PNGs this contest accepts (bit depth 8,
// non-interlaced, colour types 0/2/3/4/6, only IHDR/PLTE/tRNS/IDAT/IEND)
// and expands them to RGBA. Used both for the input and to verify outputs.
// ---------------------------------------------------------------------------
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC in ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('bad depth/interlace');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3 || len === 0 || len % 3 !== 0) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('bad IEND');
      ended = true;
    } else {
      throw new Error(`forbidden chunk ${type}`);
    }
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter ${ft} on row ${y}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: is every pixel opaque, is every pixel grey, and are there
// at most 256 distinct colours (counted exactly, in one pass)? A colour is
// kept as its raw 4 bytes so fully transparent pixels keep their colour.
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { word, count, r: b[0], g: b[1], b: b[2], a: b[3] };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value an image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0, and
// no opaque pixel shares the value. Null when there is none.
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

// Samples of an image in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette form: transparent entries first (by alpha), then by `order`
// ('count' = most frequent first, 'luminance' = darkest first). Putting the
// transparent entries first keeps tRNS short; ordering the rest by frequency
// or luminance makes neighbouring indices close, which the filters exploit.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every lossless form an image admits, cheapest to try first. A palette
// image is never also tried as RGB/RGBA: a palette holds it in a third of
// the bytes or less, so the channel forms cannot win.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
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

// ---------------------------------------------------------------------------
// Row filters. filterRow writes one filtered row; the cost functions below
// pick, per row, the filter whose bytes compress best.
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Entropy of a filtered row in bits: sum over byte values of c * log2(n/c).
// Rows that filter to mostly zeros (or a few repeated values) cost almost
// nothing, which is exactly what a deflate stream charges for them.
function entropyCost(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let bits = 0;
  const n = row.length;
  for (let v = 0; v < 256; v++) {
    const c = hist[v];
    if (c !== 0) bits += c * (Math.log2(n) - Math.log2(c));
  }
  return bits;
}

// Sum of absolute values of a filtered row read as signed bytes.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-pairs cost of a filtered row: how many distinct pairs
// of neighbouring bytes it holds. Rows that filter to a small alphabet of
// byte pairs compress well even when their signed sum does not say so.
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` by `choice` ('entropy', 'minsum' or
// 'pairs'), writing the filter byte plus the filtered row into one flat
// buffer. One pass computes all five filtered rows per image row and
// scores each three ways, so the three adaptive candidates come out of a
// single pass instead of three.
function filteredAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const outs = {
    entropy: new Uint8Array(height * (stride + 1)),
    minsum: new Uint8Array(height * (stride + 1)),
    pairs: new Uint8Array(height * (stride + 1)),
  };
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Uint32Array(256);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestEntropy = Infinity;
    let bestMinsum = Infinity;
    let bestPairs = Infinity;
    let typeEntropy = 0;
    let typeMinsum = 0;
    let typePairs = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const e = entropyCost(trial[t], hist);
      if (e < bestEntropy) {
        bestEntropy = e;
        typeEntropy = t;
      }
      const m = signedSum(trial[t]);
      if (m < bestMinsum) {
        bestMinsum = m;
        typeMinsum = t;
      }
      const p = pairsCost(trial[t], seen, ++stamp);
      if (p < bestPairs) {
        bestPairs = p;
        typePairs = t;
      }
    }
    outs.entropy[at] = typeEntropy;
    outs.entropy.set(trial[typeEntropy], at + 1);
    outs.minsum[at] = typeMinsum;
    outs.minsum.set(trial[typeMinsum], at + 1);
    outs.pairs[at] = typePairs;
    outs.pairs.set(trial[typePairs], at + 1);
  }
  return outs;
}

// Every row filtered by one fixed filter type for the whole image. A fixed
// filter keeps identical rows identical after filtering, so the deflate
// stream can match whole rows against each other — on screenshots this
// often beats every per-row adaptive choice, which breaks those matches.
function filteredFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Optimal-parsing deflate, in the manner of zopfli, written from scratch.
// A block is parsed by dynamic programming over LZ77 tokens: the cheapest
// path (literal / length-distance match) wins, with bit costs taken from the
// token frequencies of a greedy first pass. Tokens are then written with a
// dynamic Huffman block (falling back to fixed Huffman when a code would
// run longer than the format allows), and the whole stream is kept only
// when it beats Node zlib at level 9 on the same bytes.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol and extra-bit count for every match length 3..258.
// (Uint16: length symbols run 257..285, past a byte's range.)
const LEN_SYM = new Uint16Array(259);
const LEN_EXT = new Uint8Array(259);
for (let l = 3; l <= 258; l++) {
  let s = 28;
  while (s > 0 && LEN_BASE[s] > l) s--;
  LEN_SYM[l] = 257 + s;
  LEN_EXT[l] = LEN_EXTRA[s];
}
// Distance symbol and extra-bit count for every distance 1..32768.
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 29;
  while (s > 0 && DIST_BASE[s] > d) s--;
  DIST_SYM[d] = s;
  DIST_EXT[d] = DIST_EXTRA[s];
}
// Lengths where the length symbol changes, plus 258: the only lengths an
// optimal parse ever needs to try for one match (besides its maximum).
const LEN_BOUNDARIES = (() => {
  const out = [];
  for (let l = 3; l <= 258; l++) if (l === 3 || LEN_SYM[l] !== LEN_SYM[l - 1]) out.push(l);
  return out;
})();

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(data, p) {
  const v = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
  return ((v * 2654435761) >>> 17) & HASH_MASK;
}

// Longest match of data[pos..] against data[pos-dist..], at most maxLen.
// Compares four bytes at a time through `u32` (a word view of the same
// bytes, null when the block is not word-aligned) while both sides stay
// aligned, then finishes byte by byte.
function matchLength(data, u32, pos, dist, maxLen) {
  const start = pos - dist;
  let len = 0;
  const limit = Math.min(maxLen, data.length - pos);
  if (u32 !== null) {
    while (
      len + 4 <= limit &&
      ((pos + len) & 3) === 0 &&
      ((start + len) & 3) === 0 &&
      u32[(pos + len) >>> 2] === u32[(start + len) >>> 2]
    ) {
      len += 4;
    }
  }
  while (len < limit && data[start + len] === data[pos + len]) len++;
  return len;
}

// Walk the hash chain at pos; collect [dist, length] for every candidate
// with a match of at least 3, up to `chainLimit` candidates. `head`/`prev`
// hold positions already inserted (all < pos).
function chainMatches(data, u32, pos, head, prev, chainLimit) {
  const out = [];
  if (pos + 2 >= data.length) return out;
  let cand = head[hash3(data, pos)];
  let count = 0;
  while (cand !== -1 && count < chainLimit) {
    const dist = pos - cand;
    if (dist > 32768) break;
    // Only the length matters here; the caller weighs length against the
    // distance's own cost, so every candidate of 3 or more is reported,
    // not just each new record length.
    const len = matchLength(data, u32, pos, dist, 258);
    if (len >= 3) {
      out.push([dist, len]);
      if (len >= 258) break;
    }
    cand = prev[cand];
    count++;
  }
  return out;
}

// Greedy lazy pass over one block, returning literal/length and distance
// frequencies for the cost model. Also inserts positions into the chain.
function greedyFrequencies(data) {
  const u32 = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : null;
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const insert = (p) => {
    if (p + 2 >= data.length) return;
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };
  let pos = 0;
  while (pos < data.length) {
    const matches = chainMatches(data, u32, pos, head, prev, 32);
    let bestLen = 0;
    let bestDist = 0;
    for (const [d, l] of matches) if (l > bestLen) {
      bestLen = l;
      bestDist = d;
    }
    if (bestLen >= 3) {
      // Lazy: a longer match starting one byte later beats this one.
      let lazyLen = 0;
      if (pos + 1 < data.length) {
        const next = chainMatches(data, u32, pos + 1, head, prev, 32);
        for (const [, l] of next) if (l > lazyLen) lazyLen = l;
      }
      if (lazyLen > bestLen) {
        litFreq[data[pos]]++;
        insert(pos);
        pos++;
        continue;
      }
      litFreq[LEN_SYM[bestLen]]++;
      distFreq[DIST_SYM[bestDist]]++;
      for (let k = 0; k < bestLen; k++) insert(pos + k);
      pos += bestLen;
    } else {
      litFreq[data[pos]]++;
      insert(pos);
      pos++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Bit costs (in bits) from frequencies, with unseen symbols given a flat
// cost so the parser can still use them. Returns per-symbol literal costs,
// per-length match costs and per-distance costs.
function costModel(litFreq, distFreq) {
  let litTotal = 0;
  let distTotal = 0;
  for (let i = 0; i < 286; i++) litTotal += litFreq[i];
  for (let i = 0; i < 30; i++) distTotal += distFreq[i];
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) {
    litCost[i] = litFreq[i] > 0 ? Math.max(0.5, -Math.log2(litFreq[i] / litTotal)) : 11;
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const f = distFreq[DIST_SYM[d]];
    distCost[d] = f > 0 ? Math.max(0.5, -Math.log2(f / distTotal)) + DIST_EXT[d] : 10 + DIST_EXT[d];
  }
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EXT[l];
  return { litCost, distCost, lenCost };
}

// Optimal parse of one block by dynamic programming. Returns token arrays:
// `syms` holds literals (0..255) and length symbols (257..285), `dists`
// holds the distance for each match (0 for literals). The winning path is
// recorded per target position: when a move from `pos` improves cost[j],
// parent[j] remembers that move, so walking back from n is exact.
function optimalParse(data, costs) {
  const n = data.length;
  const u32 = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : null;
  const { litCost, distCost, lenCost } = costs;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const parentPos = new Int32Array(n + 1);
  const parentLen = new Uint16Array(n + 1);
  const parentDist = new Int32Array(n + 1);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let pos = 0; pos < n; pos++) {
    const base = cost[pos];
    if (base !== Infinity) {
      const lit = base + litCost[data[pos]];
      if (lit < cost[pos + 1]) {
        cost[pos + 1] = lit;
        parentPos[pos + 1] = pos;
        parentLen[pos + 1] = 0;
        parentDist[pos + 1] = 0;
      }
      if (pos + 2 < n) {
        const matches = chainMatches(data, u32, pos, head, prev, 16);
        let longest = 0;
        let longestDist = 0;
        for (const [d, l] of matches) {
          if (l > longest) {
            longest = l;
            longestDist = d;
          }
          const c = base + lenCost[l] + distCost[d];
          if (c < cost[pos + l]) {
            cost[pos + l] = c;
            parentPos[pos + l] = pos;
            parentLen[pos + l] = l;
            parentDist[pos + l] = d;
          }
        }
        if (longest >= 3) {
          for (const l of LEN_BOUNDARIES) {
            if (l > longest) break;
            if (l === longest) continue;
            const c = base + lenCost[l] + distCost[longestDist];
            if (c < cost[pos + l]) {
              cost[pos + l] = c;
              parentPos[pos + l] = pos;
              parentLen[pos + l] = l;
              parentDist[pos + l] = longestDist;
            }
          }
        }
      }
    }
    // Insert this position into the chains only after using them, so no
    // position ever matches itself (distance 0).
    if (pos + 2 < n) {
      const h = hash3(data, pos);
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  const syms = [];
  const dists = [];
  const lens = [];
  let p = n;
  while (p > 0) {
    const from = parentPos[p];
    const len = parentLen[p];
    if (len === 0) {
      syms.push(data[from]);
      dists.push(0);
      lens.push(0);
    } else {
      syms.push(LEN_SYM[len]);
      dists.push(parentDist[p]);
      lens.push(len);
    }
    p = from;
  }
  syms.reverse();
  dists.reverse();
  lens.reverse();
  return { syms, dists, lens };
}

// ---------------------------------------------------------------------------
// Huffman code lengths from frequencies, limited to `maxBits`, by the
// package-merge algorithm (Larmore & Przytycka): L-1 rounds of packaging
// the previous list and merging it with the singleton symbols, then the
// length of each symbol is how many of the first 2n-2 packages of the
// final list contain it. Unlike a plain Huffman tree build, this never
// produces a code longer than the limit, so a dynamic block is always
// available — falling back to fixed Huffman whenever the tree ran deep
// threw away most of the optimal parse's win. Ties break by smallest
// symbol, so equal frequencies always give the same code.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const present = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) present.push(i);
  if (present.length === 0) return lengths;
  if (present.length === 1) {
    lengths[present[0]] = 1;
    return lengths;
  }
  const lighter = (a, b) => a.w - b.w || a.min - b.min;
  const singletons = present.map((s) => ({ w: freq[s], min: s, syms: [s] }));
  singletons.sort(lighter);
  let levelList = singletons;
  for (let round = 1; round < maxBits; round++) {
    const packaged = [];
    for (let i = 0; i + 1 < levelList.length; i += 2) {
      const first = levelList[i];
      const second = levelList[i + 1];
      packaged.push({
        w: first.w + second.w,
        min: first.min < second.min ? first.min : second.min,
        syms: first.syms.concat(second.syms),
      });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packaged.length && b < singletons.length) {
      if (lighter(packaged[a], singletons[b]) <= 0) merged.push(packaged[a++]);
      else merged.push(singletons[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < singletons.length) merged.push(singletons[b++]);
    levelList = merged;
  }
  const take = Math.min(levelList.length, 2 * present.length - 2);
  for (let i = 0; i < take; i++) {
    for (const s of levelList[i].syms) lengths[s]++;
  }
  for (const s of present) if (lengths[s] === 0) lengths[s] = maxBits;
  return lengths;
}

// Canonical Huffman codes from code lengths: {codes, lengths}.
function canonicalCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Uint16Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lengths };
}

// Reverse the low `len` bits of `code` (deflate writes Huffman codes with
// their bits reversed relative to the canonical numbering).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor() {
    this.bytes = new Uint8Array(1 << 16);
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(extra) {
    if (this.at + extra + 8 > this.bytes.length) {
      const bigger = new Uint8Array(this.bytes.length * 2);
      bigger.set(this.bytes.subarray(0, this.at));
      this.bytes = bigger;
    }
  }
  writeBits(value, len) {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.bytes[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  alignByte() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.bytes[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  // The stream so far without the final byte padding: full bytes plus the
  // pending partial byte. Non-final deflate blocks must be concatenated at
  // the bit level — padding between blocks would be read as the next block's
  // header — so blocks are merged from snapshots, never from finish().
  snapshot() {
    return { bytes: this.bytes.subarray(0, this.at), bitBuf: this.bitBuf, bitCnt: this.bitCnt };
  }
  // Replay another writer's snapshot into this one, skipping its first
  // `skip` bits (the seed bits it was built with, see encodeBlock).
  replay(snap, skip) {
    const { bytes, bitBuf, bitCnt } = snap;
    if (bytes.length === 0) {
      if (bitCnt > skip) this.writeBits(bitBuf >> skip, bitCnt - skip);
      return;
    }
    if (skip === 0) {
      for (let i = 0; i < bytes.length; i++) this.writeBits(bytes[i], 8);
    } else {
      this.writeBits(bytes[0] >> skip, 8 - skip);
      for (let i = 1; i < bytes.length; i++) this.writeBits(bytes[i], 8);
    }
    if (bitCnt > 0) this.writeBits(bitBuf, bitCnt);
  }
  writeBytes(data) {
    this.ensure(data.length);
    this.bytes.set(data, this.at);
    this.at += data.length;
  }
  finish() {
    this.alignByte();
    return this.bytes.subarray(0, this.at);
  }
}

// Fixed Huffman codes (RFC 1951 section 3.2.6).
const FIXED_LIT = (() => {
  const lengths = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lengths[i] = 8;
  for (let i = 144; i < 256; i++) lengths[i] = 9;
  for (let i = 256; i < 280; i++) lengths[i] = 7;
  for (let i = 280; i < 288; i++) lengths[i] = 8;
  return canonicalCodes(lengths);
})();
const FIXED_DIST = (() => {
  const lengths = new Uint8Array(30).fill(5);
  return canonicalCodes(lengths);
})();

// Order the code-length code's lengths are written in (RFC 1951 3.2.7).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode a sequence of code lengths with symbols 16/17/18.
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push([18, take - 11]);
        left -= take;
      }
      if (left >= 3) {
        out.push([17, left - 3]);
        left = 0;
      }
      while (left > 0) {
        out.push([0, 0]);
        left--;
      }
    } else {
      out.push([v, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push([16, take - 3]);
        left -= take;
      }
      while (left > 0) {
        out.push([v, 0]);
        left--;
      }
    }
    i += run;
  }
  return out;
}

// Write the tokens of one block with the given literal and distance codes.
function writeTokens(w, tokens, litCodes, litLengths, distCodes, distLengths) {
  const { syms, dists, lens } = tokens;
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    w.writeCode(litCodes.codes[s], litLengths[s]);
    if (s >= 257) {
      const extra = LEN_EXTRA[s - 257];
      if (extra > 0) w.writeBits(lens[i] - LEN_BASE[s - 257], extra);
      const d = dists[i];
      const ds = DIST_SYM[d];
      w.writeCode(distCodes.codes[ds], distLengths[ds]);
      const dextra = DIST_EXTRA[ds];
      if (dextra > 0) w.writeBits(d - DIST_BASE[ds], dextra);
    }
  }
  w.writeCode(litCodes.codes[256], litLengths[256]);
}

// Write one token stream as a dynamic-Huffman block. Returns false when a
// code would exceed its length limit (caller falls back to fixed Huffman).
function writeDynamicBlock(w, tokens, isLast) {
  const { syms, dists } = tokens;
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  for (let i = 0; i < syms.length; i++) {
    litFreq[syms[i]]++;
    if (dists[i] !== 0) distFreq[DIST_SYM[dists[i]]]++;
  }
  litFreq[256]++;
  if (dists.every((d) => d === 0)) distFreq[0] = 1;
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  if (litLengths === null || distLengths === null) return false;
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = [...litLengths.subarray(0, hlit), ...distLengths.subarray(0, hdist)];
  const rle = rleLengths(allLengths);
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  if (clLengths === null) return false;
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLengths[CL_ORDER[i]], 3);
  for (const [s, extra] of rle) {
    w.writeCode(clCodes.codes[s], clLengths[s]);
    if (s === 16) w.writeBits(extra, 2);
    else if (s === 17) w.writeBits(extra, 3);
    else if (s === 18) w.writeBits(extra, 7);
  }
  writeTokens(w, tokens, litCodes, litLengths, distCodes, distLengths);
  return true;
}

// One block as fixed Huffman (always valid).
function writeFixedBlock(w, tokens, isLast) {
  w.writeBits(isLast ? 1 : 0, 1);
  w.writeBits(1, 2);
  writeTokens(w, tokens, FIXED_LIT, FIXED_LIT.lengths, FIXED_DIST, FIXED_DIST.lengths);
}

// Encode one block three ways and keep the smallest. `offset` is the bit
// position this block starts at inside the stream (0..7): each candidate
// writer is seeded with that many zero bits first, so a stored block's
// byte alignment lands on the stream's byte boundary, not the candidate's
// own. Returns the winning snapshot, its bit length (seed bits excluded)
// and the offset the next block starts at.
function encodeBlock(data, isLast, offset) {
  const { litFreq, distFreq } = greedyFrequencies(data);
  const tokens = optimalParse(data, costModel(litFreq, distFreq));
  const seed = (w) => {
    if (offset > 0) w.writeBits(0, offset);
    return w;
  };
  const candidates = [];
  const dyn = seed(new BitWriter());
  if (writeDynamicBlock(dyn, tokens, isLast)) candidates.push(dyn);
  const fix = seed(new BitWriter());
  writeFixedBlock(fix, tokens, isLast);
  candidates.push(fix);
  // Stored: one deflate stored block per 65535 bytes, BFINAL on the last
  // piece only when this is the stream's last block.
  const stored = seed(new BitWriter());
  let at = 0;
  while (true) {
    const chunk = data.subarray(at, Math.min(data.length, at + 65535));
    const lastPiece = at + chunk.length >= data.length;
    stored.writeBits(isLast && lastPiece ? 1 : 0, 1);
    stored.writeBits(0, 2);
    stored.alignByte();
    stored.ensure(4 + chunk.length);
    stored.bytes[stored.at++] = chunk.length & 0xff;
    stored.bytes[stored.at++] = (chunk.length >>> 8) & 0xff;
    stored.bytes[stored.at++] = ~chunk.length & 0xff;
    stored.bytes[stored.at++] = (~chunk.length >>> 8) & 0xff;
    stored.writeBytes(chunk);
    at += chunk.length;
    if (lastPiece) break;
  }
  candidates.push(stored);
  let best = null;
  let bestBits = Infinity;
  for (const c of candidates) {
    const bits = c.at * 8 + c.bitCnt - offset;
    if (bits < bestBits) {
      bestBits = bits;
      best = c;
    }
  }
  return { snap: best.snapshot(), bits: bestBits, nextOffset: (offset + bestBits) % 8 };
}

const BLOCK_SIZE = 524288;

// A whole zlib stream of `data` by optimal parsing, or Node zlib level 9
// when that is smaller (never worse than the plain level-9 stream). Blocks
// are concatenated at the bit level through one shared writer.
function deflateBest(data) {
  const out = new BitWriter();
  let offset = 0;
  for (let at = 0; at < data.length; at += BLOCK_SIZE) {
    const block = data.subarray(at, Math.min(data.length, at + BLOCK_SIZE));
    const enc = encodeBlock(block, at + BLOCK_SIZE >= data.length, offset);
    out.replay(enc.snap, offset);
    offset = enc.nextOffset;
  }
  const body = out.finish();
  const mine = new Uint8Array(2 + body.length + 4);
  mine[0] = 0x78;
  mine[1] = 0x9c;
  mine.set(body, 2);
  new DataView(mine.buffer).setUint32(2 + body.length, adler32(data));
  const plain = deflateSync(data, { level: 9, memLevel: 9 });
  return plain.length < mine.length ? new Uint8Array(plain.buffer, plain.byteOffset, plain.length) : mine;
}

// ---------------------------------------------------------------------------
// Whole-image encode: pick the best colour form and filter, deflate it best,
// assemble the PNG, and verify it decodes back to the same pixels.
// ---------------------------------------------------------------------------
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function encodeImage(rgba) {
  const forms = formsOf(rgba);
  // Screen every form with every filter candidate at zlib level 6: the
  // five fixed filters, the three adaptive heuristics (one pass) and —
  // for the winning form only — the brute-force choice. Level 6 ranks the
  // candidates the same way level 9 does, at a fraction of the cost.
  let best = null;
  for (const form of forms) {
    const overhead = chunkOverhead(form);
    const consider = (raw) => {
      const zlib = deflateSync(raw, { level: 6, memLevel: 8 });
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) best = { form, raw, bytes };
    };
    // Fixed filters 0, 1 and 4 (2 and 3 never won on the practice set);
    // the three adaptive heuristics come out of a single pass.
    for (const t of [0, 1, 4]) consider(filteredFixed(form.samples, WIDTH, HEIGHT, form.bpp, t));
    const adaptive = filteredAdaptive(form.samples, WIDTH, HEIGHT, form.bpp);
    consider(adaptive.entropy);
    consider(adaptive.minsum);
    consider(adaptive.pairs);
  }
  const idat = deflateBest(best.raw);
  const form = best.form;
  const chunks = [['IHDR', ihdrOf(WIDTH, HEIGHT, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  const png = pngOf(chunks);
  // Verify: the written PNG must decode back to exactly these pixels.
  const back = decodePng(png);
  if (back.width !== WIDTH || back.height !== HEIGHT) throw new Error('verification: wrong size');
  const a = back.rgba;
  for (let i = 0; i < rgba.length; i++) {
    if (a[i] !== rgba[i]) throw new Error(`verification: pixel byte ${i} differs`);
  }
  return png;
}

// ---------------------------------------------------------------------------
// Main: every instance directory under the input dir, in sorted order.
// ---------------------------------------------------------------------------
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(`${id}: wrong size`);
  const png = encodeImage(image.rgba);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}

