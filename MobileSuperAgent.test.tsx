// The Super Agent list's rules, without a computer behind them: one row per
// Super Agent, what waits on the reader first, and exactly one line of human
// words under each name. These are the parts of the phone's home that the
// pixel-level spec fixes, checked directly.
import { expect, test } from "nsh/test";
import {
  agentKind,
  agentNeedsReader,
  agentSubtitle,
  orderAgents,
  type AgentRowSummary,
} from "./mobile/home-rows";
import {
  formatReconnectStatus,
  hasTailscaleAddress,
  openTailscaleApp,
  shouldShowTailscaleReconnectHint,
  TAILSCALE_APP_URL,
  TAILSCALE_DOWNLOAD_URL,
  TAILSCALE_RECONNECT_HINT_MS,
} from "./mobile/kit";
import { RemoteConnection } from "./remote/client";
import {
  classifyEndpoint,
  createPacketQueue,
  hostHandshake,
  type Pipe,
  randomBytes,
  ReliableSession,
  RemoteError,
  secureChannel,
  toBase64Url,
} from "./sidecar/remote-protocol.mjs";

const row = (partial: Partial<AgentRowSummary> & { key: string }): AgentRowSummary => ({
  title: partial.key,
  remote: false,
  offline: false,
  blocked: false,
  failed: false,
  working: false,
  unread: 0,
  workingSubtasks: 0,
  time: 0,
  ...partial,
});

test("a row says one thing: what waits on the reader outranks what merely runs", () => {
  expect(agentKind(row({ key: "a", blocked: true, failed: true, working: true, unread: 4 }))).toBe("blocked");
  expect(agentKind(row({ key: "b", failed: true, working: true, unread: 2 }))).toBe("failed");
  expect(agentKind(row({ key: "c", working: true, unread: 2 }))).toBe("working");
  expect(agentKind(row({ key: "d", unread: 2 }))).toBe("unread");
  expect(agentKind(row({ key: "e" }))).toBe("idle");
});

test("what waits on the reader leads; then news; then the most recently active, with Pip first among equals", () => {
  const ordered = orderAgents([
    row({ key: "idle-new", time: 900 }),
    row({ key: "working", working: true, time: 800 }),
    row({ key: "unread", unread: 2, time: 100 }),
    row({ key: "blocked-old", blocked: true, time: 10 }),
    row({ key: "blocked-new", blocked: true, time: 500 }),
  ]);
  // Below the two things that ask the reader, rows are simply the most recently active.
  expect(ordered.map((entry) => entry.key)).toEqual(["blocked-new", "blocked-old", "unread", "idle-new", "working"]);

  const quiet = orderAgents([
    row({ key: "someone", personaId: "someone", time: 0 }),
    row({ key: "Pip", personaId: "default", time: 0 }),
  ]);
  expect(quiet.map((entry) => entry.key)).toEqual(["Pip", "someone"]);

  // Activity still wins over the default's place: a quiet Pip does not stand over an active Super Agent.
  const active = orderAgents([
    row({ key: "Pip", personaId: "default", time: 0 }),
    row({ key: "someone", personaId: "someone", time: 5 }),
  ]);
  expect(active.map((entry) => entry.key)).toEqual(["someone", "Pip"]);
});

test("the one line under a name is human, in priority order, and never a concatenation", () => {
  expect(agentSubtitle(row({ key: "a", blocked: true })).text).toBe("Waiting for your confirmation");
  expect(agentSubtitle(row({ key: "a", blocked: true })).emphasis).toBe("warning");
  expect(agentSubtitle(row({ key: "b", failed: true })).text).toBe("Needs attention");
  expect(agentSubtitle(row({ key: "b", failed: true })).emphasis).toBe("destructive");
  expect(agentSubtitle(row({ key: "c", working: true })).text).toBe("Thinking…");
  expect(agentSubtitle(row({ key: "c", working: true, workingSubtasks: 2 })).text).toBe("Working on 2 tasks…");
  expect(agentSubtitle(row({ key: "c", working: true })).emphasis).toBe("working");
  expect(agentSubtitle(row({ key: "d", remote: true, hostName: "Second Mac", offline: true })).text).toBe("Second Mac is offline");
  expect(agentSubtitle(row({ key: "d", remote: true, hostName: "Second Mac", offline: true })).emphasis).toBe("subtle");
  expect(agentSubtitle(row({ key: "e" })).text).toBe("Ready for your next task");
  expect(agentSubtitle(row({ key: "e", preview: "Reads every change before it lands" })).text).toBe("Reads every change before it lands");

  // Another computer's resting Super Agent may name its computer — once, at the end, and nothing else.
  const remote = agentSubtitle(row({ key: "f", remote: true, hostName: "Second Mac", preview: "Reviews the release" }), { multiHost: true });
  expect(remote.text).toBe("Reviews the release · Second Mac");
  // On the computer in hand, or with one computer, the host is not said at all.
  expect(agentSubtitle(row({ key: "g", preview: "Reviews the release" }), { multiHost: true }).text).toBe("Reviews the release");
  expect(agentSubtitle(row({ key: "h", remote: true, hostName: "Second Mac", preview: "Reviews the release" })).text).toBe("Reviews the release");

  // Always one line, and never the old project · agent · subtask · computer stack.
  for (const summary of [
    row({ key: "i", blocked: true }),
    row({ key: "j", failed: true }),
    row({ key: "k", working: true, workingSubtasks: 3 }),
    row({ key: "l", remote: true, hostName: "Mac", offline: true }),
    row({ key: "m", preview: "Reads changes" }),
  ]) {
    const line = agentSubtitle(summary, { multiHost: true }).text;
    expect(line.includes("\n")).toBe(false);
    expect(line.split(" · ").length).toBeLessThanOrEqual(2);
    expect(line).not.toContain("Worktree");
    expect(line).not.toContain("Endpoint");
  }
});

test("a row carries a mark only when it truly asks the reader for something", () => {
  expect(agentNeedsReader(row({ key: "a", blocked: true }))).toBe(true);
  expect(agentNeedsReader(row({ key: "b", failed: true }))).toBe(true);
  expect(agentNeedsReader(row({ key: "c", unread: 1 }))).toBe(true);
  expect(agentNeedsReader(row({ key: "d", working: true }))).toBe(false);
  expect(agentNeedsReader(row({ key: "e" }))).toBe(false);
});

test("Tailscale reconnect guidance stays hidden in healthy states and surfaces only when a Tailscale computer is unreachable", () => {
  const tsAddresses = ["192.168.1.23:47600", "100.77.2.9:47600"];
  const magicDnsAddresses = ["192.168.1.23:47600", "macbook.tail1234.ts.net:47600"];
  const lanOnlyAddresses = ["192.168.1.23:47600", "10.8.0.2:47600"];

  expect(hasTailscaleAddress(tsAddresses)).toBe(true);
  expect(hasTailscaleAddress(magicDnsAddresses)).toBe(true);
  expect(hasTailscaleAddress(["https://macbook.tail1234.ts.net"])).toBe(true);
  expect(hasTailscaleAddress(lanOnlyAddresses)).toBe(false);
  expect(hasTailscaleAddress([])).toBe(false);

  // Invisible when healthy, connecting, or idle.
  expect(shouldShowTailscaleReconnectHint({ state: { name: "online", route: "tailscale" }, addresses: tsAddresses })).toBe(false);
  expect(shouldShowTailscaleReconnectHint({ state: { name: "connecting" }, addresses: tsAddresses })).toBe(false);
  expect(shouldShowTailscaleReconnectHint({ state: { name: "idle" }, addresses: tsAddresses })).toBe(false);

  // Invisible for non-Tailscale computers even when unreachable.
  expect(
    shouldShowTailscaleReconnectHint({
      state: { name: "failed", code: "unreachable", message: "No route" },
      addresses: lanOnlyAddresses,
    }),
  ).toBe(false);

  // Invisible for non-reachability failures (wrong code, removed phone, version mismatch).
  for (const code of ["auth_failed", "unknown_device", "revoked", "version", "denied"]) {
    expect(
      shouldShowTailscaleReconnectHint({
        state: { name: "failed", code, message: code },
        addresses: tsAddresses,
      }),
    ).toBe(false);
  }

  // Visible on reachability failure when target has a Tailscale address.
  expect(
    shouldShowTailscaleReconnectHint({
      state: { name: "failed", code: "unreachable", message: "No route" },
      addresses: magicDnsAddresses,
    }),
  ).toBe(true);

  // During reconnecting: hidden before threshold, visible once stalled past threshold.
  const since = 10_000;
  expect(
    shouldShowTailscaleReconnectHint({
      state: { name: "reconnecting", code: "unreachable", since, attempt: 1 },
      addresses: tsAddresses,
      now: since + TAILSCALE_RECONNECT_HINT_MS - 1,
    }),
  ).toBe(false);
  expect(
    shouldShowTailscaleReconnectHint({
      state: { name: "reconnecting", code: "unreachable", since, attempt: 2 },
      addresses: tsAddresses,
      now: since + TAILSCALE_RECONNECT_HINT_MS,
    }),
  ).toBe(true);

  // formatReconnectStatus upgrades its single-slot pill copy when Tailscale guidance applies.
  const tsStatus = formatReconnectStatus(
    { name: "reconnecting", code: "unreachable", since, attempt: 2 },
    "MacBook",
    since + TAILSCALE_RECONNECT_HINT_MS,
    tsAddresses,
  );
  expect(tsStatus.showRetry).toBe(true);
  expect(tsStatus.label).toContain("Tailscale");

  const lanStatus = formatReconnectStatus(
    { name: "reconnecting", code: "unreachable", since, attempt: 2 },
    "MacBook",
    since + TAILSCALE_RECONNECT_HINT_MS,
    lanOnlyAddresses,
  );
  expect(lanStatus.showRetry).toBe(true);
  expect(lanStatus.label).not.toContain("Tailscale");
});

test("openTailscaleApp launches tailscale:// first and falls back to the download page", async () => {
  const opened: string[] = [];
  const launched = await openTailscaleApp(async (url) => {
    opened.push(url);
  });
  expect(launched).toBe("app");
  expect(opened).toEqual([TAILSCALE_APP_URL]);

  const fallbackOpened: string[] = [];
  const fallback = await openTailscaleApp(async (url) => {
    fallbackOpened.push(url);
    if (url === TAILSCALE_APP_URL) throw new Error("scheme unavailable");
  });
  expect(fallback).toBe("download");
  expect(fallbackOpened).toEqual([TAILSCALE_APP_URL, TAILSCALE_DOWNLOAD_URL]);
});

function memoryPipePair(): [Pipe, Pipe] {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const close = () => {
    a.end();
    b.end();
  };
  return [
    { read: () => a.read(), write: (packet) => b.push(packet.slice()), close },
    { read: () => b.read(), write: (packet) => a.push(packet.slice()), close },
  ];
}

async function waitUntil(check: () => boolean, what: string, timeoutMs = 5_000) {
  for (let waited = 0; !check(); waited += 10) {
    if (waited >= timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("RemoteConnection races LAN and Tailscale automatically, syncs live host.addresses, and upgrades back to LAN on foreground", async () => {
  const hostId = "h_zero_relay";
  const deviceId = "d_phone_1";
  const deviceKeyBytes = randomBytes(32);
  const deviceKey = toBase64Url(deviceKeyBytes);
  const lanAddr = "192.168.1.23:47600";
  const tsAddr = "100.77.2.9:47600";
  const vpnAddr = "10.8.0.2:47600";

  let lanReachable = false;
  let lanAborted = false;
  const hostSessions = new Map<string, ReliableSession>();
  const acceptedRoutes: string[] = [];
  const resumedFlags: boolean[] = [];
  const hostUpdates: string[][] = [];

  async function acceptServerPipe(serverPipe: Pipe, addresses: string[]) {
    const keys = await hostHandshake(serverPipe, {
      pairingCodes: () => [],
      deviceKey: (id) => (id === deviceId ? deviceKeyBytes : undefined),
      allowRequest: false,
    });
    const channel = secureChannel(serverPipe, keys);
    await channel.send(
      JSON.stringify({
        t: "welcome",
        host: { id: hostId, name: "Yosei Mac", platform: "darwin", addresses },
      }),
    );
    const rawOpen = await channel.read();
    const open = JSON.parse(rawOpen || "{}") as { sid?: string; received?: number };
    const sid = open.sid && hostSessions.has(open.sid) ? open.sid : "s_zero_relay";
    const resumed = Boolean(open.sid && hostSessions.has(open.sid));
    resumedFlags.push(resumed);
    let session = hostSessions.get(sid);
    if (!session) {
      session = new ReliableSession();
      hostSessions.set(sid, session);
    }
    await channel.send(JSON.stringify({ t: "open", sid, resumed, received: session.received }));
    session.attach(channel, resumed ? (open.received ?? 0) : 0);
  }

  const link = new RemoteConnection(
    {
      kind: "saved",
      host: {
        id: hostId,
        name: "Yosei Mac",
        platform: "darwin",
        addresses: [lanAddr, tsAddr],
        deviceId,
        deviceKey,
      },
    },
    {
      cloud: () => undefined,
      device: () => ({ name: "iPhone", platform: "ios", role: "mobile" }),
      onPaired: () => undefined,
      onHost: (host) => hostUpdates.push([...host.addresses]),
      onForgotten: () => undefined,
      dialDirect: (endpoint, _expectHostId, signal) => {
        const route = classifyEndpoint(endpoint);
        if (route === "lan" && (!lanReachable || endpoint !== lanAddr)) {
          // Simulate unreachable LAN / private VPN: hangs until a reachable route wins and aborts it.
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                if (endpoint === lanAddr) lanAborted = true;
                reject(new RemoteError("aborted", "Cancelled"));
              },
              { once: true },
            );
          });
        }
        const [clientPipe, serverPipe] = memoryPipePair();
        acceptedRoutes.push(route);
        void acceptServerPipe(serverPipe, [lanAddr, tsAddr]).catch(() => undefined);
        return Promise.resolve({ pipe: clientPipe, route, endpoint });
      },
      probeHost: async (endpoint) => lanReachable && endpoint === lanAddr,
    },
  );

  try {
    // 1. Phone is on 5G: LAN silently blackholes, Tailscale wins automatically and aborts LAN.
    link.start();
    await waitUntil(() => link.state().name === "online", "Tailscale online");
    expect(link.state().name).toBe("online");
    expect((link.state() as { route?: string }).route).toBe("tailscale");
    expect(lanAborted).toBe(true);

    // 2. Host pushes a new custom private VPN IP via `{ op: "host" }`: client updates live addresses & calls onHost.
    const activeHostSession = hostSessions.get("s_zero_relay")!;
    activeHostSession.send({
      op: "host",
      data: {
        host: { id: hostId, name: "Yosei Mac", platform: "darwin", addresses: [lanAddr, tsAddr, vpnAddr] },
      },
    });
    await waitUntil(() => link.addresses.includes(vpnAddr), "live host.addresses sync");
    expect(link.addresses).toContain(vpnAddr);
    expect(hostUpdates.some((list) => list.includes(vpnAddr))).toBe(true);

    // 3. Phone comes home onto Wi-Fi and resumes foreground: silent probe detects LAN & upgrades seamlessly while preserving session.
    lanReachable = true;
    link.setForeground(false);
    link.setForeground(true);
    await waitUntil(() => link.state().name === "online" && (link.state() as { route?: string }).route === "lan", "LAN upgrade");
    expect((link.state() as { route?: string }).route).toBe("lan");
    expect(acceptedRoutes).toEqual(["tailscale", "lan"]);
    expect(resumedFlags).toEqual([false, true]);
  } finally {
    link.close();
    for (const session of hostSessions.values()) session.detach();
  }
});
