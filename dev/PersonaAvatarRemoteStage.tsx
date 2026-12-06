import { mount, Storage, View } from "nsh";
import { remoteBackend } from "../remote/backend";
import type { RemoteConnection } from "../remote/client";
import { useBackend } from "../store/backend";
import { PersonaAvatar } from "../views/PersonaAvatar";

const VALID_PATH = "/Users/host/Library/Application Support/dev.pipi.app/daemon/personas/persona-3/avatar-stage.png";
const MISSING_PATH = "/Users/host/Library/Application Support/dev.pipi.app/daemon/personas/persona-3/avatar-missing.png";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
let validReads = 0;
let missingReads = 0;

const connection = {
  async call(name: string, args: unknown) {
    if (name !== "persona.avatar") throw new Error(`unexpected call ${name}`);
    const avatarPath = typeof (args as { path?: unknown })?.path === "string" ? (args as { path: string }).path : "";
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (avatarPath === MISSING_PATH) {
      missingReads++;
      void Storage.setItem("stage.missingReads", String(missingReads));
      throw new Error("The avatar is missing on the computer");
    }
    if (avatarPath !== VALID_PATH) throw new Error(`unexpected avatar path ${avatarPath}`);
    validReads++;
    void Storage.setItem("stage.validReads", String(validReads));
    return { ok: true, data: PNG, mimeType: "image/png", mtimeMs: 1 };
  },
} as unknown as RemoteConnection;

const hostId = `avatar-stage-${Date.now()}`;
useBackend(
  remoteBackend(
    connection,
    {
      protocol: 1,
      host: { id: hostId, name: "Avatar Stage Mac", platform: "darwin", addresses: [] },
      home: "/Users/host",
      dataDir: "/Users/host/Library/Application Support/dev.pipi.app",
      workspaces: [],
      agentOverrides: {},
      customAgents: [],
      defaultAgentId: "pi",
      runtimeMode: "full-access",
    },
    () => Promise.resolve(undefined),
  ),
);

mount(() => (
  <View class="flex-1 flex-row items-center justify-center gap-4 bg-background">
    <View class="size-8"><PersonaAvatar avatar={VALID_PATH} size={32} framed testID="remote-avatar-one" /></View>
    <View class="size-8"><PersonaAvatar avatar={VALID_PATH} size={32} framed testID="remote-avatar-two" /></View>
    <View class="size-8"><PersonaAvatar avatar={MISSING_PATH} size={32} framed testID="remote-avatar-missing" /></View>
  </View>
));
