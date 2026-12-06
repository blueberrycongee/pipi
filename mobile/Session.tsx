import { cleanup, computed, effect, Keyboard, platform, safeArea, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton, createNavStack, Dialog, NavPage, NavStack } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { basename } from "../lib/format";
import { tf, tr } from "../lib/i18n";
import { hapticLight, hapticMedium, topBarHeight } from "../lib/layout";
import type { DaemonSession } from "../pi/daemon";
import { isMarkdownOrTextPath } from "../remote/media-cache";
import type { SavedHost } from "../remote/client";
import { activeHostAddresses, activeSavedHost, connectedHostName, linkState, retryConnection } from "../remote/store";
import { backend } from "../store/backend";
import {
  activePersonaId,
  currentChildSessions,
  currentDaemonId,
  currentParentSession,
  currentTitle,
  daemonSessionTitle,
  isChatFolder,
  isPersonaSession,
  docOpener,
  openDaemonSession,
  personaDisplayName,
  workspacePath,
} from "../store/app";
import { openPersonaNotes } from "../store/persona-notes";
import { GlassButton, GlassPill } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { keepLast, Presence } from "../ui/motion";
import { FOCUS_RING, LIQUID_GLASS_ANDROID, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, LIQUID_GLASS_SURFACE, PRESS } from "../ui/styles";
import { closeZoom, isZoomOpen, ZoomLayer } from "../ui/Zoom";
import { Chat, MobileActivityPills } from "../views/Chat";
import { ExtensionDialog } from "../views/ExtensionDialog";
import { Toasts } from "../views/Toasts";
import { attachFiles, attachImages } from "./attach";
import { activeAlert, attentionSummary, dismissAlert, watchAttention } from "./attention";
import { DocViewer } from "./DocViewer";
import { ActionMenu } from "./ActionMenu";
import { Home } from "./Home";
import { formatReconnectStatus, openTailscaleApp, PageBar, shouldShowTailscaleReconnectHint, Spinner } from "./kit";
import { closeConversation, conversationOpen, resetConversation, trackUnseenRun, type SessionRoute } from "./nav";
import { PersonaCreateSheet } from "./PersonaCreateSheet";
import { PersonaNotesSheet } from "./PersonaNotesSheet";
import { EditAddressesPage } from "./RelayForms";
import { AccountPage, PairPage } from "./Setup";
import { ComputersPage, DiagnosticsPage, MobileSettings } from "./Settings";
import { toggleVoiceDictation, voiceDictationActive, voiceDictationState } from "./voice";

/** Delay before showing the floating reconnect pill so sub-second handoffs never flicker. */
const RECONNECT_PATIENCE_MS = 900;
/** Delay before adding "Tap to retry" to the reconnect pill (one-shot timer, zero periodic ticks). */
const RECONNECT_RETRY_HINT_MS = 4_000;
const BANNER_GAP = 12;

/**
 * The way back to the list, and what waits there: the one mark the other
 * Super Agents raise while this conversation is in front — an approval, a
 * failure, a reply not read yet.
 */
function BackButton() {
  const summary = () => attentionSummary();
  const mark = () => summary().topKind;
  const count = () => summary().totalAttention;
  const badgeTone = () => (mark() === "blocked" ? "bg-warning" : mark() === "failed" ? "bg-destructive" : "bg-brand");
  return (
    <View class="pointer-events-auto relative shrink-0">
      <GlassButton
        testID="chat-back"
        icon="chevronLeft"
        label={
          mark()
            ? tr(`Back to your Super Agents — ${count()} need attention`, `返回 Super Agent 列表 — ${count()} 个需要关注`)
            : tr("Back to your Super Agents", "返回 Super Agent 列表")
        }
        onPress={() => {
          Keyboard.dismiss();
          closeConversation();
        }}
      />
      <Presence show={Boolean(mark())} testID={mark() ? `sessions-${mark()}` : undefined} class="pointer-events-none absolute -right-0.5 -top-0.5">
        <If
          when={mark() === "unread" && count() <= 1}
          else={
            <View class={`min-h-4.5 min-w-4.5 flex-row items-center justify-center gap-0.5 rounded-full px-1 py-0.5 ${badgeTone()}`}>
              <If when={mark() === "blocked" || mark() === "failed"}>
                <Icon name={mark() === "blocked" ? "clock" : "alert"} size={10} tone="brand-foreground" />
              </If>
              <If when={count() > 1}>
                <Text maxFontSizeMultiplier={1.35} class="text-2xs font-semibold tabular-nums text-brand-foreground">
                  {String(count())}
                </Text>
              </If>
            </View>
          }
        >
          <View class="size-2 rounded-full border border-background bg-brand" />
        </If>
      </Presence>
    </View>
  );
}

/** Inside a session another one started: the capsule that leads back up to it. */
function ParentChip() {
  const parent = () => currentParentSession();
  return (
    <If when={parent()}>
      {(up) => (
        <View class="pointer-events-auto min-w-0 shrink">
          <GlassPill
            testID="parent-chip"
            icon="arrowLeft"
            iconTone="muted-foreground"
            label={up().title}
            accessibilityLabel={tr(`Back to ${up().title}`, `回到 ${up().title}`)}
            onPress={() => openDaemonSession(up().id)}
            class="max-w-44"
          />
        </View>
      )}
    </If>
  );
}

/** What a background task is, in the reader's words: running, done, or waiting on them. */
function progressOf(session: DaemonSession): { text: string; tone: string } {
  if (session.status === "blocked") return { text: tr("Waiting for your confirmation", "等你确认"), tone: "text-warning" };
  if (session.status === "working" || session.starting === true) return { text: tr("In progress", "进行中"), tone: "text-brand-text" };
  if (session.status === "failed" || session.status === "interrupted") return { text: tr("Unfinished", "未完成"), tone: "text-destructive" };
  return { text: tr("Done", "已完成"), tone: "text-subtle" };
}

/** The tasks this Super Agent started, one press from them — every word human, no engine names. */
function ProgressSheet(props: { open: boolean; onClose: () => void }) {
  const title = tr("Background Progress", "后台进度");
  const subtitle = tr("Tasks this Super Agent started", "这个 Super Agent 发起的任务");
  const native = platform.os === "ios";
  const list = (
    <Scroll class={native ? "min-h-0 flex-1" : "max-h-96"} contentClass="px-2 pb-2" keyboardShouldPersistTaps="handled">
      <View testID="chat-progress">
        <Each of={currentChildSessions()} key={(session) => session.id}>
          {(session, index) => (
            <BaseButton
              testID={`chat-progress-${index()}`}
              onPress={() => {
                hapticLight();
                props.onClose();
                openDaemonSession(session().id);
              }}
              class={`min-h-13 w-full flex-row items-center gap-3 rounded-2xl corner-squircle px-3 py-2 ${PRESS} ${FOCUS_RING} active:bg-foreground/5`}
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="line-clamp-2 text-base font-medium text-foreground">
                  {daemonSessionTitle(session())}
                </Text>
              </View>
              <Text class={`shrink-0 text-xs font-medium ${progressOf(session()).tone}`}>{progressOf(session()).text}</Text>
            </BaseButton>
          )}
        </Each>
      </View>
    </Scroll>
  );
  if (native) {
    return (
      <Dialog
        open={props.open}
        onOpenChange={({ open }) => { if (!open) props.onClose(); }}
        accessibilityLabel={title}
        presentation="pageSheet"
        detents={["medium", "large"]}
        grabber
        class="flex-1"
      >
        <View class="flex-row items-center gap-2 px-4 pb-2 pt-5">
          <View class="min-w-0 flex-1">
            <Text class="text-lg font-semibold text-foreground">{title}</Text>
            <Text class="text-sm text-muted-foreground">{subtitle}</Text>
          </View>
          <GlassButton icon="x" size="sm" label={tr("Close", "关闭")} onPress={props.onClose} />
        </View>
        {list}
      </Dialog>
    );
  }
  return (
    <MobileSheet open={props.open} onClose={props.onClose} title={title} subtitle={subtitle}>
      {list}
    </MobileSheet>
  );
}

/**
 * What this conversation is, in the middle of the bar: its name. A Super Agent
 * says who it is itself, so the bar adds nothing over it.
 */
function TitleCapsule() {
  const unnamed = () => currentTitle() === tr("New session", "新会话");
  const place = () => {
    const cwd = workspacePath();
    if (!cwd) return "";
    return isChatFolder(cwd) ? tr("Chat", "闲聊") : basename(cwd) || cwd;
  };
  return (
    <If when={!currentParentSession() && !unnamed()}>
      <View class="pointer-events-auto min-w-0 shrink">
        <GlassPill testID="chat-title" accessibilityLabel={currentTitle()} class="max-w-56">
          <View class="min-w-0 shrink items-center">
            <Text
              maxFontSizeMultiplier={1.4}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              class="self-stretch line-clamp-1 text-center text-sm font-medium text-foreground"
            >
              {currentTitle()}
            </Text>
            <If when={Boolean(place())}>
              <Text testID="chat-title-detail" maxFontSizeMultiplier={1.35} class="shrink line-clamp-1 text-2xs text-muted-foreground">
                {place()}
              </Text>
            </If>
          </View>
        </GlassPill>
      </View>
    </If>
  );
}

/**
 * The conversation's floating chrome: back to the list at the left, what the
 * conversation is in the middle (nothing when it is a Super Agent's own), and
 * the Super Agent's menu at the right.
 */
function ConversationBar(props: { onPersonaAction: (id: string) => void }) {
  const children = () => currentChildSessions().length;
  return (
    <View
      class="pointer-events-none absolute inset-x-0 top-0 z-20 flex-row items-center gap-2"
      style={{
        paddingTop: safeArea().top + 8,
        paddingLeft: Math.max(16, safeArea().left),
        paddingRight: Math.max(16, safeArea().right),
      }}
    >
      <BackButton />
      <View class="min-w-0 flex-1 flex-row items-center justify-center gap-2">
        <ParentChip />
        <If when={!isPersonaSession()}>
          <TitleCapsule />
        </If>
      </View>
      <If
        when={isPersonaSession()}
        else={
          <View class="w-11 shrink-0" />
        }
      >
        <View class="pointer-events-auto shrink-0" onTouchStartCapture={() => Keyboard.dismiss()}>
          <ActionMenu
            testID="chat-persona-actions"
            accessibilityLabel={tr("Super Agent actions", "Super Agent 操作")}
            title={personaDisplayName()}
            items={[
              { id: "notes", label: tr("Memory & Persona", "记忆与设定"), icon: "book" },
              ...(children() > 0
                ? [{
                    id: "progress",
                    label: platform.os === "ios"
                      ? tr("Background Progress", "后台进度")
                      : tf("Background Progress ({count})", "后台进度（{count}）", { count: children() }),
                    icon: "clock",
                  }]
                : []),
            ]}
            class="size-11 shrink-0 rounded-full"
            onSelect={props.onPersonaAction}
          >
            <View
              ios={LIQUID_GLASS_IOS}
              android={LIQUID_GLASS_ANDROID}
              class={`size-11 items-center justify-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE}`}
              style={LIQUID_GLASS_STYLE}
            >
              <Icon name="more" size={20} tone="foreground" />
            </View>
          </ActionMenu>
        </View>
      </If>
    </View>
  );
}

/**
 * One-tap jump banner when a Super Agent is blocked on a confirmation or a
 * task failed. Dismissing hides only this floating pill; the list's marks stay.
 */
function AttentionBanner() {
  const current = activeAlert;
  const shown = keepLast(current);
  const label = () => {
    const item = shown();
    if (!item) return "";
    const who = item.session.title.trim() || item.session.agentName || tr("A Super Agent", "一个 Super Agent");
    return item.kind === "blocked"
      ? tf("{session} needs your confirmation", "「{session}」等你确认", { session: who })
      : tf("{session} had a problem", "「{session}」执行遇到问题", { session: who });
  };
  return (
    <Presence show={Boolean(current())} scaleFrom={0.94}>
      <View
        class={`pointer-events-auto max-w-full flex-row items-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE}`}
        ios={LIQUID_GLASS_IOS}
        android={LIQUID_GLASS_ANDROID}
        style={LIQUID_GLASS_STYLE}
      >
        <BaseButton
          testID="attention-banner"
          onPress={() => {
            const item = untracked(current);
            if (!item) return;
            hapticMedium();
            Keyboard.dismiss();
            openDaemonSession(item.id);
          }}
          accessibilityLabel={label()}
          class={`min-h-11 min-w-0 shrink flex-row items-center gap-2 pl-3.5 pr-2 ${PRESS} ${FOCUS_RING} active:opacity-80`}
        >
          <Icon name={shown()?.kind === "blocked" ? "clock" : "alert"} size={15} tone={shown()?.kind === "blocked" ? "warning" : "destructive"} />
          <Text maxFontSizeMultiplier={1.4} class="min-w-0 shrink line-clamp-2 text-sm font-medium text-foreground">
            {label()}
          </Text>
          <Icon name="chevronRight" size={13} tone="muted-foreground" />
        </BaseButton>
        <BaseButton
          testID="attention-dismiss"
          onPress={() => {
            const item = untracked(current);
            if (!item) return;
            hapticLight();
            dismissAlert(item.id);
          }}
          accessibilityLabel={tr("Dismiss alert", "关闭提醒")}
          class={`size-11 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:bg-foreground/5`}
        >
          <Icon name="x" size={14} tone="muted-foreground" />
        </BaseButton>
      </View>
    </Presence>
  );
}

/** The patience-gated line that says the computer is being reached again; a press hurries the next try or offers Tailscale actions when away from Wi-Fi. */
function LinkStatusPill(props: { visible: () => boolean; now: () => number; onEditAddresses: (host: SavedHost) => void }) {
  const status = () => formatReconnectStatus(linkState(), connectedHostName(), props.now(), activeHostAddresses());
  const tailscaleGuidance = () =>
    shouldShowTailscaleReconnectHint({
      state: linkState(),
      addresses: activeHostAddresses(),
      now: props.now(),
    });
  const handlePress = () => {
    hapticLight();
    if (!untracked(tailscaleGuidance)) {
      retryConnection();
      return;
    }
    const saved = untracked(activeSavedHost);
    void AlertDialog.show({
      title: tr("Away from Wi-Fi?", "离开局域网？"),
      description: tr(
        "Make sure Tailscale or your private network is turned on on this phone.",
        "请确认手机已开启 Tailscale 或私有网络。",
      ),
      presentation: "actionSheet",
      actions: [
        { label: tr("Open Tailscale", "打开 Tailscale"), id: "tailscale" },
        ...(saved ? [{ label: tr("Edit Custom Address", "编辑自定义地址"), id: "edit-addresses" }] : []),
        { label: tr("Try Again", "重试"), id: "retry" },
        { label: tr("Cancel", "取消"), role: "cancel", id: "cancel" },
      ],
    }).then(({ action }) => {
      if (action === "tailscale") void openTailscaleApp();
      else if (action === "edit-addresses" && saved) props.onEditAddresses(saved);
      else if (action === "retry") retryConnection();
    });
  };
  return (
    <Presence show={props.visible()} scaleFrom={0.94}>
      <View class="pointer-events-auto">
        <GlassPill
          testID="link-status"
          size="sm"
          accessibilityLabel={tr("Reconnect now", "立即重新连接")}
          onPress={handlePress}
        >
          <Spinner size={13} />
          <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground">{status().label}</Text>
          {status().showRetry ? <Icon name="chevronRight" size={13} tone="muted-foreground" /> : null}
        </GlassPill>
      </View>
    </Presence>
  );
}

/**
 * The one status line under the bar. Exactly one slot: what waits on the reader
 * outranks the quiet line that says the computer is being reached again — the
 * two never stack.
 */
function TopBannerStack(props: { linkVisible: () => boolean; now: () => number; onEditAddresses: (host: SavedHost) => void }) {
  return (
    <View
      class="pointer-events-none absolute inset-x-0 z-20 items-center"
      style={{
        top: topBarHeight() + BANNER_GAP,
        paddingLeft: Math.max(16, safeArea().left),
        paddingRight: Math.max(16, safeArea().right),
      }}
    >
      <If
        when={Boolean(activeAlert())}
        else={<LinkStatusPill visible={props.linkVisible} now={props.now} onEditAddresses={props.onEditAddresses} />}
      >
        <AttentionBanner />
      </If>
    </View>
  );
}

/** One of the phone's pushed pages: the native page, its hairline head, and the way back. */
function PushedPage(props: { title: string; backTestID?: string; onBack: () => void; children?: JSX.Element }) {
  const back = () => (
    <PageBar
      title={props.title}
      backTestID={props.backTestID}
      onBack={() => {
        Keyboard.dismiss();
        props.onBack();
      }}
    />
  );
  return (
    <NavPage
      title={props.title}
      headerShadowVisible={false}
      headerClass="bg-background text-foreground"
      header={back()}
      class="flex-1 bg-background"
    >
      {props.children}
    </NavPage>
  );
}

/**
 * The phone, driving a computer: the Super Agent list at its root, a
 * conversation pushed over it, and Settings — with its computers and its
 * diagnostics — pushed from the list's own gear. A native stack does the
 * transitions, the swipe back, and the Android back button.
 */
export function Session() {
  watchAttention();

  const stack = createNavStack<SessionRoute>(untracked(conversationOpen) ? ["home", "chat"] : ["home"]);

  // Store-level file opening is shared by bubbles, cards and Markdown links.
  // On the phone a host-side document becomes a pushed native reader page;
  // desktop's tab opener is left untouched.
  const openMobileDoc = (path: string) => {
    if (!backend().readRemoteFile || !isMarkdownOrTextPath(path)) return false;
    const routes = untracked(stack.routes);
    const top = routes[routes.length - 1];
    if (!(typeof top === "object" && top.page === "doc" && top.path === path)) stack.push({ page: "doc", path });
    return true;
  };
  docOpener.openMobileDoc = openMobileDoc;
  cleanup(() => {
    if (docOpener.openMobileDoc === openMobileDoc) delete docOpener.openMobileDoc;
  });

  const linkVisible = signal(false);
  const reconnectNow = signal(Date.now());
  const progressOpen = signal(false);

  // The conversation page follows `conversationOpen()`: pushed when something opens one, popped when it is left.
  effect(() => {
    const open = conversationOpen();
    untracked(() => {
      const routes = stack.routes();
      const shown = routes.includes("chat");
      if (open && !shown) {
        if (routes.length > 1) stack.setRoutes(["home", "chat"]);
        else stack.push("chat");
      } else if (!open && shown) {
        stack.popToRoot();
      }
    });
  });

  effect(() => trackUnseenRun());
  cleanup(resetConversation);

  // One-shot timers for LinkStatus patience (900ms) and retry hint (4000ms) — no 1s polling loop.
  let patienceTimer: ReturnType<typeof setTimeout> | undefined;
  let retryHintTimer: ReturnType<typeof setTimeout> | undefined;
  const clearReconnectTimers = () => {
    if (patienceTimer !== undefined) {
      clearTimeout(patienceTimer);
      patienceTimer = undefined;
    }
    if (retryHintTimer !== undefined) {
      clearTimeout(retryHintTimer);
      retryHintTimer = undefined;
    }
  };
  const isReconnecting = computed(() => linkState().name === "reconnecting");
  let wasAway = false;
  effect(() => {
    const away = isReconnecting();
    if (away === wasAway) return;
    wasAway = away;
    untracked(() => {
      clearReconnectTimers();
      if (!away) {
        linkVisible.set(false);
        return;
      }
      reconnectNow.set(Date.now());
      patienceTimer = setTimeout(() => {
        patienceTimer = undefined;
        if (untracked(isReconnecting)) {
          reconnectNow.set(Date.now());
          linkVisible.set(true);
        }
      }, RECONNECT_PATIENCE_MS);
      retryHintTimer = setTimeout(() => {
        retryHintTimer = undefined;
        if (untracked(isReconnecting)) reconnectNow.set(Date.now());
      }, RECONNECT_RETRY_HINT_MS);
    });
  });
  cleanup(clearReconnectTimers);

  effect(() => {
    if (!isZoomOpen()) return;
    cleanup(BackHandler.on("press", () => {
      closeZoom();
      return true;
    }));
  });

  const bannerTopInset = computed(() => activeAlert() ? BANNER_GAP + 44 : linkVisible() ? BANNER_GAP + 36 : 0);

  const selectPersonaAction = (action: string) => {
    Keyboard.dismiss();
    if (action === "notes") {
      const sessionId = currentDaemonId();
      openPersonaNotes({ personaId: activePersonaId() ?? "default", ...(sessionId ? { sessionId } : {}), title: personaDisplayName() });
    } else if (action === "progress") {
      progressOpen.set(true);
    }
  };

  return (
    <View class="flex-1 bg-background">
      <NavStack
        state={stack}
        class="flex-1 bg-background"
        onChange={({ routes }) => {
          if (!routes.includes("chat") && untracked(conversationOpen)) closeConversation();
        }}
      >
        {(route) => {
          if (route === "home") {
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                <View testID="mobile-root" class="relative flex-1 bg-background">
                  <Home onOpenSettings={() => stack.push("settings")} />
                </View>
              </NavPage>
            );
          }

          if (route === "chat") {
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                {/* Keyboard inset applies only to the conversation/composer pane so pushed pages & sheets never double-pad. */}
                <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                  <View testID="mobile-chat-pane" class="relative flex-1">
                    <Chat
                      onAttachImage={() => void attachImages()}
                      onAttachFile={() => void attachFiles()}
                      onVoice={() => void toggleVoiceDictation()}
                      voiceActive={voiceDictationActive}
                      topInset={bannerTopInset()}
                    />
                    <MobileActivityPills voiceActive={voiceDictationActive()} voiceFinishing={voiceDictationState().name === "stopping"} />
                    <ConversationBar onPersonaAction={selectPersonaAction} />
                    <TopBannerStack
                      linkVisible={linkVisible}
                      now={reconnectNow}
                      onEditAddresses={(host) => stack.push({ page: "edit-addresses", host })}
                    />
                  </View>
                </View>
              </NavPage>
            );
          }

          if (route === "settings") {
            return (
              <PushedPage
                title={tr("Settings", "设置")}
                backTestID="settings-back"
                onBack={() => stack.pop()}
              >
                <MobileSettings
                  onOpenComputers={() => stack.push("computers")}
                  onOpenDiagnostics={() => stack.push("diagnostics")}
                  onOpenAccount={() => stack.push("account")}
                />
              </PushedPage>
            );
          }

          if (route === "computers") {
            return (
              <PushedPage title={tr("My Computers", "我的电脑")} backTestID="computers-back" onBack={() => stack.pop()}>
                <ComputersPage
                  onOpenPair={() => stack.push("pair")}
                  onEditAddresses={(host) => stack.push({ page: "edit-addresses", host })}
                />
              </PushedPage>
            );
          }

          if (route === "diagnostics") {
            return (
              <PushedPage
                title={tr("Advanced & Diagnostics", "高级与诊断")}
                backTestID="diagnostics-back"
                onBack={() => stack.pop()}
              >
                <DiagnosticsPage onEditAddresses={(host) => stack.push({ page: "edit-addresses", host })} onOpenSettings={() => stack.pop()} />
              </PushedPage>
            );
          }

          if (route === "account") {
            return (
              <PushedPage title={tr("Account", "账户")} backTestID="account-back" onBack={() => stack.pop()}>
                <AccountPage onDone={() => stack.pop()} />
              </PushedPage>
            );
          }

          if (route === "pair") {
            return (
              <PushedPage title={tr("Add a Computer", "添加电脑")} backTestID="pair-back" onBack={() => stack.pop()}>
                <PairPage onDone={() => stack.pop()} />
              </PushedPage>
            );
          }

          if (route.page === "doc") {
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                <DocViewer path={route.path} title={route.title} onBack={() => stack.pop()} />
              </NavPage>
            );
          }

          return (
            <PushedPage title={tr("Edit Addresses", "编辑地址")} backTestID="edit-addresses-back" onBack={() => stack.pop()}>
              <EditAddressesPage host={route.host} onDone={() => stack.pop()} />
            </PushedPage>
          );
        }}
      </NavStack>

      <ZoomLayer />
      <ProgressSheet open={progressOpen()} onClose={() => progressOpen.set(false)} />
      <PersonaCreateSheet />
      <PersonaNotesSheet />
      <ExtensionDialog />
      <Toasts />
    </View>
  );
}
