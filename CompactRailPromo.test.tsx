// Native macOS promo photograph of the compact persona rail (`sidebarRail: true`):
//
//   nsh test CompactRailPromo.test.tsx --target macos   # .nsh/shots/promo-compact-rail-*.png
//   python3 scripts/render-promo.py                     # frames into assets/promo/
import { afterAll, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

const VARIANTS = [
  { suffix: "-zh", locale: "zh-Hans-CN", colorScheme: "light" },
  { suffix: "-zh-dark", locale: "zh-Hans-CN", colorScheme: "dark" },
] as const;

const AGENT = { provider: "anthropic", model: "claude-sonnet-4-5" };

const history = () => {
  const t0 = Date.now() - 1_800_000;
  return [
    {
      role: "user",
      content: "帮我把 v0.3.0 的回归测试和安装包都跑一下，顺便盯着 CI，绿了告诉我。",
      timestamp: t0,
    },
    {
      role: "assistant",
      turnStart: true,
      timestamp: t0 + 8_000,
      content: [{ type: "text", text: "收到，拆成两路并行跑了：Codex 跑全量桌面端单测，Claude Code 打包并校验安装包。" }],
      ...AGENT,
      stopReason: "stop",
    },
    {
      role: "assistant",
      timestamp: t0 + 22_000,
      content: [
        { type: "toolCall", id: "call_s1", name: "session_start", arguments: { title: "全量回归测试" } },
        { type: "toolCall", id: "call_s2", name: "session_start", arguments: { title: "构建与发版检查" } },
      ],
      ...AGENT,
      stopReason: "toolUse",
    },
    {
      role: "toolResult",
      toolCallId: "call_s1",
      toolName: "session_start",
      content: [{ type: "text", text: JSON.stringify({ id: "s_sub_1", title: "全量回归测试" }) }],
      isError: false,
      timestamp: t0 + 23_000,
    },
    {
      role: "toolResult",
      toolCallId: "call_s2",
      toolName: "session_start",
      content: [{ type: "text", text: JSON.stringify({ id: "s_sub_2", title: "构建与发版检查" }) }],
      isError: false,
      timestamp: t0 + 23_500,
    },
    {
      role: "assistant",
      timestamp: t0 + 42_000,
      content: [
        {
          type: "text",
          text: "刚拿到两边的回报——**148 项单测全绿**，`mac-arm64.dmg` 已经打好，冷启动内存比上个版本又省了 24%。",
        },
      ],
      ...AGENT,
      stopReason: "stop",
    },
    {
      role: "user",
      content: "nice，顺手把这版的用户向 Changelog 草稿也整理出来，别写内部重构那些废话。",
      timestamp: t0 + 95_000,
    },
    {
      role: "assistant",
      turnStart: true,
      timestamp: t0 + 104_000,
      content: [
        {
          type: "text",
          text: "已经按 `CHANGELOG.md` 规范写好了 5 条用户向亮点，直接整理好放进文档区了，点开就能改。",
        },
      ],
      ...AGENT,
      stopReason: "stop",
    },
  ];
};

const daemonSessions = () => {
  const now = Date.now();
  return [
    {
      id: "s_pip_1", title: "Pip", titleLocked: true, persona: true, personaId: "default", coat: "cow",
      cwd: "/Users/pip/.pipi/persona", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 5 * 86_400_000, lastActive: now - 10_000,
    },
    {
      id: "s_p2", title: "发布值班", titleLocked: true, persona: true, personaId: "release", coat: "shiba",
      cwd: "/Users/pip/.pipi/personas/release", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "working", unread: false, loaded: true,
      depth: 0, createdAt: now - 4 * 86_400_000, lastActive: now - 30_000,
    },
    {
      id: "s_p3", title: "极致性能", titleLocked: true, persona: true, personaId: "perf", coat: "husky",
      cwd: "/Users/pip/.pipi/personas/perf", agentId: "codex", agentName: "Codex", driver: "codex",
      runtimeMode: "full-access", status: "idle", unread: true, unreadCount: 1, loaded: true,
      depth: 0, createdAt: now - 4 * 86_400_000, lastActive: now - 60_000,
    },
    {
      id: "s_p4", title: "设计搭子", titleLocked: true, persona: true, personaId: "design", coat: "siamese",
      cwd: "/Users/pip/.pipi/personas/design", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 3 * 86_400_000, lastActive: now - 90_000,
    },
    {
      id: "s_p5", title: "雷达盯梢", titleLocked: true, persona: true, personaId: "radar", coat: "ginger",
      cwd: "/Users/pip/.pipi/personas/radar", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 3 * 86_400_000, lastActive: now - 120_000,
    },
    {
      id: "s_p6", title: "文档工坊", titleLocked: true, persona: true, personaId: "docs", coat: "golden",
      cwd: "/Users/pip/.pipi/personas/docs", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 2 * 86_400_000, lastActive: now - 180_000,
    },
    {
      id: "s_p7", title: "压测实验室", titleLocked: true, persona: true, personaId: "bench", coat: "calico",
      cwd: "/Users/pip/.pipi/personas/bench", agentId: "pi", agentName: "Pi", driver: "pi",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 0, createdAt: now - 2 * 86_400_000, lastActive: now - 240_000,
    },
    {
      id: "s_sub_1", title: "全量回归测试", titleLocked: true, parentId: "s_pip_1",
      cwd: "/Users/pip/code/pipi", agentId: "codex", agentName: "Codex", driver: "codex",
      runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
      depth: 1, createdAt: now - 4 * 60_000, lastActive: now - 20_000,
    },
    {
      id: "s_sub_2", title: "构建与发版检查", titleLocked: true, parentId: "s_pip_1",
      cwd: "/Users/pip/code/pipi", agentId: "claude-code", agentName: "Claude Code", driver: "acp",
      runtimeMode: "full-access", status: "working", unread: false, loaded: true,
      depth: 1, createdAt: now - 4 * 60_000, lastActive: now - 5_000,
    },
  ];
};

test("promo compact rail", async () => {
  for (const variant of VARIANTS) {
    const dataDir = tempDir(`pipi-compact-rail${variant.suffix}`);
    const app = await open("./Harness.tsx", {
      width: 1240,
      height: 860,
      platform: "macos",
      locale: variant.locale,
      colorScheme: variant.colorScheme,
      clock: {},
      storage: {
        "harness.scenario": "history",
        "harness.history": JSON.stringify(history()),
        "harness.daemonSessions": JSON.stringify(daemonSessions()),
        "harness.sessions": "[]",
        "harness.dataDir": dataDir,
        "pipi.prefs.v1": JSON.stringify({
          workspaces: ["/Users/pip/code/pipi"],
          collapsedGroups: ["archived"],
          sidebarOpen: true,
          sidebarRail: true,
          appearance: variant.colorScheme,
          personalAgentId: "pi",
          personaSessionChoices: {
            default: { agentId: "pi", model: { provider: "anthropic", id: "claude-sonnet-4-5" }, thinkingLevel: "high" },
          },
          openTabs: [],
        }),
      },
    });
    await app.waitFor("text:发布值班", { timeout: 20_000 });
    await app.press("text:Pip");
    await app.wait(1500);
    await app.screenshot(`.nsh/shots/promo-compact-rail${variant.suffix}.png`);
  }
}, 240_000);
