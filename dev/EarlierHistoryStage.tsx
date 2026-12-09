import { computed, effect, List, mount, signal, Storage, Text, View } from "nsh";
import type { ListRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { fakeBackend } from "./fake-pi";
import type { Transport } from "../pi/client";
import type { DaemonClient, DaemonSession } from "../pi/daemon";
import type { AgentMessage } from "../pi/protocol";
import { parseSessionSnapshotTailFirst, type SessionTailRead } from "../pi/session-file";
import type { SessionSummary } from "../pi/sessions";
import {
  activeTranscriptHasEarlier,
  boot,
  conversationKey,
  currentDaemonSession,
  earlierHistoryState,
  hydrateEarlierRows,
  openSession,
  sessionState,
  transcriptRows,
} from "../store/app";
import { useBackend } from "../store/backend";
import { TranscriptRow } from "../views/Rows";

// A fully in-memory, byte-paged session-file fixture for W6-1's upward history
// paging. The lines are padded outside their `message` payloads, so the parser
// sees ordinary short chat text while the virtual file still needs several
// 512 KiB pages. Nothing ever touches disk.

const FILE_A = "/sessions/earlier-a.pipi-agent.jsonl";
const FILE_B = "/sessions/earlier-b.pipi-agent.jsonl";
const WORKSPACE = "/Users/pip";
const PAD_BYTES = 8 * 1024;

type VirtualFile = {
  raw: string;
  headLine: string;
  headEnd: number;
  totalBytes: number;
  mtimeMs: number;
  initialMessages: AgentMessage[];
  truncatedHead: boolean;
};

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function virtualFile(path: string, prefix: string, turns: number): VirtualFile {
  const header = {
    type: "pipi_external_session",
    id: path,
    agentId: "claude",
    driver: "acp",
    cwd: WORKSPACE,
    name: `${prefix} history`,
    model: { id: "claude-sonnet-4-5", provider: "anthropic" },
  };
  const pad = "x".repeat(PAD_BYTES);
  const lines = [`${JSON.stringify(header)}\n`];
  for (let turn = 0; turn < turns; turn++) {
    const at = turn * 100;
    lines.push(`${JSON.stringify({
      type: "message",
      message: { role: "user", content: `${prefix}-question ${turn}`, timestamp: at },
      pad,
    })}\n`);
    lines.push(`${JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${prefix}-answer ${turn}` }],
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        usage,
        stopReason: "stop",
        timestamp: at + 1,
      },
      pad,
    })}\n`);
  }
  const raw = lines.join("");
  const headLine = JSON.stringify(header);
  const initial = parseSessionSnapshotTailFirst(raw, { maxTailBytes: 256 * 1024, minTurns: 12 });
  if (!initial) throw new Error("virtual transcript did not parse");
  return {
    raw,
    headLine,
    headEnd: headLine.length + 1,
    totalBytes: raw.length,
    mtimeMs: 1_234,
    initialMessages: initial.messages,
    truncatedHead: initial.truncatedHead === true,
  };
}

const files: Record<string, VirtualFile> = {
  [FILE_A]: virtualFile(FILE_A, "a", 80),
  [FILE_B]: virtualFile(FILE_B, "b", 30),
};

type TailResponse = SessionTailRead & { endOffsetBytes?: number };

function sliceVirtual(file: VirtualFile, maxBytes: number, endOffsetBytes?: number): TailResponse {
  const end = Math.max(file.headEnd, Math.min(endOffsetBytes ?? file.totalBytes, file.totalBytes));
  const start = Math.max(file.headEnd, end - Math.min(maxBytes, Math.max(0, end - file.headEnd)));
  let lineStart = start;
  if (start > file.headEnd && file.raw.charCodeAt(start - 1) !== 10) {
    const newline = file.raw.indexOf("\n", start);
    lineStart = newline < 0 ? end : Math.min(end, newline + 1);
  }
  return {
    headLine: file.headLine,
    tailText: file.raw.slice(start, end),
    tailOffsetBytes: start,
    totalBytes: file.totalBytes,
    mtimeMs: file.mtimeMs,
    endOffsetBytes: end,
    headEndBytes: file.headEnd,
    lineStartBytes: lineStart,
  };
}

type ReadCall = { path: string; maxBytes: number; endOffsetBytes?: number; minTurns?: number };
type PendingRead = ReadCall & { resolve: (read: TailResponse) => void; reject: (error: Error) => void };

let passiveAttempts = 0;
const readCalls: ReadCall[] = [];
const pendingReads: PendingRead[] = [];

function publishProbe() {
  const first = transcriptRows().find((row) => row.kind === "user")?.text ?? "";
  const probe = {
    file: sessionState()?.sessionFile ?? currentDaemonSession()?.file ?? "",
    first,
    rowCount: transcriptRows().length,
    hasEarlier: activeTranscriptHasEarlier(),
    state: earlierHistoryState(),
    pending: pendingReads.length,
    passiveAttempts,
    reads: readCalls,
  };
  void Storage.setItem("earlier.probe", JSON.stringify(probe));
}

publishProbe();

function finishPending(reject: boolean) {
  const pending = pendingReads.shift();
  if (!pending) return;
  if (reject) pending.reject(new Error("scripted earlier history read failure"));
  else pending.resolve(sliceVirtual(files[pending.path], pending.maxBytes, pending.endOffsetBytes));
  publishProbe();
}

function patchChunk(chunk: string, file: () => string): string {
  let changed = false;
  const lines = chunk.split("\n").map((line) => {
    if (!line || !line.includes('"type":"response"') || !line.includes('"command":"get_messages"')) return line;
    try {
      const record = JSON.parse(line) as { type?: string; command?: string; success?: boolean; data?: { messages?: AgentMessage[]; truncatedHead?: boolean } };
      const virtual = files[file()] ?? files[FILE_A];
      if (record.type !== "response" || record.command !== "get_messages" || record.success !== true || !record.data) return line;
      record.data = { ...record.data, messages: virtual.initialMessages, truncatedHead: virtual.truncatedHead };
      changed = true;
      return JSON.stringify(record);
    } catch {
      return line;
    }
  });
  return changed ? lines.join("\n") : chunk;
}

function patchTransport<T extends Transport>(transport: T, initialFile: string | undefined): T {
  let file = initialFile ?? FILE_A;
  const write = transport.write.bind(transport);
  const onStdout = transport.onStdout.bind(transport);
  const onStderr = transport.onStderr.bind(transport);
  const onExit = transport.onExit.bind(transport);
  const end = transport.end.bind(transport);
  const kill = transport.kill.bind(transport);
  return {
    ...transport,
    write(text) {
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const command = JSON.parse(line) as { type?: string; sessionPath?: unknown };
          if (command.type === "switch_session" && typeof command.sessionPath === "string") file = command.sessionPath;
        } catch {}
      }
      return write(text);
    },
    onStdout(handler) {
      onStdout((chunk) => handler(patchChunk(chunk, () => file)));
    },
    onStderr,
    onExit,
    end,
    kill,
  } as T;
}

function installBackend(manualReads: boolean) {
  const summaries: SessionSummary[] = [FILE_A, FILE_B].map((path, index) => ({
    path,
    id: `earlier-${index}`,
    name: index === 0 ? "Earlier A" : "Earlier B",
    firstMessage: index === 0 ? "a-question 0" : "b-question 0",
    messageCount: index === 0 ? 160 : 60,
    created: 1,
    modified: 2,
    agentId: "claude",
  }));
  const at = 1;
  const daemonSessions: DaemonSession[] = [FILE_A, FILE_B].map((path, index) => ({
    id: `s_earlier_${index}`,
    title: index === 0 ? "Earlier A" : "Earlier B",
    cwd: WORKSPACE,
    file: path,
    agentId: "claude",
    agentName: "Claude",
    driver: "acp",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    unreadCount: 0,
    loaded: true,
    depth: 0,
    createdAt: at,
    lastActive: at,
  }));
  const base = fakeBackend({ sessions: summaries, daemonSessions, history: [] });
  const connect = base.connectDaemon!;
  base.connectDaemon = async (callbacks) => {
    const daemon = (await connect(callbacks)) as DaemonClient;
    daemon.readFileTail = (path, maxBytes = 256 * 1024, endOffsetBytes, minTurns) => {
      const virtual = files[path];
      if (!virtual) return Promise.reject(new Error(`unknown virtual session ${path}`));
      const call: ReadCall = { path, maxBytes, ...(endOffsetBytes !== undefined ? { endOffsetBytes } : {}), ...(minTurns !== undefined ? { minTurns } : {}) };
      readCalls.push(call);
      publishProbe();
      // The opening snapshot names minTurns and stays immediate. Only upward
      // hydration reads are gated, so the test fully controls their settle order.
      if (!manualReads || minTurns !== undefined) return Promise.resolve(sliceVirtual(virtual, maxBytes, endOffsetBytes));
      return new Promise<TailResponse>((resolve, reject) => {
        pendingReads.push({ ...call, resolve, reject });
        publishProbe();
      });
    };
    const attach = daemon.attach.bind(daemon);
    daemon.attach = async (spec) => {
      const attached = await attach(spec);
      return { ...attached, transport: patchTransport(attached.transport, spec.file ?? attached.session.file) };
    };
    return daemon;
  };
  useBackend(base);
}

let listRef: ListRef | undefined;
const startAtTop = signal(false);
const configurationReady = signal(false);
let alignedInitialEnd = false;

void (async () => {
  const scenario = (await Storage.getItem("earlier.scenario")) ?? "success";
  startAtTop.set((await Storage.getItem("earlier.start")) === "top");
  installBackend(scenario === "manual");
  configurationReady.set(true);
  await boot();
  void openSession(FILE_A);
})();

type StageRow = { kind: "earlier" | "message"; id: string; text?: string };

const listRows = computed<StageRow[]>(() => {
  const rows: StageRow[] = [];
  if (activeTranscriptHasEarlier()) rows.push({ kind: "earlier", id: `earlier:${conversationKey()}:${earlierHistoryState()}` });
  for (const row of transcriptRows()) {
    if ((row.kind === "user" || row.kind === "text") && row.text) rows.push({ kind: "message", id: row.id, text: row.text });
  }
  return rows;
});

function StageButton(props: { id: string; label: string; onPress: () => void }) {
  return (
    <BaseButton testID={props.id} accessibilityLabel={props.label} onPress={props.onPress} class="rounded-md bg-secondary px-2 py-1">
      <Text class="text-xs text-secondary-foreground">{props.label}</Text>
    </BaseButton>
  );
}

mount(() => {
  effect(publishProbe);
  effect(() => {
    if (!startAtTop() && !alignedInitialEnd && listRows().length > 0) {
      alignedInitialEnd = true;
      queueMicrotask(() => listRef?.scrollToEnd({ animated: false }));
    }
  });
  return (
    <View class="flex-1 bg-background">
    {configurationReady() ? (
    <List
      ref={(node) => (listRef = node)}
      each={listRows()}
      initialScrollAtEnd={!startAtTop()}
      estimatedItemSize={80}
      keyExtractor={(row) => row.id}
      onLoadMoreAtStart={() => {
        passiveAttempts++;
        publishProbe();
        if (!activeTranscriptHasEarlier() || earlierHistoryState() !== "idle") return;
        void hydrateEarlierRows();
      }}
      loadMoreAtStartThreshold={1}
      maintainVisibleContentPosition={{}}
      scrollEventThrottle={16}
      accessibilityLabel="Conversation"
      class="min-h-0 flex-1"
      contentStyle={{ paddingTop: 12, paddingBottom: 16, paddingHorizontal: 20 }}
    >
      {(row) =>
        row().kind === "earlier" ? (
          <TranscriptRow row={{ kind: "earlier", id: row().id }} activityMaxHeight={180} />
        ) : (
          <View testID={`stage-message-${(row().text ?? "").replace(/\s+/g, "-")}`} style={{ height: 80 }} class="justify-center border-b border-hairline">
            <Text class="text-sm text-foreground">{row().text}</Text>
          </View>
        )
      }
    </List>
    ) : null}
    <View class="h-10 flex-row items-center justify-center gap-2 border-t border-hairline">
      <StageButton id="stage-near-top" label="near top" onPress={() => listRef?.scrollToOffset({ offset: 620, animated: false })} />
      <StageButton id="stage-at-top" label="at top" onPress={() => listRef?.scrollToOffset({ offset: 0, animated: false })} />
      <StageButton id="stage-away-top" label="away top" onPress={() => listRef?.scrollToOffset({ offset: 1200, animated: false })} />
      <StageButton id="stage-release-read" label="release read" onPress={() => finishPending(false)} />
      <StageButton id="stage-reject-read" label="reject read" onPress={() => finishPending(true)} />
      <StageButton id="stage-open-a" label="open A" onPress={() => void openSession(FILE_A)} />
      <StageButton id="stage-open-b" label="open B" onPress={() => void openSession(FILE_B)} />
    </View>
    </View>
  );
});
