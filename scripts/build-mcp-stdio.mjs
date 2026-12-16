#!/usr/bin/env node
// Compiles the zero-dependency C99 stdio-to-HTTP MCP proxy (`native/pipi-mcp-stdio.c`).
//
// Usage:
//   node scripts/build-mcp-stdio.mjs
//   node scripts/build-mcp-stdio.mjs --out .nsh/out/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio --arch arm64
//   node scripts/build-mcp-stdio.mjs --app .nsh/out/pipi.app --arch arm64
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SOURCE = path.join(ROOT, "native", "pipi-mcp-stdio.c");

export function defaultMcpStdioOut(root = ROOT, platform = process.platform) {
  const name = platform === "win32" ? "pipi-mcp-stdio.exe" : "pipi-mcp-stdio";
  return path.join(root, "native", "bin", name);
}

function compilerCandidates(preferred) {
  return [preferred, process.env.CC, "cc", "clang", "gcc"].filter(Boolean);
}

export function buildMcpStdio({
  out = defaultMcpStdioOut(),
  source = DEFAULT_SOURCE,
  cc,
  arch,
  platform = process.platform,
  log = () => {},
} = {}) {
  if (!fs.existsSync(source)) throw new Error(`missing C source: ${source}`);
  const dest = path.resolve(out);
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;

  const args = ["-std=c99", "-O2", "-Wall", "-Wextra"];
  if (platform === "darwin") {
    if (arch) args.push("-arch", arch);
    args.push("-mmacosx-version-min=11.0");
  }
  args.push("-o", tmp, source);
  if (platform === "win32") args.push("-lws2_32");

  const errors = [];
  let builtWith;
  for (const compiler of compilerCandidates(cc)) {
    try {
      execFileSync(compiler, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      builtWith = compiler;
      break;
    } catch (error) {
      const detail = `${error?.stderr || ""}${error?.message || error}`.trim();
      errors.push(`${compiler}: ${detail}`);
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
    }
  }
  if (!builtWith) {
    throw new Error(`failed to compile ${source}\n${errors.join("\n")}`);
  }

  if (platform !== "win32") fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dest);
  const stat = fs.statSync(dest);
  if (!stat.isFile() || stat.size === 0) throw new Error(`built binary is invalid: ${dest}`);
  log(`built native MCP stdio proxy (${stat.size} bytes, ${builtWith}): ${dest}`);
  return { out: dest, size: stat.size, compiler: builtWith };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") args.out = path.resolve(argv[++i]);
    else if (argv[i] === "--app") {
      args.out = path.join(path.resolve(argv[++i]), "Contents", "Resources", "nsh", "runtime", "pipi-mcp-stdio");
    } else if (argv[i] === "--source") args.source = path.resolve(argv[++i]);
    else if (argv[i] === "--cc") args.cc = argv[++i];
    else if (argv[i] === "--arch") args.arch = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/build-mcp-stdio.mjs [--out <path> | --app <pipi.app>] [--arch arm64|x86_64] [--cc clang]");
    return;
  }
  buildMcpStdio({ ...args, log: (line) => console.log(line) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
