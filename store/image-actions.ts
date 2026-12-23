import * as fs from "fs/promises";
import { Clipboard } from "nsh";
import { FileDialog } from "nsh/desktop";
import { basename } from "../lib/format";
import { tr } from "../lib/i18n";
import { fileExtension, fileUriToPath, mimeTypeForPath, RASTER_IMAGE_EXTS, type MediaItem } from "../lib/media";
import { saveLargeImage } from "../pi/sidecar";
import { toast } from "./app";

export type ImageSource = Partial<Pick<MediaItem, "src" | "data" | "mimeType" | "title" | "path" | "remoteUrl">>;
const WRITE_LIMIT = 8 * 1024 * 1024;

function checkCopySize(size: number) {
  if (size > 48 * 1024 * 1024) throw new Error(tr("Images over 48 MB cannot be copied.", "无法复制超过 48 MB 的图片。"));
}

function invalidImage() {
  return new Error(tr("Unsupported or corrupted image file.", "不支持或已损坏的图片文件。"));
}

function imageSource(item: ImageSource) {
  const src = item.src || item.path || item.remoteUrl || "";
  const name = item.title || tr("Image", "图片");
  const header = /^data:([^;,]*)(?:;[^,]*)?;base64,/i.exec(src);
  const path = fileUriToPath(src) ?? src;
  const mime = [header?.[1], !header ? mimeTypeForPath(path) : undefined, item.mimeType, mimeTypeForPath(name)]
    .find((value) => value?.startsWith("image/"))?.split(";")[0].toLowerCase() ?? "image/png";
  if (header || (!src && item.data)) {
    const data = header ? src.slice(header[0].length) : item.data!;
    if (!data) throw invalidImage();
    return { kind: "inline", data, mime, name } as const;
  }
  if (/^https:\/\//i.test(src)) return { kind: "remote", url: src, mime, name } as const;
  if (!path || /^(?:data:|[a-z][\w+.-]+:\/\/)/i.test(path)) throw invalidImage();
  return { kind: "local", path, mime, name: basename(path.replace(/\\/g, "/")) } as const;
}

async function download(url: string, copying: boolean) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type && !type.startsWith("image/") && type !== "application/octet-stream") throw invalidImage();
  if (copying) checkCopySize(Number(response.headers.get("content-length")));
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw invalidImage();
  return { bytes, mime: type?.startsWith("image/") ? type : undefined };
}

async function clipboardSource(item: ImageSource) {
  const source = imageSource(item);
  if (source.kind === "inline") {
    const { data, mime } = source;
    checkCopySize(Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0));
    return item.src || `data:${mime};base64,${data}`;
  }
  if (source.kind === "local") checkCopySize((await fs.stat(source.path)).size);
  const { bytes, mime } = source.kind === "remote"
    ? await download(source.url, true)
    : { bytes: await fs.readFile(source.path), mime: source.mime };
  checkCopySize(bytes.length);
  const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  return `data:${mime ?? source.mime};base64,${encoded}`;
}

export async function copyImage(item: ImageSource, write = (src: string) => Clipboard.writeImage(src)) {
  try {
    await write(await clipboardSource(item));
    toast("success", tr("Copied image", "已复制图片"));
  } catch (error) {
    toast("error", `${tr("Could not copy image", "无法复制图片")} — ${error instanceof Error ? error.message : error}`);
  }
}

function saveOptions({ name, mime }: ReturnType<typeof imageSource>) {
  const extensions = [...RASTER_IMAGE_EXTS].filter((ext) => mimeTypeForPath(`image.${ext}`) === mime);
  let fileName = name.replace(/[\\/:*?"<>|]/g, "_").trim() || tr("Image", "图片");
  const ext = fileExtension(fileName);
  if (extensions.length && !extensions.includes(ext)) {
    if (RASTER_IMAGE_EXTS.has(ext)) fileName = fileName.slice(0, -ext.length - 1);
    fileName += `.${extensions[0]}`;
  }
  return {
    title: tr("Save Image As…", "存储图像为…"),
    fileName,
    filters: [{ name: tr("Images", "图片"), extensions: extensions.length ? extensions : [...RASTER_IMAGE_EXTS] }],
  };
}

export async function saveImageAs(item: ImageSource, pick = FileDialog.saveFile, saveLarge = saveLargeImage) {
  try {
    const source = imageSource(item);
    const target = await pick(saveOptions(source));
    if (!target) return;
    if (source.kind === "local" && (await fs.stat(source.path)).size > WRITE_LIMIT) {
      await saveLarge(target, source.path);
    } else {
      const bytes = source.kind === "inline" ? Buffer.from(source.data, "base64")
        : source.kind === "remote" ? (await download(source.url, false)).bytes : await fs.readFile(source.path);
      if (!bytes.length) throw invalidImage();
      if (bytes.length > WRITE_LIMIT) await saveLarge(target, bytes);
      else await fs.writeFile(target, bytes);
    }
    toast("success", tr("Saved image", "已保存图片"));
  } catch (error) {
    toast("error", `${tr("Could not save image", "无法保存图片")} — ${error instanceof Error ? error.message : error}`);
  }
}
