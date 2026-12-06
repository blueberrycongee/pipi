// Small runtime-neutral helpers for the Worker cloud.

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const failure = (status, error, message) => json({ error, message }, status);

export async function readJson(request, maxBytes = 16 * 1024) {
  const tooLarge = () => Object.assign(new Error("Request too large"), { status: 413, code: "too_large" });
  const declared = Number(request.headers?.get?.("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  let text = "";
  if (request.body && typeof request.body.getReader === "function") {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value?.byteLength ?? 0;
      if (size > maxBytes) {
        try {
          await reader.cancel("too_large");
        } catch {}
        throw tooLarge();
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    text = parts.join("");
  } else {
    text = await request.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw tooLarge();
  }
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw Object.assign(new Error("Unreadable request"), { status: 400, code: "bad_json" });
  }
}

export const bearer = (request) => /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
export const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();
export const isEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

export function randomBytes(length) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function base64url(bytes) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(at, at + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const randomId = (prefix, bytes = 12) => `${prefix}_${base64url(randomBytes(bytes))}`;

export async function sha256Text(value) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)))));
}

/** Constant-time comparison for equal-length encoded hashes. */
export function sameText(a, b) {
  const one = String(a);
  const two = String(b);
  if (one.length !== two.length) return false;
  let diff = 0;
  for (let at = 0; at < one.length; at++) diff |= one.charCodeAt(at) ^ two.charCodeAt(at);
  return diff === 0;
}

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export function errorResponse(error) {
  if (error instanceof HttpError) return failure(error.status, error.code, error.message);
  if (error?.status && error?.code) return failure(error.status, error.code, error.message);
  console.error("worker request failed", error);
  return failure(500, "internal", "Something went wrong");
}

export function bytesOf(message) {
  if (typeof message === "string") return new TextEncoder().encode(message);
  if (message instanceof Uint8Array) return message;
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  if (ArrayBuffer.isView(message)) return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  return new Uint8Array(0);
}
