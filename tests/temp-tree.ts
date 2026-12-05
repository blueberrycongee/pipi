// Test-only temp trees for `nsh test` suites.
//
// `nsh`'s `fs/promises` has no recursive `rm`, so `removeTree` walks the tree
// with `readdir`/`unlink`/`rmdir`. Every path `tempDir` hands out is removed
// after the file's last test — including when an assertion throws — so no
// `/tmp/pipi-*` directory survives a run.
import fs from "fs/promises";

let sequence = 0;
const created: string[] = [];

/** A fresh `/tmp/<prefix>-…` path, with file-end removal guaranteed. */
export function tempDir(prefix: string): string {
  const dir = `/tmp/${prefix}-${Date.now()}-${++sequence}`;
  created.push(dir);
  return dir;
}

/** Removes a file or a whole directory tree; a missing path is a no-op. */
export async function removeTree(target: string): Promise<void> {
  const entry = await fs.lstat(target).catch(() => undefined);
  if (!entry) return;
  if (!entry.isDirectory()) {
    await fs.unlink(target).catch(() => undefined);
    return;
  }
  const names = await fs.readdir(target).catch(() => [] as string[]);
  for (const name of names) await removeTree(`${target}/${name}`);
  await fs.rmdir(target).catch(() => undefined);
}

/** Removes every directory this test file created, newest first. */
export async function removeTempDirs(): Promise<void> {
  const dirs = created.splice(0).reverse();
  for (const dir of dirs) await removeTree(dir);
}
