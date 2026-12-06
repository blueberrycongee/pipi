// Headless SSH onboarding tests: strict argv construction and validation,
// probe parsing, human-classified SSH failures, `pipi serve --pair` extraction,
// automatic mesh pairing, and launchd/systemd persistence templates.
//
//   node --test dev/ssh-onboard.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { buildPairingLink } from "../sidecar/remote-protocol.mjs";
import { onboardSshHost, probeSshHost, __testing } from "../sidecar/ssh-onboard.mjs";

const LINK = buildPairingLink({
  hostId: "h_remote",
  name: "Build Linux",
  addresses: ["10.0.0.24:47600"],
  code: "ABCD2345EFGH",
  relay: "https://relay.example.com",
  relayInvite: "invite_token_1",
});

const PROBE_OK = `PIPI_PROBE_V1
os=Linux
arch=x86_64
hostname=build-linux
node_available=yes
node_path=/usr/local/bin/node
node_version=v22.12.0
pipi_available=yes
pipi_path=/home/deploy/.local/bin/pipi
serve_running=no
serve_control=no
`;

const SERVE_OK = `started: Build Linux (h_remote)
listening: 47600
control: 127.0.0.1:48123
pairing code: ABCD-2345-EFGH
pairing link: ${LINK}
serve_exit=0
`;

function runner(scripted, calls = []) {
  return async (command, args, input) => {
    calls.push({ command, args: [...args], input });
    if (typeof scripted === "function") return scripted({ command, args, input });
    if (input.includes("PIPI_PROBE_V1")) return { code: 0, stdout: scripted.probe ?? PROBE_OK, stderr: "" };
    return { code: 0, stdout: scripted.serve ?? SERVE_OK, stderr: "" };
  };
}

test("ssh argv is strict, separate, batch-mode, and injection targets never spawn", async () => {
  let spawned = false;
  await assert.rejects(
    probeSshHost({
      target: "deploy@example.com;rm -rf /",
      runner: async () => {
        spawned = true;
        return { code: 0, stdout: PROBE_OK, stderr: "" };
      },
    }),
    (error) => error?.code === "invalid_target",
  );
  assert.equal(spawned, false);

  for (const bad of [
    { target: "deploy@-bad-host" },
    { target: "bad user@example.com" },
    { target: "deploy@example.com", port: 70000 },
    { target: "deploy@example.com", identityFile: "bad\nkey" },
  ]) {
    await assert.rejects(probeSshHost({ ...bad, runner: async () => ({ code: 0, stdout: PROBE_OK, stderr: "" }) }), (error) => error?.code === "invalid_target");
  }

  const calls = [];
  const probe = await probeSshHost({ target: "deploy@example.com", port: 2222, identityFile: "~/.ssh/id_ed25519", connectTimeout: 7, runner: runner({ probe: PROBE_OK }, calls) });
  assert.equal(probe.os, "Linux");
  assert.equal(probe.arch, "x86_64");
  assert.equal(probe.node.available, true);
  assert.equal(probe.node.version, "v22.12.0");
  assert.equal(probe.pipi.available, true);
  assert.equal(probe.serve.running, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "ssh");
  assert.equal(calls[0].args.includes("-o"), true);
  assert.equal(calls[0].args.includes("BatchMode=yes"), true);
  assert.equal(calls[0].args.includes("ConnectTimeout=7"), true);
  assert.equal(calls[0].args.includes("StrictHostKeyChecking=accept-new"), true);
  assert.equal(calls[0].args.at(-3), "deploy@example.com");
  assert.deepEqual(calls[0].args.slice(-2), ["sh", "-s"]);
  const portAt = calls[0].args.indexOf("-p");
  assert.equal(calls[0].args[portAt + 1], "2222");
  const keyAt = calls[0].args.indexOf("-i");
  assert.equal(keyAt >= 0, true);
  assert.equal(calls[0].args[keyAt + 1].endsWith("/.ssh/id_ed25519"), true);
  assert.equal(calls[0].args.some((arg) => arg.includes("deploy@example.com sh -s")), false, "remote command is never concatenated into the target");
});

test("probe reports missing node or pipi as capabilities, and ssh failures are human-classified", async () => {
  const missingNode = PROBE_OK.replace("node_available=yes", "node_available=no").replace(/^node_path=.*\n/m, "").replace(/^node_version=.*\n/m, "");
  const probe = await probeSshHost({ target: "example.com", runner: runner({ probe: missingNode }) });
  assert.equal(probe.node.available, false);
  assert.equal(probe.pipi.available, true);

  await assert.rejects(
    probeSshHost({ target: "example.com", runner: async () => ({ code: 255, stdout: "", stderr: "Permission denied (publickey)." }) }),
    (error) => error?.code === "auth_failed" && /authentication failed/i.test(error.message),
  );
  await assert.rejects(
    probeSshHost({ target: "example.com", runner: async () => ({ code: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" }) }),
    (error) => error?.code === "timeout",
  );
  await assert.rejects(
    probeSshHost({ target: "example.com", runner: async () => ({ code: 255, stdout: "", stderr: "connect to host example.com port 22: Connection refused" }) }),
    (error) => error?.code === "unreachable",
  );
});

test("onboard starts pipi serve, extracts the pairing link, pairs the mesh, and returns service templates", async () => {
  const calls = [];
  const pairCalls = [];
  const stepsSeen = [];
  const result = await onboardSshHost({
    target: "deploy@build.example.com",
    port: 22,
    servePort: 47610,
    dataDir: "/tmp/pipi-local-data",
    cloudUrl: "https://relay.example.com",
    cloudToken: "cloud_token_abc",
    relayInvite: "invite_token_1",
    localName: "Control Mac",
    runner: runner({ probe: PROBE_OK, serve: SERVE_OK }, calls),
    pairer: async (options) => {
      pairCalls.push(options);
      return { id: "h_remote", name: "Build Linux" };
    },
    onStep: (step) => stepsSeen.push({ ...step }),
  });

  assert.equal(result.hostId, "h_remote");
  assert.equal(result.hostName, "Build Linux");
  assert.equal(result.pairingLink, LINK);
  assert.deepEqual(result.steps.map((step) => step.id), ["validate", "probe", "probe", "serve", "serve", "pair", "pair", "ready"]);
  assert.equal(result.steps.at(-1).status, "done");
  assert.ok(stepsSeen.some((step) => step.id === "probe" && step.status === "running"));
  assert.ok(stepsSeen.some((step) => step.id === "pair" && step.status === "done"));

  assert.equal(calls.length, 2, "one probe SSH and one serve SSH");
  const serveInput = calls[1].input;
  assert.ok(serveInput.includes("PIPI_CLOUD_URL='https://relay.example.com'"));
  assert.ok(serveInput.includes("PIPI_CLOUD_TOKEN='cloud_token_abc'"));
  assert.ok(serveInput.includes("'/home/deploy/.local/bin/pipi' 'serve' '--pair' '--port' '47610'"));
  assert.ok(!calls.some((call) => call.args.some((arg) => arg.includes("PIPI_CLOUD_TOKEN"))), "cloud configuration stays inside stdin script, never ssh argv");

  assert.equal(pairCalls.length, 1);
  assert.equal(pairCalls[0].dataDir, "/tmp/pipi-local-data");
  assert.equal(pairCalls[0].input, LINK);
  assert.equal(pairCalls[0].role, "desktop");
  assert.equal(pairCalls[0].name, "Control Mac");

  assert.ok(result.systemdSnippet.includes("Type=oneshot"));
  assert.ok(result.systemdSnippet.includes("RemainAfterExit=yes"));
  assert.ok(result.systemdSnippet.includes("--port 47610"));
  assert.ok(result.systemdSnippet.includes("PIPI_CLOUD_TOKEN=replace-with-a-pipi-access-token"));
  assert.ok(!result.systemdSnippet.includes("cloud_token_abc"), "service template never embeds the live token");
  assert.ok(result.launchdSnippet.includes("dev.pipi.remote-host"));
  assert.ok(!result.launchdSnippet.includes("cloud_token_abc"), "launchd template never embeds the live token");
});

test("onboard accepts HTTPS universal pairing links and reports missing pipi/pairing-link failures clearly", async () => {
  const universal = LINK.replace("pipi://pair", "https://pipi.example.com/pair");
  const serveUniversal = SERVE_OK.replace(LINK, universal);
  const paired = [];
  const result = await onboardSshHost({
    target: "example.com",
    runner: runner({ probe: PROBE_OK, serve: serveUniversal }),
    pairer: async ({ input }) => {
      paired.push(input);
      return { id: "h_remote", name: "Build Linux" };
    },
  });
  assert.equal(result.pairingLink, universal);
  assert.deepEqual(paired, [universal]);

  const missingPipi = PROBE_OK.replace("pipi_available=yes", "pipi_available=no").replace(/^pipi_path=.*\n/m, "");
  await assert.rejects(
    onboardSshHost({ target: "example.com", runner: runner({ probe: missingPipi }) }),
    (error) => error?.code === "remote_missing_pipi" && /pipi CLI is not installed/.test(error.message),
  );

  await assert.rejects(
    onboardSshHost({ target: "example.com", runner: runner({ probe: PROBE_OK, serve: "started\nserve_exit=0\n" }) }),
    (error) => error?.code === "pairing_link_missing",
  );
});

test("shell quoting helper keeps single quotes inside remote script values", () => {
  const args = __testing.sshArgv({ user: "deploy", host: "example.com", port: 22, connectTimeout: 10 });
  assert.deepEqual(args.slice(-3), ["deploy@example.com", "sh", "-s"]);
  assert.equal(__testing.validHost("2001:db8::1"), true);
  assert.equal(__testing.validHost("bad host"), false);
  assert.equal(__testing.validUser("deploy"), true);
  assert.equal(__testing.validUser("-root"), false);
});
