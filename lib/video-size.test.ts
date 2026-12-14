import * as fs from "fs/promises";
import { afterAll, expect, test } from "nsh/test";
import wideVideoUrl from "../dev/media-fixture-wide.mp4";
import { removeTempDirs, removeTree, tempDir } from "../tests/temp-tree";
import { parseVideoDimensions, parseVideoDimensionsFromReader, readVideoDimensions, type VideoByteReader } from "./video-size";

afterAll(removeTempDirs);

const MATRIX_IDENTITY = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const MATRIX_ROTATE_90 = [0, 0x00010000, 0, -0x00010000, 0, 0, 0, 0, 0x40000000];
const MATRIX_ROTATE_180 = [-0x00010000, 0, 0, 0, -0x00010000, 0, 0, 0, 0x40000000];
const MATRIX_ROTATE_270 = [0, -0x00010000, 0, 0x00010000, 0, 0, 0, 0, 0x40000000];

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function writeFourCC(target: Uint8Array, offset: number, type: string) {
  for (let i = 0; i < 4; i++) target[offset + i] = type.charCodeAt(i);
}

function makeBox(type: string, payload: Uint8Array, mode: "normal" | "largesize" | "eof" = "normal"): Uint8Array {
  if (mode === "largesize") {
    const out = new Uint8Array(16 + payload.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, 1);
    writeFourCC(out, 4, type);
    const total = 16 + payload.length;
    view.setUint32(8, Math.floor(total / 0x100000000));
    view.setUint32(12, total >>> 0);
    out.set(payload, 16);
    return out;
  }
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, mode === "eof" ? 0 : 8 + payload.length);
  writeFourCC(out, 4, type);
  out.set(payload, 8);
  return out;
}

function makeTkhd(width: number, height: number, opts?: { version?: 0 | 1; matrix?: number[] }): Uint8Array {
  const version = opts?.version ?? 0;
  const payload = new Uint8Array(version === 1 ? 96 : 84);
  const view = new DataView(payload.buffer);
  payload[0] = version;
  const matrixOffset = version === 1 ? 52 : 40;
  const widthOffset = version === 1 ? 88 : 76;
  const heightOffset = version === 1 ? 92 : 80;
  const matrix = opts?.matrix ?? MATRIX_IDENTITY;
  for (let i = 0; i < 9; i++) {
    view.setInt32(matrixOffset + i * 4, matrix[i] ?? 0);
  }
  view.setUint32(widthOffset, Math.round(width * 65536) >>> 0);
  view.setUint32(heightOffset, Math.round(height * 65536) >>> 0);
  return makeBox("tkhd", payload);
}

function makeHdlr(handlerType: string): Uint8Array {
  const payload = new Uint8Array(24);
  writeFourCC(payload, 8, handlerType);
  return makeBox("hdlr", payload);
}

function makeTrak(opts: { width: number; height: number; handler?: string; version?: 0 | 1; matrix?: number[] }): Uint8Array {
  const tkhd = makeTkhd(opts.width, opts.height, { version: opts.version, matrix: opts.matrix });
  const parts: Uint8Array[] = [tkhd];
  if (opts.handler) {
    parts.push(makeBox("mdia", makeHdlr(opts.handler)));
  }
  return makeBox("trak", concatBytes(...parts));
}

function makeFtyp(): Uint8Array {
  const payload = new Uint8Array(12);
  writeFourCC(payload, 0, "isom");
  writeFourCC(payload, 8, "mp42");
  return makeBox("ftyp", payload);
}

test("readVideoDimensions parses standard faststart MP4 and the bundled wide fixture", async () => {
  const dir = tempDir("pipi-video-size-faststart");
  await fs.mkdir(dir, { recursive: true });
  const faststartPath = `${dir}/screen-3x2.mp4`;
  const fixturePath = `${dir}/wide-cut.mp4`;
  const faststart = concatBytes(
    makeFtyp(),
    makeBox("moov", makeTrak({ width: 2400, height: 1664, handler: "vide" })),
    makeBox("mdat", new Uint8Array(64)),
  );
  await fs.writeFile(faststartPath, faststart);
  await fs.writeFile(fixturePath, new Uint8Array(await (await fetch(wideVideoUrl)).arrayBuffer()));

  try {
    expect(await readVideoDimensions(faststartPath)).toEqual({ width: 2400, height: 1664 });
    expect(await readVideoDimensions(fixturePath)).toEqual({ width: 1920, height: 1080 });
  } finally {
    await removeTree(dir);
  }
});

test("readVideoDimensions handles trailing moov, size=0 EOF box, and 64-bit largesize", async () => {
  const dir = tempDir("pipi-video-size-trailing");
  await fs.mkdir(dir, { recursive: true });
  const trailingPath = `${dir}/trailing.mov`;
  const largeBoxPath = `${dir}/largesize.m4v`;

  const trailing = concatBytes(
    makeFtyp(),
    makeBox("mdat", new Uint8Array(1024)),
    makeBox("moov", makeTrak({ width: 1600, height: 1200, handler: "vide", version: 1 }), "eof"),
  );
  const largeBox = concatBytes(
    makeFtyp(),
    makeBox("mdat", new Uint8Array(256), "largesize"),
    makeBox("moov", makeTrak({ width: 1080, height: 1080, handler: "vide" }), "largesize"),
  );

  await fs.writeFile(trailingPath, trailing);
  await fs.writeFile(largeBoxPath, largeBox);

  try {
    expect(await readVideoDimensions(trailingPath)).toEqual({ width: 1600, height: 1200 });
    expect(await readVideoDimensions(largeBoxPath)).toEqual({ width: 1080, height: 1080 });
  } finally {
    await removeTree(dir);
  }
});

test("parseVideoDimensionsFromReader skips >4 GiB 64-bit largesize mdat without reading its payload", async () => {
  const ftyp = makeFtyp();
  const mdatSize = 5_000_000_000; // > 2^32
  const mdatHeader = new Uint8Array(16);
  const mdatView = new DataView(mdatHeader.buffer);
  mdatView.setUint32(0, 1);
  writeFourCC(mdatHeader, 4, "mdat");
  mdatView.setUint32(8, Math.floor(mdatSize / 0x100000000));
  mdatView.setUint32(12, mdatSize >>> 0);

  const moov = makeBox("moov", makeTrak({ width: 2560, height: 1440, handler: "vide" }));
  const mdatOffset = ftyp.length;
  const moovOffset = mdatOffset + mdatSize;
  const totalSize = moovOffset + moov.length;
  let readCount = 0;

  const reader: VideoByteReader = {
    size: totalSize,
    async readAt(offset, length) {
      readCount++;
      if (offset >= mdatOffset + 16 && offset < moovOffset) {
        throw new Error(`Unexpected read inside mdat payload at ${offset}`);
      }
      if (offset < ftyp.length) return ftyp.subarray(offset, Math.min(ftyp.length, offset + length));
      if (offset >= mdatOffset && offset < mdatOffset + 16) {
        const rel = offset - mdatOffset;
        return mdatHeader.subarray(rel, Math.min(16, rel + length));
      }
      if (offset >= moovOffset) {
        const rel = offset - moovOffset;
        return moov.subarray(rel, Math.min(moov.length, rel + length));
      }
      return new Uint8Array(0);
    },
  };

  expect(await parseVideoDimensionsFromReader(reader)).toEqual({ width: 2560, height: 1440 });
  expect(readCount).toBeLessThanOrEqual(6);
});

test("parseVideoDimensions swaps dimensions for 90 and 270 degree display matrices and prefers vide tracks", () => {
  const rot90 = concatBytes(
    makeFtyp(),
    makeBox(
      "moov",
      concatBytes(
        makeTrak({ width: 640, height: 480, handler: "soun" }),
        makeTrak({ width: 1920, height: 1080, handler: "vide", matrix: MATRIX_ROTATE_90 }),
      ),
    ),
  );
  const rot270 = concatBytes(
    makeFtyp(),
    makeBox("moov", makeTrak({ width: 1920, height: 1080, handler: "vide", matrix: MATRIX_ROTATE_270 })),
  );
  const rot180 = concatBytes(
    makeFtyp(),
    makeBox("moov", makeTrak({ width: 1920, height: 1080, handler: "vide", matrix: MATRIX_ROTATE_180 })),
  );

  expect(parseVideoDimensions(rot90)).toEqual({ width: 1080, height: 1920 });
  expect(parseVideoDimensions(rot270)).toEqual({ width: 1080, height: 1920 });
  expect(parseVideoDimensions(rot180)).toEqual({ width: 1920, height: 1080 });
});

test("readVideoDimensions and parseVideoDimensions return undefined cleanly for invalid or unsupported inputs", async () => {
  const dir = tempDir("pipi-video-size-invalid");
  await fs.mkdir(dir, { recursive: true });
  const webmPath = `${dir}/clip.webm`;
  const truncatedPath = `${dir}/broken.mp4`;
  const zeroLoopPath = `${dir}/zero-size.mp4`;
  await fs.writeFile(webmPath, makeFtyp());
  await fs.writeFile(truncatedPath, new Uint8Array([0, 0, 0, 24, 0x6d, 0x6f, 0x6f, 0x76, 0, 0]));
  await fs.writeFile(zeroLoopPath, new Uint8Array([0, 0, 0, 4, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0, 0, 0, 0, 0]));

  try {
    expect(await readVideoDimensions(webmPath)).toBeUndefined();
    expect(await readVideoDimensions(truncatedPath)).toBeUndefined();
    expect(await readVideoDimensions(zeroLoopPath)).toBeUndefined();
    expect(await readVideoDimensions(`${dir}/missing.mp4`)).toBeUndefined();
    expect(parseVideoDimensions(new Uint8Array(0))).toBeUndefined();
    expect(parseVideoDimensions(new Uint8Array([0, 0, 0, 1, 0x6d, 0x6f, 0x6f, 0x76]))).toBeUndefined();
  } finally {
    await removeTree(dir);
  }
});
