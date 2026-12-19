import os from "os";
import { env } from "../lib/env";
import { daemonHome, spawnHelperTransport } from "./sidecar";

/** How a provider is signed in, without the secret. */
export type CredentialKind = "api_key" | "oauth";

/** Pi's agent directory: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function agentDir() {
  return env("PI_CODING_AGENT_DIR") ?? `${os.homedir()}/.pi/agent`;
}

async function credentials(action: "list" | "save" | "remove", provider?: string, key?: string) {
  const request = JSON.stringify({ pi: agentDir(), home: await daemonHome(), action, provider, key });
  const child = await spawnHelperTransport("credentials.mjs");
  let output = "";
  let diagnostic = "";
  child.onStdout((text) => { output += text; });
  child.onStderr((text) => { diagnostic += text; });
  const done = new Promise<number | null>((resolve) => child.onExit((exit) => resolve(exit.code ?? null)));
  try {
    await child.write(request);
    child.end();
    if ((await done) !== 0) throw new Error(diagnostic.trim() || "auth.json");
    if (diagnostic) console.warn(diagnostic.trim());
    return JSON.parse(output) as Record<string, CredentialKind>;
  } catch (error) {
    child.kill();
    throw error;
  }
}

/** The providers that have a stored credential, and its kind. */
export async function storedCredentials(): Promise<Record<string, CredentialKind>> {
  return credentials("list");
}

/** Stores an API key for a provider, replacing the one it had. */
export async function saveApiKey(provider: string, key: string) {
  await credentials("save", provider, key);
}

/** Removes a provider's stored credential (as Pi's `/logout` does). */
export async function removeCredential(provider: string) {
  await credentials("remove", provider);
}
