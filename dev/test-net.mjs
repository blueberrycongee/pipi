// Small networking primitives shared by Node integration tests.
import net from "node:net";

/**
 * An actually free loopback port, as close as the OS can tell us before a
 * child binds it. Tests must not guess fixed ranges: another loopback-only
 * process can shadow a dual-stack listener on the same port without making
 * that listener's own bind fail.
 */
export async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
