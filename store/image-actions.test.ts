import * as fs from "fs/promises";
import { afterAll, expect, test } from "nsh/test";
import { removeTempDirs, tempDir } from "../tests/temp-tree";
import { tr } from "../lib/i18n";
import { activeToasts, dismissToast } from "./app";
import { copyImage, saveImageAs } from "./image-actions";

afterAll(removeTempDirs);
const data = "AP8BAgM=";
const bytes = Buffer.from(data, "base64");
const src = `data:image/png;base64,${data}`;
const lastToast = () => activeToasts()[activeToasts().length - 1];

test("copy passes through data URLs and encodes local paths and escaped file URLs with the image MIME", async () => {
  const dir = tempDir("pipi-copy-image");
  await fs.mkdir(dir);
  const copied: string[] = [];
  const write = async (value: string) => { copied.push(value); };
  await copyImage({ src }, write);
  expect(copied).toEqual([src]);
  expect(lastToast().text).toBe(tr("Copied image", "已复制图片"));
  for (const ext of ["png", "jpg", "webp", "gif", "avif"]) {
    const path = `${dir}/test card.${ext}`;
    await fs.writeFile(path, bytes);
    await copyImage(ext === "webp" ? { src: `file://${path.replace(" ", "%20")}` } : { path }, write);
    expect(copied[copied.length - 1]).toBe(`data:image/${ext === "jpg" ? "jpeg" : ext};base64,${data}`);
  }
});

test("clipboard rejection and unreadable paths show errors without reporting success", async () => {
  await copyImage({ src }, async () => { throw new Error("clipboard unavailable"); });
  expect(lastToast().tone).toBe("error");
  expect(lastToast().text).toContain("clipboard unavailable");
  let calls = 0;
  await copyImage({ path: `${tempDir("pipi-absent")}/absent.jpg` }, async () => { calls++; });
  expect(calls).toBe(0);
  expect(lastToast().text).toContain(tr("Could not copy image", "无法复制图片"));
});

test("Save As suggests the source format and writes original local, inline and data URL bytes", async () => {
  const dir = tempDir("pipi-save-image");
  await fs.mkdir(dir);
  const path = `${dir}/local photo.jpeg`;
  await fs.writeFile(path, bytes);
  const names: string[] = [];
  let filter: string[] | undefined;
  await saveImageAs({ path, title: "Caption" }, async (options) => {
    names.push(options!.fileName!);
    filter = options?.filters?.[0].extensions;
    return `${dir}/copy.jpg`;
  });
  await saveImageAs({ title: "Chart", data, mimeType: "image/avif" }, async (options) => {
    names.push(options!.fileName!);
    return `${dir}/chart.avif`;
  });
  await saveImageAs({ src }, async () => `${dir}/inline.png`);
  expect(filter).toEqual(["jpg", "jpeg"]);
  expect(names).toEqual(["local photo.jpeg", "Chart.avif"]);
  for (const name of ["copy.jpg", "chart.avif", "inline.png"]) {
    expect(Buffer.from(await fs.readFile(`${dir}/${name}`)).toString("base64")).toBe(data);
  }
  expect(lastToast().text).toBe(tr("Saved image", "已保存图片"));
});

test("HTTPS actions respect cancellation, response MIME, HTTP failures and the clipboard limit", async () => {
  const dir = tempDir("pipi-image-fetch");
  await fs.mkdir(dir);
  const original = globalThis.fetch;
  const item = { remoteUrl: "https://example.com/test.webp?token=x" };
  const copied: string[] = [];
  const write = async (value: string) => { copied.push(value); };
  let calls = 0;
  try {
    globalThis.fetch = async () => {
      calls++;
      return new Response(bytes, { headers: { "content-type": "image/gif" } });
    };
    for (const toast of activeToasts()) dismissToast(toast.id);
    await saveImageAs(item, async () => null);
    expect(activeToasts().length).toBe(0);
    expect(calls).toBe(0);
    await saveImageAs(item, async () => `${dir}/download.gif`);
    expect(Buffer.from(await fs.readFile(`${dir}/download.gif`)).toString("base64")).toBe(data);
    await copyImage(item, write);
    expect(copied).toEqual([`data:image/gif;base64,${data}`]);
    globalThis.fetch = async () => new Response(null, { status: 503 });
    await copyImage(item, write);
    expect(lastToast().text).toContain("HTTP 503");
    await saveImageAs(item, async () => `${dir}/download.gif`);
    expect(lastToast().text).toContain(tr("Could not save image", "无法保存图片"));
    expect(Buffer.from(await fs.readFile(`${dir}/download.gif`)).toString("base64")).toBe(data);
    globalThis.fetch = async () => new Response(bytes, { headers: { "content-length": "50331649" } });
    await copyImage(item, write);
    expect(lastToast().text).toContain("48");
    expect(copied.length).toBe(1);
  } finally {
    globalThis.fetch = original;
  }
});

test("large inline images route all decoded bytes to the desktop writer", async () => {
  const path = `${tempDir("pipi-image-large")}/large.png`;
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 37);
  large[large.length - 1] = 255;
  let written: Uint8Array | undefined;
  await saveImageAs({ data: large.toString("base64"), mimeType: "image/png" }, async () => path, async (target, source) => {
    if (target === path && typeof source !== "string") written = source;
  });
  expect(written?.length).toBe(large.length);
  expect(written?.[3 * 1024 * 1024]).toBe(37);
  expect(written?.[large.length - 1]).toBe(255);
});
