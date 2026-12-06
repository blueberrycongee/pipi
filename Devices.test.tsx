// Settings → Devices on the computer: turning remote access on, connection
// methods (LAN, Tailscale, Custom Endpoint, Self-Hosted Relay), pairing a
// phone, live route pills, Access Secret sign-in, and letting an account
// device in.
//
//   nsh test Devices.test.tsx
//   nsh test Devices.test.tsx --target macos    # also writes .nsh/shots/devices-*.png
import { open, test } from "nsh/test";
import type { App, OpenOptions } from "nsh/test";
import { buildPairingLink } from "./sidecar/remote-protocol.mjs";

const desktop = (
  storage: Record<string, string> = {},
  colorScheme: "light" | "dark" = "light",
  network: OpenOptions["network"] = "live",
) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    network,
    storage: { "harness.scenario": "history", "harness.mobileBeta": "1", ...storage },
  });

const ON = JSON.stringify({ enabled: true });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function until(condition: () => boolean, what: string, timeoutMs = 5_000) {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function shot(app: App, name: string) {
  await app.wait(500);
  await app.screenshot(`.nsh/shots/devices-${name}.png`).catch(() => undefined);
}

async function openDevices(app: App) {
  await app.waitFor("text:Here is the plan.");
  await app.press("label:Settings");
  await app.press("id:settings-nav-devices");
  await app.waitFor("text:Remote access");
}

test("remote access is off until it is turned on; then connection methods and pairing appear", async () => {
  const app = await desktop();
  await openDevices(app);
  expect(!app.texts().includes("Pair a phone"), "nothing is offered while remote access is off");
  expect(!app.texts().includes("Connection methods"), "connection methods stay hidden while remote access is off");
  await app.press("label:Remote access");
  await app.waitFor("text:Pair a phone");
  // Connection methods show LAN direct, Remote direct (Tailscale / Private network), and collapsed Self-hosted relay.
  await app.waitFor("text:Connection methods");
  await app.waitFor("text:LAN direct");
  await app.waitFor("text:192.168.1.23:47600");
  await app.waitFor("text:Remote direct (Tailscale / Private network)");
  await app.waitFor("text:Not detected");
  await app.waitFor("id:tailscale-install");
  await app.waitFor("id:tailscale-refresh");
  await app.waitFor("id:custom-endpoint-expand");
  await app.waitFor("text:Advanced: self-hosted cloud relay (optional)");
  // The phone paired before is listed, and not connected.
  await app.waitFor("text:iPhone");
  await app.press("text:Show Code");
  await app.waitFor("text:7K2Q-9XM4-TB1R");
  await app.waitFor("text:192.168.1.23:47600");
  await app.waitFor("label:Pairing QR code");
  await shot(app, "pairing-light");
  await app.press("text:Done");
  await app.waitFor("text:Pair a phone");
  expect(!app.texts().includes("7K2Q-9XM4-TB1R"), "the code is withdrawn");
  // What is chosen is remembered.
  expect(JSON.parse(app.storage()["pipi.remote-access.v1"]).enabled === true, "remote access stays on");
});

test("custom private IP / VPN endpoint validates, persists, displays in pairing, and clears", async () => {
  const app = await desktop({ "pipi.remote-access.v1": ON });
  await openDevices(app);
  await app.waitFor("id:custom-endpoint-expand");
  await app.press("id:custom-endpoint-expand");
  await app.waitFor("label:Custom private IP / VPN address");

  // Invalid endpoint is refused without persisting.
  await app.type("label:Custom private IP / VPN address", "not a valid url");
  await app.press("text:Save");
  await app.waitFor("text:Enter a valid address, like 10.8.0.2:47600, vpn.example.com, or https://mac.example.com.");
  expect(!JSON.parse(app.storage()["pipi.remote-access.v1"]).customEndpoint, "invalid custom endpoint is not persisted");

  // Valid private WireGuard/VPN IP:port persists and appears in pairing.
  await app.clear("label:Custom private IP / VPN address");
  await app.type("label:Custom private IP / VPN address", "10.8.0.2:47600");
  await app.press("text:Save");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.remote-access.v1"]).customEndpoint === "10.8.0.2:47600");
  await app.waitFor("text:Private address set");

  // Valid HTTPS endpoint is normalized (trailing slash stripped) and persisted.
  await app.clear("label:Custom private IP / VPN address");
  await app.type("label:Custom private IP / VPN address", "https://mac.example.com/");
  await app.press("text:Save");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.remote-access.v1"]).customEndpoint === "https://mac.example.com");

  // Showing a pairing code includes the custom endpoint.
  await app.press("text:Show Code");
  await app.waitFor("text:https://mac.example.com");
  await app.press("text:Done");

  // Clearing removes the custom endpoint from storage.
  await app.press("text:Clear");
  await app.waitUntil(() => !JSON.parse(app.storage()["pipi.remote-access.v1"]).customEndpoint);

  // Reopening with a persisted custom endpoint restores it into the field automatically.
  const reopened = await desktop({
    "pipi.remote-access.v1": JSON.stringify({ enabled: true, customEndpoint: "https://serve.tail123.ts.net" }),
  });
  await openDevices(reopened);
  await reopened.waitFor("label:Custom private IP / VPN address");
  expect(reopened.value("label:Custom private IP / VPN address") === "https://serve.tail123.ts.net", "persisted custom endpoint is restored");
});

test("a phone of the account is let in only by the person at the computer and shows its live route pill", async () => {
  const app = await desktop({ "pipi.remote-access.v1": ON, "harness.remote": "request" }, "dark");
  await app.waitFor("text:Let Pip's iPhone connect?");
  await app.waitFor("text:431 564");
  await shot(app, "request-dark");
  await app.press("text:Allow");
  await openDevices(app);
  await app.waitFor("text:Pip's iPhone");
  await app.waitFor("text:Connected · added through your account · full control");
  await app.waitFor("id:device-route-d_new");
  expect(app.texts().includes("Relay"), "connected relay device shows live Relay pill");
});

test("self-hosted relay probes authModes, defaults to Access Secret, toggles to Email Code, signs in, and mints invite on Show Code", async () => {
  const relayUrl = "https://relay.example.com";
  const app = await desktop({ "pipi.remote-access.v1": ON }, "light", {
    [`GET ${relayUrl}/healthz`]: {
      body: { ok: true, service: "pipi-cloud", v: 1, authModes: ["secret", "email"] },
    },
    [`POST ${relayUrl}/v1/auth/secret`]: (req) => {
      const payload = JSON.parse(req.body ?? "{}") as { secret?: string };
      if (payload.secret !== "super-secret-42") {
        return { status: 401, body: { error: "wrong_secret", message: "Wrong secret" } };
      }
      return { body: { token: "tok_secret_desktop", email: "owner@self-hosted", account: { email: "owner@self-hosted" } } };
    },
    [`POST ${relayUrl}/v1/auth/invite`]: {
      body: { invite: "inv_one_scan_token", expiresAt: Date.now() + 600_000 },
    },
    [`DELETE ${relayUrl}/v1/hosts/*`]: { body: { ok: true } },
    [`POST ${relayUrl}/v1/auth/signout`]: { body: { ok: true } },
  });
  await openDevices(app);
  await app.press("id:relay-advanced-expand");
  await app.waitFor("text:Self-hosted relay");
  await app.press("text:Sign In…");
  await app.waitFor("label:Server");

  // Typing the self-hosted relay URL probes /healthz and auto-selects Access Secret mode.
  await app.type("label:Server", relayUrl);
  await app.waitFor("label:Access secret", { timeout: 5_000 });
  expect(app.texts().includes("Access Secret") && app.texts().includes("Email Code"), "mode toggle offers both Access Secret and Email Code");

  // User can switch cleanly to Email Code and back to Access Secret.
  await app.press("text:Email Code");
  await app.waitFor("label:Email");
  await app.press("text:Access Secret");
  await app.waitFor("label:Access secret");

  // Wrong secret reports a clear error and stays on the sign-in form.
  await app.type("label:Access secret", "wrong-key");
  await app.press("text:Sign In");
  await app.waitFor("text:That access secret is not right.");

  // Correct secret signs in, persists the account, and links the relay.
  await app.clear("label:Access secret");
  await app.type("label:Access secret", "super-secret-42");
  await app.press("text:Sign In");
  await app.waitFor("text:https://relay.example.com");
  await app.waitFor("text:Online");
  const saved = JSON.parse(app.storage()["pipi.remote-access.v1"]) as { cloud?: { url: string; token: string; email: string } };
  expect(saved.cloud?.url === relayUrl && saved.cloud?.token === "tok_secret_desktop" && saved.cloud?.email === "owner@self-hosted", "secret sign-in saves relay account");

  // Show Code best-effort requests a one-time relay invite (POST /v1/auth/invite).
  await app.press("text:Show Code");
  await app.waitFor("text:7K2Q-9XM4-TB1R");
  expect(
    app.requests().some((req) => req.method === "POST" && req.url === `${relayUrl}/v1/auth/invite`),
    "startPairing requests a one-time relay invite when signed in",
  );
  await app.press("text:Done");

  // Sign Out clears the relay account cleanly.
  await app.press("text:Sign Out");
  await app.waitFor("text:Sign In…");
  expect(!JSON.parse(app.storage()["pipi.remote-access.v1"]).cloud, "sign out clears stored relay account");
});

test("store tracks Tailscale endpoints, live activeRoute, customEndpoint configure, and 1-scan QR relay invite", async () => {
  const { fakeBackend } = await import("./dev/fake-pi");
  const { useBackend } = await import("./store/backend");
  const remoteAccess = await import("./store/remote-access");

  const sent: Record<string, unknown>[] = [];
  let pushStdout: ((chunk: string) => void) | undefined;
  let pushExit: ((exit: { code?: number | null; signal?: string | null }) => void) | undefined;
  const emit = (record: object) => pushStdout?.(`${JSON.stringify(record)}\n`);

  const scripted = fakeBackend();
  useBackend({
    ...scripted,
    startRemoteHost: async () => ({
      write(text) {
        for (const line of text.split("\n").filter(Boolean)) {
          const cmd = JSON.parse(line) as Record<string, unknown>;
          sent.push(cmd);
          if (cmd.type === "pairing_start") {
            const invite = typeof cmd.relayInvite === "string" ? cmd.relayInvite : undefined;
            const link = buildPairingLink({
              hostId: "h_ts",
              name: "Pip's Mac",
              addresses: ["192.168.1.23:47600", "https://pip-mac.tail1234.ts.net", "100.64.0.12:47600"],
              code: "7K2Q9XM4TB1R",
              relay: invite ? "https://relay.example.com" : undefined,
              relayInvite: invite,
            });
            emit({ type: "pairing", code: "7K2Q9XM4TB1R", link, expiresAt: Date.now() + 600_000 });
          }
        }
      },
      onStdout(handler) {
        pushStdout = handler;
        setTimeout(() => {
          emit({
            type: "ready",
            hostId: "h_ts",
            name: "Pip's Mac",
            port: 47600,
            addresses: ["192.168.1.23:47600", "100.64.0.12:47600"],
            endpoints: {
              lan: ["192.168.1.23:47600"],
              tailscale: {
                online: true,
                ip4: "100.64.0.12",
                dnsName: "pip-mac.tail1234.ts.net",
                serveUrl: "https://pip-mac.tail1234.ts.net",
                addresses: ["https://pip-mac.tail1234.ts.net", "pip-mac.tail1234.ts.net:47600", "100.64.0.12:47600"],
              },
            },
          });
          emit({
            type: "devices",
            devices: [
              {
                id: "d_ts",
                name: "iPhone Pro",
                platform: "ios",
                createdAt: Date.now() - 10_000,
                lastSeenAt: Date.now(),
                route: "lan",
                activeRoute: "tailscale",
                online: true,
              },
            ],
          });
        }, 0);
      },
      onStderr: () => undefined,
      onExit: (handler) => void (pushExit = handler),
      end: () => pushExit?.({ code: 0 }),
      kill: () => pushExit?.({ code: null, signal: "SIGKILL" }),
    }),
  });

  await remoteAccess.loadRemoteAccess();
  remoteAccess.setRemoteAccessEnabled(true);
  await until(() => remoteAccess.remoteHostPhase().name === "ready", "host ready");

  // Tailscale structured endpoints are exposed via hostEndpoints().
  const ep = remoteAccess.hostEndpoints();
  expect(ep?.lan[0] === "192.168.1.23:47600", "LAN endpoint recorded");
  expect(ep?.tailscale.online === true, "Tailscale marked online");
  expect(ep?.tailscale.ip4 === "100.64.0.12", "Tailscale IPv4 recorded");
  expect(ep?.tailscale.dnsName === "pip-mac.tail1234.ts.net", "Tailscale MagicDNS recorded");
  expect(ep?.tailscale.serveUrl === "https://pip-mac.tail1234.ts.net", "Tailscale Serve URL recorded");

  // Live activeRoute is preserved on connected devices.
  await until(() => remoteAccess.pairedDevices().length === 1, "paired devices reported");
  expect(remoteAccess.pairedDevices()[0]?.activeRoute === "tailscale", "activeRoute tailscale preserved");

  // Dynamic `endpoints` update refreshes hostEndpoints().
  emit({
    type: "endpoints",
    addresses: ["192.168.1.23:47600", "100.64.0.99:47600", "https://custom.example.com"],
    endpoints: {
      lan: ["192.168.1.23:47600"],
      tailscale: { online: true, ip4: "100.64.0.99", addresses: ["100.64.0.99:47600"] },
      custom: "https://custom.example.com",
    },
  });
  await until(() => remoteAccess.hostEndpoints()?.tailscale.ip4 === "100.64.0.99", "endpoints update applied");
  expect(remoteAccess.hostEndpoints()?.custom === "https://custom.example.com", "custom endpoint reflected in hostEndpoints");

  // setCustomEndpoint sends `configure` with customEndpoint.
  remoteAccess.setCustomEndpoint("https://proxy.example.com/");
  await until(() => sent.some((c) => c.type === "configure" && c.customEndpoint === "https://proxy.example.com"), "customEndpoint configure sent");
  expect(remoteAccess.customEndpoint() === "https://proxy.example.com", "customEndpoint normalized");

  // signInDesktopWithSecret + startPairing mints relay invite & tracks hasRelayInvite, and falls back gracefully on error.
  const originalFetch = globalThis.fetch;
  let failInvite = false;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/v1/auth/secret")) {
      return new Response(JSON.stringify({ token: "tok_unit", account: { email: "owner@self-hosted" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/auth/invite")) {
      if (failInvite) return new Response(JSON.stringify({ error: "unreachable" }), { status: 503, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ invite: "inv_rt_token_99", expiresAt: Date.now() + 600_000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await remoteAccess.signInDesktopWithSecret("https://relay.example.com", "unit-secret");
    await until(
      () => sent.some((c) => c.type === "configure" && (c.cloud as { token?: string } | null)?.token === "tok_unit"),
      "cloud configure sent after secret sign-in",
    );

    await remoteAccess.startPairing();
    await until(() => remoteAccess.pairingOffer()?.hasRelayInvite === true, "pairing offer with relay invite");
    expect(
      sent.some((c) => c.type === "pairing_start" && c.relayInvite === "inv_rt_token_99"),
      "pairing_start passes minted relayInvite",
    );

    // Graceful fallback when relay invite endpoint fails: pairing still starts without relayInvite.
    failInvite = true;
    await remoteAccess.startPairing();
    await until(() => remoteAccess.pairingOffer()?.hasRelayInvite === false, "pairing fallback without relay invite");

    // A pairing link carrying `rt` without `r` never marks hasRelayInvite true.
    emit({
      type: "pairing",
      code: "7K2Q9XM4TB1R",
      link: "pipi://pair?v=2&id=h_ts&n=Pip&a=192.168.1.23%3A47600&c=7K2Q9XM4TB1R&rt=inv_orphan",
      expiresAt: Date.now() + 600_000,
    });
    await until(() => remoteAccess.pairingOffer()?.link.includes("inv_orphan") === true, "orphan invite event processed");
    expect(remoteAccess.pairingOffer()?.hasRelayInvite === false, "orphan rt without r never sets hasRelayInvite");
  } finally {
    globalThis.fetch = originalFetch;
    remoteAccess.signOutDesktop();
    remoteAccess.setCustomEndpoint("");
    remoteAccess.setRemoteAccessEnabled(false);
  }
});


test("computers and the headless daemon are shown, mesh trust is configurable, and remote-host controls render", async () => {
  const app = await desktop();
  await openDevices(app);
  await app.press("label:Remote access");

  await app.waitFor("text:Computers");
  await app.waitFor("text:Build Linux");
  await app.waitFor("text:Linux · headless · Connected · full control");
  await app.waitFor("text:Pip's Mac (this computer)");
  await app.waitFor("text:Automatic same-account mesh trust");

  await app.waitFor("text:Headless daemon");
  await app.waitFor("text:pipi serve / remote host");
  const texts = app.texts().join("\n");
  expect(texts.includes("PID 4242"), "headless daemon PID is shown");
  expect(texts.includes("listen 47600"), "listen port is shown");
  expect(texts.includes("control 48123"), "control port is shown");
  expect(texts.includes("https://relay.example.com"), "relay node URL is shown");
  expect(texts.includes("sfo"), "relay region is shown");
  expect(texts.includes("Delegated trust ready"), "delegated trust state is shown");
  await app.waitFor("text:Restart Remote Host");
  await app.waitFor("text:Copy pipi serve command");
  await app.waitFor("text:Copy pairing link");

  // The auto-mesh trust switch persists its setting, and the host controls are live.
  await app.press("label:Automatic same-account mesh trust");
  await app.wait(150);
  expect(JSON.parse(app.storage()["pipi.remote-access.v1"]).meshAutoTrust === false, "mesh auto-trust switch persists off");
  await app.press("label:Automatic same-account mesh trust");
  await app.wait(150);
  expect(JSON.parse(app.storage()["pipi.remote-access.v1"]).meshAutoTrust !== false, "mesh auto-trust switch persists back on");
  await app.press("id:restart-remote-host");
  await app.waitFor("text:Headless online");

  // The mesh-computer scope switch is a live control, not a static label.
  await app.press("id:mesh-test-h_linux");
  await app.waitFor("text:Build Linux");
});

test("the desktop can inspect a remote computer and start a session on it", async () => {
  const app = await desktop();
  await openDevices(app);
  await app.press("label:Remote access");
  await app.waitFor("text:Build Linux");

  await app.press("id:mesh-session-h_linux");
  await app.waitFor("text:Workspace");
  await app.waitFor("text:build");
  await app.waitFor("text:Pi");
  await app.type("label:Remote task", "inspect the mesh queue");
  await app.press("id:start-remote-session-h_linux");
  await app.waitFor("text:Started s_remote_1");
});

test("SSH onboarding shows staged progress and the remote server joins the computers list", async () => {
  const app = await desktop();
  await openDevices(app);
  await app.press("label:Remote access");
  await app.waitFor("text:Computers");

  await app.press("id:add-ssh-server");
  await app.waitFor("text:user@server.example.com");
  await app.type("label:SSH server", "ops@builder.example.com");
  await app.type("label:SSH port", "22");
  await app.type("label:SSH identity file", "~/.ssh/id_ed25519");
  await app.press("id:ssh-onboard-submit");

  await app.waitFor("text:Validate SSH target");
  await app.waitFor("text:/Probe remote environment/");
  await app.waitFor("text:/Start pipi serve/");
  await app.waitFor("text:/Pair computer into mesh/");
  await app.waitFor("text:SSH Linux is ready");
  await app.waitFor("text:Copy systemd unit");
  await app.waitFor("text:SSH Linux");
  expect(app.texts().includes("SSH Linux is ready") && app.texts().includes("SSH Linux"), "SSH server appears in both result and mesh list");
});

test("the real daemon starts with the switch, offers a code a phone can use, and stops with it", async () => {
  const dir = `pipi-devices-test-${Date.now()}`;
  const computer = await desktop({ "harness.remote": "real", "harness.remoteDir": dir });
  await openDevices(computer);
  await computer.press("label:Remote access");
  await computer.waitUntil(() => computer.texts().some((text) => text === "Pair a phone" || text === "Remote access could not start"), { timeout: 15_000 });
  // Headless, modules are not files and no process can be started: only a real platform runs the daemon.
  if (computer.texts().includes("Remote access could not start")) return;
  await computer.press("text:Show Code");
  await computer.waitFor("label:Pairing QR code", { timeout: 10_000 });
  const shown = computer.texts();
  const code = shown.find((text) => /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(text));
  const address = shown.find((text) => /^\d+\.\d+\.\d+\.\d+:\d+$/.test(text));
  expect(code && address, `the computer shows a code and an address (${shown.join(" | ")})`);
  await shot(computer, "real-light");

  // Turning remote access off ends the daemon, and what it offered with it.
  await computer.press("label:Remote access");
  await computer.waitUntil(() => !computer.texts().includes(code));
}, 60_000);
