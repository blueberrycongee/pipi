import type { Exit, Transport } from "./client";

interface WsEvent {
  data?: unknown;
  message?: unknown;
  code?: number;
  reason?: string;
}

interface WsLike {
  readyState: number;
  onopen: ((event: WsEvent) => void) | null;
  onmessage: ((event: WsEvent) => void) | null;
  onerror: ((event: WsEvent) => void) | null;
  onclose: ((event: WsEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

type WsConstructor = new (url: string) => WsLike;

/**
 * The UI's direct loopback control channel to the session daemon. It is a
 * `Transport` only in shape: stdout is the daemon's NDJSON stream, stderr is
 * socket diagnostics, and close is the end of the control connection. Frames
 * are text, but the bytes inside them are the exact LF-delimited control
 * protocol the TCP channel speaks.
 */
export class DaemonWebSocketTransport implements Transport {
  private stdoutHandlers: Array<(chunk: string) => void> = [];
  private stderrHandlers: Array<(chunk: string) => void> = [];
  private exitHandlers: Array<(exit: Exit) => void> = [];
  private earlyOut: string[] = [];
  private earlyErr: string[] = [];
  private exitSent = false;

  private constructor(private ws: WsLike) {}

  static connect(url: string, firstLine: Record<string, unknown>, timeoutMs = 2500): Promise<DaemonWebSocketTransport> {
    const Ctor = (globalThis as { WebSocket?: WsConstructor }).WebSocket;
    if (!Ctor) return Promise.reject(new Error("WebSocket is unavailable in this runtime"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new Ctor(url);
      const transport = new DaemonWebSocketTransport(ws);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close(1000, "connect timeout");
        } catch {}
        reject(new Error("daemon WebSocket did not open"));
      }, timeoutMs);
      ws.onopen = () => {
        if (settled) return;
        try {
          ws.send(`${JSON.stringify(firstLine)}\n`);
          settled = true;
          clearTimeout(timer);
          resolve(transport);
        } catch (error) {
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      ws.onmessage = (event) => {
        if (typeof event.data === "string") transport.emitStdout(event.data);
      };
      ws.onerror = (event) => {
        const text = typeof event.message === "string" ? event.message : "daemon WebSocket error";
        transport.emitStderr(`${text}\n`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(text));
        }
      };
      ws.onclose = (event) => {
        const exit: Exit = {
          code: event.code === 1000 ? 0 : typeof event.code === "number" ? event.code : null,
          error: event.reason || undefined,
        };
        transport.emitExit(exit);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(event.reason || `daemon WebSocket closed (${event.code ?? "unknown"})`));
        }
      };
    });
  }

  /** Test/diagnostic hook: a locally synthesized control frame, used for stale-daemon compatibility. */
  injectStdout(text: string) {
    this.emitStdout(text);
  }

  private emitStdout(chunk: string) {
    if (this.stdoutHandlers.length === 0) {
      this.earlyOut.push(chunk);
      return;
    }
    for (const handler of this.stdoutHandlers) handler(chunk);
  }

  private emitStderr(chunk: string) {
    if (this.stderrHandlers.length === 0) {
      this.earlyErr.push(chunk);
      return;
    }
    for (const handler of this.stderrHandlers) handler(chunk);
  }

  private emitExit(exit: Exit) {
    if (this.exitSent) return;
    this.exitSent = true;
    for (const handler of this.exitHandlers.splice(0)) handler(exit);
  }

  write(text: string) {
    if (this.exitSent || this.ws.readyState !== 1) throw new Error("daemon WebSocket is closed");
    this.ws.send(text);
  }

  onStdout(handler: (chunk: string) => void): void {
    this.stdoutHandlers.push(handler);
    if (this.earlyOut.length) {
      const chunks = this.earlyOut.splice(0);
      for (const chunk of chunks) handler(chunk);
    }
  }

  onStderr(handler: (chunk: string) => void): void {
    this.stderrHandlers.push(handler);
    if (this.earlyErr.length) {
      const chunks = this.earlyErr.splice(0);
      for (const chunk of chunks) handler(chunk);
    }
  }

  onExit(handler: (exit: Exit) => void): void {
    if (this.exitSent) queueMicrotask(() => handler({ code: 0 }));
    else this.exitHandlers.push(handler);
  }

  end(): void {
    try {
      this.ws.close(1000, "client detached");
    } catch {}
  }

  kill(): void {
    this.end();
  }
}
