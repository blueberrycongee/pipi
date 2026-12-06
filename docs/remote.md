# Remote access: the phone and the cloud

pipi on a phone has no agents of its own. A phone cannot run `pi`, Claude Code
or a shell, so the phone app is a remote control for the agents on the user's
computer: the same store and the same chat, over a connection instead of a
child process.

## Getting started

**What you need**

- pipi running on your computer
- pipi installed on your iPhone or Android phone (or the iOS simulator)
- Both on the same Wi-Fi network, **or** both signed in to the same cloud account

**Step 1 — turn on remote access on the computer**

Open pipi → Settings → Devices. Flip the Remote access switch. A QR code
appears.

**Step 2 — pair the phone**

*By QR (easiest):* point the phone's Camera app at the code. It opens pipi and
connects in one tap.

*By hand:* tap "Pair with a Computer" in the pipi phone app, enter the IP
address and 12-character code shown on the computer, then tap Connect.

**Step 3 — start working**

pipi opens to the last session on the computer. The sessions drawer (hamburger
top-left) lists every project and session. Send a message, steer a run, approve
a tool call — it all lands on the computer's agents.

**Reconnecting**

A drop shows "Reconnecting to …" under the top bar; nothing is lost. When the
connection comes back the reply is whole. Lock the phone, come back later — same
thing.

**From anywhere (cloud)**

Sign in on the computer (Settings → Devices → Sign In) and on the phone (Sign In
on the home screen) with the same email. The phone finds the computer through
the cloud and reaches it from any network. Both ends encrypt what they say; the
cloud only carries the packets.

The first time a phone you are not paired with asks to connect through the cloud,
the computer shows a dialog with an eight-symbol code (`XXXX-XXXX`). The phone
shows the same code. Confirm on the computer to let it in.

---

## The parts

| Part | Where | What it does |
| --- | --- | --- |
| Remote host | `sidecar/remote-host.mjs`, a child of the desktop app | Listens for devices, starts agents for them and pipes their JSONL, answers calls (sessions, credentials, folders) |
| Protocol | `sidecar/remote-protocol.mjs`, shared by the app and Node | Pairing codes and links, the handshake, the encrypted channel, the session that survives a dropped connection |
| Desktop side | `store/remote-access.ts`, `views/Devices.tsx` | Settings → Devices: the switch, the pairing QR code, paired devices, the account, the "let this phone in?" dialog |
| Phone side | `remote/` (state, connection, backend), `mobile/` (screens) | Choosing and pairing a computer, then `store/app.ts` on a remote `Backend` |
| Cloud | `cloud/server.mjs` | Accounts (email code sign-in) and a relay between a phone and a computer |

`App.tsx` picks the app by `platform.desktop`: `Shell` on a computer,
`MobileApp` on a phone.

## Three ways to reach the computer

1. **On the same network (LAN).** The phone opens a WebSocket to the computer's
   LAN address and port (47600 unless taken, dual-stack IPv4/IPv6). No account, no server.
2. **Over Tailscale (direct).** `sidecar/tailscale.mjs` automatically detects
   Tailscale IPv4 (`100.64.0.0/10`), Tailscale IPv6 (`fd7a:115c:a1e0::/48`),
   MagicDNS (`*.ts.net` via `tailscale status --json`), and active `tailscale serve`
   HTTPS endpoints (`tailscale serve status --json`). You can also configure a custom
   `https://` / `wss://` endpoint (e.g. Tailscale Serve/Funnel or a reverse proxy).
   No relay server or account is needed — traffic travels directly over your tailnet.
3. **From anywhere (self-hosted relay).** Both connect to your `cloud/server.mjs`
   instance (using either a single-user `PIPI_CLOUD_SECRET` passphrase, one-scan QR
   invite, or email OTP). The computer keeps one outgoing connection to the relay;
   the relay forwards the phone's packets down it without ever seeing plaintext.

The phone races direct endpoints (LAN, Tailscale, custom TLS) and falls back to the
relay if none answer (`RemoteConnection.#dial`). A saved address is first asked who
it is (`GET /v1/host`), so an address that now belongs to another machine is offered
nothing.

## Who is let in

Remote access is off until the user turns it on. A device then gets in one of
three ways, each a handshake kind:

- `pair`: it proves a one-time code shown on the computer (as a QR code holding
  a `pipi://pair?…` link, or typed by hand). 12 symbols, 60 bits, 10 minutes,
  spent on use, withdrawn after repeated failed handshakes from one peer.
- `device`: it proves the 32-byte key it was given when it was paired.
- `request`: it has neither, but the relay says it is signed in to the
  computer's account. The computer asks its user, and both screens show the
  same eight symbols. Only through the relay; on the local network anyone could
  ask. Repeated attempts from the same peer are deduplicated and counted.

A paired device can run the computer's agents much as the user can — that is
the point — but not quite *everything* the user can. The host rebuilds the
launch spec itself: a device picks an agent from the roster the desktop pushed
and cannot pass a binary path, extra arguments or an orchestrator token. On the
session daemon it attaches as `kind: "device"` rather than `kind: "ui"`: minting
external tokens, installing the CLI, calling tools with user authority and
`stop_all` are refused; `in`/`send`/`kill`/`stop`/`read`/`wait`/`mark_read`
reach only sessions the device is attached to. A device's daemon `config` push
is a fallback, never an override: it fills the roster only while no computer
client is attached, and whatever would shape a process — a binary path, extra
args, a custom agent's command — is stripped from it and from `attach` and
`start_session` alike. `session.delete` only unlinks files under the
session roots, `fs.dirs` still browses for the folder picker, and `helper` runs
only the `worktree` status/create actions the phone calls. A second screen
answering an approval is heard by both: the dialog closes on the other too.

## What the cloud can and cannot see

The handshake is an ephemeral P-256 exchange whose keys are derived (HKDF) from
the shared secret, salted with the pairing code or the device key, then
AES-256-GCM in each direction under counter nonces. The relay forwards packets
it has no key for. It knows the account's email address, which computers are on
it, and when a phone talks to one.

For `request` there is no shared secret, so a relay could sit in the middle.
The client commits to its key before it sees the host's, and both ends derive
eight Crockford symbols (40 bits) from the exchange; a relay in the middle
makes them differ (`dev/remote.test.mjs` plays that relay). The code is eight
symbols rather than six digits because a MITM can grind host-side key material
offline inside the handshake window — at 40 bits no grind finishes. The user
comparing the code is still the defense, which is why the dialog asks for
exactly that.

The computer also proves itself to the relay: a persistent `hostKey` the daemon
generates once is sent in its `auth` hello, and the cloud binds its hash on
first registration. A stolen account token can read account data but cannot
register or replace the computer — a re-registration with a wrong or missing
key is refused `host_taken` and the real computer stays online. (A record from
before this change binds on the computer's next keyed hello.)

## A connection that breaks

Messages are numbered and kept until acknowledged (`ReliableSession`). When the
socket drops, the computer keeps the session and its agents for 30 minutes; the
phone reconnects (jittered backoff that resets only after a stable 30 s), each
side says the last number it received, and what was missed is sent again. A
reply that streamed while the phone was locked is whole when it comes back. If
the computer no longer has the session, the agents count as ended and the open
session is started again from its file.

A device that opens a session anew ends what an earlier run of it left — but
only one with no channel on it. A session still holding a channel is left to
its keepalive: a phone that went away without closing falls silent, the 60 s
watchdog ends the channel, and grace ends the session — two live apps never
take turns ending each other.

The session also keeps itself alive: a `{"p"}` keepalive goes out every 15 s
(either peer answers `{"q"}`, any inbound frame counts as life), and 35 s of
full silence ends the channel so the reconnect path takes over — a blackholed
socket no longer shows "online" forever. Fatal write failures detach immediately,
`probe(ms)` checks liveness with an unnumbered `{"p":1}` frame on foreground return
without polluting the reliable message log, and `setBackground(true)` pauses
keepalive timers while the mobile app is suspended. Queues that feed the handshake
are bounded (256 packets / 32 MiB), handshake messages are capped at 64 KiB, and the
socket layer drops a peer whose write buffer grows past 32 MiB.

## Prefs sync between phone and computer

The phone and the computer share a session daemon. To keep them from sending
different instructions to it, the phone adopts the computer's configuration when
it connects (`adoptHostPrefs`): the projects list, archived sessions, agent
settings, and session orchestration rules all come from the computer and are
refreshed live whenever the computer changes one (the `host` op pushed by
`remote-host.mjs`).

Changes the phone makes feed back to the computer:

- **Archive / unarchive a session** (`archiveSession`, `unarchiveSession`) →
  `prefs.archive` RPC call → `device_archive` event → computer updates its prefs
  → broadcasts updated config → phone hears it back.
- **Open or close a project folder** → `prefs.workspace` → same loop.
- **Forget a paired computer** (`forgetHost`) → `device.forget` call → the
  computer drops this device's key before the phone drops its own copy.

## Running the self-hosted relay

### Quick start with Docker Compose (recommended for personal use)

Set a shared access secret so you don't need an email provider:

```sh
PIPI_CLOUD_SECRET="$(openssl rand -hex 24)" docker compose -f cloud/docker-compose.yml up -d
```

Put it behind TLS (`cloud/Caddyfile.example` shows a 6-line Caddy config with
automatic HTTPS and WebSocket support; keep `PIPI_CLOUD_PROXY=1`).

- `GET /healthz` advertises `{ ok: true, authModes }` (`["secret", "email"]` when
  `PIPI_CLOUD_SECRET` is configured, else `["email"]`).
- `POST /v1/auth/secret` exchanges `{ secret, device }` (timing-safe SHA-256 check)
  for a regular per-device session token under `PIPI_CLOUD_SECRET_ACCOUNT`
  (default `owner@self-hosted`).
- `POST /v1/auth/invite` (Bearer auth) mints a single-use, 10-minute invite code
  that the desktop can embed in a pairing QR (`rt=...`); the phone trades it via
  `POST /v1/auth/redeem` for its own revocable session token in one scan.

### Direct Node invocation

```sh
PIPI_CLOUD_SECRET=change-me node cloud/server.mjs   # PORT=8787, data in ./data
```

No dependencies. Email OTP sign-in also remains available via Resend
(`RESEND_API_KEY`, `PIPI_MAIL_FROM`), a webhook (`PIPI_MAIL_WEBHOOK`), or stdout
logs (`PIPI_CLOUD_ALLOW` restricts allowed addresses/domains). `cloud/Dockerfile`
builds it from the repository root with a built-in `/healthz` `HEALTHCHECK`.

The app has no cloud built in yet: `BUILT_IN_CLOUD_URL` in `remote/cloud.ts` is
empty, so the sign-in form asks for the server. Set it (or `PIPI_CLOUD_URL` on
desktops) once a deployment exists.

### Account sessions

A verified sign-in code becomes a bearer token that **dies on its own**: 90
days idle, or when evicted past 32 sign-ins per account (least recently used
first), or when revoked. The phone's account page (Setup → "Devices Signed In")
lists them — `GET /v1/sessions` returns label, platform, created/last-used and
a `current` flag — and `DELETE /v1/sessions/:id` ends one, closing every live
socket that token opened so revocation is immediate. `POST /v1/auth/signout`
takes the same path for the calling token.

A real deployment also needs:
- TLS termination (nginx, Caddy, or a managed load balancer)
- A mail provider (`RESEND_API_KEY`) or a mail webhook for sign-in codes
- `PIPI_CLOUD_ALLOW` set to the domain(s) that may sign in, if public access is
  not wanted
- `BUILT_IN_CLOUD_URL` set in a custom build so users do not have to type the
  server address

## Tests

- `npm run test:remote`: `dev/remote.test.mjs` (the protocol, the real host
  daemon and the real cloud, in Node — pairing, reconnect after drop, prefs
  relay, `host` op push), `dev/qr.test.mjs` (QR codes read back by macOS's own
  decoder), `dev/proto-session.test.mjs` (queue bounds, handshake caps, version
  refusal both ways, keepalives, silent-peer timeout), `dev/cloud-server.test.mjs`
  (account sessions: list/revoke/expiry/cap, host-key binding), and
  `dev/host-lifecycle.test.mjs` + `dev/host-daemon-device.test.mjs` (session
  replacement, device authority, launch-spec ownership, `device.forget`,
  dialog broadcast).
- `node dev/run-mobile-tests.mjs`: starts the host (on a scripted agent) and
  the cloud, then runs `Mobile.test.tsx`. Add `--target ios` for the simulator,
  or `MobileShots.test.tsx --target ios` for screenshots in `.nsh/shots/`.
- `nsh test Devices.test.tsx`: Settings → Devices. With `--target macos` it
  also starts the real daemon.

The computer-side control server (`127.0.0.1:47713`, started by
`run-mobile-tests.mjs`) lets tests play the person at the computer: drop the
network (`GET /drop?ms=…`), revoke all devices (`GET /revoke`), change what
projects and archives the app keeps (`POST /configure`).

## Not done, and not verified

- **Never run on a real phone.** Verified headless and in the iOS simulator
  only. Android builds (`nsh package --target android`) produce a signed APK
  with the debug key but have not been run on a device.
- **iOS packaging** (`nsh package --target ios`) produces an unsigned `.app`
  bundle. Installation on a device needs a signing identity and a provisioning
  profile (`--sign` and `--profile` flags); this was not attempted.
- **No QR scanner in the app.** nsh has no camera API, so the code is scanned
  with the system camera, which opens the `pipi://` link. Whether Android's
  camera offers a custom-scheme link depends on the vendor; typing the address
  and code always works.
- **The phone's device key is in app storage**, not the keychain: nsh has no
  secure storage API.
- **No push notifications.** A session that blocks, finishes or fails while the
  app observes the daemon (foreground, or still alive backgrounded) marks the
  sessions button, badges the icon and can fire a native notification — but a
  fully closed app hears nothing.
- **The desktop app must be open.** The host daemon is its child.
- **Email delivery is untested.** The tests use the log mailer.
- **The cloud is one process with a JSON file.** A second node needs a database
  and a shared relay.
- **The reconnect UI test** (`a network drop is a quiet state that fixes itself`)
  skips in the headless runner because the nsh QuickJS test context cannot call
  the control server over HTTP. The reconnect is covered in `dev/remote.test.mjs`
  (`test_drop cuts all connections; a paired device reconnects and misses
  nothing`), and the reconnecting indicator renders in the simulator shots.
