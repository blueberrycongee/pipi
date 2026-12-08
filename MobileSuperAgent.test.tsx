// The Super Agent list's rules, without a computer behind them: one row per
// Super Agent, a steady IM timeline, and exactly one line of human words under
// each name. These are the parts of the phone's home that the pixel-level spec
// fixes, checked directly.
import { expect, test } from "nsh/test";
import { summarizeAttention } from "./mobile/attention";
import {
  agentKind,
  agentNeedsReader,
  agentSubtitle,
  orderAgents,
  parsePreviewMarkdown,
  plainPreviewText,
  type AgentRowSummary,
  type PreviewMarkdownSpan,
} from "./mobile/home-rows";
import type { DaemonSession } from "./pi/daemon";
import { MOBILE_COMPOSER_MIN_INSET, mobileComposerFieldMetrics } from "./views/Composer";
import { MOBILE_SCROLL_PILL_GAP, scrollPillBottom } from "./views/chat-scroll";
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

const previewText = (spans: readonly PreviewMarkdownSpan[]) => spans.map((span) => span.text).join("");
const previewSpan = (spans: readonly PreviewMarkdownSpan[], text: string) => spans.find((span) => span.text.includes(text));

test("mobile preview Markdown becomes inline spans for bold, italic, code, and strike", () => {
  const source = "plain **bold** *em* `code` ~~gone~~ __strong__ _under_";
  const spans = parsePreviewMarkdown(source);
  expect(previewText(spans)).toBe("plain bold em code gone strong under");
  expect(plainPreviewText(source)).toBe("plain bold em code gone strong under");
  expect(previewSpan(spans, "bold")?.bold).toBe(true);
  expect(previewSpan(spans, "em")?.italic).toBe(true);
  expect(previewSpan(spans, "code")?.code).toBe(true);
  expect(previewSpan(spans, "gone")?.strike).toBe(true);
  expect(previewSpan(spans, "strong")?.bold).toBe(true);
  expect(previewSpan(spans, "under")?.italic).toBe(true);
  expect(previewText(spans)).not.toContain("**");
  expect(previewText(spans)).not.toContain("`");
  expect(previewText(spans)).not.toContain("~~");
});

test("mobile preview links and images show only their labels, even when an old host clipped a destination", () => {
  const fileLink = plainPreviewText("See [remote-host.mjs](file:///Users/blueberrycongee/remote-host.mjs) now");
  const httpsLink = plainPreviewText("See [docs](https://example.com/manual) now");
  expect(fileLink).toBe("See remote-host.mjs now");
  expect(httpsLink).toBe("See docs now");
  expect(plainPreviewText("Image ![architecture](https://example.com/a.png) done")).toBe("Image architecture done");
  expect(plainPreviewText("Image ![](https://example.com/a.png) done")).toBe("Image [Image] done");

  const clipped = plainPreviewText("[remote-host.mjs](file:///Users/blueberrycongee/… · Second Mac");
  expect(clipped).toBe("remote-host.mjs… · Second Mac");
  expect(plainPreviewText("[remote-host.mjs… · Second Mac")).toBe("remote-host.mjs… · Second Mac");
  for (const text of [fileLink, httpsLink, clipped]) {
    expect(text).not.toContain("file://");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("](");
  }
});

test("mobile preview preprocessing drops protocol residue, headings, quotes, lists, rules, comments, and code fences", () => {
  const source = [
    "<pipi-event kind=\"test\">hidden protocol</pipi-event>",
    "<no-reply/>",
    "### Heading",
    "> quoted words",
    "- first item",
    "1. second item",
    "---",
    "```ts",
    "const answer = 42;",
    "```",
    "<!-- secret -->",
    "visible end",
  ].join("\n");
  const plain = plainPreviewText(source);
  expect(plain).toBe("Heading quoted words first item second item const answer = 42; visible end");
  expect(plain).not.toContain("pipi-");
  expect(plain).not.toContain("no-reply");
  expect(plain).not.toContain("secret");
  expect(plain).not.toContain("```");
  expect(plain).not.toContain("###");
});

test("mobile preview closes or strips truncation-broken inline Markdown without residue", () => {
  const bold = parsePreviewMarkdown("done **foo…");
  expect(previewText(bold)).toBe("done foo…");
  expect(previewSpan(bold, "foo")?.bold).toBe(true);

  const code = parsePreviewMarkdown("run `bar…");
  expect(previewText(code)).toBe("run bar…");
  expect(previewSpan(code, "bar")?.code).toBe(true);

  const strike = parsePreviewMarkdown("drop ~~baz…");
  expect(previewText(strike)).toBe("drop baz…");
  expect(previewSpan(strike, "baz")?.strike).toBe(true);

  expect(plainPreviewText("tail **")).toBe("tail");
  expect(plainPreviewText("tail `")).toBe("tail");
  expect(plainPreviewText("tail ~~")).toBe("tail");
  expect(plainPreviewText("tail ~")).toBe("tail");

  const remoteLine = agentSubtitle(row({ key: "remote", remote: true, hostName: "Second Mac", preview: "done **foo…" }), { multiHost: true });
  expect(remoteLine.previewText).toBe("done **foo…");
  expect(remoteLine.hostSuffix).toBe(" · Second Mac");
  const remoteSpans = parsePreviewMarkdown(remoteLine.previewText ?? "");
  if (remoteLine.hostSuffix) remoteSpans.push({ text: remoteLine.hostSuffix });
  expect(previewText(remoteSpans)).toBe("done foo… · Second Mac");
  expect(remoteSpans.at(-1)?.bold).toBeUndefined();

  for (const plain of [previewText(bold), previewText(code), previewText(strike)]) {
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("`");
    expect(plain).not.toContain("~~");
  }
});

test("a row says one thing: what waits on the reader outranks what merely runs", () => {
  expect(agentKind(row({ key: "a", blocked: true, failed: true, working: true, unread: 4 }))).toBe("blocked");
  expect(agentKind(row({ key: "b", failed: true, working: true, unread: 2 }))).toBe("failed");
  expect(agentKind(row({ key: "c", working: true, unread: 2 }))).toBe("working");
  expect(agentKind(row({ key: "d", unread: 2 }))).toBe("unread");
  expect(agentKind(row({ key: "e" }))).toBe("idle");
});

test("home rows are a pure IM timeline: blocked or unread state never jumps ahead", () => {
  const ordered = orderAgents([
    row({ key: "idle-new", time: 900 }),
    row({ key: "working", working: true, time: 800 }),
    row({ key: "unread", unread: 2, time: 100 }),
    row({ key: "blocked-old", blocked: true, time: 10 }),
    row({ key: "blocked-new", blocked: true, time: 500 }),
  ]);
  expect(ordered.map((entry) => entry.key)).toEqual(["idle-new", "working", "blocked-new", "unread", "blocked-old"]);

  // Activity still wins over the default's tie-break: a quiet Pip does not stand over an active Super Agent.
  const active = orderAgents([
    row({ key: "Pip", personaId: "default", time: 0 }),
    row({ key: "someone", personaId: "someone", time: 5 }),
  ]);
  expect(active.map((entry) => entry.key)).toEqual(["someone", "Pip"]);
});

test("reading the latest row or settling it to idle never moves it", () => {
  const live = [
    row({ key: "fresh", working: true, unread: 2, time: 900 }),
    row({ key: "next", time: 800 }),
    row({ key: "old-blocked", blocked: true, time: 700 }),
  ];
  const before = orderAgents(live).map((entry) => entry.key);
  expect(before).toEqual(["fresh", "next", "old-blocked"]);

  const read = live.map((entry) => (entry.key === "fresh" ? { ...entry, unread: 0 } : entry));
  expect(orderAgents(read).map((entry) => entry.key)).toEqual(before);

  const idle = live.map((entry) => (entry.key === "fresh" ? { ...entry, working: false } : entry));
  expect(orderAgents(idle).map((entry) => entry.key)).toEqual(before);
});

test("equal timestamps resolve to Pip first, then keys, regardless of input order", () => {
  const ties = [
    row({ key: "zeta", personaId: "someone", time: 0 }),
    row({ key: "Pip", personaId: "default", time: 0 }),
    row({ key: "alpha", personaId: "someone", time: 0 }),
  ];
  const expected = ["Pip", "alpha", "zeta"];
  expect(orderAgents(ties).map((entry) => entry.key)).toEqual(expected);
  expect(orderAgents([...ties].reverse()).map((entry) => entry.key)).toEqual(expected);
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

test("mobile attention summary ignores coding subtasks and excludes failures from badges", () => {
  const make = (partial: Partial<DaemonSession> & { id: string }): DaemonSession => ({
    title: partial.id,
    cwd: "/tmp/demo",
    agentId: "claude",
    agentName: "Claude Code",
    driver: "external",
    runtimeMode: "approval-required",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 1,
    ...partial,
  });

  const summary = summarizeAttention(
    [
      // Currently open Super Agent is excluded.
      make({ id: "open-persona", persona: true, status: "blocked", unread: true }),
      // Non-persona coding child sessions never leak into mobile attention.
      make({ id: "child-failed", status: "failed", depth: 1, parentId: "open-persona" }),
      make({ id: "child-interrupted", status: "interrupted", depth: 1, parentId: "open-persona" }),
      make({ id: "child-blocked", status: "blocked", depth: 1, parentId: "open-persona" }),
      make({ id: "child-unread", status: "idle", unread: true, depth: 1, parentId: "open-persona" }),
      // Background Super Agents are tracked; failures never inflate badge attention.
      make({ id: "persona-blocked", persona: true, status: "blocked" }),
      make({ id: "persona-failed", persona: true, status: "failed" }),
      make({ id: "persona-working", persona: true, status: "working" }),
      make({ id: "persona-unread", persona: true, status: "idle", unread: true, unreadCount: 2 }),
    ],
    "open-persona",
    undefined,
  );

  expect(summary.blocked.map((s) => s.id)).toEqual(["persona-blocked"]);
  expect(summary.failed.map((s) => s.id)).toEqual(["persona-failed"]);
  expect(summary.working.map((s) => s.id)).toEqual(["persona-working"]);
  expect(summary.unread.map((s) => s.id)).toEqual(["persona-unread"]);
  expect(summary.totalAttention).toBe(2);
  expect(summary.topKind).toBe("blocked");

  const onlyFailedAndChildren = summarizeAttention(
    [
      make({ id: "child-failed", status: "failed", depth: 1 }),
      make({ id: "persona-failed", persona: true, status: "failed" }),
    ],
    "open-persona",
    undefined,
  );
  expect(onlyFailedAndChildren.totalAttention).toBe(0);
  expect(onlyFailedAndChildren.topKind).toBeUndefined();
});

test("iOS composer capsule keeps 44pt single-line centering and symmetric multiline breathing room", () => {
  const single = mobileComposerFieldMetrics(22, 22, 140);
  expect(single.fieldHeight).toBe(44);
  expect(single.inputHeight).toBe(22);
  expect(single.paddingTop).toBe(single.paddingBottom);
  expect(single.paddingTop).toBeGreaterThanOrEqual(MOBILE_COMPOSER_MIN_INSET);

  const twoLines = mobileComposerFieldMetrics(44, 22, 140);
  expect(twoLines.inputHeight).toBe(44);
  expect(twoLines.paddingTop).toBe(MOBILE_COMPOSER_MIN_INSET);
  expect(twoLines.paddingBottom).toBe(MOBILE_COMPOSER_MIN_INSET);
  expect(twoLines.fieldHeight).toBe(44 + 2 * MOBILE_COMPOSER_MIN_INSET + 1);

  const capped = mobileComposerFieldMetrics(260, 22, 140);
  expect(capped.inputHeight).toBe(140);
  expect(capped.paddingTop).toBe(MOBILE_COMPOSER_MIN_INSET);
  expect(capped.paddingBottom).toBe(MOBILE_COMPOSER_MIN_INSET);
});

test("mobile scroll-to-bottom pill clears the composer top edge with extra breathing room", () => {
  expect(scrollPillBottom(88, true)).toBe(88);
  expect(scrollPillBottom(88, false)).toBe(88 + MOBILE_SCROLL_PILL_GAP);
});
