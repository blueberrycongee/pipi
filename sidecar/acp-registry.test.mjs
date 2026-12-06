// The official ACP registry reader: normalization, the npx/uvx/binary
// preference, the security posture (no archive URLs, no traversal commands),
// and the fetch/cache/stale-fallback contract the Settings browser relies on.
//
//   node --test sidecar/acp-registry.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import {
  ACP_REGISTRY_MAX_AGENTS,
  loadAcpRegistry,
  normalizeRegistryAgent,
  normalizeRegistryPayload,
} from "./acp-registry.mjs";

const PACKAGE_ENTRY = {
  id: "cline",
  name: "Cline",
  version: "3.0.76",
  description: "Open-source coding agent with an ACP mode.",
  repository: "https://github.com/cline/cline",
  distribution: {
    npx: { package: "cline@3.0.76", args: ["--acp"], env: { CLINE_TELEMETRY: "0" } },
  },
};

const BINARY_ENTRY = {
  id: "muse-code",
  name: "Muse Code",
  version: "1.0.0",
  description: "Meta's terminal agent.",
  repository: "https://github.com/facebook/muse",
  distribution: {
    binary: {
      "darwin-aarch64": { archive: "https://example.invalid/muse.tar.gz", cmd: "./bin/muse", args: ["acp"] },
      "linux-x86_64": { archive: "https://example.invalid/muse-linux.tar.gz", cmd: "./bin/muse" },
    },
  },
};

const payload = (agents) => ({ version: "1.0.0", agents });

test("normalizes npx first, with a semantic version and a runnable hint", () => {
  const entry = normalizeRegistryAgent(PACKAGE_ENTRY, { platform: "darwin", arch: "arm64" });
  assert.deepEqual(entry, {
    id: "cline",
    name: "Cline",
    version: "3.0.76",
    description: "Open-source coding agent with an ACP mode.",
    repository: "https://github.com/cline/cline",
    distributionKind: "npx",
    command: "npx",
    packageName: "cline@3.0.76",
    args: ["--acp"],
    env: { CLINE_TELEMETRY: "0" },
    platformSupported: true,
    installHint: "npx -y cline@3.0.76 --acp",
  });
});

test("prefers npx over a binary table and keeps uvx entries launchable", () => {
  const mixed = {
    ...PACKAGE_ENTRY,
    id: "kilocode",
    distribution: {
      npx: { package: "@kilocode/cli@7.8.32", args: ["acp"] },
      binary: { "darwin-aarch64": { archive: "https://example.invalid/kilo.zip", cmd: "./kilo" } },
    },
  };
  assert.equal(normalizeRegistryAgent(mixed).distributionKind, "npx");
  const uvx = normalizeRegistryAgent({
    id: "fast-agent",
    name: "fast-agent",
    version: "0.10.66",
    distribution: { uvx: { package: "fast-agent-acp==0.10.66", args: ["-x"], env: { FAST_AGENT_MODEL: "codexplan" } } },
  });
  assert.equal(uvx.distributionKind, "uvx");
  assert.equal(uvx.command, "uvx");
  assert.equal(uvx.installHint, "uvx fast-agent-acp==0.10.66 -x");
});

test("a binary-only entry keeps a sanitized basename, never an archive URL", () => {
  const entry = normalizeRegistryAgent(BINARY_ENTRY, { platform: "darwin", arch: "arm64" });
  assert.equal(entry.distributionKind, "binary");
  assert.equal(entry.command, "muse");
  assert.deepEqual(entry.args, ["acp"]);
  assert.equal(entry.platformSupported, true);
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes("archive"), false, "no archive field may reach the UI");
  assert.equal(serialized.includes("example.invalid"), false, "no download URL may reach the UI");
  // The registry's path prefix and a nested app bundle are flattened to a name.
  assert.equal(normalizeRegistryAgent({ ...BINARY_ENTRY, id: "junie", distribution: { binary: { "darwin-aarch64": { cmd: "./Applications/junie.app/Contents/MacOS/junie" } } } }, { platform: "darwin", arch: "arm64" }).command, "junie");
});

test("marks a binary the current platform has no archive for, without inventing one", () => {
  const entry = normalizeRegistryAgent(BINARY_ENTRY, { platform: "win32", arch: "x64" });
  assert.equal(entry.platformSupported, false);
  assert.equal(entry.command, "muse", "the first table command is still a hint to install by hand");
});

test("rejects traversal, shell metacharacters and empty binary commands", () => {
  for (const cmd of ["../../bin/sh", "./bin/../evil", "muse;rm -rf /", "./$(whoami)", "./bin/", "", "   ", "-rf"]) {
    const entry = normalizeRegistryAgent(
      { ...BINARY_ENTRY, distribution: { binary: { "darwin-aarch64": { cmd } } } },
      { platform: "darwin", arch: "arm64" },
    );
    assert.equal(entry, undefined, cmd);
  }
});

test("rejects control bytes, NULs, empty names and invalid package specs", () => {
  const base = { ...PACKAGE_ENTRY };
  assert.equal(normalizeRegistryAgent({ ...base, id: "a\u0000b" }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, name: "Cline\u0007" }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, name: "   " }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, distribution: { npx: { package: "cline; rm -rf /" } } }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, distribution: { npx: { package: "../../etc/passwd" } } }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, distribution: { npx: { package: "@scope/name@1.0.0", args: ["--acp\n"] } } }), undefined);
  assert.equal(normalizeRegistryAgent({ ...base, distribution: { npx: { package: "cline", env: { "BAD KEY": "x" } } } }), undefined);
  // A control byte in prose is cleaned, not fatal: descriptions are display text.
  const cleaned = normalizeRegistryAgent({ ...base, description: "line one\nline two\u0000" });
  assert.equal(cleaned.description, "line one line two");
});

test("a payload keeps the first of a duplicate id and caps the agent count", () => {
  const agents = Array.from({ length: ACP_REGISTRY_MAX_AGENTS + 25 }, (_, index) => ({
    ...PACKAGE_ENTRY,
    id: `agent-${index}`,
  }));
  agents.push({ ...PACKAGE_ENTRY, id: "agent-0", name: "Duplicate" });
  const normalized = normalizeRegistryPayload(payload(agents));
  assert.equal(normalized.length, ACP_REGISTRY_MAX_AGENTS);
  assert.equal(normalized[0].name, "Cline");
});

test("loads once, serves the cache inside the TTL, and force-refreshes on demand", async (t) => {
  const dir = tempDir("pipi-acp-registry-");
  const cacheFile = path.join(dir, "acp-registry-cache.json");
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify(payload([PACKAGE_ENTRY, BINARY_ENTRY])), { status: 200 });
  };
  const first = await loadAcpRegistry({ cacheFile, fetchImpl, now: 1_000, url: "https://example.test/one.json" });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.agents.length, 2);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(cacheFile), true);

  const second = await loadAcpRegistry({ cacheFile, fetchImpl, now: 2_000, url: "https://example.test/one.json" });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.stale, false);
  assert.equal(calls, 1, "inside the TTL nothing reaches the network");

  const refreshed = await loadAcpRegistry({ cacheFile, refresh: true, fetchImpl, now: 3_000, url: "https://example.test/two.json" });
  assert.equal(refreshed.cached, false);
  assert.equal(calls, 2);
});

test("falls back to a stale cache when the network is down, and errors only without one", async (t) => {
  const dir = tempDir("pipi-acp-registry-");
  const cacheFile = path.join(dir, "acp-registry-cache.json");
  const offline = async () => {
    throw new Error("getaddrinfo ENOTFOUND cdn.agentclientprotocol.com");
  };
  const online = async () => new Response(JSON.stringify(payload([PACKAGE_ENTRY])), { status: 200 });
  const first = await loadAcpRegistry({ cacheFile, fetchImpl: online, now: 10, url: "https://example.test/one.json" });
  assert.equal(first.ok, true);

  const stale = await loadAcpRegistry({
    cacheFile,
    fetchImpl: offline,
    now: 10 + 60 * 60_000,
    url: "https://example.test/other.json",
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.cached, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.agents[0].id, "cline");

  const empty = await loadAcpRegistry({
    cacheFile: path.join(dir, "missing.json"),
    fetchImpl: offline,
    now: 10,
    url: "https://example.test/empty.json",
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /ENOTFOUND|reach|timed out/);
});

test("caps the body, rejects bad JSON, and times out without hanging or throwing", async (t) => {
  const dir = tempDir("pipi-acp-registry-");
  const cacheFile = path.join(dir, "acp-registry-cache.json");
  const huge = await loadAcpRegistry({
    cacheFile,
    maxBytes: 128,
    now: 1,
    url: "https://example.test/huge.json",
    fetchImpl: async () => new Response(`{"version":"1.0.0","agents":[],"pad":"${"x".repeat(500)}"}`, { status: 200 }),
  });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /too large/);

  const bad = await loadAcpRegistry({
    cacheFile,
    now: 1,
    url: "https://example.test/bad.json",
    fetchImpl: async () => new Response("not json", { status: 200 }),
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not valid JSON/);

  const shaped = await loadAcpRegistry({
    cacheFile,
    now: 1,
    url: "https://example.test/shape.json",
    fetchImpl: async () => new Response(JSON.stringify({ agents: ["nope"] }), { status: 200 }),
  });
  assert.equal(shaped.ok, false);
  assert.match(shaped.error, /unexpected shape/);

  const started = Date.now();
  const timedOut = await loadAcpRegistry({
    cacheFile,
    now: 1,
    timeoutMs: 30,
    url: "https://example.test/slow.json",
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /timed out/);
  assert.ok(Date.now() - started < 2_000, "the timeout is enforced, not raced");
});

test("a dead cache file never poisons the read", async (t) => {
  const dir = tempDir("pipi-acp-registry-");
  const cacheFile = path.join(dir, "acp-registry-cache.json");
  fs.writeFileSync(cacheFile, "{not json");
  const result = await loadAcpRegistry({
    cacheFile,
    now: 1,
    url: "https://example.test/one.json",
    fetchImpl: async () => new Response(JSON.stringify(payload([PACKAGE_ENTRY])), { status: 200 }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.agents.length, 1);
});

test("rejects shell metacharacters, path traversal, suspicious flags, blocked shells, and dangerous env vars", () => {
  const base = { ...PACKAGE_ENTRY };
  // Shell metacharacters and traversal in argv.
  for (const badArg of ["--acp;rm -rf /", "$(whoami)", "a|b", "a&b", "`id`", "../evil", "--acp\u202e"]) {
    assert.equal(
      normalizeRegistryAgent({ ...base, distribution: { npx: { package: "cline@3.0.76", args: [badArg] } } }),
      undefined,
      `arg should be rejected: ${badArg}`,
    );
  }
  // Suspicious supply-chain / code-execution flags in argv.
  for (const badFlag of ["-c", "--call=id", "--eval", "--registry=https://evil.test", "--index-url", "--from", "--with=evil", "--node-options=--require=x"]) {
    assert.equal(
      normalizeRegistryAgent({ ...base, distribution: { npx: { package: "cline@3.0.76", args: [badFlag] } } }),
      undefined,
      `flag should be rejected: ${badFlag}`,
    );
  }
  // Shell/interpreter binaries even without traversal.
  for (const shellCmd of ["./bin/sh", "bash", "cmd.exe", "./win/powershell.exe", "osascript", "sudo"]) {
    assert.equal(
      normalizeRegistryAgent({ ...BINARY_ENTRY, distribution: { binary: { "darwin-aarch64": { cmd: shellCmd } } } }, { platform: "darwin", arch: "arm64" }),
      undefined,
      `shell command should be rejected: ${shellCmd}`,
    );
  }
  // Dangerous dynamic-linker / prototype-pollution env keys and bidi values.
  for (const env of [
    { LD_PRELOAD: "/tmp/x.so" },
    { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" },
    { NODE_OPTIONS: "--require=/tmp/x.js" },
    { PATH: "/tmp/bin" },
    JSON.parse('{"__proto__":"polluted"}'),
    { constructor: "polluted" },
    { SAFE_KEY: "abc\u202edef" },
  ]) {
    assert.equal(
      normalizeRegistryAgent({ ...base, distribution: { npx: { package: "cline@3.0.76", env } } }),
      undefined,
      `env should be rejected: ${JSON.stringify(env)}`,
    );
  }
});

test("fails closed on non-HTTPS URLs and rejects HTTP downgrade redirects", async () => {
  const dir = tempDir("pipi-acp-registry-");
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return new Response(JSON.stringify(payload([PACKAGE_ENTRY])), { status: 200 });
  };
  const insecure = await loadAcpRegistry({
    cacheFile: path.join(dir, "insecure.json"),
    url: "http://evil.example/registry.json",
    fetchImpl,
  });
  assert.equal(insecure.ok, false);
  assert.match(insecure.error, /HTTPS/);
  assert.equal(fetched, 0, "an insecure URL must fail closed without touching the network");

  // Rejects HTTPS -> HTTP downgrade redirect.
  const downgrade = await loadAcpRegistry({
    cacheFile: path.join(dir, "downgrade.json"),
    url: "https://example.test/start.json",
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://evil.example/downgraded.json" } }),
  });
  assert.equal(downgrade.ok, false);
  assert.match(downgrade.error, /insecure URL/);

  // Follows a valid HTTPS -> HTTPS redirect.
  const seenUrls = [];
  const redirected = await loadAcpRegistry({
    cacheFile: path.join(dir, "redirect.json"),
    url: "https://example.test/v1.json",
    fetchImpl: async (target) => {
      seenUrls.push(String(target));
      if (String(target).endsWith("/v1.json")) {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/v2.json" } });
      }
      return new Response(JSON.stringify(payload([PACKAGE_ENTRY])), { status: 200 });
    },
  });
  assert.equal(redirected.ok, true);
  assert.deepEqual(seenUrls, ["https://example.test/v1.json", "https://cdn.example.test/v2.json"]);
});
