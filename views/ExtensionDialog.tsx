import { effect, keyboardFrame, platform, Scroll, signal, Text, View, type ViewStyle } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { clip, compactPath } from "../lib/format";
import { tr, tf } from "../lib/i18n";
import { compactLayout, hapticLight, hapticNotification, hapticSelection, markHorizontalScrollTouch } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { answerDialog, cancelPendingDialog, currentView, isPersonaSession, pendingDialog, pendingDialogCount } from "../store/app";
import { Button } from "../ui/Button";
import { TextField } from "../ui/Controls";
import { Icon, type IconName } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { FloatingLayer, keepLast, Reveal } from "../ui/motion";
import { FIELD_SURFACE, FOCUS_RING, GLASS_REGULAR, PRESS } from "../ui/styles";
import { uiMinHeight, uiType } from "../ui/typography";
import { QuestionForm } from "./QuestionForm";

const TOOL_ICONS: Record<string, IconName> = {
  bash: "terminal",
  read: "file",
  write: "filePlus",
  edit: "fileEdit",
  grep: "search",
  find: "search",
  ls: "folder",
  agents_list: "agents",
  sessions_list: "agents",
  session_start: "agents",
  session_send: "message",
  session_read: "file",
  session_stop: "stop",
  automations: "bolt",
  event_emit: "bolt",
  triggers_list: "bolt",
  events_recent: "bolt",
  trigger_create: "bolt",
  trigger_update: "bolt",
  trigger_delete: "bolt",
  trigger_test: "bolt",
};

type ConfirmDetail =
  | { kind: "command"; command: string; note?: string }
  | { kind: "file"; path: string; preview?: string }
  | { kind: "code"; text: string }
  | { kind: "text"; text: string };

interface ConfirmPresentation {
  icon: IconName;
  heading: string;
  badge?: string;
  isPermission: boolean;
  detail?: ConfirmDetail;
}

function parseDetail(message: string): ConfirmDetail | undefined {
  const trimmed = message.trim();
  if (!trimmed || trimmed === "{}" || trimmed === "null") return undefined;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.command === "string" && record.command.trim()) {
          const note =
            typeof record.description === "string" && record.description.trim()
              ? record.description.trim()
              : typeof record.cwd === "string" && record.cwd.trim()
                ? record.cwd.trim()
                : undefined;
          return { kind: "command", command: record.command, note };
        }
        const rawPath = typeof record.path === "string" ? record.path : typeof record.file_path === "string" ? record.file_path : undefined;
        if (rawPath && rawPath.trim()) {
          const snippet =
            typeof record.newText === "string"
              ? record.newText
              : typeof record.new_string === "string"
                ? record.new_string
                : typeof record.content === "string"
                  ? record.content
                  : undefined;
          return { kind: "file", path: rawPath.trim(), preview: snippet?.trim() ? clip(snippet, 30, 4000).text : undefined };
        }
        const entries = Object.entries(record).filter(([, v]) => v !== undefined && v !== null && v !== "");
        if (entries.length === 0) return undefined;
        const allScalar = entries.length <= 4 && entries.every(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean");
        const formatted = allScalar ? entries.map(([k, v]) => `${k}: ${String(v)}`).join("\n") : JSON.stringify(record, null, 2);
        return { kind: "code", text: clip(formatted, 30, 4000).text };
      }
    } catch {}
  }
  return { kind: "text", text: clip(trimmed, 30, 4000).text };
}

function describeConfirm(title: string, message: string): ConfirmPresentation {
  const subMatch = title.match(/^\[([^\]]+)\]\s*(.+)$/);
  const badge = subMatch ? subMatch[1].trim() : undefined;
  const rawTitle = (subMatch ? subMatch[2] : title).trim();
  const detail = parseDetail(message);

  const allowMatch = rawTitle.match(/^Allow\s+([a-zA-Z0-9_.-]+)\?$/i);
  if (allowMatch) {
    const tool = allowMatch[1];
    const lower = tool.toLowerCase();
    const heading =
      lower === "bash"
        ? tr("Allow shell command?", "允许执行终端命令？")
        : lower === "write"
          ? tr("Allow writing file?", "允许写入文件？")
          : lower === "edit"
            ? tr("Allow editing file?", "允许修改文件？")
            : tf("Allow {tool}?", "允许调用 {tool}？", {"tool": tool});
    return {
      icon: TOOL_ICONS[lower] ?? "shield",
      heading,
      badge,
      isPermission: true,
      detail,
    };
  }

  if (rawTitle === "Allow external agent action?") {
    return {
      icon: detail?.kind === "command" ? "terminal" : detail?.kind === "file" ? "fileEdit" : "shield",
      heading: tr("Allow external agent action?", "允许外部智能体操作？"),
      badge,
      isPermission: true,
      detail,
    };
  }

  const isPermission = /^allow\b/i.test(rawTitle);
  const icon: IconName = detail?.kind === "command" ? "terminal" : detail?.kind === "file" ? "fileEdit" : isPermission ? "shield" : "info";
  return { icon, heading: rawTitle, badge, isPermission, detail };
}

/** Splits a path into its filename and enclosing directory so the basename never clips off narrow screens. */
function splitFilePath(raw: string): { name: string; dir?: string } {
  const trimmed = raw.replace(/[\\/]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slash < 0) return { name: trimmed || raw };
  const name = trimmed.slice(slash + 1);
  const dir = trimmed.slice(0, slash) || "/";
  return name ? { name, dir } : { name: trimmed || raw };
}

function ConfirmBody(props: { detail?: ConfirmDetail }) {
  const of = <K extends ConfirmDetail["kind"]>(kind: K) => (props.detail?.kind === kind ? (props.detail as Extract<ConfirmDetail, { kind: K }>) : undefined);
  const compactScrollH = () => (!platform.desktop && keyboardFrame().height > 0 ? "max-h-28" : "max-h-36");
  const compactPreviewH = () => (!platform.desktop && keyboardFrame().height > 0 ? "max-h-24" : "max-h-32");
  return (
    <If when={props.detail}>
      <If when={of("command")}>
        {(d) => (
          <View selectable class="overflow-hidden rounded-lg corner-squircle border border-border bg-sunken">
            <Scroll class={compactScrollH()} contentClass="px-3 py-2">
              <If when={d().note}>
                <Text class={`pb-1 ${uiType("xs")} text-subtle`}>{d().note}</Text>
              </If>
              <If
                when={!platform.desktop}
                else={
                  <View class="flex-row items-start gap-1.5">
                    <Text class={`font-mono ${uiType("xs")} leading-relaxed text-brand-text`}>$</Text>
                    <Text class={`flex-1 font-mono ${uiType("xs")} leading-relaxed text-foreground`}>{d().command}</Text>
                  </View>
                }
              >
                <Scroll horizontal class="w-full" onTouchStartCapture={markHorizontalScrollTouch}>
                  <View class="flex-row items-start gap-1.5">
                    <Text class={`font-mono ${uiType("xs")} leading-relaxed text-brand-text`}>$</Text>
                    <Text class={`font-mono ${uiType("xs")} leading-relaxed text-foreground`}>{d().command}</Text>
                  </View>
                </Scroll>
              </If>
            </Scroll>
          </View>
        )}
      </If>
      <If when={of("file")}>
        {(d) => {
          const parts = () => splitFilePath(d().path);
          return (
            <View selectable class="overflow-hidden rounded-lg corner-squircle border border-border bg-sunken">
              <View class={`flex-row items-center gap-1.5 px-3 py-1.5 ${d().preview ? "border-b border-border" : ""}`}>
                <Icon name="file" size={12} tone="subtle" />
                <View class="min-w-0 flex-1 flex-row items-baseline gap-1.5">
                  <Text class={`shrink-0 font-mono ${uiType("xs")} font-semibold text-foreground`}>{parts().name}</Text>
                  <If when={Boolean(parts().dir)}>
                    <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-subtle`}>
                      {compactLayout() ? compactPath(parts().dir ?? "", 32) : (parts().dir ?? "")}
                    </Text>
                  </If>
                </View>
              </View>
              <If when={d().preview}>
                <Scroll class={compactPreviewH()} contentClass="px-3 py-2">
                  <If
                    when={!platform.desktop}
                    else={
                      <View>
                        <Text class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>{d().preview}</Text>
                      </View>
                    }
                  >
                    <Scroll horizontal class="w-full" onTouchStartCapture={markHorizontalScrollTouch}>
                      <View>
                        <Text class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>{d().preview}</Text>
                      </View>
                    </Scroll>
                  </If>
                </Scroll>
              </If>
            </View>
          );
        }}
      </If>
      <If when={of("code")}>
        {(d) => (
          <View selectable class="overflow-hidden rounded-lg corner-squircle border border-border bg-sunken">
            <Scroll class={compactScrollH()} contentClass="px-3 py-2">
              <If
                when={!platform.desktop}
                else={
                  <View>
                    <Text class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>{d().text}</Text>
                  </View>
                }
              >
                <Scroll horizontal class="w-full" onTouchStartCapture={markHorizontalScrollTouch}>
                  <View>
                    <Text class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>{d().text}</Text>
                  </View>
                </Scroll>
              </If>
            </Scroll>
          </View>
        )}
      </If>
      <If when={of("text")}>
        {(d) => (
          <View selectable>
            <Scroll class={compactPreviewH()}>
              <View>
                <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>{d().text}</Text>
              </View>
            </Scroll>
          </View>
        )}
      </If>
    </If>
  );
}

/** Whether an active question form is rendered directly inside the Composer surface. */
export function hasFormTakeover() {
  const dialog = pendingDialog();
  return dialog?.method === "form" && currentView().name === "chat" && !isPersonaSession();
}

/** Whether an active personal-agent question form lives in the conversation stream. */
export function hasStreamForm() {
  const dialog = pendingDialog();
  return dialog?.method === "form" && currentView().name === "chat" && isPersonaSession();
}

/** Whether the active extension prompt is shown as a compact tray above the composer rather than a modal or full takeover. */
export function hasInlinePrompt() {
  const dialog = pendingDialog();
  return !!dialog && currentView().name === "chat" && dialog.method !== "editor" && dialog.method !== "form";
}

/** Native macOS 26 Liquid Glass for the floating prompt tray above Composer, frosted blur on Windows, solid on Linux. */
const PROMPT_GLASS: ViewStyle | undefined =
  platform.os === "macos"
    ? GLASS_REGULAR
    : platform.os === "windows"
      ? { backdropFilter: GLASS_REGULAR.backdropFilter }
      : undefined;

const PROMPT_SURFACE =
  platform.os === "linux"
    ? "bg-card"
    : platform.os === "macos"
      ? "bg-card/48 dark:bg-card/46"
      : "bg-card/82 dark:bg-card/76";

const DIALOG_PANEL_TINT = platform.os === "macos" ? "bg-popover/48 dark:bg-popover/46" : "";

/**
 * Floating inline prompt anchored directly above the Composer so permission
 * confirmations, choices and quick inputs never obscure or blur the transcript.
 */
export function ExtensionPrompt() {
  const text = signal("");
  let lastId = "";
  effect(() => {
    const dialog = pendingDialog();
    const id = dialog?.id ?? "";
    if (id !== lastId) {
      lastId = id;
      text.set("");
    }
  });

  const shownDialog = keepLast(() => (hasInlinePrompt() ? pendingDialog() : undefined));

  const submit = () => {
    const dialog = pendingDialog();
    if (dialog) answerDialog(dialog.id, { value: text() });
  };

  const of = <M extends "select" | "confirm" | "input">(method: M) => {
    const dialog = shownDialog();
    return dialog?.method === method ? (dialog as Extract<NonNullable<typeof dialog>, { method: M }>) : undefined;
  };

  return (
    <Reveal open={hasInlinePrompt()} offset={6}>
      <If when={shownDialog()}>
        <View
          role="region"
          accessibilityLabel={tr("Confirmation prompt", "确认提示")}
          class={`mx-4 -mb-2 gap-2.5 overflow-hidden rounded-t-2xl corner-squircle border-[0.5px] border-b-0 border-hairline ${PROMPT_SURFACE} p-3.5`}
          style={glassDuringResize(PROMPT_GLASS)}
        >
        <If when={of("confirm")}>
          {(dialog) => {
            const info = () => describeConfirm(dialog().title, dialog().message);
            return (
              <View class="gap-2.5">
                <View class="flex-row items-center gap-2">
                  <Icon name={info().icon} size={compactLayout() ? 17 : 15} tone={info().isPermission ? "brand-text" : "muted-foreground"} />
                  <Text
                    class={`min-w-0 flex-1 ${compactLayout() ? "text-md" : `truncate ${uiType("base")}`} font-semibold text-foreground`}
                    role="header"
                  >
                    {info().heading}
                  </Text>
                  <If when={info().badge}>
                    <Text class={`shrink-0 rounded-sm corner-squircle bg-muted px-1.5 py-0.5 ${uiType("2xs")} text-muted-foreground`}>{info().badge}</Text>
                  </If>
                  <If when={pendingDialogCount() > 1}>
                    <Text class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>{`1 / ${pendingDialogCount()}`}</Text>
                  </If>
                  <If when={!compactLayout()}>
                    <View class="shrink-0 flex-row items-center gap-1.5 pl-1">
                      <Button
                        label={info().isPermission ? tr("Deny", "拒绝") : tr("Cancel", "取消")}
                        size="md"
                        shortcut="escape"
                        onPress={() => answerDialog(dialog().id, { confirmed: false })}
                      />
                      <Button
                        label={info().isPermission ? tr("Allow", "允许") : tr("Confirm", "确认")}
                        variant="primary"
                        size="md"
                        onPress={() => answerDialog(dialog().id, { confirmed: true })}
                      />
                    </View>
                  </If>
                </View>
                <ConfirmBody detail={info().detail} />
                <If when={compactLayout()}>
                  <View class="flex-row items-center gap-2 pt-0.5">
                    <Button
                      label={info().isPermission ? tr("Deny", "拒绝") : tr("Cancel", "取消")}
                      size="lg"
                      onPress={() => {
                        hapticLight();
                        answerDialog(dialog().id, { confirmed: false });
                      }}
                      class="flex-1"
                    />
                    <Button
                      label={info().isPermission ? tr("Allow", "允许") : tr("Confirm", "确认")}
                      variant="primary"
                      size="lg"
                      onPress={() => {
                        hapticNotification("success");
                        answerDialog(dialog().id, { confirmed: true });
                      }}
                      class="flex-1"
                    />
                  </View>
                </If>
              </View>
            );
          }}
        </If>

        <If when={of("select")}>
          {(dialog) => (
            <View class="gap-2">
              <View class="flex-row items-center gap-2">
                <Icon name="message" size={15} tone="brand-text" />
                <Text class={`min-w-0 flex-1 truncate ${uiType("base")} font-semibold text-foreground`} role="header">
                  {dialog().title}
                </Text>
                <If when={pendingDialogCount() > 1}>
                  <Text class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>{`1 / ${pendingDialogCount()}`}</Text>
                </If>
                <Button
                  label={tr("Cancel", "取消")}
                  size={compactLayout() ? "md" : "sm"}
                  variant="ghost"
                  shortcut="escape"
                  onPress={cancelPendingDialog}
                  class={compactLayout() ? "min-h-11 px-3.5" : undefined}
                />
              </View>
              <Scroll class="max-h-52">
                <View class="-mx-1 gap-0.5">
                  <Each of={dialog().options} key="index">
                    {(option) => (
                      <BaseButton
                        onPress={() => answerDialog(dialog().id, { value: option() })}
                        class={`${uiMinHeight(32)} flex-row items-center rounded-md corner-squircle px-2.5 py-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
                      >
                        <Text class={`${compactLayout() ? "text-md" : uiType("base")} text-foreground`}>{option()}</Text>
                      </BaseButton>
                    )}
                  </Each>
                </View>
              </Scroll>
            </View>
          )}
        </If>

        <If when={of("input")}>
          {(dialog) => (
            <View class="gap-2.5">
              <View class="flex-row items-center gap-2">
                <Icon name="pencil" size={compactLayout() ? 16 : 14} tone="brand-text" />
                <Text class={`min-w-0 flex-1 ${compactLayout() ? "text-md" : `truncate ${uiType("base")}`} font-semibold text-foreground`} role="header">
                  {dialog().title}
                </Text>
                <If when={pendingDialogCount() > 1}>
                  <Text class={`shrink-0 tabular-nums ${uiType("xs")} text-subtle`}>{`1 / ${pendingDialogCount()}`}</Text>
                </If>
              </View>
              <If
                when={compactLayout()}
                else={
                  <View class="flex-row items-center gap-2">
                    <TextField
                      value={text()}
                      onChange={(value) => text.set(value)}
                      onSubmit={submit}
                      placeholder={dialog().placeholder}
                      label={dialog().title}
                      autoFocus
                      class="flex-1"
                    />
                    <Button label={tr("Cancel", "取消")} size="lg" shortcut="escape" onPress={cancelPendingDialog} />
                    <Button label={tr("Submit", "提交")} variant="primary" size="lg" onPress={submit} />
                  </View>
                }
              >
                <View class="gap-2.5">
                  <TextField
                    value={text()}
                    onChange={(value) => text.set(value)}
                    onSubmit={submit}
                    placeholder={dialog().placeholder}
                    label={dialog().title}
                    class="w-full"
                  />
                  <View class="flex-row items-center gap-2">
                    <Button label={tr("Cancel", "取消")} size="lg" onPress={cancelPendingDialog} class="flex-1" />
                    <Button label={tr("Submit", "提交")} variant="primary" size="lg" onPress={submit} class="flex-1" />
                  </View>
                </View>
              </If>
            </View>
          )}
        </If>
        </View>
      </If>
    </Reveal>
  );
}

/**
 * Fallback modal dialog used only for multiline `editor` prompts or when an
 * extension requests input while the user is away from the Chat screen.
 */
export function ExtensionDialog() {
  const text = signal("");
  let lastId = "";
  effect(() => {
    const dialog = pendingDialog();
    const id = dialog?.id ?? "";
    if (id !== lastId) {
      lastId = id;
      text.set(dialog?.method === "editor" ? (dialog.prefill ?? "") : "");
    }
  });
  const submit = () => {
    const dialog = pendingDialog();
    if (dialog) answerDialog(dialog.id, { value: text() });
  };
  const modalOpen = () => !!pendingDialog() && !hasInlinePrompt() && !hasFormTakeover() && !hasStreamForm();
  const of = <M extends "select" | "confirm" | "input" | "editor" | "form">(method: M) => {
    if (!modalOpen()) return undefined;
    const dialog = pendingDialog();
    return dialog?.method === method ? (dialog as Extract<typeof dialog, { method: M }>) : undefined;
  };
  const modalContent = (touch: boolean) => (
    <View class="gap-4">
      <If when={of("confirm")}>
        {(dialog) => {
          const info = () => describeConfirm(dialog().title, dialog().message);
          return (
            <View class="gap-4">
              <View class="flex-row items-center gap-2">
                <Icon name={info().icon} tone={info().isPermission ? "brand-text" : "muted-foreground"} />
                <Text class={`flex-1 ${touch ? "text-lg" : uiType("lg")} font-semibold text-foreground`} role="header">
                  {info().heading}
                </Text>
              </View>
              <ConfirmBody detail={info().detail} />
              <View class={`flex-row gap-2 ${touch ? "" : "justify-end"}`}>
                <Button
                  label={info().isPermission ? tr("Deny", "拒绝") : tr("Cancel", "取消")}
                  size="lg"
                  onPress={() => {
                    hapticLight();
                    answerDialog(dialog().id, { confirmed: false });
                  }}
                  class={touch ? "flex-1" : undefined}
                />
                <Button
                  label={info().isPermission ? tr("Allow", "允许") : tr("Confirm", "确认")}
                  variant="primary"
                  size="lg"
                  onPress={() => {
                    hapticNotification("success");
                    answerDialog(dialog().id, { confirmed: true });
                  }}
                  class={touch ? "flex-1" : undefined}
                />
              </View>
            </View>
          );
        }}
      </If>
      <If when={of("select")}>
        {(dialog) => (
          <View class="gap-3">
            <Text class={`${touch ? "text-lg" : uiType("lg")} font-semibold text-foreground`} role="header">
              {dialog().title}
            </Text>
            <View class="-mx-2 gap-0.5">
              <Each of={dialog().options} key="index">
                {(option) => (
                  <BaseButton
                    onPress={() => {
                      hapticSelection();
                      answerDialog(dialog().id, { value: option() });
                    }}
                    class={`${touch ? "min-h-12 rounded-xl px-3 py-2.5" : `${uiMinHeight(32)} rounded-md px-2 py-1.5`} flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus:bg-accent active:bg-accent`}
                  >
                    <Text class={`${touch ? "text-md" : uiType("base")} text-foreground`}>{option()}</Text>
                  </BaseButton>
                )}
              </Each>
            </View>
          </View>
        )}
      </If>
      <If when={of("input")}>
        {(dialog) => (
          <View class="gap-4">
            <Text class={`${touch ? "text-lg" : uiType("lg")} font-semibold text-foreground`} role="header">
              {dialog().title}
            </Text>
            <TextField value={text()} onChange={(value) => text.set(value)} onSubmit={submit} placeholder={dialog().placeholder} label={dialog().title} autoFocus={!touch} />
            <View class={`flex-row gap-2 ${touch ? "" : "justify-end"}`}>
              <Button label={tr("Cancel", "取消")} size="lg" onPress={cancelPendingDialog} class={touch ? "flex-1" : undefined} />
              <Button label={tr("Submit", "提交")} variant="primary" size="lg" onPress={submit} class={touch ? "flex-1" : undefined} />
            </View>
          </View>
        )}
      </If>
      <If when={of("editor")}>
        {(dialog) => (
          <View class="gap-4">
            <Text class={`${touch ? "text-lg" : uiType("lg")} font-semibold text-foreground`} role="header">
              {dialog().title}
            </Text>
            <Input
              multiline
              autoFocus={!touch}
              scrollbar={false}
              value={text()}
              onChange={({ value }) => text.set(value)}
              accessibilityLabel={dialog().title}
              class={`h-56 rounded-lg corner-squircle p-2.5 font-mono ${touch ? "text-sm" : uiType("sm")} text-foreground caret-brand ${FIELD_SURFACE}`}
            />
            <View class={`flex-row gap-2 ${touch ? "" : "justify-end"}`}>
              <Button label={tr("Cancel", "取消")} size="lg" onPress={cancelPendingDialog} class={touch ? "flex-1" : undefined} />
              <Button label={tr("Save", "保存")} variant="primary" size="lg" onPress={submit} class={touch ? "flex-1" : undefined} />
            </View>
          </View>
        )}
      </If>
    </View>
  );

  if (!platform.desktop) {
    return (
      <FloatingLayer
        open={modalOpen()}
        onClose={cancelPendingDialog}
        closeLabel={tr("Close", "关闭")}
        frameStyle={{ paddingBottom: "env(keyboard-inset-height)" }}
        panelClass="max-h-[84%] w-full max-w-110"
      >
        <Scroll class="max-h-full" keyboardShouldPersistTaps="handled">
          <View class="gap-4 p-5">
            <If when={of("form")}>{(dialog) => <QuestionForm request={dialog()} onAnswer={answerDialog} />}</If>
            {modalContent(true)}
          </View>
        </Scroll>
      </FloatingLayer>
    );
  }

  return (
    <FloatingLayer open={modalOpen()} onClose={cancelPendingDialog} closeLabel={tr("Close", "关闭")} panelClass={`w-full max-w-110 ${DIALOG_PANEL_TINT}`}>
      <View class="gap-4 p-5">
        <If when={of("form")}>
          {(dialog) => <QuestionForm request={dialog()} onAnswer={answerDialog} />}
        </If>
        <If when={of("confirm")}>
          {(dialog) => {
            const info = () => describeConfirm(dialog().title, dialog().message);
            return (
              <View class="gap-4">
                <View class="flex-row items-center gap-2">
                  <Icon name={info().icon} tone={info().isPermission ? "brand-text" : "muted-foreground"} />
                  <Text class={`flex-1 ${uiType("lg")} font-semibold text-foreground`} role="header">
                    {info().heading}
                  </Text>
                </View>
                <ConfirmBody detail={info().detail} />
                <View class="flex-row justify-end gap-2">
                  <Button
                    label={info().isPermission ? tr("Deny", "拒绝") : tr("Cancel", "取消")}
                    size="lg"
                    onPress={() => answerDialog(dialog().id, { confirmed: false })}
                  />
                  <Button
                    label={info().isPermission ? tr("Allow", "允许") : tr("Confirm", "确认")}
                    variant="primary"
                    size="lg"
                    onPress={() => answerDialog(dialog().id, { confirmed: true })}
                  />
                </View>
              </View>
            );
          }}
        </If>
        <If when={of("select")}>
          {(dialog) => (
            <View class="gap-3">
              <Text class={`${uiType("lg")} font-semibold text-foreground`} role="header">
                {dialog().title}
              </Text>
              <View class="-mx-2 gap-0.5">
                <Each of={dialog().options} key="index">
                  {(option) => (
                    <BaseButton onPress={() => answerDialog(dialog().id, { value: option() })} class={`${uiMinHeight(32)} flex-row items-center rounded-md corner-squircle px-2 py-1.5 ${PRESS} hover:bg-accent focus:bg-accent active:bg-accent`}>
                      <Text class={`${uiType("base")} text-foreground`}>{option()}</Text>
                    </BaseButton>
                  )}
                </Each>
              </View>
            </View>
          )}
        </If>
        <If when={of("input")}>
          {(dialog) => (
            <View class="gap-4">
              <Text class={`${uiType("lg")} font-semibold text-foreground`} role="header">
                {dialog().title}
              </Text>
              <TextField value={text()} onChange={(value) => text.set(value)} onSubmit={submit} placeholder={dialog().placeholder} label={dialog().title} autoFocus />
              <View class="flex-row justify-end gap-2">
                <Button label={tr("Cancel", "取消")} size="lg" onPress={cancelPendingDialog} />
                <Button label={tr("Submit", "提交")} variant="primary" size="lg" onPress={submit} />
              </View>
            </View>
          )}
        </If>
        <If when={of("editor")}>
          {(dialog) => (
            <View class="gap-4">
              <Text class={`${uiType("lg")} font-semibold text-foreground`} role="header">
                {dialog().title}
              </Text>
              <Input
                multiline
                autoFocus
                scrollbar={false}
                value={text()}
                onChange={({ value }) => text.set(value)}
                accessibilityLabel={dialog().title}
                class={`h-56 rounded-lg corner-squircle p-2.5 font-mono ${uiType("sm")} text-foreground caret-brand ${FIELD_SURFACE}`}
              />
              <View class="flex-row justify-end gap-2">
                <Button label={tr("Cancel", "取消")} size="lg" onPress={cancelPendingDialog} />
                <Button label={tr("Save", "保存")} variant="primary" size="lg" onPress={submit} />
              </View>
            </View>
          )}
        </If>
      </View>
    </FloatingLayer>
  );
}
