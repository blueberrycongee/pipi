// A WebSocket server over Node's own `http` upgrade (RFC 6455), with nothing
// to install: the sidecars run on the user's Node with no `node_modules`, and
// the relay (`cloud/`) deploys as plain files.
//
//   server.on("upgrade", (req, socket, head) => {
//     const ws = acceptWebSocket(req, socket, head);
//     if (!ws) return;
//     ws.on("message", (data, isBinary) => ws.send(data));
//   });
//
// Messages are whole: fragments are joined, pings answered, a peer that sends
// more than `maxPayload` in one message is closed with 1009, and one that lets
// more than `maxBufferedBytes` pile up unwritten is dropped.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED = 32 * 1024 * 1024;

const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };
const utf8Strict = new TextDecoder("utf-8", { fatal: true });

/** One frame, unmasked: what a server sends. */
export function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/**
 * An accepted connection. Events: `message` (data, isBinary) — a `string` for
 * text, a `Buffer` for binary; `close` (code, reason), once; `error` never
 * throws for want of a listener.
 */
export class ServerWebSocket extends EventEmitter {
  #socket;
  #maxPayload;
  #maxBuffered;
  #buffered = Buffer.alloc(0);
  #fragments = [];
  #fragmentOpcode = 0;
  #fragmentBytes = 0;
  #closed = false;
  #closeSent = false;
  #pingTimer;
  #alive = true;

  constructor(socket, head, options = {}) {
    super();
    this.#socket = socket;
    this.#maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;
    // Outbound bytes the peer has not drained: a slow consumer is a memory
    // sink on this side, so past `maxBufferedBytes` the socket is dropped.
    this.#maxBuffered = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED;
    this.on("error", () => {});
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.#read(chunk));
    socket.on("end", () => this.terminate());
    socket.on("close", () => this.#finish(1006, ""));
    socket.on("error", (error) => {
      this.emit("error", error);
      this.#finish(1006, "");
    });
    const interval = options.pingIntervalMs ?? 25_000;
    if (interval > 0) {
      // A peer that vanished without a FIN (a phone leaving Wi-Fi) answers no ping: two silent intervals end it.
      this.#pingTimer = setInterval(() => {
        if (!this.#alive) return this.terminate();
        this.#alive = false;
        this.#write(encodeFrame(OP.ping, Buffer.alloc(0)));
      }, interval);
      this.#pingTimer.unref?.();
    }
    if (head?.length) queueMicrotask(() => this.#read(head));
  }

  get closed() {
    return this.#closed;
  }

  /** Bytes waiting in the socket's write buffer: what a sender paces itself by. */
  get bufferedAmount() {
    return this.#socket.writableLength ?? 0;
  }

  /** Sends a text (`string`) or binary (`Buffer` / `Uint8Array`) message. */
  send(data) {
    if (this.#closed || this.#closeSent) return false;
    const binary = typeof data !== "string";
    const payload = binary ? Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length) : Buffer.from(data, "utf8");
    return this.#write(encodeFrame(binary ? OP.binary : OP.text, payload));
  }

  /** Starts the close handshake; the socket ends once the peer answers, or shortly after. */
  close(code = 1000, reason = "") {
    if (this.#closed || this.#closeSent) return;
    this.#closeSent = true;
    const text = Buffer.from(String(reason).slice(0, 120), "utf8");
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2);
    this.#write(encodeFrame(OP.close, payload));
    const timer = setTimeout(() => this.terminate(), 2_000);
    timer.unref?.();
    this.#socket.end();
  }

  /** Drops the connection now. */
  terminate() {
    if (this.#closed) return;
    this.#socket.destroy();
    this.#finish(1006, "");
  }

  #write(frame) {
    if (this.#socket.destroyed) return false;
    try {
      this.#socket.write(frame);
      if (this.#socket.writableLength > this.#maxBuffered) {
        this.#socket.destroy();
        this.#finish(1009, "Backlogged");
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  #finish(code, reason) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#pingTimer);
    this.emit("close", code, reason);
  }

  #fail(code, reason) {
    this.close(code, reason);
    this.#socket.destroy();
    this.#finish(code, reason);
  }

  #read(chunk) {
    if (this.#closed) return;
    this.#alive = true;
    this.#buffered = this.#buffered.length ? Buffer.concat([this.#buffered, chunk]) : chunk;
    for (;;) {
      const buffer = this.#buffered;
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const reserved = buffer[0] & 0x70;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (reserved) return this.#fail(1002, "Reserved bits set");
      // A client always masks; a frame that is not is a protocol error (RFC 6455 §5.1).
      if (!masked) return this.#fail(1002, "Unmasked frame");
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(this.#maxPayload)) return this.#fail(1009, "Message too big");
        length = Number(big);
        offset = 10;
      }
      if (length > this.#maxPayload) return this.#fail(1009, "Message too big");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.#buffered = buffer.subarray(offset + 4 + length);

      if (opcode >= 0x8) {
        if (!fin || length > 125) return this.#fail(1002, "Bad control frame");
        if (opcode === OP.ping) this.#write(encodeFrame(OP.pong, payload));
        else if (opcode === OP.close) {
          if (length === 1) return this.#fail(1002, "Bad close frame");
          let reason = "";
          if (payload.length > 2) {
            try {
              reason = utf8Strict.decode(payload.subarray(2));
            } catch {
              return this.#fail(1007, "Bad close reason");
            }
          }
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          if (!this.#closeSent) {
            this.#closeSent = true;
            this.#write(encodeFrame(OP.close, payload));
          }
          this.#socket.end();
          this.#finish(code, reason);
          return;
        }
        continue;
      }

      if (opcode === OP.continuation) {
        if (!this.#fragmentOpcode) return this.#fail(1002, "Unexpected continuation");
      } else if (opcode === OP.text || opcode === OP.binary) {
        if (this.#fragmentOpcode) return this.#fail(1002, "Unfinished message");
        this.#fragmentOpcode = opcode;
      } else {
        return this.#fail(1002, "Unknown opcode");
      }
      this.#fragmentBytes += payload.length;
      if (this.#fragmentBytes > this.#maxPayload) return this.#fail(1009, "Message too big");
      this.#fragments.push(payload);
      if (!fin) continue;
      const whole = this.#fragments.length === 1 ? this.#fragments[0] : Buffer.concat(this.#fragments);
      const binary = this.#fragmentOpcode === OP.binary;
      this.#fragments = [];
      this.#fragmentOpcode = 0;
      this.#fragmentBytes = 0;
      try {
        let message = whole;
        if (!binary) {
          try {
            message = utf8Strict.decode(whole);
          } catch {
            return this.#fail(1007, "Invalid UTF-8");
          }
        }
        this.emit("message", message, binary);
      } catch (error) {
        this.emit("error", error);
      }
      if (this.#closed) return;
    }
  }
}

/**
 * Answers an HTTP upgrade as a WebSocket. Returns the connection, or
 * `undefined` after refusing a request that is not a WebSocket handshake.
 */
export function acceptWebSocket(req, socket, head, options) {
  const key = req.headers["sec-websocket-key"];
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  // The key must be 16 bytes base64'd (RFC 6455 §4.1); anything else is not a handshake.
  if (req.method !== "GET" || upgrade !== "websocket" || typeof key !== "string" || req.headers["sec-websocket-version"] !== "13" || Buffer.from(key, "base64").length !== 16) {
    refuseUpgrade(socket, 400, "Bad Request");
    return undefined;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new ServerWebSocket(socket, head, options);
}

/** Ends an upgrade request with a plain HTTP status. */
export function refuseUpgrade(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
}
