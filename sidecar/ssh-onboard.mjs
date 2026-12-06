// SSH onboarding for a remote Linux/macOS pipi host — zero dependencies beyond
// the system OpenSSH client. Every invocation is `spawn("ssh", args)` with the
// target, port, and identity file as separate argv entries; the remote script
// travels on stdin (`sh -s`), never through shell string concatenation.
//
// The runner is dependency-injectable for headless tests:
//   runner(command, args, input, { timeoutMs }) -> { code, stdout, stderr, signal?, timedOut? }
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pairPeer } from "./mesh-client.mjs";
import { parsePairingLink } from "./remote-protocol.mjs";

const DEFAULT_TIMEOUT_MS = 25_000;
const MINUTE_MS = 60_000;

export class SshOnboardError extends Error {
  constructor(code, message, { step, cause, stderr, stdout } = {}) {
    super(message);
    this.name = "SshOnboardError";
    this.code = code;
    if (step) this.step = step;
    if (cause) this.cause = cause;
    if (stderr) this.stderr = stderr;
    if (stdout) this.stdout = stdout;
  }
}

const asError = (error) => (error instanceof Error ? error : new Error(String(error)));
const compact = (value, max = 500) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function invalid(message) {
  return new SshOnboardError("invalid_target", message, { step: "validate" });
}

function validUser(user) {
  return typeof user === "string" && /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(user);
}

function validHost(host) {
  if (typeof host !== "string") return false;
  const value = host.trim();
  if (!value || value.length > 253 || value.startsWith("-") || /[\s@/\\]/.test(value)) return false;
  const ipv6 = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value.includes(":") ? value : "";
  if (ipv6) return /^[0-9A-Fa-f:.%]{2,128}$/.test(ipv6) && ipv6.includes(":");
  if (value.includes(":")) return false;
  if (value === "localhost") return true;
  const labels = value.split(".");
  return labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

/** Parses `[user@]host`, rejecting anything that could become an ssh option or shell fragment. */
export function parseSshTarget(input) {
  const raw = String(input ?? "").trim();
  if (!raw) throw invalid("Enter the server as user@host or host.");
  if (/[\s;&|`$()<>]/.test(raw)) throw invalid("The server address may not contain whitespace or shell metacharacters.");
  const at = raw.indexOf("@");
  if (at !== raw.lastIndexOf("@")) throw invalid("The server address may contain at most one @.");
  const user = at >= 0 ? raw.slice(0, at) : undefined;
  const host = at >= 0 ? raw.slice(at + 1) : raw;
  if (user !== undefined && !validUser(user)) throw invalid(`Invalid SSH user "${user}".`);
  if (!validHost(host)) throw invalid(`Invalid SSH host "${host}".`);
  return { ...(user ? { user } : {}), host };
}

function normalizePort(value) {
  if (value === undefined || value === null || value === "") return 22;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid("The SSH port must be a number from 1 to 65535.");
  return port;
}

function normalizeIdentityFile(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const raw = String(value).trim();
  if (/[\0-\x1f\x7f]/.test(raw)) throw invalid("The identity file path contains control characters.");
  const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  if (!expanded || expanded === "-" || expanded.includes("\n")) throw invalid("Invalid SSH identity file path.");
  return expanded;
}

function normalizeTimeout(value) {
  const timeout = Number(value);
  if (!Number.isFinite(timeout)) return 10;
  return Math.max(3, Math.min(60, Math.round(timeout)));
}

function normalizeServePort(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid("The pipi listen port must be a number from 1 to 65535.");
  return port;
}

function normalizeCloudUrl(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const url = String(value).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url) || /\s/.test(url)) throw invalid("The cloud relay must be a valid http(s) URL.");
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.hash) throw invalid("The cloud relay URL may not contain credentials or a fragment.");
  return url;
}

function normalizeSecretish(value, name, { token = false } = {}) {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value);
  if (/[\0-\x1f\x7f]/.test(text)) throw invalid(`${name} contains control characters.`);
  if (token && !/^[A-Za-z0-9_-]{1,256}$/.test(text)) throw invalid(`${name} is not a valid token.`);
  return text;
}

/** Validates and normalizes all user-controlled SSH parameters before any process is spawned. */
export function normalizeSshOptions(options = {}) {
  const parsed = options.target ? parseSshTarget(options.target) : {};
  const user = options.user !== undefined && options.user !== "" ? String(options.user).trim() : parsed.user;
  const host = options.host !== undefined && options.host !== "" ? String(options.host).trim() : parsed.host;
  if (user !== undefined && !validUser(user)) throw invalid(`Invalid SSH user "${user}".`);
  if (!validHost(host)) throw invalid(`Invalid SSH host "${host ?? ""}".`);
  return {
    ...(user ? { user } : {}),
    host,
    port: normalizePort(options.port),
    identityFile: normalizeIdentityFile(options.identityFile),
    connectTimeout: normalizeTimeout(options.connectTimeout),
    servePort: normalizeServePort(options.servePort),
    cloudUrl: normalizeCloudUrl(options.cloudUrl),
    cloudToken: normalizeSecretish(options.cloudToken, "The cloud access token", { token: true }),
    relayInvite: normalizeSecretish(options.relayInvite, "The relay invite", { token: true }),
    localName: normalizeSecretish(options.localName, "The local computer name")?.slice(0, 60),
  };
}

export function sshArgv(target, { remoteCommand = ["sh", "-s"] } = {}) {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${target.connectTimeout}`,
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "LogLevel=ERROR",
    "-p",
    String(target.port),
  ];
  if (target.identityFile) args.push("-i", target.identityFile, "-o", "IdentitiesOnly=yes");
  args.push(`${target.user ? `${target.user}@` : ""}${target.host}`, ...remoteCommand);
  return args;
}

async function defaultRunner(command, args, input, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (command !== "ssh") throw new Error("only the system ssh command may be spawned");
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({ code: 127, stdout: "", stderr: asError(error).message, error: asError(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 1_000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-1024 * 1024);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-256 * 1024);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr || error.message, error });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

function classifySshFailure(result, step) {
  const stderr = compact(result.stderr, 900);
  const stdout = compact(result.stdout, 500);
  const text = `${stderr}\n${stdout}`.toLowerCase();
  if (result.timedOut || result.signal === "SIGTERM" && result.code === null) {
    return new SshOnboardError("timeout", "The SSH connection timed out. Check the host, network, and firewall.", { step, stderr, stdout });
  }
  if (/permission denied|authentication failed|no supported authentication|publickey/.test(text)) {
    return new SshOnboardError("auth_failed", "SSH authentication failed. Use a key the server accepts; password authentication is not available in batch mode.", { step, stderr, stdout });
  }
  if (/host key verification failed|remote host identification has changed/.test(text)) {
    return new SshOnboardError("host_key_failed", "The server's SSH host key could not be verified. Fix the known_hosts entry first.", { step, stderr, stdout });
  }
  if (/operation timed out|connection timed out|no route to host|connection refused|could not resolve|name or service not known|network is unreachable/.test(text)) {
    return new SshOnboardError("unreachable", "The server could not be reached over SSH. Check the host name, port, network, and firewall.", { step, stderr, stdout });
  }
  if (/eaddrinuse|address already in use/.test(text)) {
    return new SshOnboardError("port_in_use", "The requested pipi port is already in use on the remote host. Choose another port.", { step, stderr, stdout });
  }
  return new SshOnboardError("ssh_failed", stderr ? `SSH failed: ${stderr}` : "SSH failed before the remote command completed.", { step, stderr, stdout });
}

async function runRemoteScript(script, options, step) {
  const runner = options.runner ?? defaultRunner;
  const target = options.normalized;
  const args = sshArgv(target);
  const timeoutMs = Math.max(10_000, (target.connectTimeout + 12) * 1_000);
  const result = await runner("ssh", args, script, { timeoutMs, target });
  if (!result || typeof result !== "object") throw new SshOnboardError("runner_invalid", "The SSH runner returned no result.", { step });
  if (result.error) throw classifySshFailure({ ...result, stderr: result.stderr || result.error.message }, step);
  if (result.timedOut || result.code !== 0) throw classifySshFailure(result, step);
  return result;
}

const PROBE_SCRIPT = `printf '%s\\n' 'PIPI_PROBE_V1'
printf 'os=%s\\n' "$(uname -s 2>/dev/null)"
printf 'arch=%s\\n' "$(uname -m 2>/dev/null)"
printf 'hostname=%s\\n' "$(hostname 2>/dev/null)"
node_path=$(command -v node 2>/dev/null || true)
if [ -n "$node_path" ]; then
  printf 'node_available=yes\\n'
  printf 'node_path=%s\\n' "$node_path"
  printf 'node_version=%s\\n' "$(node --version 2>/dev/null | head -n 1)"
else
  printf 'node_available=no\\n'
fi
pipi_path=$(command -v pipi 2>/dev/null || true)
if [ -n "$pipi_path" ]; then
  printf 'pipi_available=yes\\n'
  printf 'pipi_path=%s\\n' "$pipi_path"
else
  printf 'pipi_available=no\\n'
fi
serve_line=$(ps -eo pid=,command= 2>/dev/null | awk '$0 ~ /remote-host\\.mjs/ && $0 ~ /--standalone/ {print; exit}')
if [ -n "$serve_line" ]; then
  printf 'serve_running=yes\\n'
  printf 'serve_pid=%s\\n' "$(printf '%s\\n' "$serve_line" | awk '{print $1}')"
  printf 'serve_command=%s\\n' "$serve_line"
else
  printf 'serve_running=no\\n'
fi
if [ -f "$HOME/.pipi/remote/host-control.json" ]; then printf 'serve_control=yes\\n'; else printf 'serve_control=no\\n'; fi
`;

function parseKeyValues(output) {
  const values = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!/^[a-z][a-z0-9_]*$/.test(key)) continue;
    values[key] = line.slice(at + 1).trim();
  }
  return values;
}

async function probeWithNormalized(options) {
  const result = await runRemoteScript(PROBE_SCRIPT, options, "probe");
  const values = parseKeyValues(result.stdout);
  if (!values.os || !values.arch) throw new SshOnboardError("invalid_response", "The remote host answered in a format pipi did not understand.", { step: "probe", stdout: result.stdout });
  const yes = (key) => values[key] === "yes";
  return {
    os: values.os,
    arch: values.arch,
    hostName: values.hostname || options.normalized.host,
    node: {
      available: yes("node_available"),
      ...(values.node_path ? { path: values.node_path } : {}),
      ...(values.node_version ? { version: values.node_version } : {}),
    },
    pipi: {
      available: yes("pipi_available"),
      ...(values.pipi_path ? { path: values.pipi_path } : {}),
    },
    serve: {
      running: yes("serve_running"),
      ...(values.serve_pid ? { pid: Number(values.serve_pid) || values.serve_pid } : {}),
      ...(values.serve_command ? { command: values.serve_command } : {}),
      controlFile: yes("serve_control"),
    },
    raw: values,
  };
}

/** Probes OS/architecture, Node and pipi availability, and any running standalone remote host. */
export async function probeSshHost(options = {}) {
  const normalized = normalizeSshOptions(options);
  return probeWithNormalized({ ...options, normalized });
}

const sq = (value) => `'${String(value ?? "").replace(/'/g, `'"'"'`)}'`;

function serveScript(normalized, probe, useCloudRelay) {
  const lines = [];
  if (useCloudRelay !== false && normalized.cloudUrl) {
    lines.push(`export PIPI_CLOUD_URL=${sq(normalized.cloudUrl)}`);
    if (normalized.cloudToken) lines.push(`export PIPI_CLOUD_TOKEN=${sq(normalized.cloudToken)}`);
    if (normalized.relayInvite) lines.push(`export PIPI_RELAY_INVITE=${sq(normalized.relayInvite)}`);
  }
  const args = ["serve", "--pair"];
  if (Number.isInteger(normalized.servePort) && normalized.servePort > 0) args.push("--port", String(normalized.servePort));
  const pipi = probe.pipi.path || "pipi";
  lines.push(`${sq(pipi)} ${args.map(sq).join(" ")}`);
  lines.push("code=$?");
  lines.push("printf 'serve_exit=%s\\n' \"$code\"");
  lines.push("exit \"$code\"");
  return `${lines.join("\n")}\n`;
}

const PAIRING_LINK_RE = /(pipi:\/\/pair\/?\?[^\s"']+|https:\/\/[^\s"']+\/pair\/?\?[^\s"']+)/i;

function extractPairingLink(text) {
  const match = PAIRING_LINK_RE.exec(String(text ?? ""));
  if (!match) return undefined;
  const link = match[1].replace(/[.,;)\]]+$/, "");
  return parsePairingLink(link) ? link : undefined;
}

function systemdSnippet({ probe, servePort, useCloudRelay, cloudUrl }) {
  const envLines = useCloudRelay !== false && cloudUrl ? [`Environment=PIPI_CLOUD_URL=${cloudUrl}`, "Environment=PIPI_CLOUD_TOKEN=replace-with-a-pipi-access-token"] : [];
  const portArgs = Number.isInteger(servePort) && servePort > 0 ? ` --port ${servePort}` : "";
  const pipiPath = probe?.pipi?.path || "%h/.local/bin/pipi";
  return `# ~/.config/systemd/user/pipi-remote-host.service
[Unit]
Description=pipi remote host
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
${envLines.length ? `${envLines.join("\n")}\n` : ""}ExecStart=${pipiPath} serve --pair${portArgs}

[Install]
WantedBy=default.target
`;
}

const xmlText = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function launchdSnippet({ probe, servePort, useCloudRelay, cloudUrl }) {
  const pipiPath = probe?.pipi?.path || `${os.homedir()}/.local/bin/pipi`;
  const args = [pipiPath, "serve", "--pair", ...(Number.isInteger(servePort) && servePort > 0 ? ["--port", String(servePort)] : [])];
  const env = useCloudRelay !== false && cloudUrl ? `<key>EnvironmentVariables</key>
    <dict>
      <key>PIPI_CLOUD_URL</key><string>${xmlText(cloudUrl)}</string>
      <key>PIPI_CLOUD_TOKEN</key><string>replace-with-a-pipi-access-token</string>
    </dict>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>dev.pipi.remote-host</string>
    <key>ProgramArguments</key>
    <array>
${args.map((arg) => `      <string>${xmlText(arg)}</string>`).join("\n")}
    </array>
    ${env}
    <key>RunAtLoad</key><true/>
  </dict>
</plist>
`;
}

function stepRecord(id, label, status, message) {
  return { id, label, status, ...(message ? { message } : {}), at: Date.now() };
}

function humanMissing(kind, probe) {
  if (kind === "node") return `Node.js is not installed on ${probe.hostName}. Install Node 22 or newer, then try again.`;
  return `The pipi CLI is not installed on ${probe.hostName}. Install pipi there (or open the server once and run pipi install), then try again.`;
}

/**
 * Probes a server, starts or attaches `pipi serve --pair` on it, extracts the
 * pairing link printed by the CLI, and pairs that host into this computer's
// mesh. `pairer` is injectable in tests; production pairing is `pairPeer`.
 */
export async function onboardSshHost(options = {}) {
  const steps = [];
  const notes = [];
  const note = (step) => {
    steps.push(step);
    try {
      options.onStep?.(step, [...steps]);
    } catch {}
  };
  const normalized = normalizeSshOptions(options);
  note(stepRecord("validate", "Validate SSH target", "done"));
  note(stepRecord("probe", "Probe remote environment", "running"));
  const scoped = { ...options, normalized };
  let probe;
  try {
    probe = await probeWithNormalized(scoped);
  } catch (cause) {
    const error = cause instanceof SshOnboardError ? cause : new SshOnboardError("ssh_failed", asError(cause).message, { step: "probe", cause });
    note(stepRecord("probe", "Probe remote environment", "failed", error.message));
    throw Object.assign(error, { steps });
  }
  note(stepRecord("probe", "Probe remote environment", "done", `${probe.os} ${probe.arch}`));

  if (!probe.node.available) {
    const error = new SshOnboardError("remote_missing_node", humanMissing("node", probe), { step: "probe" });
    note(stepRecord("probe", "Probe remote environment", "failed", error.message));
    throw Object.assign(error, { steps, probe });
  }
  if (!probe.pipi.available) {
    const error = new SshOnboardError("remote_missing_pipi", humanMissing("pipi", probe), { step: "probe" });
    note(stepRecord("probe", "Probe remote environment", "failed", error.message));
    throw Object.assign(error, { steps, probe });
  }

  note(stepRecord("serve", probe.serve.running ? "Refresh pipi serve pairing" : "Start pipi serve", "running"));
  let result;
  try {
    result = await runRemoteScript(serveScript(normalized, probe, options.useCloudRelay), scoped, "serve");
    const serveValues = parseKeyValues(result.stdout);
    if (serveValues.serve_exit && Number(serveValues.serve_exit) !== 0) {
      throw classifySshFailure({ ...result, code: Number(serveValues.serve_exit) }, "serve");
    }
  } catch (cause) {
    const error = cause instanceof SshOnboardError ? cause : new SshOnboardError("ssh_failed", asError(cause).message, { step: "serve", cause });
    note(stepRecord("serve", probe.serve.running ? "Refresh pipi serve pairing" : "Start pipi serve", "failed", error.message));
    throw Object.assign(error, { steps, probe });
  }
  const pairingLink = extractPairingLink(result.stdout) || extractPairingLink(result.stderr);
  if (!pairingLink) {
    const error = new SshOnboardError("pairing_link_missing", "pipi serve answered, but no valid pairing link was found in its output.", { step: "serve", stdout: result.stdout, stderr: result.stderr });
    note(stepRecord("serve", "Start pipi serve", "failed", error.message));
    throw Object.assign(error, { steps, probe });
  }
  const parsed = parsePairingLink(pairingLink);
  note(stepRecord("serve", probe.serve.running ? "Refresh pipi serve pairing" : "Start pipi serve", "done", parsed?.name || probe.hostName));

  let peer;
  if (options.pair !== false) {
    note(stepRecord("pair", "Pair computer into mesh", "running"));
    try {
      const pairer = options.pairer ?? pairPeer;
      peer = await pairer({
        dataDir: options.dataDir,
        input: pairingLink,
        role: options.localRole === "headless" ? "headless" : "desktop",
        ...(normalized.localName ? { name: normalized.localName } : {}),
      });
      note(stepRecord("pair", "Pair computer into mesh", "done", peer?.name || parsed?.name || probe.hostName));
    } catch (cause) {
      const error = new SshOnboardError("mesh_pair_failed", `The server is up, but pairing it into this computer's mesh failed: ${asError(cause).message}`, {
        step: "pair",
        cause,
      });
      note(stepRecord("pair", "Pair computer into mesh", "failed", error.message));
      throw Object.assign(error, { steps, probe, pairingLink });
    }
  }

  const snippets = {
    systemdSnippet: systemdSnippet({ probe, servePort: normalized.servePort, useCloudRelay: options.useCloudRelay, cloudUrl: normalized.cloudUrl }),
    launchdSnippet: launchdSnippet({ probe, servePort: normalized.servePort, useCloudRelay: options.useCloudRelay, cloudUrl: normalized.cloudUrl }),
  };
  note(stepRecord("ready", "Remote host ready", "done", parsed?.name || probe.hostName));
  return {
    hostId: peer?.id || parsed?.hostId,
    hostName: peer?.name || parsed?.name || probe.hostName,
    pairingLink,
    probe,
    peer,
    steps,
    notes,
    ...snippets,
  };
}

export const __testing = {
  sshArgv,
  parseKeyValues,
  extractPairingLink,
  systemdSnippet,
  launchdSnippet,
  validHost,
  validUser,
};
