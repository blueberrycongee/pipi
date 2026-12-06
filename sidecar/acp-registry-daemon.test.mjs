// `acp_registry` on the real daemon: the read-only control op the Settings
// browser calls. A loopback fixture stands in for the CDN, so the test proves
// the daemon performs the fetch (the UI cannot), normalizes it, writes its own
// cache beside `catalog-cache.json`, and lets a read-only client ask.
//
//   node --test sidecar/acp-registry-daemon.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";

const FIXTURE = {
  version: "1.0.0",
  agents: [
    {
      id: "cline",
      name: "Cline",
      version: "3.0.76",
      description: "Open-source coding agent with an ACP mode.",
      repository: "https://github.com/cline/cline",
      distribution: { npx: { package: "cline@3.0.76", args: ["--acp"] } },
    },
    {
      id: "autohand",
      name: "Autohand Code",
      version: "1.0.0",
      description: "An autonomous coding CLI.",
      repository: "https://github.com/autohandai/autohand",
      distribution: {
        binary: {
          "darwin-aarch64": { archive: "https://example.invalid/autohand.tar.gz", cmd: "./bin/autohand" },
          "linux-x86_64": { archive: "https://example.invalid/autohand-linux.tar.gz", cmd: "./bin/autohand" },
        },
      },
    },
  ],
};

async function openControl(homeDir, extras = {}) {
  const client = await connectDaemon({ home: homeDir, ...extras });
  let reqSeq = 0;
  const pending = new Map();
  let greet;
  const hello = new Promise((resolve) => (greet = resolve));
  let greeted = false;
  client.onLine((msg) => {
    if (msg.type === "hello" && !greeted) {
      greeted = true;
      greet();
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await hello;
  const call = (type, args = {}) => {
    const id = `ar_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call };
}

async function serveFixture() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(FIXTURE));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/registry.json`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function stopDaemon(home) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
}

test("the daemon serves acp_registry to full-control and read-only clients, and caches the fetch", async (t) => {
  const fixture = await serveFixture();
  t.after(() => fixture.close());
  const home = tempDir("pipi-acp-registry-daemon-");
  const previousUrl = process.env.PIPI_ACP_REGISTRY_URL;
  process.env.PIPI_ACP_REGISTRY_URL = fixture.url;
  t.after(() => {
    if (previousUrl === undefined) delete process.env.PIPI_ACP_REGISTRY_URL;
    else process.env.PIPI_ACP_REGISTRY_URL = previousUrl;
  });

  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });

  const first = await ctrl.call("acp_registry", { refresh: true });
  assert.equal(first.type, "acp_registry");
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.stale, false);
  assert.equal(typeof first.fetchedAt, "number");
  assert.deepEqual(first.agents.map((agent) => agent.id), ["cline", "autohand"]);
  const cline = first.agents[0];
  assert.equal(cline.distributionKind, "npx");
  assert.equal(cline.command, "npx");
  assert.equal(cline.packageName, "cline@3.0.76");
  assert.deepEqual(cline.args, ["--acp"]);
  const binary = first.agents[1];
  assert.equal(binary.distributionKind, "binary");
  assert.equal(binary.command, "autohand");
  assert.equal(JSON.stringify(first).includes("archive"), false, "archive URLs never leave the daemon");
  assert.deepEqual(
    fs.readdirSync(home).filter((name) => name === "acp-registry-cache.json"),
    ["acp-registry-cache.json"],
    "the cache lives in the daemon home",
  );

  const cached = await ctrl.call("acp_registry", {});
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(cached.agents.length, 2);

  // The scope table says this read needs no full control: a read-only client may browse.
  const readonly = await openControl(home, { clientScope: "read-only" });
  t.after(() => readonly.client.close());
  const read = await readonly.call("acp_registry", {});
  assert.equal(read.ok, true);
  await assert.rejects(() => readonly.call("shutdown_now", {}), /requires full-control/);
});
