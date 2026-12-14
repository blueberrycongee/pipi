import * as fs from "fs/promises";
import type { ImageDimensions } from "./image-size";

const VIDEO_EXT = /\.(?:mp4|mov|m4v)$/i;
const MAX_MOOV_BYTES = 16 * 1024 * 1024;
/** Stay under nsh's 64 MiB `fs.readFile` and in-flight quota when `fs.open` is unavailable. */
const MAX_FULL_READ_BYTES = 48 * 1024 * 1024;
const MAX_BOX_STEPS = 4096;
const MAX_SAFE_HI = Math.floor(Number.MAX_SAFE_INTEGER / 0x100000000);

interface OptionalFileHandle {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ isFile(): boolean; size: number }>;
  close(): Promise<void>;
}

interface FsWithOptionalOpen {
  open?: (path: string, flags: string) => Promise<OptionalFileHandle>;
}

export interface VideoByteReader {
  readonly size: number;
  readAt(offset: number, length: number): Promise<Uint8Array>;
}

function readUint32BE(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function readInt32BE(bytes: Uint8Array, at: number): number {
  return (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
}

function readUint64BE(bytes: Uint8Array, at: number): number | undefined {
  const hi = readUint32BE(bytes, at);
  if (hi > MAX_SAFE_HI) return undefined;
  const lo = readUint32BE(bytes, at + 4);
  const value = hi * 0x100000000 + lo;
  return Number.isSafeInteger(value) ? value : undefined;
}

function readFourCC(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function parseBoxHeader(
  bytes: Uint8Array,
  start: number,
  end: number,
): { type: string; headerSize: number; boxSize: number } | undefined {
  if (start + 8 > end) return undefined;
  const size32 = readUint32BE(bytes, start);
  const type = readFourCC(bytes, start + 4);
  let headerSize = 8;
  let boxSize = size32;
  if (size32 === 1) {
    if (start + 16 > end) return undefined;
    const size64 = readUint64BE(bytes, start + 8);
    if (size64 === undefined || size64 < 16) return undefined;
    headerSize = 16;
    boxSize = size64;
  } else if (size32 === 0) {
    boxSize = end - start;
  } else if (size32 < 8) {
    return undefined;
  }
  if (boxSize < headerSize || start + boxSize > end) return undefined;
  return { type, headerSize, boxSize };
}

function parseTkhd(bytes: Uint8Array, start: number, end: number): ImageDimensions | undefined {
  if (start + 4 > end) return undefined;
  const version = bytes[start];
  let matrixOffset: number;
  let widthOffset: number;
  let heightOffset: number;
  let requiredSize: number;
  if (version === 0) {
    matrixOffset = start + 40;
    widthOffset = start + 76;
    heightOffset = start + 80;
    requiredSize = 84;
  } else if (version === 1) {
    matrixOffset = start + 52;
    widthOffset = start + 88;
    heightOffset = start + 92;
    requiredSize = 96;
  } else {
    return undefined;
  }
  if (start + requiredSize > end) return undefined;

  let width = Math.round(readUint32BE(bytes, widthOffset) / 65536);
  let height = Math.round(readUint32BE(bytes, heightOffset) / 65536);
  if (width <= 0 || height <= 0) return undefined;

  // 3x3 display matrix [a, b, u, c, d, v, x, y, w] in 16.16 / 2.30 fixed point.
  const a = readInt32BE(bytes, matrixOffset);
  const b = readInt32BE(bytes, matrixOffset + 4);
  const c = readInt32BE(bytes, matrixOffset + 12);
  const d = readInt32BE(bytes, matrixOffset + 16);
  if (a === 0 && d === 0 && b !== 0 && c !== 0) {
    const tmp = width;
    width = height;
    height = tmp;
  }
  return { width, height };
}

function parseMdiaHandler(bytes: Uint8Array, start: number, end: number): string | undefined {
  let offset = start;
  let steps = 0;
  while (offset + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const box = parseBoxHeader(bytes, offset, end);
    if (!box) break;
    if (box.type === "hdlr") {
      const payloadStart = offset + box.headerSize;
      const payloadEnd = offset + box.boxSize;
      if (payloadStart + 12 <= payloadEnd) {
        return readFourCC(bytes, payloadStart + 8);
      }
      return undefined;
    }
    offset += box.boxSize;
  }
  return undefined;
}

function parseTrak(bytes: Uint8Array, start: number, end: number): { dims?: ImageDimensions; isVideo: boolean } {
  let dims: ImageDimensions | undefined;
  let isVideo = false;
  let offset = start;
  let steps = 0;
  while (offset + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const box = parseBoxHeader(bytes, offset, end);
    if (!box) break;
    const payloadStart = offset + box.headerSize;
    const payloadEnd = offset + box.boxSize;
    if (box.type === "tkhd" && !dims) {
      dims = parseTkhd(bytes, payloadStart, payloadEnd);
    } else if (box.type === "mdia" && !isVideo) {
      isVideo = parseMdiaHandler(bytes, payloadStart, payloadEnd) === "vide";
    }
    if (dims && isVideo) break;
    offset += box.boxSize;
  }
  return { dims, isVideo };
}

function parseMoovPayload(bytes: Uint8Array, start: number, end: number): ImageDimensions | undefined {
  let fallback: ImageDimensions | undefined;
  let offset = start;
  let steps = 0;
  while (offset + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const box = parseBoxHeader(bytes, offset, end);
    if (!box) break;
    if (box.type === "trak") {
      const { dims, isVideo } = parseTrak(bytes, offset + box.headerSize, offset + box.boxSize);
      if (dims) {
        if (isVideo) return dims;
        if (!fallback) fallback = dims;
      }
    }
    offset += box.boxSize;
  }
  return fallback;
}

/** Parses natural display dimensions from an in-memory ISOBMFF (MP4 / MOV / M4V) buffer. */
export function parseVideoDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const end = bytes.length;
  let offset = 0;
  let steps = 0;
  while (offset + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const box = parseBoxHeader(bytes, offset, end);
    if (!box) return undefined;
    if (box.type === "moov") {
      const payloadSize = box.boxSize - box.headerSize;
      if (payloadSize > MAX_MOOV_BYTES) return undefined;
      return parseMoovPayload(bytes, offset + box.headerSize, offset + box.boxSize);
    }
    offset += box.boxSize;
  }
  return undefined;
}

/**
 * Walks top-level ISOBMFF boxes through a random-access reader, skipping `mdat`
 * payloads directly and reading only the `moov` header payload into memory.
 */
export async function parseVideoDimensionsFromReader(reader: VideoByteReader): Promise<ImageDimensions | undefined> {
  const fileSize = reader.size;
  if (!Number.isSafeInteger(fileSize) || fileSize < 16) return undefined;

  let offset = 0;
  let steps = 0;
  while (offset + 8 <= fileSize && steps++ < MAX_BOX_STEPS) {
    const header = await reader.readAt(offset, 8);
    if (header.length < 8) return undefined;

    const size32 = readUint32BE(header, 0);
    const type = readFourCC(header, 4);
    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (offset + 16 > fileSize) return undefined;
      const ext = await reader.readAt(offset + 8, 8);
      if (ext.length < 8) return undefined;
      const size64 = readUint64BE(ext, 0);
      if (size64 === undefined || size64 < 16) return undefined;
      headerSize = 16;
      boxSize = size64;
    } else if (size32 === 0) {
      boxSize = fileSize - offset;
    } else if (size32 < 8) {
      return undefined;
    }

    if (boxSize < headerSize || offset + boxSize > fileSize) return undefined;

    if (type === "moov") {
      const payloadSize = boxSize - headerSize;
      if (payloadSize <= 0 || payloadSize > MAX_MOOV_BYTES) return undefined;
      const payload = await reader.readAt(offset + headerSize, payloadSize);
      if (payload.length < payloadSize) return undefined;
      return parseMoovPayload(payload, 0, payload.length);
    }

    offset += boxSize;
  }

  return undefined;
}

let readQueue: Promise<void> = Promise.resolve();

function serializeFullRead<T>(task: () => Promise<T>): Promise<T> {
  const next = readQueue.then(task, task);
  readQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function readExactFromHandle(handle: OptionalFileHandle, offset: number, length: number): Promise<Uint8Array> {
  const buf = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const res = await handle.read(buf, filled, length - filled, offset + filled);
    if (res.bytesRead <= 0) break;
    filled += res.bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

/**
 * Probes natural display dimensions (`width × height`, rotation-adjusted) from a
 * local `.mp4` / `.mov` / `.m4v` file. Never throws on missing or corrupt files.
 */
export async function readVideoDimensions(filePath: string): Promise<ImageDimensions | undefined> {
  if (!filePath || !VIDEO_EXT.test(filePath)) return undefined;

  try {
    const openFn = (fs as unknown as FsWithOptionalOpen).open;
    if (typeof openFn === "function") {
      const handle = await openFn(filePath, "r");
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size < 16) return undefined;
        return await parseVideoDimensionsFromReader({
          size: st.size,
          readAt: (offset, length) => readExactFromHandle(handle, offset, length),
        });
      } finally {
        await handle.close().catch(() => undefined);
      }
    }

    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size < 16 || st.size > MAX_FULL_READ_BYTES) return undefined;
    return await serializeFullRead(async () => {
      const bytes = await fs.readFile(filePath);
      return parseVideoDimensions(bytes);
    });
  } catch {
    return undefined;
  }
}
