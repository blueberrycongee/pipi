import websocket from "websocket";
import type { WebSocketConnection } from "websocket";
import { classifyEndpoint, type EndpointKind, type Pipe, PROTOCOL_VERSION, RemoteError } from "../sidecar/remote-protocol.mjs";

/**
 * The ways a device reaches a computer, each as a pipe of packets for
 * `sidecar/remote-protocol.mjs`: directly over LAN, Tailscale, or a custom TLS
 * endpoint, or through the relay both are signed in to. What travels is
 * encrypted end to end either way; the route only decides who carries it.
 */

/** How long a route may take to answer before the next is believed instead. */
const CONNECT_TIMEOUT_MS = 5_000;
const DESCRIPTOR_TIMEOUT_MS = 2_500;
const DEFAULT_PORT = 47600;

export interface DirectPipeResult {
  pipe: Pipe;
  route: EndpointKind;
  endpoint: string;
}

function within<T>(promise: Promise<T>, ms: number, late: (value: T) => void, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    promise.then(late, () => undefined);
    return Promise.reject(new RemoteError("aborted", "Cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new RemoteError("aborted", "Cancelled"));
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new RemoteError("unreachable", "Timed out"));
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (done) return late(value);
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const discard = (socket: WebSocketConnection) => void socket.close().catch(() => undefined);

function pipeOf(socket: WebSocketConnection): Pipe {
  let closed = false;
  return {
    async read() {
      for (;;) {
        const data = await socket.read();
        if (data === null) return null;
        // Packets are binary; anything else on the socket is not for this layer.
        if (typeof data !== "string") return data;
      }
    },
    write: (packet) => socket.write(packet),
    close() {
      if (closed) return;
      closed = true;
      discard(socket);
    },
  };
}

/** Resolves a direct endpoint (`host:port`, `[ipv6]:port`, bare host, `http(s)://`, `ws(s)://`) to its HTTP descriptor and WebSocket link URLs. */
function resolveDirectEndpoint(raw: string): { httpBase: string; wsBase: string; endpoint: string; route: EndpointKind } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new RemoteError("unreachable", "Empty endpoint");

  if (/^(https?|wss?):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new RemoteError("unreachable", `Invalid endpoint ${raw}`);
    }
    const secure = parsed.protocol === "https:" || parsed.protocol === "wss:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const httpBase = `${secure ? "https" : "http"}://${parsed.host}${basePath}`;
    const wsBase = `${secure ? "wss" : "ws"}://${parsed.host}${basePath}`;
    return { httpBase, wsBase, endpoint: trimmed, route: classifyEndpoint(trimmed) };
  }

  let authority = trimmed;
  if (authority.startsWith("[")) {
    if (authority.endsWith("]")) authority = `${authority}:${DEFAULT_PORT}`;
  } else {
    const firstColon = authority.indexOf(":");
    const lastColon = authority.lastIndexOf(":");
    if (firstColon !== -1 && firstColon !== lastColon) {
      // Bare IPv6 address without brackets.
      authority = `[${authority}]:${DEFAULT_PORT}`;
    } else if (!/:\d+$/.test(authority)) {
      authority = `${authority}:${DEFAULT_PORT}`;
    }
  }

  return {
    httpBase: `http://${authority}`,
    wsBase: `ws://${authority}`,
    endpoint: authority,
    route: classifyEndpoint(authority),
  };
}

/**
 * A direct pipe to the computer at `endpoint` (LAN, Tailscale IP / MagicDNS, or
 * a custom `https://`/`wss://` endpoint). With `expectHostId`, the computer is
 * first asked who it is: an address kept from another day may belong to another
 * machine now, which is offered nothing.
 */
export async function openDirectPipe(endpoint: string, expectHostId?: string, signal?: AbortSignal): Promise<DirectPipeResult> {
  if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
  const resolved = resolveDirectEndpoint(endpoint);

  if (expectHostId) {
    const abort = new AbortController();
    const onOuterAbort = () => abort.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => abort.abort(), DESCRIPTOR_TIMEOUT_MS);
    let described: { pipi?: number; id?: string };
    try {
      const response = await fetch(`${resolved.httpBase}/v1/host`, { signal: abort.signal, cache: "no-store" });
      described = (await response.json()) as { pipi?: number; id?: string };
    } catch {
      if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
      throw new RemoteError("unreachable", `Nothing answered at ${resolved.endpoint}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
    }
    if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
    if (described?.id !== expectHostId) throw new RemoteError("unreachable", `${resolved.endpoint} is another computer now`);
    if (described.pipi !== PROTOCOL_VERSION) throw new RemoteError("version", "The computer runs a different version of pipi");
  }

  let socket: WebSocketConnection;
  try {
    socket = await within(websocket.connect(`${resolved.wsBase}/v1/link`), CONNECT_TIMEOUT_MS, discard, signal);
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
    throw new RemoteError("unreachable", `Nothing answered at ${resolved.endpoint}`);
  }
  if (signal?.aborted) {
    discard(socket);
    throw new RemoteError("aborted", "Cancelled");
  }
  return { pipe: pipeOf(socket), route: resolved.route, endpoint: resolved.endpoint };
}

/** Backward-compatible alias for `openDirectPipe` returning only the `Pipe`. */
export async function openLanPipe(address: string, expectHostId?: string, signal?: AbortSignal): Promise<Pipe> {
  return (await openDirectPipe(address, expectHostId, signal)).pipe;
}

/**
 * Lightweight, non-disruptive reachability probe against a direct endpoint's
 * `/v1/host` descriptor. Used to detect when a phone on Tailscale, Direct-TLS,
 * or Relay has returned to the computer's LAN so it can upgrade seamlessly.
 */
export async function probeDirectHost(endpoint: string, expectHostId: string, timeoutMs = 800, signal?: AbortSignal): Promise<boolean> {
  if (!expectHostId || signal?.aborted) return false;
  let resolved: ReturnType<typeof resolveDirectEndpoint>;
  try {
    resolved = resolveDirectEndpoint(endpoint);
  } catch {
    return false;
  }
  const abort = new AbortController();
  const onOuterAbort = () => abort.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetch(`${resolved.httpBase}/v1/host`, { signal: abort.signal, cache: "no-store" });
    if (!response.ok || signal?.aborted) return false;
    const described = (await response.json()) as { pipi?: number; id?: string };
    return described?.id === expectHostId && described?.pipi === PROTOCOL_VERSION;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * A pipe to computer `hostId` through the relay at `cloudUrl`, as the account
 * `token` signs in. Rejects with the relay's reason: `unauthorized` (sign in
 * again), `offline` (the computer is not connected), `not_found` (it is not on
 * this account), `busy`.
 */
export async function openRelayPipe(
  cloudUrl: string,
  token: string,
  hostId: string,
  device: { name: string; platform: string; role?: "desktop" | "headless" | "mobile"; deviceId?: string },
  signal?: AbortSignal,
): Promise<Pipe> {
  if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
  let socket: WebSocketConnection;
  try {
    socket = await within(
      websocket.connect(`${cloudUrl.replace(/\/+$/, "").replace(/^http/i, "ws")}/v1/connect`),
      CONNECT_TIMEOUT_MS + 3_000,
      discard,
      signal,
    );
  } catch (error) {
    if (error instanceof RemoteError && error.code === "aborted") throw error;
    if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
    throw new RemoteError("cloud_unreachable", "The cloud could not be reached");
  }
  if (signal?.aborted) {
    discard(socket);
    throw new RemoteError("aborted", "Cancelled");
  }
  const onAbort = () => discard(socket);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await socket.write(JSON.stringify({ t: "auth", token, host: hostId, device }));
    const first = await within(socket.read(), CONNECT_TIMEOUT_MS + 3_000, () => undefined, signal);
    if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
    const answer = typeof first === "string" ? (JSON.parse(first) as { t?: string; code?: string; message?: string }) : undefined;
    if (answer?.t === "ready") return pipeOf(socket);
    throw new RemoteError(answer?.code || "cloud_unreachable", answer?.message || "The relay closed the connection");
  } catch (error) {
    discard(socket);
    if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
    throw error instanceof RemoteError ? error : new RemoteError("cloud_unreachable", "The cloud could not be reached");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}


/** Which relay failure is most worth showing when every region refuses. */
const RELAY_FAILURE_RANK = ["unauthorized", "not_found", "offline", "busy", "cloud_unreachable", "unreachable"];
const relayFailureRank = (error: unknown) => {
  const code = error instanceof RemoteError ? error.code : "";
  const at = RELAY_FAILURE_RANK.indexOf(code);
  return at < 0 ? RELAY_FAILURE_RANK.length : at;
};

/**
 * Races the same host through several regional relay URLs. The first relay
 * that accepts the account token and answers `ready` wins; every loser is
 * aborted immediately. Alternate nodes that do not share the account simply
 * lose with `unauthorized`, so a single-region deployment keeps its exact old
 * failure behavior when no alternates are configured.
 */
export async function openRelayPipeRace(
  cloudUrls: string[],
  token: string,
  hostId: string,
  device: { name: string; platform: string; role?: "desktop" | "headless" | "mobile"; deviceId?: string },
  signal?: AbortSignal,
): Promise<{ pipe: Pipe; url: string }> {
  const urls = [...new Set(cloudUrls.map((url) => url.trim().replace(/\/+$/, "")).filter(Boolean))];
  if (!urls.length) throw new RemoteError("cloud_unreachable", "No relay is configured");
  if (signal?.aborted) throw new RemoteError("aborted", "Cancelled");
  if (urls.length === 1) return { pipe: await openRelayPipe(urls[0], token, hostId, device, signal), url: urls[0] };

  return new Promise((resolve, reject) => {
    const raceAbort = new AbortController();
    let settled = false;
    let pending = urls.length;
    let worst: unknown = new RemoteError("cloud_unreachable", "The cloud could not be reached");
    const finish = (callback: () => void) => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener("abort", onOuterAbort);
      raceAbort.abort();
      callback();
      return true;
    };
    const onOuterAbort = () => finish(() => reject(new RemoteError("aborted", "Cancelled")));
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    if (signal?.aborted) return onOuterAbort();

    for (const url of urls) {
      openRelayPipe(url, token, hostId, device, raceAbort.signal).then(
        (pipe) => {
          if (!finish(() => resolve({ pipe, url }))) pipe.close();
        },
        (error) => {
          if (settled) return;
          if (relayFailureRank(error) < relayFailureRank(worst)) worst = error;
          if (--pending === 0) finish(() => reject(worst));
        },
      );
    }
  });
}
