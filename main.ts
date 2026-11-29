// png-squeeze: a lossless PNG re-encoder. It reads each screenshot under the input directory, decodes it to
// RGBA pixels, and writes the same pixels back as the smallest PNG it can build within the run's time budget:
// the cheapest colour form that still holds every pixel exactly (palette, grey, grey+alpha, RGB, RGBA, or a
// colour form keyed transparent by tRNS), each row filtered by whichever of the five PNG filters screens best
// for that form, and the filtered bytes deflated at the strongest zlib settings that pay for themselves.
//
// Only Node's standard library is used. The program answers every instance directory <id> of the input with
// <output>/<id>/image.png, creating the per-instance output directories itself.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Paths and output-directory hygiene
// ---------------------------------------------------------------------------

const INPUT_DIR = resolve(process.env.MAKEFUN_INPUT_DIR ?? '/input');
const OUTPUT_DIR = resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

/** Empty `dir` of everything inside it (never the directory itself), restoring write permission as we go. */
function clearContents(dir: string): void {
  try {
    chmodSync(dir, 0o755);
  } catch {
    // A read-only mount or a missing directory is handled by the caller's mkdir.
  }
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      chmodSync(path, 0o755);
    } catch {
      // Files need no chmod before removal on the platforms this runs on; directories may.
    }
    rmSync(path, { recursive: true, force: true });
  }
}

/** Create `dir` (mode 755) when missing; when it exists, clear its contents only. */
function prepareDir(dir: string): void {
  if (existsSync(dir)) clearContents(dir);
  else mkdirSync(dir, { recursive: true, mode: 0o755 });
}

/** Write a file and normalise its mode to 644. */
function writeOut(path: string, bytes: Uint8Array): void {
  writeFileSync(path, bytes);
  try {
    chmodSync(path, 0o644);
  } catch {
    // Mode normalisation is best-effort; the bytes are what is scored.
  }
}

// ---------------------------------------------------------------------------
// PNG reading (the stored screenshots, and any PNG of the accepted shapes)
// ---------------------------------------------------------------------------

const CRC_TABLE = ((): Int32Array => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode a PNG of any accepted colour type to RGBA bytes, expanding palette, grey and tRNS forms. */
function decodePng(bytes: Uint8Array): DecodedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8; // signature
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8) throw new Error(`unsupported bit depth ${data[8]}`);
      if (data[12] !== 0) throw new Error('interlaced input is not supported');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType < 0 || idat.length === 0) throw new Error('input is not a readable PNG');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: height * (stride + 1),
  });
  if (raw.length !== height * (stride + 1)) throw new Error('inflated data has the wrong length');

  // Unfilter in place into a samples buffer.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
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
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error(`row ${y} has filter type ${ft}`);
    }
  }

  // Expand the samples to RGBA.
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
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette indices.
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG writing
// ---------------------------------------------------------------------------

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const view = new DataView(d.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

interface PngForm {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function pngOf(width: number, height: number, form: PngForm, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', ihdr(width, height, form.colourType)),
  ];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The overhead a form's PLTE/tRNS chunks add to its file, so screened sizes compare whole files. */
function formOverhead(form: PngForm): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length) + 57; // signature + IHDR + IDAT framing + IEND
}

// ---------------------------------------------------------------------------
// Image analysis: which exact colour forms are available
// ---------------------------------------------------------------------------

interface ColourInfo {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: ColourInfo[] | null; // null when the image holds more than 256 distinct RGBA values
}

/** One pass over the pixels: opacity, greyness, and the colour census (given up once it passes 256). */
function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  let many = false;
  const counts = new Map<number, number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, seen + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        word,
        r: word & 0xff,
        g: (word >>> 8) & 0xff,
        b: (word >>> 16) & 0xff,
        a: (word >>> 24) & 0xff,
        count,
      }));
  return { opaque, grey, colours };
}

/**
 * The single value an image may key as transparent through tRNS instead of carrying an alpha channel:
 * every pixel is either opaque or exactly this value at alpha 0, and no opaque pixel holds the value.
 * Returns the packed value (grey sample, or (r<<16)|(g<<8)|b), or null.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

/** The image's samples in a channel colour type (0 grey, 2 RGB, 4 grey+alpha, 6 RGBA). */
function samplesOf(rgba: Uint8Array, colourType: number): Uint8Array {
  if (colourType === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (colourType === 4) out[s + 1] = rgba[d + 3];
    else if (colourType === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette form of the image, its entries ordered `order` ('count' or 'luminance'), transparent entries first. */
function paletteForm(rgba: Uint8Array, colours: ColourInfo[], order: 'count' | 'luminance'): PngForm {
  const lum = (c: ColourInfo): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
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
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every colour form that holds this image exactly, each with the filter choices worth screening for it. */
function formsOf(rgba: Uint8Array, analysis: Analysis): { form: PngForm; filters: FilterChoice[] }[] {
  const out: { form: PngForm; filters: FilterChoice[] }[] = [];
  if (analysis.colours !== null) {
    out.push({ form: paletteForm(rgba, analysis.colours, 'count'), filters: [0] });
    out.push({ form: paletteForm(rgba, analysis.colours, 'luminance'), filters: [0, 'minsum'] });
    if (!analysis.grey) return out;
  }
  const key = analysis.opaque ? null : transparentKey(rgba, analysis.grey);
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (analysis.grey) {
    colourType = analysis.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = analysis.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = CHANNELS[colourType];
  out.push({
    form: { colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns },
    filters: [0, 2, 4, 'minsum'],
  });
  return out;
}

// ---------------------------------------------------------------------------
// Row filtering and its per-row choice heuristics
// ---------------------------------------------------------------------------

type FilterChoice = 0 | 1 | 2 | 3 | 4 | 'minsum';

/** Filter row `cur` by `type` into `out` (PNG's five filters; `prev` is the row above or null). */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The minimum-sum heuristic's cost of a filtered row: its bytes read as signed values, absolute, summed. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The filtered raw stream of an image's samples under one filter choice (a fixed type, or 'minsum'). */
function filteredSamples(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(
        choice,
        samples.subarray(y * stride, (y + 1) * stride),
        y === 0 ? null : samples.subarray((y - 1) * stride, y * stride),
        bpp,
        raw.subarray(at + 1, at + 1 + stride),
      );
    }
    return raw;
  }
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = signedSum(trials[t]);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// The squeeze: screen cheaply, then deflate the winner hard
// ---------------------------------------------------------------------------

/** The zlib settings the screen weighs each candidate with: fast enough to try every form and filter choice. */
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY } as const;

/** The smallest PNG of one image: screen every exact form and filter choice at level 6, then re-deflate the
 *  winning filtered data at level 9 under the strategies that can still shrink it, keeping the best stream. */
function squeeze(image: DecodedImage): Uint8Array {
  const { width, height, rgba } = image;
  const analysis = analyse(rgba);
  let bestForm: PngForm | null = null;
  let bestData: Uint8Array | null = null;
  let bestStream: Uint8Array | null = null;
  let bestSize = Infinity;
  for (const { form, filters } of formsOf(rgba, analysis)) {
    const overhead = formOverhead(form);
    for (const choice of filters) {
      const data = filteredSamples(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      const size = stream.length + overhead;
      if (size < bestSize) {
        bestSize = size;
        bestForm = form;
        bestData = data;
        bestStream = new Uint8Array(stream.buffer, stream.byteOffset, stream.length);
      }
    }
  }
  if (bestForm === null || bestData === null || bestStream === null) throw new Error('no exact form found');
  // The final squeeze: the winner's filtered bytes at level 9, under each strategy, and at the largest window
  // memory. Any stream larger than the screened one is simply not kept.
  const finals: { level: number; memLevel: number; strategy: number }[] = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  for (const opts of finals) {
    const stream = deflateSync(bestData, opts);
    if (stream.length + formOverhead(bestForm) < bestSize) {
      bestSize = stream.length + formOverhead(bestForm);
      bestStream = new Uint8Array(stream.buffer, stream.byteOffset, stream.length);
    }
  }
  return pngOf(width, height, bestForm, bestStream);
}

// ---------------------------------------------------------------------------
// The run: every instance of the set, answered in one pass
// ---------------------------------------------------------------------------

prepareDir(OUTPUT_DIR);
const ids = readdirSync(INPUT_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
for (const id of ids) {
  const input = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const image = decodePng(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  const png = squeeze(image);
  const dir = join(OUTPUT_DIR, id);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  writeOut(join(dir, 'image.png'), png);
}
