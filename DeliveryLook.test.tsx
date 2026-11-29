import { open, test } from "nsh/test";
import type { App } from "nsh/test";

// Four adjacent child-session deliveries folded into one restrained divider:
// collapsed and expanded, light and dark.
//
//   nsh test DeliveryLook.test.tsx --target macos   # writes .nsh/shots/delivery-*.png

type Scheme = "dark" | "light";

const envelope = (from: string, title: string, text: string) =>
  `<pipi-message from="${from}" title="${title}" agent="Pi" status="idle">\n${text}\n</pipi-message>`;

const now = Date.now();
const audit = { id: "s_child_audit", title: "Refactor bubble sending" };
const release = { id: "s_child_release", title: "Check local release changes" };
const deliveries = [
  envelope(audit.id, audit.title, "The bubble send animation is rebuilt and the frames are clean."),
  envelope(release.id, release.title, "Local changes are reviewed; the release notes are ready."),
  envelope(audit.id, audit.title, "Follow-up: the final spring pass is verified."),
  envelope(release.id, release.title, "Follow-up: version metadata is consistent."),
].join("\n");

const history = [
  { role: "user", content: "Coordinate the remaining polish", timestamp: 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: "I split the work and am waiting on the two sessions." }],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
  { role: "user", content: deliveries, timestamp: 3 },
];

const daemonSessions = [
  {
    id: "s_pip", title: "Pip", titleLocked: true, persona: true,
    cwd: "/Users/pip/.pipi/persona", agentId: "pi", agentName: "Pi", driver: "pi",
    runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
    depth: 0, createdAt: now - 60_000, lastActive: now - 5_000,
  },
  ...[audit, release].map((child, index) => ({
    id: child.id, title: child.title, titleLocked: true, parentId: "s_pip", initiator: "s_pip",
    cwd: "/Users/pip/code/pipi", agentId: "pi", agentName: "Pi", driver: "pi",
    runtimeMode: "full-access", status: "idle", unread: false, loaded: false,
    depth: 1, createdAt: now - 30_000 + index, lastActive: now - 1_000,
  })),
];

let drawn = true;
async function shot(app: App, name: string) {
  if (!drawn) return;
  await app.wait(250);
  try {
    await app.screenshot(`.nsh/shots/${name}.png`);
  } catch {
    drawn = false;
  }
}

test("adjacent delivery aggregate, collapsed and expanded", async () => {
  for (const scheme of ["light", "dark"] as Scheme[]) {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme: scheme,
      clock: {},
      reducedMotion: true,
      storage: {
        "harness.scenario": "history",
        "harness.history": JSON.stringify(history),
        "harness.daemonSessions": JSON.stringify(daemonSessions),
      },
    });
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor("text:4 replies from 2 sessions");
    await shot(app, `delivery-collapsed-${scheme}`);
    await app.press("id:delivery-group");
    await app.waitFor(`id:delivery-group-open-${audit.id}`);
    await shot(app, `delivery-expanded-${scheme}`);
  }
}, 60000);
