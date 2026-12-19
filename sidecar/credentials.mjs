import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const optional = { throwIfNoEntry: false };
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const owned = (stat) => !process.getuid || stat.uid === process.getuid();
const authPath = (dir) => path.join(dir, "auth.json");

class CredentialError extends Error {}

function piStat(file, stat = fs.statSync) {
  try {
    return stat(file, optional);
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
  }
}

function checkPath(dir, pi) {
  const native = pi && piStat(pi);
  const home = os.homedir();
  for (let p = path.resolve(dir); p !== path.dirname(p); p = path.dirname(p)) {
    if (process.platform === "darwin" && (p === "/tmp" || p === "/var")) break;
    const stat = fs.lstatSync(p, optional);
    if (stat && !stat.isDirectory()) throw new CredentialError("ELOOP");
    if (pi && (p === path.resolve(pi) || sameFile(stat, native))) throw new CredentialError("EEXIST");
    if (p === dir && stat && !owned(stat)) throw new CredentialError("EACCES");
    if (p === home) break;
  }
  const file = authPath(dir);
  const stat = fs.lstatSync(file, optional);
  if (stat && (!stat.isFile() || !owned(stat) || stat.nlink !== 1)) throw new CredentialError("EMLINK");
  if (pi && piStat(authPath(pi), fs.lstatSync)?.isSymbolicLink()) {
    const target = path.resolve(pi, fs.readlinkSync(authPath(pi)));
    if (target === file || (stat && sameFile(stat, piStat(target)))) throw new CredentialError("EEXIST");
  }
  return stat;
}

export function readCredentials(dir, pi) {
  const file = authPath(dir);
  const stat = pi ? checkPath(dir, pi) : fs.statSync(file, optional);
  if (!stat) return {};
  if (!stat.isFile()) throw new CredentialError("EINVAL");
  const flag = fs.constants.O_RDONLY | (pi ? fs.constants.O_NOFOLLOW ?? 0 : 0);
  const auth = JSON.parse(fs.readFileSync(file, { encoding: "utf8", flag }));
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw new CredentialError("EINVAL");
  return Object.assign(Object.create(null), auth);
}

async function update(dir, pi, provider, key) {
  checkPath(dir, pi);
  if (fs.mkdirSync(dir, { recursive: true, mode: 0o700 })) checkPath(dir, pi);
  if (pi && process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const file = authPath(dir);
  const temp = file + ".pipi-tmp";
  let fd;
  for (let i = 0; ; i++) {
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || i >= 20) throw error;
      await delay(25);
    }
  }
  let staged;
  try {
    staged = fs.fstatSync(fd);
    const before = checkPath(dir, pi);
    const auth = readCredentials(dir, pi);
    if (key === undefined) {
      if (!Object.hasOwn(auth, provider)) return;
      delete auth[provider];
    } else {
      const previous = auth[provider]?.type === "api_key" ? auth[provider] : {};
      auth[provider] = { ...previous, type: "api_key", key: key.trim() };
    }
    fs.writeFileSync(fd, `${JSON.stringify(auth, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const after = checkPath(dir, pi);
    if ((before || after) && (!sameFile(before, after) || before.ctimeMs !== after.ctimeMs)) throw new CredentialError("EBUSY");
    const current = fs.lstatSync(temp);
    if (!sameFile(staged, current) || current.nlink !== 1) throw new CredentialError("EMLINK");
    fs.renameSync(temp, file);
    staged = undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (staged && sameFile(staged, fs.lstatSync(temp, optional))) fs.unlinkSync(temp);
  }
}

export async function credentials(pi, home, action, provider, key) {
  if (action !== "list" && (typeof provider !== "string" || !provider)) throw new CredentialError("EINVAL");
  if (!["list", "save", "remove"].includes(action) || (action === "save" && typeof key !== "string")) throw new CredentialError("EINVAL");
  const native = { dir: path.resolve(pi) };
  const agents = { dir: path.resolve(home, "credentials"), pi };
  const external = provider?.startsWith("agent:");
  const list = action === "list";
  const stores = list || (external && action === "remove") ? [native, agents] : [external ? agents : native];
  const kinds = Object.create(null);
  const errors = [];
  let changed = false;
  for (const store of stores) {
    let auth;
    try {
      auth = readCredentials(store.dir, store.pi);
      if (list) {
        for (const [name, entry] of Object.entries(auth)) {
          if (store === native || name.startsWith("agent:")) kinds[name] = entry?.type === "api_key" ? "api_key" : "oauth";
        }
      } else if (action === "save" || Object.hasOwn(auth, provider)) {
        await update(store.dir, store.pi, provider, action === "save" ? key : undefined);
        changed = true;
      }
    } catch (error) {
      const code = error instanceof CredentialError ? error.message : error.code || "EINVAL";
      const file = authPath(store.dir);
      const message = `${error.path === file + ".pipi-tmp" ? error.path : file} (${code})`;
      if (auth) throw new CredentialError(message);
      errors.push(message);
    }
  }
  if (errors.length) {
    const message = errors.join(", ");
    if (errors.length === stores.length || (!list && !changed)) throw new CredentialError(message);
    console.warn(message);
  }
  if (list) return kinds;
}

if (process.argv[1]?.endsWith("credentials.mjs") && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { pi, home, action, provider, key } = JSON.parse(fs.readFileSync(0, "utf8"));
    const kinds = await credentials(pi, home, action, provider, key);
    process.stdout.write(JSON.stringify(kinds ?? {}));
  } catch (error) {
    process.stderr.write(error instanceof CredentialError ? error.message : "auth.json (EINVAL)");
    process.exitCode = 1;
  }
}
