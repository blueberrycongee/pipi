// Settings' sections, in the order the nav lists them.
//
// One authoritative list, outside the view, so `tests/arch-invariants.test.ts`
// can hold INV-12 without mounting the app: Settings carries the app's own
// general sections only — never a page for one engine or one feature area
// (Automations belong to their Super Agent, not to a settings section).
import type { IconName } from "../ui/Icon";
import { tr } from "./i18n";

export type SettingsSection = "general" | "agents" | "sessions" | "devices" | "archive" | "usage" | "shortcuts" | "about";

export const SETTINGS_SECTIONS: { id: SettingsSection; label: () => string; icon: IconName }[] = [
  { id: "general", label: () => tr("General", "常规"), icon: "sliders" },
  { id: "agents", label: () => tr("Agents", "智能体"), icon: "agents" },
  { id: "sessions", label: () => tr("Sessions", "会话"), icon: "layers" },
  { id: "archive", label: () => tr("Archive", "归档"), icon: "archive" },
  { id: "usage", label: () => tr("Usage", "用量"), icon: "bolt" },
  { id: "shortcuts", label: () => tr("Shortcuts", "快捷键"), icon: "command" },
  { id: "about", label: () => tr("About", "关于"), icon: "info" },
];
