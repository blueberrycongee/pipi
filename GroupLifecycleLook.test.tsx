import { expect, open, test } from "nsh/test";

// Visual walkthrough of the simplified, WeChat/QQ-unified Super Agent & Group lifecycle on macOS:
//   1. Add a new Super Agent
//   2. Create a 3-member group (clean preview, reactive avatar, natural Chinese name)
//   3. Group chat with unified Super Agent sidebar + calm empty state
//   4. WeChat-style right-side Group Info drawer (member avatar grid, + / - progressive disclosure, rename, disband)
//   5. Compact narrow rail (⌘B) showing groups unified with Super Agents
//   6. Super Agent settings & delete entry
//
//   nsh test GroupLifecycleLook.test.tsx --target macos

const now = Date.now();

const personaSeed = (personaId: string, title: string, description: string, coat: string) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  coat,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt: now - 80_000,
  lastActive: now - 10_000,
  description,
});

test("Super Agent and group lifecycle visual walkthrough", async () => {
  const app = await open("./Harness.tsx", {
    width: 1280,
    height: 840,
    platform: "macos",
    locale: "zh-CN",
    colorScheme: "light",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        appearance: "light",
        language: "zh",
        sidebarOpen: true,
        onboardingCompleted: true,
        pinnedPersonalAgentIds: ["default", "mobile", "i18n"],
      }),
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", "主对话与全局协作者", "cow"),
        personaSeed("mobile", "移动与多端", "专注负责 pipi 手机端 (iOS-first) 与多端云同步、跨设备连接体验优化", "siamese"),
        personaSeed("i18n", "多语言工坊", "负责 pipi 多语言国际化 (i18n) 与首次引导多语种文案审核与打磨", "calico"),
        personaSeed("design", "屁屁设计师", "把关视觉克制度、留白节奏与渐进式披露交互体验", "ginger"),
      ]),
    },
  });

  await app.waitFor("id:sidebar-personas");

  // Flow 1: Add a new Super Agent
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "发布管家");
  await app.type("id:persona-description-input", "负责发版检查、CI 巡检与发布说明整理");
  await app.press("id:persona-avatar-trigger");
  await app.waitFor("id:persona-create-coat-picker");
  await app.press("id:persona-create-coat-shiba");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-create-coat-picker") === 0);
  await app.wait(320);
  await app.screenshot(".nsh/shots/lifecycle-1-add-super-agent.png");

  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });
  await app.waitFor("text:发布管家");
  // Dismiss the creation toast (fake clock keeps toasts pinned) so subsequent shots stay spotless.
  if (app.count("label:Dismiss") > 0) await app.press("label:Dismiss");
  else if (app.count("label:关闭") > 0) await app.press("label:关闭");
  await app.wait(280);

  // Flow 2: Create a 3-member group
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-mobile");
  await app.press("id:create-option-agent-i18n");
  await app.waitFor("id:create-group-name-row");
  expect(app.texts()).toContain("Pip、移动与多端、多语言工坊");
  await app.wait(320);
  await app.screenshot(".nsh/shots/lifecycle-2-create-group.png");

  // Flow 3: Newly created group appears right inside Super Agent sidebar + pure, calm group canvas.
  // Drag it up into the pinned Super Agent grid right next to Pip to prove first-class grid + avatar parity.
  await app.press("id:create-submit");
  await app.waitFor("id:group-chat");
  await app.waitFor("id:sidebar-persona-list >> text:Pip、移动与多端、多语言工坊");
  const pipTile = app.layout("id:sidebar-persona-grid >> id:sidebar-pip")!;
  const groupRow = app.layout("id:sidebar-persona-list >> text:Pip、移动与多端、多语言工坊")!;
  await app.drag("id:sidebar-persona-list >> text:Pip、移动与多端、多语言工坊", {
    x: Math.round(pipTile.x + pipTile.width - (groupRow.x + groupRow.width / 2)),
    y: Math.round(pipTile.y + pipTile.height / 2 - (groupRow.y + groupRow.height / 2)),
  });
  await app.wait(360);
  await app.screenshot(".nsh/shots/lifecycle-3-group-empty.png");

  // Send a message, open WeChat-style right Group Info drawer, and open + add picker
  await app.type("id:group-composer-input", "大家同步下这周发版进度");
  await app.submit("id:group-composer-input");
  await app.waitFor("text:大家同步下这周发版进度");
  await app.press("id:group-manage-button");
  await app.waitFor("id:group-member-manager");
  await app.wait(320);
  await app.screenshot(".nsh/shots/lifecycle-4-group-drawer.png");

  // Flow 5: Compact narrow rail (⌘B) showing groups unified in the same Super Agent rail
  await app.press("id:group-drawer-close");
  await app.waitUntil(() => app.count("id:group-member-manager") === 0);
  await app.keyboard.press("cmd+b");
  await app.waitFor("id:sidebar-rail");
  await app.wait(320);
  await app.screenshot(".nsh/shots/lifecycle-5-narrow-rail.png");

  // Restore expanded sidebar, jump to member Super Agent, and show delete entry
  await app.keyboard.press("cmd+b");
  await app.waitFor("id:sidebar-personas");
  await app.press("id:group-manage-button");
  await app.waitFor("id:group-member-manager");
  await app.press("id:group-open-persona-mobile");
  await app.waitFor("id:top-chrome-persona-panel");
  await app.wait(280);
  await app.press("id:top-chrome-persona-panel");
  await app.waitFor("id:persona-inspector-docked");
  await app.waitFor("id:agent-settings-delete");
  await app.wait(320);
  await app.screenshot(".nsh/shots/lifecycle-6-super-agent-delete.png");
}, 180000);
