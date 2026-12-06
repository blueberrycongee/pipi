import { Picker, signal } from "nsh";
import { tr } from "../lib/i18n";
import { classifyMediaKind, mimeTypeForPath } from "../lib/media";
import { addAttachment, addFileAttachment, sessionState, toast } from "../store/app";
import { backend } from "../store/backend";

/**
 * Adding a photo to the message being written. On the computer images reach
 * the composer by paste (`views/Composer.tsx`); a phone pastes rarely and
 * holds its photos in the library, so the button over the composer opens the
 * system's photo picker (`Picker.pickImages` — the phone's own, no permission
 * asked) and each picked photo waits in the composer's tray as an attachment,
 * sent with the prompt the way pasted ones are.
 *
 * The computer needs nothing new: the `prompt` op already carries an image's
 * bytes (base64) across the link, so the photo never becomes a file on it.
 */

/** The image types Pi's providers take — the set `views/Composer.tsx` lets pastes attach. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);
/** A photo over this stays a path-like reference instead — the bound Composer toasts at. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Phone photos run far past what providers keep (they downscale again anyway); capped here so the wire stays light. */
const MAX_IMAGE_PX = 2048;

/** Whether the session's model can see images, as Composer's paste checks it. */
const vision = () => !!sessionState()?.model?.input?.includes("image");

/** Opens the photo picker and puts each pick on the draft as an attachment. Quiet on cancel. */
export async function attachImages() {
  if (!vision()) {
    toast("warning", tr("This model does not take images.", "当前模型不支持图片输入。"));
    return;
  }
  let picked;
  try {
    picked = await Picker.pickImages({ multiple: true, limit: 9, maxDimension: MAX_IMAGE_PX });
  } catch {
    // The picker capability is not in this build — nothing the user can do from here.
    toast("error", tr("The photo picker is not available.", "照片选择器不可用。"));
    return;
  }
  let oversized = 0;
  for (const image of picked) {
    const file = image.file;
    if (file.size > MAX_IMAGE_BYTES) {
      oversized++;
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mimeType = IMAGE_TYPES.has(file.type) ? (file.type === "image/jpg" ? "image/jpeg" : file.type) : "image/jpeg";
      addAttachment({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name: file.name || tr("Picked photo", "所选照片") });
    } catch {
      // A photo that will not read is skipped, as an unread paste is.
    }
  }
  if (oversized) toast("warning", tr("Images over 20 MB can't be attached.", "超过 20 MB 的图片无法作为附件。"));
}



export type MobileUploadState =
  | { name: "idle" }
  | { name: "uploading"; fileName: string; progress: number }
  | { name: "failed"; fileName: string; error: string };

const uploadState = signal<MobileUploadState>({ name: "idle" });
export const mobileUploadState = () => uploadState();

interface UploadTask {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

let failedUpload: UploadTask | undefined;
const UPLOAD_CHUNK_BYTES = 512 * 1024;

function uploadError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function uploadChunks(task: UploadTask) {
  const upload = backend().uploadFile;
  if (!upload) throw new Error(tr("File upload is not available on this connection.", "当前连接不支持文件上传。"));
  const uploadId = `u_${crypto.randomUUID().replace(/-/g, "")}`;
  const chunks = Math.max(1, Math.ceil(task.bytes.length / UPLOAD_CHUNK_BYTES));
  let finished;
  for (let index = 0; index < chunks; index++) {
    const offset = index * UPLOAD_CHUNK_BYTES;
    const bytes = task.bytes.subarray(offset, Math.min(task.bytes.length, offset + UPLOAD_CHUNK_BYTES));
    const final = index === chunks - 1;
    const reply = await upload({
      name: task.name,
      mimeType: task.mimeType,
      uploadId,
      offset,
      chunkBase64: Buffer.from(bytes).toString("base64"),
      dataBase64: "",
      ...(final ? { final: true } : {}),
    });
    if (final) finished = reply;
    uploadState.set({ name: "uploading", fileName: task.name, progress: Math.round(((index + 1) / chunks) * 100) });
  }
  if (!finished?.path) throw new Error(tr("The computer did not finish the upload.", "电脑未完成文件上传。"));
  return finished;
}

async function uploadWithRetry(task: UploadTask): Promise<boolean> {
  failedUpload = undefined;
  let lastError;
  // One immediate retry absorbs a dropped relay frame; after that the upload
  // pill keeps the exact file in hand and offers an explicit Retry.
  for (let attempt = 0; attempt < 2; attempt++) {
    uploadState.set({ name: "uploading", fileName: task.name, progress: 0 });
    try {
      const uploaded = await uploadChunks(task);
      addFileAttachment({
        path: uploaded.path,
        name: uploaded.name,
        kind: classifyMediaKind(uploaded.name, uploaded.mimeType),
        mimeType: uploaded.mimeType,
        size: uploaded.size,
      });
      uploadState.set({ name: "idle" });
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  const errorText = uploadError(lastError);
  failedUpload = task;
  uploadState.set({ name: "failed", fileName: task.name, error: errorText });
  return false;
}

/** Retries the exact failed file kept by the upload pill. */
export function retryFailedUpload() {
  const task = failedUpload;
  if (task) void uploadWithRetry(task);
}

/**
 * Adding any file to the message being written. Photos keep the base64 fast
 * path above; everything else is uploaded over the encrypted remote channel
 * into the computer's controlled temporary directory and rides on the prompt
 * as the host-local path agents can read with their ordinary file tools.
 */
export async function attachFiles() {
  const upload = backend().uploadFile;
  if (!upload) {
    toast("error", tr("File upload is not available on this connection.", "当前连接不支持文件上传。"));
    return;
  }
  let picked;
  try {
    picked = await Picker.pickFiles({ multiple: true, limit: 9, maxSize: MAX_IMAGE_BYTES });
  } catch {
    toast("error", tr("The file picker is not available.", "文件选择器不可用。"));
    return;
  }
  let oversized = 0;
  let failed = 0;
  for (const item of picked) {
    if (item.status !== "read" || !item.file) {
      oversized++;
      continue;
    }
    try {
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      const mimeType = item.type || item.file.type || mimeTypeForPath(item.name) || "application/octet-stream";
      const ok = await uploadWithRetry({
        name: item.name || item.file.name || tr("Picked file", "所选文件"),
        mimeType,
        bytes,
      });
      if (!ok) failed++;
    } catch {
      failed++;
    }
  }
  if (oversized) toast("warning", tr("Files over 20 MB can't be uploaded.", "超过 20 MB 的文件无法上传。"));
  if (failed) toast("error", tr("Some files could not be uploaded.", "部分文件上传失败。"));
}
