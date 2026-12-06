// The QR codes `lib/qr.ts` makes, read back by a decoder that is not ours:
// macOS's Vision framework, through a few lines of Swift. Skipped where there
// is no `swift` (the encoder's structure is still checked).
//
//   node --test dev/qr.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { qrCode } from "../lib/qr.ts";

const SAMPLES = [
  "pipi",
  "pipi://pair?v=1&id=h_Zk3vJx0aQw8L&n=Pip%27s%20MacBook%20Pro&a=192.168.1.23%3A47600,10.0.0.7%3A47600&c=7K2Q9XM4TB1R",
  "pipi://pair?v=1&id=h_Zk3vJx0aQw8L&n=%E7%9A%AE%E7%9A%AE%E7%9A%84%E7%94%B5%E8%84%91&a=192.168.1.23%3A47600,10.0.0.7%3A47600,100.101.102.103%3A47600&c=7K2Q9XM4TB1R&r=https%3A%2F%2Fcloud.example.com",
  "皮皮 — ünïcödé 🙂",
  "x".repeat(250),
];

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A grayscale PNG of the code: `scale` pixels a module, four modules of quiet zone. */
function png(code, scale = 8) {
  const quiet = 4;
  const side = (code.size + quiet * 2) * scale;
  const raw = Buffer.alloc((side + 1) * side, 255);
  for (let y = 0; y < side; y++) {
    raw[y * (side + 1)] = 0;
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - quiet;
      const my = Math.floor(y / scale) - quiet;
      const dark = mx >= 0 && my >= 0 && mx < code.size && my < code.size && code.modules[my * code.size + mx];
      if (dark) raw[y * (side + 1) + 1 + x] = 0;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const DECODER = `
import Foundation
import Vision
import AppKit
for file in CommandLine.arguments.dropFirst() {
  guard let image = NSImage(contentsOfFile: file), let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("!unreadable"); continue }
  let request = VNDetectBarcodesRequest()
  request.symbologies = [.qr]
  try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([request])
  let text = (request.results ?? []).compactMap { $0.payloadStringValue }.first
  print(text.map { Data($0.utf8).base64EncodedString() } ?? "!none")
}
`;

test("a code has the size its version says, and too long a text has none", () => {
  assert.equal(qrCode("pipi", "M").size, 21);
  assert.equal(qrCode("x".repeat(250), "L").size, 4 * 10 + 17);
  assert.equal(qrCode("x".repeat(400), "M"), undefined);
  // The three finder patterns are where a reader looks for them.
  const code = qrCode(SAMPLES[1]);
  const dark = (x, y) => code.modules[y * code.size + x] === 1;
  for (const [cx, cy] of [[3, 3], [code.size - 4, 3], [3, code.size - 4]]) {
    assert.ok(dark(cx, cy) && dark(cx - 3, cy - 3) && !dark(cx - 2, cy - 2));
  }
});

test("the system's decoder reads back what was encoded", (t) => {
  if (process.platform !== "darwin" || spawnSync("swift", ["--version"]).status !== 0) return t.skip("needs macOS and swift");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-qr-"));
  const cases = [];
  for (const level of ["L", "M"]) {
    SAMPLES.forEach((text, at) => {
      const code = qrCode(text, level);
      if (!code) return;
      const file = path.join(dir, `${level}-${at}.png`);
      fs.writeFileSync(file, png(code));
      cases.push({ text, file, level });
    });
  }
  const script = path.join(dir, "decode.swift");
  fs.writeFileSync(script, DECODER);
  const lines = execFileSync("swift", [script, ...cases.map((entry) => entry.file)], { encoding: "utf8", timeout: 120_000 }).trim().split("\n");
  cases.forEach((entry, at) => {
    const read = lines[at]?.startsWith("!") ? lines[at] : Buffer.from(lines[at] ?? "", "base64").toString("utf8");
    assert.equal(read, entry.text, `level ${entry.level}, ${entry.text.length} characters`);
  });
});
