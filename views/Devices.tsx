import { cleanup, createMotion, effect, openUrl, signal, Text, View, type ViewRef } from "nsh";
import { AlertDialog, Dialog } from "nsh/base";
import { relativeTime } from "../lib/format";
import { activeLanguage, tr } from "../lib/i18n";
import { defaultCloudUrl, describeCloudError } from "../remote/cloud";
import { formatPairingCode, isAddress } from "../sidecar/remote-protocol.mjs";
import { copyText, toast } from "../store/app";
import {
  answerAccessRequest,
  cancelPairing,
  completeDesktopSignIn,
  customEndpoint,
  desktopCloudAccount,
  desktopCloudLink,
  desktopCloudUrl,
  hostEndpoints,
  type PairedDevice,
  pairedDevices,
  pairingOffer,
  pendingAccessRequest,
  remoteAccessAvailable,
  remoteAccessEnabled,
  remoteHeadlessEnabled,
  remoteHostPhase,
  remoteHostStatus,
  meshAutoTrustEnabled,
  meshComputerError,
  meshComputerList,
  pairMeshComputer,
  removeMeshComputer,
  setMeshAutoTrustEnabled,
  setMeshComputerScope,
  startMeshSession,
  testMeshComputer,
  meshToolCall,
  onboardSshRemote,
  latestSshSteps,
  type MeshComputer,
  type SshOnboardResult,
  refreshHostEndpoints,
  requestDesktopSignInCode,
  restartRemoteHost,
  revokeDevice,
  type Route,
  setCustomEndpoint,
  setDeviceScope,
  setRemoteAccessEnabled,
  setRemoteHeadlessEnabled,
  signInDesktopWithSecret,
  signOutDesktop,
  startPairing,
} from "../store/remote-access";
import { Button } from "../ui/Button";
import { Rule, SettingGroup, SettingRow, Switch, TextField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { LayerActive } from "../ui/Reveal";
import { QrCode } from "../ui/QrCode";
import { GLASS_REGULAR, POPUP, SCRIM } from "../ui/styles";
import { uiMinHeight, uiType } from "../ui/typography";
import { CloudSignIn } from "./CloudSignIn";

const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";

function normalizeCustomAddressInput(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!/^(https?|wss?):\/\//i.test(trimmed)) {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (!trimmed.startsWith("[") && firstColon !== -1 && firstColon !== lastColon) {
      trimmed = `[${trimmed}]`;
    }
  }
  return trimmed;
}

function displayCustomAddress(endpoint: string, port?: number): string {
  if (!endpoint) return "";
  if (/^(https?|wss?):\/\//i.test(endpoint) || !port) return endpoint;
  if (endpoint.startsWith("[")) return /\]:\d+$/.test(endpoint) ? endpoint : `${endpoint}:${port}`;
  return /:\d+$/.test(endpoint) ? endpoint : `${endpoint}:${port}`;
}

/** A six-digit code as two groups of three: how both screens show it. */
export const spacedCode = (code: string) => (code.includes("-") ? code : `${code.slice(0, 3)} ${code.slice(3)}`);

function routeLabel(route: Route): string {
  switch (route) {
    case "lan":
      return tr("LAN", "局域网");
    case "tailscale":
      return "Tailscale";
    case "direct":
      return tr("Direct", "直连");
    case "relay":
      return tr("Relay", "中继");
  }
}

/** Quiet status text without LED dots or green pill clutter. Only error/offline states take a warning tint. */
function StatusLabel(props: { tone?: "default" | "warning" | "muted"; label: string; testID?: string }) {
  const toneClass = () => {
    switch (props.tone) {
      case "warning":
        return "text-warning";
      case "default":
        return "text-foreground";
      default:
        return "text-muted-foreground";
    }
  };
  return (
    <Text testID={props.testID} class={`shrink-0 ${uiType("xs")} font-medium ${toneClass()}`}>
      {props.label}
    </Text>
  );
}

function RouteText(props: { route: Route; testID?: string }) {
  return <StatusLabel testID={props.testID} tone="muted" label={routeLabel(props.route)} />;
}

function meshRouteLabel(device: MeshComputer): string {
  if (!device.online) return tr("Offline", "离线");
  if (device.route === "local") return tr("Local", "本机");
  return device.route ? routeLabel(device.route as Route) : tr("Online", "在线");
}

/** The pairing code on offer: a QR code for the phone's camera, and what to type where no camera will do. */
function PairingCard() {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 15_000);
  cleanup(() => clearInterval(timer));
  const lanAddress = () => {
    const ep = hostEndpoints();
    if (ep) return ep.lan[0] ?? "";
    const phase = remoteHostPhase();
    return phase.name === "ready" ? (phase.addresses[0] ?? "") : "";
  };
  const tailscaleAddress = () => {
    const ts = hostEndpoints()?.tailscale;
    if (!ts?.online) return "";
    return ts.serveUrl ?? ts.addresses[0] ?? "";
  };
  const customAddr = () => {
    const raw = hostEndpoints()?.custom ?? (customEndpoint() || "");
    const phase = remoteHostPhase();
    return displayCustomAddress(raw, phase.name === "ready" ? phase.port : undefined);
  };
  const minutesLeft = () => Math.max(1, Math.ceil(((pairingOffer()?.expiresAt ?? 0) - now()) / 60_000));
  return (
    <If when={pairingOffer()}>
      {(offer) => (
        <View class="flex-row items-center gap-5 py-4">
          <QrCode value={offer().link} size={168} label={tr("Pairing QR code", "配对二维码")} />
          <View class="min-w-0 flex-1 gap-3">
            <View class="gap-1.5">
              <Text class="text-sm leading-relaxed text-muted-foreground">
                {tr("Scan with the phone's camera. Or open pipi on the phone and enter:", "用手机相机扫描。或在手机上打开 pipi 并输入：")}
              </Text>
              <If when={offer().hasRelayInvite}>
                <View testID="pairing-relay-badge" class="self-start flex-row items-center gap-1.5 rounded-md corner-squircle bg-brand-soft px-2 py-0.5">
                  <Icon name="cloud" size={12} tone="brand-text" />
                  <Text class={`${uiType("xs")} font-medium text-brand-text`}>{tr("Includes relay access", "包含中继访问")}</Text>
                </View>
              </If>
            </View>
            <View class="gap-1" selectable>
              <If when={lanAddress()}>
                <View class="flex-row items-baseline gap-2">
                  <Text class="w-16 shrink-0 text-xs text-subtle">{tr("LAN", "局域网")}</Text>
                  <Text class="min-w-0 flex-1 truncate font-mono text-sm text-foreground">{lanAddress()}</Text>
                </View>
              </If>
              <If when={tailscaleAddress()}>
                <View class="flex-row items-baseline gap-2">
                  <Text class="w-16 shrink-0 text-xs text-subtle">Tailscale</Text>
                  <Text class="min-w-0 flex-1 truncate font-mono text-sm text-foreground">{tailscaleAddress()}</Text>
                </View>
              </If>
              <If when={customAddr()}>
                <View class="flex-row items-baseline gap-2">
                  <Text class="w-16 shrink-0 text-xs text-subtle">{tr("Private", "私有地址")}</Text>
                  <Text class="min-w-0 flex-1 truncate font-mono text-sm text-foreground">{customAddr()}</Text>
                </View>
              </If>
              <View class="flex-row items-baseline gap-2">
                <Text class="w-16 shrink-0 text-xs text-subtle">{tr("Code", "配对码")}</Text>
                <Text testID="pairing-code" class="font-mono text-lg font-medium tabular-nums text-foreground">
                  {formatPairingCode(offer().code)}
                </Text>
              </View>
            </View>
            <View class="flex-row items-center gap-2">
              <Button label={tr("Done", "完成")} onPress={cancelPairing} />
              <Button label={tr("Copy Link", "复制链接")} variant="ghost" icon="copy" onPress={() => void copyText(offer().link)} />
              <Text class="min-w-0 flex-1 truncate text-right text-xs text-subtle">
                {tr(`Works once, for ${minutesLeft()} min`, `仅可使用一次，${minutesLeft()} 分钟内有效`)}
              </Text>
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

function DeviceRow(props: { device: PairedDevice }) {
  const meta = () => {
    const device = props.device;
    const seen = device.online
      ? tr("Connected", "已连接")
      : tr(`Last seen ${relativeTime(device.lastSeenAt, Date.now(), activeLanguage())}`, `上次连接 ${relativeTime(device.lastSeenAt, Date.now(), activeLanguage())}`);
    const how = device.route === "relay" ? tr("added through your account", "通过账号添加") : tr("paired on this network", "在本地网络配对");
    const scope = device.scope === "read-only" ? tr("read-only", "只读") : tr("full control", "完整控制");
    return `${seen} · ${how} · ${scope}`;
  };
  const liveRoute = (): Route | undefined => {
    if (!props.device.online) return undefined;
    return props.device.activeRoute ?? props.device.route;
  };
  const remove = async () => {
    const device = props.device;
    const { action } = await AlertDialog.show({
      title: tr(`Remove ${device.name}?`, `移除 ${device.name}？`),
      description: tr("It is disconnected now and must be paired again to come back.", "它会立即断开连接，需要重新配对才能再次使用。"),
      actions: [
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
        { label: tr("Remove", "移除"), role: "destructive", id: "remove" },
      ],
    });
    if (action === "remove") revokeDevice(device.id);
  };
  return (
    <View class="min-h-11 flex-row items-center gap-3 py-2.5">
      <Icon name="phone" tone={props.device.online ? "foreground" : "muted-foreground"} />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-2">
          <Text class="truncate text-base text-foreground">{props.device.name}</Text>
          <If when={liveRoute()}>{(route) => <RouteText testID={`device-route-${props.device.id}`} route={route()} />}</If>
        </View>
        <Text class="truncate text-sm text-muted-foreground">{meta()}</Text>
      </View>
      <View class="shrink-0 flex-row items-center gap-3">
        <View class="items-end gap-0.5">
          <Text class={`${uiType("xs")} text-subtle`}>{tr("Control", "控制权限")}</Text>
          <Switch
            checked={props.device.scope !== "read-only"}
            onChange={(full) => setDeviceScope(props.device.id, full ? "full-control" : "read-only")}
            label={props.device.scope === "read-only" ? tr("Read-only", "只读") : tr("Full control", "完整控制")}
          />
        </View>
        <Button label={tr("Remove", "移除")} variant="danger" onPress={() => void remove()} />
      </View>
    </View>
  );
}

function platformLabel(platform: string): string {
  const lower = platform.toLowerCase();
  if (lower === "darwin" || lower === "macos" || lower === "mac") return "macOS";
  if (lower === "win32" || lower === "windows") return "Windows";
  if (lower === "linux") return "Linux";
  if (lower === "ios") return "iOS";
  return platform || tr("unknown", "未知");
}

function roleLabel(role: string): string {
  if (role === "headless") return tr("headless", "无头");
  if (role === "desktop") return tr("desktop", "桌面");
  return role;
}

function RemoteSessionPanel(props: { device: MeshComputer }) {
  const loading = signal(true);
  const failed = signal("");
  const workspaces = signal<Array<{ path: string; name: string }>>([]);
  const agents = signal<Array<{ id: string; name: string }>>([]);
  const cwd = signal("");
  const agent = signal("");
  const message = signal("");
  const starting = signal(false);
  const started = signal("");
  let requested = false;
  effect(() => {
    if (requested) return;
    requested = true;
    void (async () => {
      try {
        const [ws, ag] = await Promise.all([
          meshToolCall<{ workspaces?: Array<{ path?: string; name?: string } | string> }>(props.device.id, "workspaces_list"),
          meshToolCall<{ agents?: Array<{ id?: string; name?: string; available?: boolean; enabled?: boolean }> }>(props.device.id, "agents_list"),
        ]);
        const wsList = (ws.workspaces ?? [])
          .map((entry) => (typeof entry === "string" ? { path: entry, name: entry.split(/[\\/]/).filter(Boolean).pop() || entry } : { path: String(entry.path ?? ""), name: String(entry.name ?? entry.path ?? "") }))
          .filter((entry) => entry.path);
        const agentList = (ag.agents ?? [])
          .filter((entry) => entry.id && entry.available !== false && entry.enabled !== false)
          .map((entry) => ({ id: String(entry.id), name: String(entry.name || entry.id) }));
        workspaces.set(wsList);
        agents.set(agentList);
        if (!cwd() && wsList[0]) cwd.set(wsList[0].path);
        if (!agent() && agentList[0]) agent.set(agentList[0].id);
      } catch (error) {
        failed.set(error instanceof Error ? error.message : String(error));
      } finally {
        loading.set(false);
      }
    })();
  });
  const canStart = () => !starting() && cwd().trim() && agent().trim() && message().trim();
  const start = async () => {
    if (!canStart()) return;
    starting.set(true);
    try {
      const result = await startMeshSession(props.device.id, { cwd: cwd().trim(), agent: agent().trim(), message: message().trim() });
      started.set(result.sessionId || result.id || "started");
      toast("success", tr(`Session started on ${props.device.name}.`, `已在 ${props.device.name} 上发起会话。`));
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    } finally {
      starting.set(false);
    }
  };
  return (
    <View testID={`remote-session-panel-${props.device.id}`} class="mt-2 gap-2.5 rounded-lg bg-sunken p-3">
      <If when={loading()}>
        <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Loading remote workspaces and agents…", "正在读取远端工作区与智能体…")}</Text>
      </If>
      <If when={failed()}>
        {(message) => <Text class={`${uiType("sm")} text-warning`}>{message()}</Text>}
      </If>
      <If when={!loading() && !failed()}>
        <View class="gap-2">
          <View class="gap-1">
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Workspace", "工作区")}</Text>
            <TextField value={cwd()} onChange={(value) => cwd.set(value)} mono label={tr("Remote workspace", "远端工作区")} placeholder="/home/you/project" />
            <View class="flex-row gap-1.5">
              <Each of={workspaces().slice(0, 3)}>
                {(workspace) => (
                  <Button label={workspace().name} size="sm" variant="ghost" onPress={() => cwd.set(workspace().path)} />
                )}
              </Each>
            </View>
          </View>
          <View class="gap-1">
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Agent", "智能体")}</Text>
            <TextField value={agent()} onChange={(value) => agent.set(value)} mono label={tr("Remote agent", "远端智能体")} placeholder="pi" />
            <View class="flex-row gap-1.5">
              <Each of={agents().slice(0, 4)}>
                {(entry) => <Button label={entry().name} size="sm" variant="ghost" onPress={() => agent.set(entry().id)} />}
              </Each>
            </View>
          </View>
          <View class="gap-1">
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Task", "任务")}</Text>
            <TextField value={message()} onChange={(value) => message.set(value)} label={tr("Remote task", "远端任务")} placeholder={tr("What should the remote computer do?", "让这台远端电脑做什么？")} onSubmit={() => void start()} />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <If when={started()}>
              {(id) => <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-success`}>{tr(`Started ${id()}`, `已发起 ${id()}`)}</Text>}
            </If>
            <Button testID={`start-remote-session-${props.device.id}`} label={starting() ? tr("Starting…", "正在发起…") : tr("Start remote session", "发起远端会话")} variant="primary" disabled={!canStart()} onPress={() => void start()} />
          </View>
        </View>
      </If>
    </View>
  );
}

function ComputerRow(props: { device: MeshComputer }) {
  const sessionOpen = signal(false);
  const busy = signal(false);
  const meta = () => {
    const device = props.device;
    const seen = device.online
      ? tr("Connected", "已连接")
      : device.lastSeenAt
        ? tr(`Last seen ${relativeTime(device.lastSeenAt, Date.now(), activeLanguage())}`, `上次连接 ${relativeTime(device.lastSeenAt, Date.now(), activeLanguage())}`)
        : tr("Offline", "离线");
    const scope = device.scope === "read-only" ? tr("read-only", "只读") : tr("full control", "完整控制");
    return `${platformLabel(device.platform)} · ${roleLabel(device.role)} · ${seen} · ${scope}`;
  };
  const run = async (action: () => Promise<unknown>) => {
    busy.set(true);
    try {
      await action();
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };
  const remove = async () => {
    const device = props.device;
    const { action } = await AlertDialog.show({
      title: tr(`Remove ${device.name} from the mesh?`, `将 ${device.name} 移出 Mesh？`),
      description: tr("Its pairing credential is revoked where possible, and it must be paired again to return.", "会尽可能吊销其配对凭据；之后必须重新配对才能回来。"),
      actions: [
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
        { label: tr("Remove", "移除"), role: "destructive", id: "remove" },
      ],
    });
    if (action === "remove") await run(() => removeMeshComputer(device.id, device.pairedDeviceId));
  };
  return (
    <View testID={`computer-row-${props.device.id}`} class="py-2.5">
      <View class="min-h-11 flex-row items-center gap-3">
        <Icon name="laptop" tone={props.device.online ? "foreground" : "muted-foreground"} />
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="truncate text-base text-foreground">{props.device.self ? tr(`${props.device.name} (this computer)`, `${props.device.name}（本机）`) : props.device.name}</Text>
            <StatusLabel testID={`computer-route-${props.device.id}`} tone={props.device.online ? "muted" : "warning"} label={meshRouteLabel(props.device)} />
          </View>
          <Text class="truncate text-sm text-muted-foreground">{meta()}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <If when={!props.device.self}>
            <View class="items-end gap-0.5">
              <Text class={`${uiType("xs")} text-subtle`}>{tr("Control", "控制权限")}</Text>
              <Switch

                checked={props.device.scope !== "read-only"}
                disabled={busy()}
                onChange={(full) => void run(() => setMeshComputerScope(props.device.id, full ? "full-control" : "read-only", props.device.pairedDeviceId))}
                label={props.device.scope === "read-only" ? tr("Read-only", "只读") : tr("Full control", "完整控制")}
              />
            </View>
            <Button testID={`mesh-test-${props.device.id}`} label={tr("Test", "测试")} variant="ghost" icon="refresh" disabled={busy()} onPress={() => void run(() => testMeshComputer(props.device.id))} />
            <Button testID={`mesh-session-${props.device.id}`} label={tr("New session", "新会话")} variant="ghost" icon="play" disabled={!props.device.online} onPress={() => sessionOpen.update((open) => !open)} />
            <Button testID={`mesh-remove-${props.device.id}`} label={tr("Remove", "移除")} variant="danger" disabled={busy()} onPress={() => void remove()} />
          </If>
        </View>
      </View>
      <If when={sessionOpen() && !props.device.self}>
        <RemoteSessionPanel device={props.device} />
      </If>
    </View>
  );
}

function ManualPairPanel() {
  const link = signal("");
  const address = signal("");
  const code = signal("");
  const busy = signal(false);
  const canPair = () => Boolean(link().trim() || (address().trim() && code().trim()));
  const pair = async () => {
    if (!canPair()) return;
    busy.set(true);
    try {
      await pairMeshComputer({ input: link().trim(), address: address().trim(), code: code().trim() });
      toast("success", tr("Computer added to the mesh.", "电脑已加入 Mesh。"));
      link.set("");
      address.set("");
      code.set("");
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };
  return (
    <View ref={(node) => { forms.computer = node; }} testID="manual-pair-panel" class="gap-2.5 py-3">
      <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
        {tr("Paste the other computer's pairing link, or type its address and one-time pairing code.", "粘贴另一台电脑的配对链接，或输入其地址和一次性配对码。")}
      </Text>
      <TextField value={link()} onChange={(value) => link.set(value)} mono label={tr("Computer pairing link", "电脑配对链接")} placeholder="pipi://pair?…" onSubmit={() => void pair()} />
      <View class="flex-row gap-2">
        <TextField class="min-w-0 flex-1" value={address()} onChange={(value) => address.set(value)} mono label={tr("Computer address", "电脑地址")} placeholder="host:47600" />
        <TextField class="w-44" value={code()} onChange={(value) => code.set(value)} mono label={tr("Pairing code", "配对码")} placeholder="XXXX-XXXX-XXXX" onSubmit={() => void pair()} />
      </View>
      <View class="flex-row justify-end">
        <Button testID="pair-computer-submit" label={busy() ? tr("Pairing…", "正在配对…") : tr("Add computer", "添加电脑")} variant="primary" disabled={!canPair() || busy()} onPress={() => void pair()} />
      </View>
    </View>
  );
}

function SshOnboardPanel() {
  const target = signal("");
  const port = signal("");
  const identityFile = signal("");
  const useCloud = signal(true);
  const busy = signal(false);
  const result = signal<SshOnboardResult | undefined>(undefined);
  const shownSteps = () => {
    const byId = new Map<string, (typeof steps)[number]>();
    const steps = latestSshSteps();
    for (const step of steps) byId.set(step.id, step);
    return [...byId.values()];
  };
  const onboard = async () => {
    if (!target().trim()) {
      toast("error", tr("Enter the server as user@host.", "请输入 user@host 形式的服务器地址。"));
      return;
    }
    busy.set(true);
    result.set(undefined);
    try {
      const done = await onboardSshRemote({
        target: target().trim(),
        ...(port().trim() ? { port: Number(port().trim()) } : {}),
        ...(identityFile().trim() ? { identityFile: identityFile().trim() } : {}),
        useCloudRelay: useCloud(),
      });
      result.set(done);
      toast("success", tr(`${done.hostName ?? "Remote server"} joined the mesh.`, `${done.hostName ?? "远端服务器"} 已加入 Mesh。`));
    } catch (error) {
      toast("error", error instanceof Error ? error.message : String(error));
    } finally {
      busy.set(false);
    }
  };
  return (
    <View ref={(node) => { forms.ssh = node; }} testID="ssh-onboard-panel" class="gap-2.5 py-3">
      <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
        {tr("Provision a Linux or macOS server over SSH: pipi probes it, starts pipi serve, and pairs it into this mesh.", "通过 SSH 纳管 Linux 或 macOS 服务器：pipi 会探测环境、启动 pipi serve，并将其配对加入 Mesh。")}
      </Text>
      <View class="flex-row gap-2">
        <TextField class="min-w-0 flex-1" value={target()} onChange={(value) => target.set(value)} mono label={tr("SSH server", "SSH 服务器")} placeholder="user@server.example.com" onSubmit={() => void onboard()} />
        <TextField class="w-24" value={port()} onChange={(value) => port.set(value)} mono label={tr("SSH port", "SSH 端口")} placeholder="22" />
      </View>
      <TextField value={identityFile()} onChange={(value) => identityFile.set(value)} mono label={tr("SSH identity file", "SSH 私钥路径")} placeholder="~/.ssh/id_ed25519" />
      <View class="flex-row items-center justify-between gap-3">
        <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Link through the signed-in cloud relay so phones can find it", "通过已登录的云中继关联，手机端也能发现它")}</Text>
        <Switch checked={useCloud()} onChange={(value) => useCloud.set(value)} label={tr("Use cloud relay", "使用云中继")} />
      </View>
      <If when={latestSshSteps().length > 0}>
        <View testID="ssh-steps" class="gap-1 rounded-lg bg-sunken p-2.5">
          <Each of={shownSteps()}>
            {(step) => (
              <View class="flex-row items-center gap-2">
                <Text class={`w-4 ${uiType("xs")} ${step().status === "failed" ? "text-warning" : step().status === "done" ? "text-success" : "text-subtle"}`}>
                  {step().status === "done" ? "✓" : step().status === "failed" ? "!" : "…"}
                </Text>
                <Text class={`${uiType("sm")} text-muted-foreground`}>
                  {step().label}
                  {step().message ? ` — ${step().message}` : ""}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={result()}>
        {(done) => (
          <View testID="ssh-result" class="gap-2 rounded-lg bg-sunken p-2.5" selectable>
            <Text class={`${uiType("sm")} font-medium text-success`}>{tr(`${done().hostName ?? "Remote server"} is ready`, `${done().hostName ?? "远端服务器"} 已就绪`)}</Text>
            <Text class={`truncate font-mono ${uiType("xs")} text-muted-foreground`}>{done().pairingLink}</Text>
            <View class="flex-row justify-end gap-2">
              <Button label={tr("Copy systemd unit", "复制 systemd 配置")} size="sm" variant="ghost" icon="copy" onPress={() => void copyText(done().systemdSnippet)} />
            </View>
          </View>
        )}
      </If>
      <View class="flex-row justify-end">
        <Button testID="ssh-onboard-submit" label={busy() ? tr("Onboarding…", "正在纳管…") : tr("Check and add", "检查并添加")} variant="primary" disabled={busy()} onPress={() => void onboard()} />
      </View>
    </View>
  );
}

type PairTarget = "computer" | "ssh";
const forms: Partial<Record<PairTarget, ViewRef>> = {};
export let showPairing: ((target: PairTarget) => (() => ViewRef | undefined) | undefined) | undefined;

function ComputersGroup() {
  const pairOpen = signal(false);
  const sshOpen = signal(false);
  const active = LayerActive();
  showPairing = (target) => {
    if (!active() || remoteHostPhase().name !== "ready") return;
    (target === "computer" ? pairOpen : sshOpen).set(true);
    return () => active() && remoteHostPhase().name === "ready" ? forms[target] : undefined;
  };
  cleanup(() => { showPairing = undefined; });
  return (
    <SettingGroup title={tr("Computers", "电脑")}>
      <SettingRow
        title={tr("Automatic same-account mesh trust", "同账号主机自动 Mesh 互信")}
        description={tr("Computers signed in to your relay account may discover and trust one another without manual pairing.", "登录同一中继账号的电脑可以自动发现并互信，无需手工配对。")}
      >
        <Switch checked={meshAutoTrustEnabled()} onChange={setMeshAutoTrustEnabled} label={tr("Automatic same-account mesh trust", "同账号主机自动 Mesh 互信")} />
      </SettingRow>
      <Rule />
      <SettingRow title={tr("Add a computer", "添加电脑")} description={tr("Pair another Mac, Windows, Linux desktop, or headless server into the mesh.", "将另一台 Mac、Windows、Linux 桌面或无头服务器配对加入 Mesh。")}>
        <View class="flex-row gap-2">
          <Button testID="add-computer" label={tr("Pairing code", "配对码")} variant="ghost" icon="qr" onPress={() => pairOpen.update((open) => !open)} />
          <Button testID="add-ssh-server" label={tr("Add remote server (SSH)", "添加远端服务器（SSH）")} icon="terminal" onPress={() => sshOpen.update((open) => !open)} />
        </View>
      </SettingRow>
      <If when={pairOpen()}>
        <ManualPairPanel />
      </If>
      <If when={sshOpen()}>
        <SshOnboardPanel />
      </If>
      <If when={meshComputerError()}>
        {(error) => (
          <Text class={`py-1 ${uiType("xs")} text-warning`}>{error()}</Text>
        )}
      </If>
      <Each of={meshComputerList()} key={(device) => device.id}>
        {(device) => (
          <View>
            <Rule />
            <ComputerRow device={device()} />
          </View>
        )}
      </Each>
      <If when={meshComputerList().length === 0}>
        <Text class={`py-3 ${uiType("sm")} text-muted-foreground`}>{tr("No mesh computers yet.", "还没有 Mesh 电脑。")}</Text>
      </If>
    </SettingGroup>
  );
}

function HeadlessDaemonGroup() {
  const status = () => remoteHostStatus();
  const phase = () => remoteHostPhase();
  const stateLabel = () => {
    if (phase().name === "ready") return status()?.mode === "headless" ? tr("Headless online", "无头在线") : tr("Managed online", "托管在线");
    if (phase().name === "starting") return tr("Starting…", "正在启动…");
    if (phase().name === "failed") return tr("Failed", "失败");
    return tr("Off", "已关闭");
  };
  const listenPort = () => {
    const now = phase();
    return status()?.listenPort ?? (now.name === "ready" ? now.port : undefined);
  };
  const command = () => `pipi serve --port ${listenPort() ?? 47600} --pair`;
  const trustText = () => {
    const trust = status()?.trust;
    if (!trust) return tr("Not reported yet", "尚未上报");
    if (!trust.enrolled) return tr("Not enrolled", "未建立信任");
    return trust.meshGrantReady ? tr("Delegated trust ready", "委托互信已就绪") : tr("Certificate enrolled", "证书已登记");
  };
  const cloudText = () => {
    const cloud = status()?.cloud;
    if (!cloud?.url) return tr("No relay configured", "未配置中继");
    const region = cloud.region ? ` · ${cloud.region}` : "";
    const health = cloud.healthy ? tr("healthy", "健康") : tr("unreachable", "不可达");
    const latency = cloud.latencyMs !== undefined ? ` · ${cloud.latencyMs}ms` : "";
    return `${cloud.url}${region} · ${health}${latency}`;
  };
  const copyPairing = async () => {
    if (!pairingOffer()) await startPairing();
    for (let at = 0; at < 40 && !pairingOffer(); at++) await new Promise((resolve) => setTimeout(resolve, 50));
    const offer = pairingOffer();
    if (!offer) {
      toast("warning", tr("No pairing code is available yet. Show a code first.", "还没有可用配对码，请先显示二维码。"));
      return;
    }
    await copyText(offer.link);
  };
  return (
    <SettingGroup title={tr("Headless daemon", "无头守护进程")}>
      <View class={`${uiMinHeight(44)} flex-row items-start justify-between gap-4 py-2.5`}>
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row items-center gap-2">
            <Text class={`${uiType("base")} text-foreground`}>{tr("pipi serve / remote host", "pipi serve / 远程主机")}</Text>
            <StatusLabel testID="headless-state" tone={phase().name === "ready" ? "default" : phase().name === "failed" ? "warning" : "muted"} label={stateLabel()} />
          </View>
          <View class="gap-0.5" selectable>
            <Text testID="headless-runtime" class={`font-mono ${uiType("xs")} text-muted-foreground`}>
              {`PID ${status()?.pid ?? "—"} · listen ${listenPort() ?? "—"} · control ${status()?.controlPort ?? "—"} · ${status()?.mode ?? "managed"}`}
            </Text>
            <Text testID="headless-cloud" class={`truncate ${uiType("sm")} text-muted-foreground`}>{cloudText()}</Text>
            <Text testID="headless-trust" class={`${uiType("sm")} text-muted-foreground`}>{trustText()}</Text>
          </View>
        </View>
      </View>
      <Rule />
      <View class="flex-row items-center justify-end gap-2 py-2.5">
        <Button testID="restart-remote-host" label={tr("Restart Remote Host", "重启 Remote Host")} icon="refresh" onPress={restartRemoteHost} />
        <Button testID="copy-serve-command" label={tr("Copy pipi serve command", "复制 pipi serve 命令")} variant="ghost" icon="copy" onPress={() => void copyText(command())} />
        <Button testID="copy-pairing-link" label={tr("Copy pairing link", "复制配对链接")} variant="ghost" icon="copy" onPress={() => void copyPairing()} />
      </View>
    </SettingGroup>
  );
}

/** Self-hosted relay status, active server URL, and Sign In (Access Secret or Email Code) / Sign Out. */
function RelayRow() {
  const signingIn = signal(false);
  const statusBadge = (): { tone: "default" | "warning" | "muted"; label: string } => {
    if (!remoteAccessEnabled()) return { tone: "muted", label: tr("Paused", "已暂停") };
    const link = desktopCloudLink();
    if (link.state === "online") return { tone: "default", label: tr("Online", "在线") };
    if (link.state === "error") return { tone: "warning", label: tr("Offline", "离线") };
    return { tone: "muted", label: tr("Connecting…", "连接中…") };
  };
  const statusText = () => {
    if (!remoteAccessEnabled()) return tr("Turn on remote access to link this computer.", "开启远程访问后，这台电脑才会关联到中继。");
    const link = desktopCloudLink();
    if (link.state === "online") return tr("Linked: your phone can reach this computer from anywhere.", "已关联：手机可以随处连接这台电脑。");
    if (link.state === "error") return tr("The relay cannot be reached. Trying again…", "无法连接中继服务器，正在重试…");
    return tr("Linking this computer…", "正在关联这台电脑…");
  };
  return (
    <If
      when={desktopCloudAccount()}
      else={
        <View>
          <SettingRow
            title={tr("Self-hosted relay", "自托管中继")}
            description={tr(
              "Reach this computer from anywhere through a relay server. Traffic stays end-to-end encrypted.",
              "通过中继服务器随处连接这台电脑。通信始终端到端加密。",
            )}
          >
            <If
              when={!signingIn()}
              else={<Button label={tr("Cancel", "取消")} variant="ghost" onPress={() => signingIn.set(false)} />}
            >
              <Button label={tr("Sign In…", "登录…")} onPress={() => signingIn.set(true)} />
            </If>
          </SettingRow>
          <If when={signingIn()}>
            <View class="max-w-88 pb-4">
              <CloudSignIn
                server={desktopCloudUrl()}
                request={requestDesktopSignInCode}
                complete={completeDesktopSignIn}
                onSecretSignIn={signInDesktopWithSecret}
                describe={describeCloudError}
                onDone={() => signingIn.set(false)}
              />
            </View>
          </If>
        </View>
      }
    >
      {(account) => (
        <View class={`${uiMinHeight(44)} flex-row items-center justify-between gap-4 py-2.5`}>
          <View class="min-w-0 flex-1 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class={`${uiType("base")} text-foreground`}>{tr("Self-hosted relay", "自托管中继")}</Text>
              <StatusLabel tone={statusBadge().tone} label={statusBadge().label} />
            </View>
            <View class="gap-0.5" selectable>
              <Text class={`truncate font-mono ${uiType("xs")} text-muted-foreground`}>{account().url}</Text>
              <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
                {account().email} · {statusText()}
              </Text>
            </View>
          </View>
          <Button label={tr("Sign Out", "退出登录")} onPress={signOutDesktop} />
        </View>
      )}
    </If>
  );
}

/** Zero-relay default: self-hosted cloud relay stays tucked in a secondary collapsed slot unless already signed in. */
function RelaySection() {
  const open = signal(false);
  const collapsed = () => !desktopCloudAccount() && !open();
  return (
    <If
      when={collapsed()}
      else={<RelayRow />}
    >
      <SettingRow
        title={tr("Advanced: self-hosted cloud relay (optional)", "高级：自托管云中继（可选）")}
        description={tr("LAN, Tailscale, and private IP / VPN need no account or relay server. Use a cloud relay only if you want one.", "局域网、Tailscale 与私有 IP / VPN 均无需账号或中继服务器；仅在需要时配置自托管云中继。")}
      >
        <Button testID="relay-advanced-expand" label={tr("Set Up…", "设置…")} variant="ghost" onPress={() => open.set(true)} />
      </SettingRow>
    </If>
  );
}

/** Optional custom private IP / VPN or HTTPS endpoint input (WireGuard, ZeroTier, Tailscale Serve / reverse proxy). */
function CustomEndpointRow(props: { onCleared?: () => void }) {
  const draft = signal(customEndpoint());
  let lastSaved = customEndpoint();
  effect(() => {
    const saved = customEndpoint();
    if (saved !== lastSaved) {
      lastSaved = saved;
      draft.set(saved);
    }
  });
  const normalizedDraft = () => normalizeCustomAddressInput(draft());
  const dirty = () => normalizedDraft() !== customEndpoint();
  const save = () => {
    const next = normalizedDraft();
    if (!next) {
      setCustomEndpoint("");
      draft.set("");
      props.onCleared?.();
      return;
    }
    if (!isAddress(next)) {
      toast("error", tr("Enter a valid address, like 10.8.0.2:47600, vpn.example.com, or https://mac.example.com.", "请输入有效地址，例如 10.8.0.2:47600、vpn.example.com 或 https://mac.example.com。"));
      return;
    }
    setCustomEndpoint(next);
    draft.set(next);
  };
  const clear = () => {
    setCustomEndpoint("");
    draft.set("");
    props.onCleared?.();
  };
  return (
    <View testID="custom-endpoint-editor" class="gap-2.5 pt-2">
      <View class="gap-0.5">
        <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Custom private IP / VPN address", "自定义私有 IP / VPN 地址")}</Text>
        <Text class={`${uiType("xs")} leading-relaxed text-muted-foreground`}>
          {tr(
            "Optional WireGuard, ZeroTier, private IP:port, or HTTPS URL. Encoded in pairing QR codes and synced to paired phones.",
            "可选填写 WireGuard、ZeroTier、私有 IP:port 或 HTTPS 地址，将自动写入配对二维码并同步给已配对手机。",
          )}
        </Text>
      </View>
      <View class="flex-row items-center gap-2">
        <TextField
          value={draft()}
          onChange={(value) => draft.set(value)}
          onSubmit={save}
          mono
          placeholder="10.8.0.2:47600, vpn.example.com, https://mac.example.com"
          label={tr("Custom private IP / VPN address", "自定义私有 IP / VPN 地址")}
          class="min-w-0 flex-1"
        />
        <Button label={tr("Save", "保存")} disabled={!dirty()} onPress={save} />
        <If when={Boolean(customEndpoint()) || Boolean(draft().trim())}>
          <Button label={tr("Clear", "清除")} variant="ghost" onPress={clear} />
        </If>
      </View>
    </View>
  );
}

/** Connection Methods card shown while Remote Access is running: LAN direct, Remote direct (Tailscale / Private network), and optional Self-Hosted Relay. */
function ConnectionMethodsGroup() {
  const customOpen = signal(Boolean(customEndpoint()));
  const lanList = () => {
    const ep = hostEndpoints();
    if (ep) return ep.lan;
    const phase = remoteHostPhase();
    return phase.name === "ready" ? phase.addresses : [];
  };
  const tailscale = () => hostEndpoints()?.tailscale;
  const tailscaleOnline = () => Boolean(tailscale()?.online);
  const showCustomEditor = () => customOpen() || Boolean(customEndpoint());
  const primaryTailscaleAddress = () => {
    const ts = tailscale();
    if (!ts?.online) return "";
    return ts.serveUrl ?? ts.addresses[0] ?? ts.dnsName ?? ts.ip4 ?? "";
  };
  const remoteStatus = (): { tone: "default" | "muted"; label: string } => {
    if (tailscaleOnline()) return { tone: "default", label: tr("Remote direct ready", "外网直连已就绪") };
    if (customEndpoint()) return { tone: "default", label: tr("Private address set", "已配置私有地址") };
    return { tone: "muted", label: tr("Not detected", "未检测到") };
  };
  return (
    <SettingGroup title={tr("Connection methods", "连接方式")}>
      <View class={`${uiMinHeight(44)} flex-row items-start justify-between gap-4 py-2.5`}>
        <View class="min-w-0 flex-1 gap-1">
          <Text class={`${uiType("base")} text-foreground`}>{tr("LAN direct", "局域网直连")}</Text>
          <If
            when={lanList().length > 0}
            else={
              <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
                {tr("No local network address detected.", "未检测到局域网地址。")}
              </Text>
            }
          >
            <Text class={`${uiType("xs")} text-muted-foreground`}>
              {tr("Same Wi-Fi, zero setup, lowest latency.", "同局域网 Wi-Fi 直连，零配置、最低延迟。")}
            </Text>
            <View class="gap-0.5" selectable>
              <Each of={lanList()}>
                {(addr) => <Text class={`truncate font-mono ${uiType("xs")} text-muted-foreground`}>{addr()}</Text>}
              </Each>
            </View>
          </If>
        </View>
        <StatusLabel
          testID="lan-status"
          tone={lanList().length > 0 ? "default" : "muted"}
          label={lanList().length > 0 ? tr("Ready", "就绪") : tr("Unavailable", "不可用")}
        />
      </View>

      <Rule />

      <View class="gap-2 py-2.5">
        <View class="flex-row items-start justify-between gap-4">
          <View class="min-w-0 flex-1 gap-1">
            <Text class={`${uiType("base")} text-foreground`}>{tr("Remote direct (Tailscale / Private network)", "外网直连（Tailscale / 私有网络）")}</Text>
            <If
              when={tailscaleOnline()}
              else={
                <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>
                  {tr(
                    "Use Tailscale or your own private IP / VPN to connect away from Wi-Fi with no cloud relay.",
                    "离开局域网时，使用 Tailscale 或自定义私有 IP / VPN 即可无需云中继直连。",
                  )}
                </Text>
              }
            >
              <View class="gap-0.5" selectable>
                <If when={tailscale()?.ip4}>
                  {(ip4) => (
                    <View class="flex-row items-baseline gap-2">
                      <Text class={`w-16 shrink-0 ${uiType("xs")} text-subtle`}>IPv4</Text>
                      <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-muted-foreground`}>{ip4()}</Text>
                    </View>
                  )}
                </If>
                <If when={tailscale()?.dnsName}>
                  {(dns) => (
                    <View class="flex-row items-baseline gap-2">
                      <Text class={`w-16 shrink-0 ${uiType("xs")} text-subtle`}>MagicDNS</Text>
                      <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-muted-foreground`}>{dns()}</Text>
                    </View>
                  )}
                </If>
                <If when={tailscale()?.serveUrl}>
                  {(url) => (
                    <View class="flex-row items-baseline gap-2">
                      <Text class={`w-16 shrink-0 ${uiType("xs")} text-subtle`}>Serve</Text>
                      <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-muted-foreground`}>{url()}</Text>
                    </View>
                  )}
                </If>
                <If when={!tailscale()?.ip4 && !tailscale()?.dnsName && !tailscale()?.serveUrl && (tailscale()?.addresses.length ?? 0) > 0}>
                  <Text class={`truncate font-mono ${uiType("xs")} text-muted-foreground`}>{tailscale()?.addresses.join(", ")}</Text>
                </If>
              </View>
            </If>
          </View>
          <StatusLabel
            testID="tailscale-status"
            tone={remoteStatus().tone}
            label={remoteStatus().label}
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <If
            when={tailscaleOnline()}
            else={
              <Button
                testID="tailscale-install"
                size="sm"
                variant="ghost"
                icon="external"
                label={tr("Install Tailscale", "安装 Tailscale")}
                onPress={() => void openUrl(TAILSCALE_DOWNLOAD_URL)}
              />
            }
          >
            <If when={Boolean(primaryTailscaleAddress())}>
              <Button
                testID="tailscale-copy"
                size="sm"
                variant="ghost"
                icon="copy"
                label={tr("Copy address", "复制地址")}
                onPress={() => void copyText(primaryTailscaleAddress())}
              />
            </If>
          </If>
          <Button
            testID="tailscale-refresh"
            size="sm"
            variant="ghost"
            icon="refresh"
            label={tr("Refresh", "刷新检测")}
            onPress={() => {
              refreshHostEndpoints();
              toast("info", tr("Checking network endpoints…", "正在重新检测网络地址…"));
            }}
          />
          <If when={!showCustomEditor()}>
            <Button
              testID="custom-endpoint-expand"
              size="sm"
              variant="ghost"
              label={tr("Add private IP / VPN", "添加私有 IP / VPN")}
              onPress={() => customOpen.set(true)}
            />
          </If>
        </View>

        <If when={showCustomEditor()}>
          <CustomEndpointRow onCleared={() => customOpen.set(false)} />
        </If>
      </View>

      <Rule />

      <RelaySection />
    </SettingGroup>
  );
}

/** Settings → Devices: whether a phone may drive this computer, which ones are paired, connection methods, and relay sign-in. */
export function DevicesSettings() {
  const failure = () => {
    const phase = remoteHostPhase();
    return phase.name === "failed" ? phase.detail : "";
  };
  return (
    <View class="gap-6">
      <SettingGroup>
        <SettingRow
          title={tr("Remote access", "远程访问")}
          description={
            remoteAccessAvailable()
              ? tr("A paired phone runs agents on this computer, as you do.", "配对的手机可以像你一样在这台电脑上运行智能体。")
              : tr("Not available on this device.", "当前设备不支持。")
          }
        >
          <Switch checked={remoteAccessEnabled()} disabled={!remoteAccessAvailable()} onChange={setRemoteAccessEnabled} label={tr("Remote access", "远程访问")} />
        </SettingRow>
        <If when={remoteAccessEnabled()}>
          <Rule />
          <SettingRow
            title={tr("Stay online after closing the window", "关窗后保持在线")}
            description={tr("Keeps the session daemon and remote access service running in the background so phones and paired computers do not disconnect.", "让会话守护进程与远程访问服务在后台常驻，手机和已配对电脑不会断线。")}
          >
            <Switch checked={remoteHeadlessEnabled()} onChange={setRemoteHeadlessEnabled} label={tr("Stay online after closing the window", "关窗后保持在线")} />
          </SettingRow>
        </If>
        <If when={failure()}>
          <Rule />
          <SettingRow title={tr("Remote access could not start", "远程访问启动失败")} description={failure()}>
            <Button label={tr("Try Again", "重试")} icon="refresh" onPress={restartRemoteHost} />
          </SettingRow>
        </If>
      </SettingGroup>

      <If
        when={remoteHostPhase().name === "ready"}
        else={
          <SettingGroup title={defaultCloudUrl() ? tr("From anywhere", "随处连接") : tr("Advanced", "高级")}>
            <RelaySection />
          </SettingGroup>
        }
      >
        <ComputersGroup />

        <HeadlessDaemonGroup />

        <SettingGroup title={tr("Phones", "手机")}>
          <If
            when={pairingOffer()}
            else={
              <SettingRow title={tr("Pair a phone", "配对手机")} description={tr("Shows a code for the phone to scan.", "显示一个供手机扫描的二维码。")}>
                <Button label={tr("Show Code", "显示二维码")} icon="qr" onPress={() => void startPairing()} />
              </SettingRow>
            }
          >
            <PairingCard />
          </If>
          <Each of={pairedDevices()} key={(device) => device.id}>
            {(device) => (
              <View>
                <Rule />
                <DeviceRow device={device()} />
              </View>
            )}
          </Each>
        </SettingGroup>

        <ConnectionMethodsGroup />
      </If>
    </View>
  );
}

const RISE = { keyframes: { opacity: [0, 1], translateY: [8, 0], scale: [0.97, 1] }, duration: 200, easing: [0.22, 1, 0.36, 1] as [number, number, number, number] };

/**
 * A phone of the account asks to be let in: the one moment the person at the
 * computer decides. Both screens show the same six digits when no one sits
 * between them; the dialog asks for that comparison and nothing else.
 */
export function AccessRequestDialog() {
  return (
    <Dialog
      open={pendingAccessRequest() !== undefined}
      animation="fade"
      onOpenChange={({ open }) => {
        const request = pendingAccessRequest();
        if (!open && request) answerAccessRequest(request.requestId, false);
      }}
      backdropClass={SCRIM}
      class="m-auto w-full max-w-100 px-4"
    >
      <If when={pendingAccessRequest()}>
        {(request) => (
          <View class={`gap-4 p-5 ${POPUP}`} style={{ ...GLASS_REGULAR, ...createMotion({ enter: RISE }).style }}>
            <View class="flex-row items-center gap-2">
              <Icon name="phone" tone="brand-text" />
              <Text class="flex-1 text-lg font-semibold text-foreground" role="header">
                {tr(`Let ${request().device.name} connect?`, `允许 ${request().device.name} 连接？`)}
              </Text>
            </View>
            <Text class="text-sm leading-relaxed text-muted-foreground">
              {request().account
                ? tr(
                    `It is signed in as ${request().account}. Allow it only if the phone in your hand shows this code:`,
                    `它以 ${request().account} 登录。仅当你手中的手机显示相同的验证码时才允许：`,
                  )
                : tr("Allow it only if the phone in your hand shows this code:", "仅当你手中的手机显示相同的验证码时才允许：")}
            </Text>
            <View class="items-center rounded-lg bg-sunken py-3" selectable>
              <Text testID="access-code" class="font-mono text-3xl font-semibold tabular-nums tracking-wide text-foreground">
                {spacedCode(request().sas)}
              </Text>
            </View>
            <Text class="text-xs leading-relaxed text-subtle">
              {tr("Once allowed, it runs agents on this computer as you do, until you remove it in Settings → Devices.", "允许后，它可以像你一样在这台电脑上运行智能体，直到你在「设置 → 设备」中将其移除。")}
            </Text>
            <View class="flex-row justify-end gap-2">
              <Button label={tr("Don't Allow", "不允许")} size="lg" onPress={() => answerAccessRequest(request().requestId, false)} />
              <Button label={tr("Allow", "允许")} size="lg" variant="primary" onPress={() => answerAccessRequest(request().requestId, true)} />
            </View>
          </View>
        )}
      </If>
    </Dialog>
  );
}
