/**
 * A QR code of a short text (ISO/IEC 18004, byte mode, versions 1–12), as
 * its grid of modules: what the pairing screen draws for a phone's camera to
 * read (`ui/QrCode.tsx`). No imports; `dev/qr.test.mjs` reads its output back
 * with the system's own decoder.
 */

export type QrLevel = "L" | "M";

export interface QrCode {
  /** Modules per side. */
  size: number;
  /** `size * size` modules, row by row: 1 is dark. */
  modules: Uint8Array;
}

const MAX_VERSION = 12;
/** Error-correction codewords per block, and the number of blocks, by level and version (index 0 unused). */
const ECC_PER_BLOCK: Record<QrLevel, number[]> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22],
};
const BLOCKS: Record<QrLevel, number[]> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8],
};
/** Centers of the alignment patterns, by version. */
const ALIGNMENT: number[][] = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58]];
/** The two bits that name the level in the format information. */
const LEVEL_BITS: Record<QrLevel, number> = { L: 1, M: 0 };

function rawCodewords(version: number) {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    modules -= (25 * count - 10) * count - 55;
    if (version >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}

const dataCodewords = (version: number, level: QrLevel) => rawCodewords(version) - ECC_PER_BLOCK[level][version] * BLOCKS[level][version];

/** Bits of the character count in byte mode. */
const countBits = (version: number) => (version <= 9 ? 8 : 16);

// ── Reed–Solomon over GF(256) ─────────────────────────────────────────────────────

function multiply(x: number, y: number) {
  let z = 0;
  for (let bit = 7; bit >= 0; bit--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> bit) & 1) * x;
  }
  return z & 0xff;
}

function divisor(degree: number) {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = multiply(root, 2);
  }
  return result;
}

function remainder(data: number[], generator: number[]) {
  const result = new Array<number>(generator.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < generator.length; i++) result[i] ^= multiply(generator[i], factor);
  }
  return result;
}

/** The data codewords with their error correction, in the order they are laid on the grid. */
function interleave(data: number[], version: number, level: QrLevel) {
  const blocks = BLOCKS[level][version];
  const eccLength = ECC_PER_BLOCK[level][version];
  const raw = rawCodewords(version);
  const shortBlocks = blocks - (raw % blocks);
  const shortLength = Math.floor(raw / blocks);
  const generator = divisor(eccLength);
  const parts: number[][] = [];
  for (let i = 0, at = 0; i < blocks; i++) {
    const chunk = data.slice(at, at + shortLength - eccLength + (i < shortBlocks ? 0 : 1));
    at += chunk.length;
    const ecc = remainder(chunk, generator);
    if (i < shortBlocks) chunk.push(0);
    parts.push(chunk.concat(ecc));
  }
  const result: number[] = [];
  for (let i = 0; i < parts[0].length; i++) {
    parts.forEach((part, j) => {
      // The padding byte of a short block is not data.
      if (i !== shortLength - eccLength || j >= shortBlocks) result.push(part[i]);
    });
  }
  return result;
}

// ── The grid ──────────────────────────────────────────────────────────────────────

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const FINDER_LIKE = [
  [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0],
  [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1],
];

/** How hard a grid is to read, as the standard scores it: the mask with the lowest score is used. */
function penalty(modules: Uint8Array, size: number) {
  let score = 0;
  const at = (x: number, y: number) => modules[y * size + x];
  for (let pass = 0; pass < 2; pass++) {
    const get = pass === 0 ? at : (x: number, y: number) => at(y, x);
    for (let y = 0; y < size; y++) {
      // Runs of one color, five or longer.
      let run = 1;
      for (let x = 1; x <= size; x++) {
        if (x < size && get(x, y) === get(x - 1, y)) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      // What a reader could take for a finder pattern.
      for (let x = 0; x + 11 <= size; x++) {
        for (const pattern of FINDER_LIKE) {
          let same = true;
          for (let k = 0; k < 11 && same; k++) same = get(x + k, y) === pattern[k];
          if (same) score += 40;
        }
      }
    }
  }
  // Blocks of one color.
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const color = at(x, y);
      if (color === at(x + 1, y) && color === at(x, y + 1) && color === at(x + 1, y + 1)) score += 3;
    }
  }
  // A share of dark modules far from half.
  let dark = 0;
  for (const module of modules) dark += module;
  const total = size * size;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

function utf8Bytes(text: string) {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low < 0xe000) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return bytes;
}

/**
 * The QR code of `text`, in the smallest version that holds it at `level`
 * (`"M"`: a code read off a screen needs no more). `undefined` when the text
 * is longer than a version 12 code holds (about 280 bytes at `"M"`).
 */
export function qrCode(text: string, level: QrLevel = "M"): QrCode | undefined {
  const bytes = utf8Bytes(text);
  let version = 1;
  while (version <= MAX_VERSION && 4 + countBits(version) + bytes.length * 8 > dataCodewords(version, level) * 8) version++;
  if (version > MAX_VERSION) return undefined;
  const capacity = dataCodewords(version, level);

  // The message: mode, length, bytes, terminator, padding.
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, countBits(version));
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) push(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | bits[i + bit];
    data.push(byte);
  }
  const codewords = interleave(data, version, level);

  const size = version * 4 + 17;
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  const set = (x: number, y: number, dark: boolean) => {
    modules[y * size + x] = dark ? 1 : 0;
    reserved[y * size + x] = 1;
  };

  // Timing patterns, finder patterns with their separators, alignment patterns.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  const centers = ALIGNMENT[version];
  const last = centers.length - 1;
  for (let i = 0; i <= last; i++) {
    for (let j = 0; j <= last; j++) {
      // The three corners are the finder patterns'.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) set(centers[i] + dx, centers[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  const formatBits = (mask: number) => {
    const value = (LEVEL_BITS[level] << 3) | mask;
    let rem = value;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const format = ((value << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((format >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  formatBits(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const info = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((info >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  // The codewords, in the zigzag from the lower right corner.
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - step : step;
        if (reserved[y * size + x] || index >= codewords.length * 8) continue;
        modules[y * size + x] = (codewords[index >>> 3] >>> (7 - (index & 7))) & 1;
        index++;
      }
    }
  }

  // The mask that reads best.
  let best: Uint8Array | undefined;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    formatBits(mask);
    const masked = modules.slice();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (!reserved[y * size + x] && MASKS[mask](x, y)) masked[y * size + x] ^= 1;
      }
    }
    const score = penalty(masked, size);
    if (score < bestScore) {
      bestScore = score;
      best = masked;
    }
  }
  return { size, modules: best! };
}
