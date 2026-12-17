import type { JSX } from "nsh";
import { cleanup, Clipboard, createAnimatedValue, createMotion, effect, keymap, reduceMotion, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { AgentHarnessStatus, RuntimeMode } from "../agents/types";
import { formatAgentMeta, runtimeModeIcon, runtimeModeText, tr, tf } from "../lib/i18n";
import { SHEET_INSET, TITLE_BAR_HEIGHT, titleBarArea } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { userDisplayName } from "../lib/user-name";
import { visiblePersonaPresets, type PresetDefinition } from "../lib/persona-presets";
import {
  DYNAMIC_WALLPAPER_ENABLED,
  WALLPAPER_PRESETS,
  type WallpaperPreset,
} from "../lib/wallpaper";
import { coatsForStyle, coatStyleOf, type CoatId, type CoatStyle } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import type { Mood } from "../mascot/Pip";
import { coatDisplayName, coatName, coatStyleName } from "./persona-coat";
import {
  adoptPersonalAgentPreset,
  availableAgents,
  openWorkspace,
  removeWallpaper,
  refreshAgents,
  resolveFallbackAgent,
  sendPersonalAgentPresetKickoff,
  setWallpaperPreset,
  toast,
  updatePreferredRuntimeMode,
} from "../store/app";
import { backend } from "../store/backend";
import {
  botsScanned,
  botsScanning,
  coatsForBots,
  defaultSelectionFor,
  importDiscoveredBots,
  unimportedBots,
  warmDiscoveredBots,
} from "../store/bot-import";
import { completeOnboarding, isOnboardingOpen, skipOnboarding } from "../store/onboarding";
import {
  appearance,
  pipCoat,
  preferredAgentId,
  preferredRuntimeMode,
  onboardingCompleted,
  setAppearance,
  setPipCoat,
  setPreferredAgentId,
  wallpaper,
  type Appearance,
} from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Segmented } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { LanguageSelect } from "../ui/LanguageSelect";
import { EASING } from "../ui/motion";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import {
  finishOnboardingPersona,
  OnboardingPersonaStep,
  onboardingPersonaValue,
  resetOnboardingPersonaValue,
} from "./OnboardingPersonaStep";
import { BotImportList } from "./BotImportList";
import { PersonaAvatar } from "./PersonaAvatar";
import { notesDir } from "../store/docs";
import type { PersonaFormValue } from "./PersonaForm";
import { WallpaperUnderlay } from "./Wallpaper";
import { wallpaperPresetLabel, WallpaperPresetPreview } from "./WallpaperPresetThumb";
import themeJson from "../theme.json";

const BASE_STEP_COUNT = 4;
const RUNTIME_MODES: RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

type SchemeName = "light" | "dark";
type SchemeToken = "background" | "foreground" | "card" | "sidebar" | "muted" | "hairline";

function schemeColor(scheme: SchemeName, key: SchemeToken): string {
  const colors = themeJson.cssVars[scheme] as Record<string, string>;
  const raw = colors[key];
  if (raw?.startsWith("var(--")) {
    const name = raw.slice(6, -1);
    return (themeJson.cssVars.theme as Record<string, string>)[name] ?? raw;
  }
  return raw;
}

/** A miniature native window, painted from the theme's own light/dark tokens. */
function MiniWindow(props: { appearance: Appearance }) {
  const surface = (scheme: SchemeName) => (
    <View class="min-w-0 flex-1 flex-row" style={{ backgroundColor: schemeColor(scheme, "background") }}>
      <View style={{ width: 13, backgroundColor: schemeColor(scheme, "sidebar") }} />
      <View class="min-w-0 flex-1 gap-1 p-1.5">
        <View class="flex-row gap-0.5">
          <View style={{ width: 3, height: 3, borderRadius: 2, backgroundColor: schemeColor(scheme, "hairline") }} />
          <View style={{ width: 3, height: 3, borderRadius: 2, backgroundColor: schemeColor(scheme, "hairline") }} />
          <View style={{ width: 3, height: 3, borderRadius: 2, backgroundColor: schemeColor(scheme, "hairline") }} />
        </View>
        <View style={{ width: 24, height: 3, borderRadius: 2, backgroundColor: schemeColor(scheme, "muted") }} />
        <View style={{ width: 31, height: 12, borderRadius: 3, backgroundColor: schemeColor(scheme, "card") }} />
      </View>
    </View>
  );
  return (
    <View class="h-[42px] w-20 flex-row overflow-hidden rounded-md border-[0.5px] border-hairline bg-card">
      <If when={props.appearance === "system"} else={surface(props.appearance === "dark" ? "dark" : "light")}>
        <View class="relative min-w-0 flex-1">
          <View class="absolute inset-0 flex-row">{surface("light")}</View>
          <View class="absolute inset-y-0 right-0 w-10 overflow-hidden">
            <View class="absolute inset-y-0 right-0 w-20 flex-row">{surface("dark")}</View>
          </View>
        </View>
      </If>
    </View>
  );
}

function StepFrame(props: { children: JSX.Element }) {
  const motion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [8, 0] },
      duration: 280,
      easing: EASING.entrance,
    },
  });
  return (
    <View class="w-full items-center" style={motion.style}>
      {props.children}
    </View>
  );
}

function StepTitle(props: { title: string; lead: string }) {
  return (
    <View class="items-center gap-2">
      <Text class={`text-center ${uiType("2xl")} font-medium tracking-[-0.02em] text-foreground`}>{props.title}</Text>
      <Text class={`max-w-108 text-center ${uiType("base")} leading-relaxed text-muted-foreground`}>{props.lead}</Text>
    </View>
  );
}

function Card(props: { children: JSX.Element; class?: string }) {
  return (
    <View class={`w-full max-w-160 overflow-hidden rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card/80 ${props.class ?? ""}`}>
      {props.children}
    </View>
  );
}

function Rule() {
  return <View class="h-px bg-border" />;
}

function chunkRows<T>(items: readonly T[], columns: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += columns) {
    rows.push(items.slice(i, i + columns));
  }
  return rows;
}

/** The first-run guide: a full, opaque surface over the shell, never dependent on backdrop blur. */
export function Onboarding() {
  const step = signal(0);
  const inputFocused = signal(false);
  const languageMenuOpen = signal(false);
  const workspaceFolder = signal<string | undefined>(undefined);
  const personaPick = signal<PersonaFormValue | undefined>(undefined);
  const stepCoatPick = signal<CoatId | undefined>(undefined);
  const coatStyle = signal<CoatStyle>(coatStyleOf(untracked(pipCoat)));
  let lastPipCoat = untracked(pipCoat);
  effect(() => {
    const current = pipCoat();
    if (current !== lastPipCoat) {
      lastPipCoat = current;
      coatStyle.set(coatStyleOf(current));
    }
  });
  const stepEnginePick = signal<string | undefined>(undefined);
  const agentChoiceTouched = signal(false);
  const rescanning = signal(false);
  const copiedInstallAgent = signal<string | undefined>(undefined);
  const probePatient = signal(false);
  const finishing = signal(false);
  const welcomeMood = signal<Mood>("sleep");
  /**
   * Whether this run of the guide has an import step. It is *latched* when the
   * person reaches the persona step and never moves afterwards: a slow disk that
   * answers late must not turn the button under their finger from "Start using
   * pipi" into "Continue", nor add a fifth dot mid-screen.
   */
  const importStepLock = signal<boolean | undefined>(undefined);
  const importSelection = signal<string[]>([]);
  const importSeeded = signal(false);
  const presetSelection = signal<string[]>([]);

  const initiallyOpen = untracked(isOnboardingOpen);
  const mounted = signal(initiallyOpen);
  const overlayOpacity = createAnimatedValue(initiallyOpen ? 1 : 0);
  let wasOpen = initiallyOpen;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const open = isOnboardingOpen();
    if (open === wasOpen) return;
    wasOpen = open;
    untracked(() => {
      clearTimeout(exitTimer);
      clearTimeout(finishTimer);
      void overlayOpacity.stop();
      if (open) {
        step.set(0);
        probePatient.set(false);
        finishing.set(false);
        inputFocused.set(false);
        workspaceFolder.set(undefined);
        personaPick.set(undefined);
        stepCoatPick.set(undefined);
        coatStyle.set(coatStyleOf(untracked(pipCoat)));
        stepEnginePick.set(undefined);
        resetOnboardingPersonaValue();
        importStepLock.set(undefined);
        importSelection.set([]);
        importSeeded.set(false);
        presetSelection.set([]);
        agentChoiceTouched.set(false);
        copiedInstallAgent.set(undefined);
        welcomeMood.set(reduceMotion() ? "idle" : "sleep");
        if (!mounted()) {
          overlayOpacity.set(reduceMotion() ? 1 : 0);
          mounted.set(true);
        }
        if (!reduceMotion()) void overlayOpacity.timing(1, { duration: 180, easing: EASING.entrance });
      } else if (mounted()) {
        if (reduceMotion()) {
          overlayOpacity.set(0);
          mounted.set(false);
          return;
        }
        void overlayOpacity.timing(0, { duration: 140, easing: EASING.exit });
        exitTimer = setTimeout(() => mounted.set(false), 155);
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    clearTimeout(finishTimer);
    void overlayOpacity.stop();
  });

  // Pip wakes once as the first screen opens: asleep, then present, then one glad hop.
  effect(() => {
    if (!isOnboardingOpen() || step() !== 0 || reduceMotion()) return;
    const timers = [
      setTimeout(() => welcomeMood.set("idle"), 650),
      setTimeout(() => welcomeMood.set("happy"), 1450),
      setTimeout(() => welcomeMood.set("idle"), 2300),
    ];
    cleanup(() => timers.forEach(clearTimeout));
  });

  effect(() => {
    if (!isOnboardingOpen()) return;
    const timer = setTimeout(() => probePatient.set(true), 3200);
    cleanup(() => clearTimeout(timer));
  });

  // The bots on this Mac are read while the person reads Step 0: warm, once,
  // read-only, and silent on failure — a scan never blocks a screen.
  effect(() => {
    if (!isOnboardingOpen()) return;
    void warmDiscoveredBots();
  });

  /** Whether the guide ran with the extra step, frozen on the way into the persona step. */
  const hasImportStep = () => {
    const locked = importStepLock();
    return locked === undefined ? unimportedBots().length > 0 : locked;
  };
  const stepCount = () => (hasImportStep() ? BASE_STEP_COUNT + 1 : BASE_STEP_COUNT);
  const onImportStep = () => hasImportStep() && step() === stepCount() - 1;
  /** What the person actually ticked, always narrowed to the bots still importable. */
  const selectedImportBots = () => {
    const chosen = new Set(importSelection());
    return unimportedBots().filter((bot) => chosen.has(bot.key));
  };

  /** Zero-dependency starters, plus the repository hunter only once a workspace exists. */
  const starterPresets = () =>
    ["docs-notes", "tech-radar", "repo-auditor"]
      .map((id) => visiblePersonaPresets().find((preset) => preset.id === id))
      .filter((preset): preset is PresetDefinition => Boolean(preset))
      .filter((preset) => preset.id !== "repo-auditor" || Boolean(workspaceFolder()))
      .slice(0, 3);
  const selectedStarterPresets = () => {
    const chosen = new Set(presetSelection());
    return starterPresets().filter((preset) => chosen.has(preset.id));
  };
  const starterPresetEnabled = (id: string) => presetSelection().includes(id);
  const toggleStarterPreset = (id: string) => {
    presetSelection.set(starterPresetEnabled(id) ? presetSelection().filter((preset) => preset !== id) : [...presetSelection(), id]);
  };

  const adoptStarterPreset = async (preset: PresetDefinition, picked: PersonaFormValue | undefined) => {
    const folder = workspaceFolder();
    const pickedAgent = availableAgents().find((agent) => agent.id === picked?.agentId);
    const pickedAgentCanOrchestrate = pickedAgent && pickedAgent.driver !== "opencode" && pickedAgent.driver !== "cursor";
    const usePickedChoice = Boolean(pickedAgentCanOrchestrate);
    const result = await adoptPersonalAgentPreset({
      presetId: preset.id,
      name: preset.shortName(),
      description: preset.tagline(),
      ...(usePickedChoice ? { agentId: picked?.agentId, model: picked?.model, thinkingLevel: picked?.thinkingLevel, modelConfigs: picked?.modelConfigs } : {}),
      runtimeMode: preset.recommendedRuntimeMode,
      ...(preset.recommendedThinking ? { thinking: preset.recommendedThinking } : {}),
      config: {
        ...(preset.id === "repo-auditor" && folder ? { workspace: folder } : {}),
        ...(preset.id === "docs-notes" ? { docsFolder: notesDir() } : {}),
        ...(preset.id === "tech-radar" ? { topicPacks: preset.topicPacks?.map((pack) => pack.id) ?? [] } : {}),
      },
    });
    if (result.kickoffPrompt?.trim()) {
      void sendPersonalAgentPresetKickoff(result.session.id, result.kickoffPrompt).catch(() => {
        toast("warning", tr("The preset was created, but its first run could not start.", "预设已创建，但首次启动失败。"));
      });
    }
  };

  const adoptStarterPresets = (chosen: readonly PresetDefinition[], picked: PersonaFormValue | undefined) => {
    for (const preset of chosen) {
      void adoptStarterPreset(preset, picked).catch(() => {
        toast("warning", tf("{name} could not be created yet.", "{name} 暂时无法创建。", { name: preset.shortName() }));
      });
    }
  };

  // Latch the step count the moment Step 3 opens ("Recognise your Super Agent").
  effect(() => {
    if (!isOnboardingOpen() || step() < BASE_STEP_COUNT - 1) return;
    if (importStepLock() !== undefined) return;
    untracked(() => importStepLock.set(unimportedBots().length > 0));
  });

  // The import step arrives with everything ticked (three of them when more
  // than five were found), once per run of the guide.
  effect(() => {
    if (!isOnboardingOpen() || !onImportStep() || importSeeded()) return;
    untracked(() => {
      importSelection.set(defaultSelectionFor(unimportedBots()));
      importSeeded.set(true);
    });
  });

  // Fresh installs inherit the best ready harness when Pi is absent:
  // prefer signed-in featured, then signed-in, then featured, then any installed.
  // Replays and explicit clicks are the user's own choice and are never rewritten.
  effect(() => {
    if (!isOnboardingOpen() || onboardingCompleted() || agentChoiceTouched()) return;
    const list = availableAgents();
    if (!list.length || probing()) return;
    const current = preferredAgentId();
    const resolved = resolveFallbackAgent(list, current);
    if (resolved !== current) {
      untracked(() => {
        setPreferredAgentId(resolved);
        if (!stepEnginePick()) stepEnginePick.set(resolved);
      });
    }
  });

  const finish = (setupPersonalAgent: boolean, importBots = false) => {
    if (finishing()) return;
    finishing.set(true);
    const folder = workspaceFolder();
    const picked = personaPick() ?? onboardingPersonaValue();
    const chosen = importBots ? selectedImportBots() : [];
    const chosenPresets = selectedStarterPresets();
    const commit = () => {
      completeOnboarding();
      if (setupPersonalAgent) {
        // The daemon may be absent or still connecting; the guide never waits on it.
        void finishOnboardingPersona(picked).catch(() => undefined);
      }
      if (folder) void openWorkspace(folder).catch(() => undefined);
      // One failed import or preset is a toast, never a rollback of the others.
      if (chosen.length) void importDiscoveredBots(chosen).catch(() => undefined);
      if (chosenPresets.length) adoptStarterPresets(chosenPresets, picked);
    };
    // A finite handoff, not pretend loading. Reduced motion never waits.
    if (reduceMotion()) commit();
    else finishTimer = setTimeout(commit, 560);
  };

  const advance = () => {
    if (finishing()) return;
    if (step() < stepCount() - 1) {
      inputFocused.set(false);
      step.update((n) => n + 1);
    } else finish(true, onImportStep());
  };

  const back = () => {
    if (!finishing() && step() > 0) {
      inputFocused.set(false);
      step.update((n) => n - 1);
    }
  };

  effect(() => {
    if (!isOnboardingOpen()) return;
    const keyAdvance = () => {
      if (!inputFocused() && !languageMenuOpen()) advance();
    };
    // The covered shell may still own editor focus. Only the guide's own
    // fields suspend these shortcuts; focused controls retain native presses.
    cleanup(keymap.bind("enter", keyAdvance, { when: "always" }));
    cleanup(keymap.bind("space", keyAdvance, { when: "always" }));
    cleanup(keymap.bind("alt+left", () => { if (!inputFocused()) back(); }, { when: "always" }));
  });

  const copyInstallCommand = (agent: AgentHarnessStatus) => {
    const command = agent.installCommand;
    if (!command) return;
    void Clipboard.writeText(command).then(
      () => {
        if (isOnboardingOpen()) copiedInstallAgent.set(agent.id);
        toast("success", tf("{name} install command copied.", "{name} 安装命令已复制。", {"name": agent.name}));
      },
      () => toast("warning", tr("Could not copy the install command.", "无法复制安装命令。")),
    );
  };

  const checkingAgents = () => availableAgents().some((agent) => !agent.available && /checking/i.test(agent.statusText ?? ""));
  const probing = () => rescanning() || (checkingAgents() && !probePatient());
  const rescanAgents = async () => {
    if (rescanning()) return;
    rescanning.set(true);
    try { await refreshAgents(); }
    finally { rescanning.set(false); }
  };
  const installedCount = () => availableAgents().filter((agent) => agent.available).length;
  const agentTiles = () => {
    const all = availableAgents().filter((agent) => agent.category === "featured" || agent.available || agent.isCustom);
    return [...all].sort((a, b) => Number(b.available) - Number(a.available));
  };
  const fallbackInstallAgent = () => agentTiles().find((agent) => agent.installCommand) ?? availableAgents().find((agent) => agent.installCommand);

  const welcomeText = () => {
    const name = userDisplayName();
    return name ? tf("Welcome, {name}", "欢迎，{name}", {"name": name}) : tr("Welcome", "欢迎");
  };

  const stepName = () => {
    if (step() === 0) return tr("Welcome", "欢迎");
    if (step() === 1) return tr("Make pipi yours", "让 pipi 合你心意");
    if (step() === 2) return tr("Your coding agents", "你的编码智能体");
    if (onImportStep()) return tr("Bring your bots along", "发现你电脑上的已有 Bot");
    return tr("Meet your Super Agent", "认识你的 Super Agent");
  };

  const topBar = () => {
    const area = titleBarArea();
    const sheetInset = SHEET_INSET;
    return (
      <View
        testID="onboarding-titlebar"
        desktop={{ windowDrag: true }}
        class="relative shrink-0"
        style={{
          height: effectiveTitleBarBottom(),
          paddingTop: sheetInset,
          paddingLeft: Math.max(16, area.left + 12),
          paddingRight: Math.max(16, area.right + 12),
        }}
      >
        <View desktop={{ windowDrag: true }} class="absolute inset-x-0 top-0" style={{ height: sheetInset }} />
        <View class="flex-row items-center justify-between" style={{ height: TITLE_BAR_HEIGHT }}>
          <View class="h-7 max-w-64 justify-center px-1">
            <If when={step() > 0}>
              <Text testID="onboarding-welcome" class={`shrink truncate ${uiType("sm")} text-muted-foreground`}>{welcomeText()}</Text>
            </If>
          </View>
          <View desktop={{ windowDrag: false }} class="shrink-0">
            <BaseButton
              testID="onboarding-skip"
              disabled={finishing()}
              onPress={skipOnboarding}
              class={`${uiHeight(28)} items-center justify-center rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Skip", "跳过")}</Text>
            </BaseButton>
          </View>
        </View>
        <View
          testID="onboarding-steps"
          accessibilityLabel={tf("Step {step} of {total}: {name}", "第 {step} 步，共 {total} 步：{name}", { step: step() + 1, total: stepCount(), name: stepName() })}
          class="pointer-events-none absolute inset-x-0 items-center justify-center"
          style={{ top: sheetInset, height: TITLE_BAR_HEIGHT }}
        >
          <View class="flex-row items-center gap-1.5">
            {Array.from({ length: stepCount() }, (_, index) => (
              <View
                testID={index === step() ? "onboarding-step-active" : "onboarding-step-dot"}
                class={`size-1.5 rounded-full ${index === step() ? "bg-foreground/70" : "bg-foreground/15"}`}
                style={{ transitionProperty: reduceMotion() ? "none" : "all", transitionDuration: 240, transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" }}
              />
            ))}
          </View>
        </View>
      </View>
    );
  };

  const stepWelcome = () => (
    <StepFrame>
      <View testID="onboarding-welcome-content" class="w-full max-w-80 items-center pb-12">
        <Pip size={88} mood={welcomeMood()} still={reduceMotion()} coat={pipCoat()} />
        <Text testID="onboarding-greeting" class={`mt-5 text-center ${uiType("2xl")} font-medium tracking-[-0.02em] text-foreground`}>
          {tr("Welcome to pipi", "欢迎使用 pipi")}
        </Text>
        <View class="mt-8 w-full flex-row items-center justify-between gap-3">
          <Text class={`shrink ${uiType("base")} text-muted-foreground`}>{tr("Language", "语言")}</Text>
          <LanguageSelect testIDPrefix="onboarding-language" onOpenChange={(open) => languageMenuOpen.set(open)} />
        </View>
        {bottomBar(true)}
      </View>
    </StepFrame>
  );

  const appearanceTile = (value: Appearance, label: string) => {
    const selected = () => appearance() === value;
    return (
      <BaseButton
        testID={`onboarding-appearance-${value}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={label}
        onPress={() => setAppearance(value)}
        class={`w-25 items-center gap-2 rounded-xl corner-squircle border px-2 pt-2 pb-1.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <MiniWindow appearance={value} />
        <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label}</Text>
      </BaseButton>
    );
  };

  const coatTile = (id: CoatId) => {
    const selected = () => pipCoat() === id;
    const label = () => coatName(id);
    return (
      <BaseButton
        testID={`onboarding-coat-${id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={label()}
        onPress={() => {
          setPipCoat(id);
          stepCoatPick.set(id);
        }}
        class={`min-w-0 flex-1 items-center justify-center gap-1 rounded-lg corner-squircle border px-1 py-1.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <Pip size={34} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} />
        <Text class={`max-w-full truncate ${uiType("2xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label()}</Text>
      </BaseButton>
    );
  };

  const backdropTile = (preset?: WallpaperPreset) => {
    const selected = () => (preset ? wallpaper()?.kind === "shader" && wallpaper()?.preset === preset : !wallpaper());
    const label = () => (preset ? wallpaperPresetLabel(preset) : tr("Clean", "纯净"));
    return (
      <BaseButton
        testID={preset ? `onboarding-backdrop-${preset}` : "onboarding-backdrop-clean"}
        role="radio"
        selected={selected()}
        accessibilityLabel={label()}
        onPress={() => {
          if (preset) void setWallpaperPreset(preset);
          else void removeWallpaper();
        }}
        class={`min-w-0 flex-1 items-center gap-1.5 rounded-xl corner-squircle border px-1.5 pt-1.5 pb-1.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <View class="h-[42px] w-full overflow-hidden rounded-md corner-squircle border-[0.5px] border-hairline bg-sunken">
          <If
            when={preset}
            else={
              <View class="size-full items-center justify-center">
                <View class="h-px w-9 bg-foreground/10" />
              </View>
            }
          >
            {(id) => <WallpaperPresetPreview preset={id()} />}
          </If>
        </View>
        <Text class={`max-w-full truncate ${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label()}</Text>
      </BaseButton>
    );
  };

  const stepLook = () => (
    <StepFrame>
      <StepTitle title={tr("Make pipi yours", "让 pipi 合你心意")} lead={tr("These are easy to change later.", "之后随时可以调整。")} />
      <View testID="onboarding-look-preview" class="mt-3 flex-row items-center gap-3.5 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card/80 py-1.5 pl-3 pr-5 shadow-sheet dark:shadow-sheet-dark">
        <Pip size={54} coat={pipCoat()} mood="idle" still={reduceMotion()} />
        <View class="gap-0.5">
          <Text testID="onboarding-look-caption" class={`${uiType("sm")} text-muted-foreground`}>{coatDisplayName(pipCoat())}</Text>
        </View>
      </View>
      <Card class="mt-3">
        <View class="gap-2.5 px-5 py-3">
          <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Appearance", "外观")}</Text>
          <View class="flex-row gap-2">
            {appearanceTile("system", tr("System", "跟随系统"))}
            {appearanceTile("light", tr("Light", "浅色"))}
            {appearanceTile("dark", tr("Dark", "深色"))}
          </View>
        </View>
        <If when={DYNAMIC_WALLPAPER_ENABLED}>
          <View>
            <Rule />
            <View class="gap-2.5 px-5 py-3">
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Backdrop", "背景")}</Text>
              <View testID="onboarding-backdrop-row" class="w-full flex-row gap-2">
                {backdropTile()}
                {WALLPAPER_PRESETS.map((preset) => backdropTile(preset))}
              </View>
            </View>
          </View>
        </If>
        <Rule />
        <View class="gap-2.5 px-5 py-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class={`${uiType("sm")} font-medium text-foreground`}>Pip</Text>
            <Segmented
              compact
              label={tr("Mascot style", "形象风格")}
              value={coatStyle()}
              options={[
                { value: "modern", label: coatStyleName("modern") },
                { value: "classic", label: coatStyleName("classic") },
              ]}
              onChange={(next) => coatStyle.set(next)}
              testID="onboarding-coat-style"
              optionTestID={(value) => `onboarding-coat-style-${value}`}
            />
          </View>
          <View class="w-full gap-1.5">
            <Each of={chunkRows(coatsForStyle(coatStyle()), 7)} key={(_, index) => String(index)}>
              {(row) => (
                <View class="w-full flex-row gap-1.5">
                  <Each of={row()} key={(id) => id}>
                    {(id) => coatTile(id())}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </View>
      </Card>
    </StepFrame>
  );

  const agentTile = (agent: AgentHarnessStatus) => {
    const selected = () => preferredAgentId() === agent.id && agent.available;
    const ready = () => agent.available && !selected();
    const meta = () => formatAgentMeta(agent, backend().home());
    const status = () => copiedInstallAgent() === agent.id
      ? tr("Copied", "已复制")
      : probing() && !agent.available ? tr("Checking…", "检测中…") : meta().statusLabel;
    return (
      <BaseButton
        testID={`onboarding-agent-${agent.id}`}
        role={agent.available ? "radio" : "button"}
        selected={selected()}
        accessibilityLabel={agent.available ? agent.name : tf("Copy {name} install command", "复制 {name} 安装命令", { name: agent.name })}
        onPress={() => {
          if (agent.available) {
            agentChoiceTouched.set(true);
            setPreferredAgentId(agent.id);
            stepEnginePick.set(agent.id);
          }
          else copyInstallCommand(agent);
        }}
        class={`min-w-0 flex-1 flex-row items-center gap-2.5 rounded-xl corner-squircle border px-3 py-2 ${PRESS} ${FOCUS_RING} ${
          selected()
            ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark"
            : agent.available
              ? "border-success/35 bg-card hover:border-success/60"
              : "border-hairline bg-card/70 opacity-70 hover:border-hairline-hover hover:opacity-100"
        }`}
      >
        <AgentLogo id={agent.id} size={22} status={agent.available ? "ready" : "off"} />
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="w-full flex-row items-center justify-between gap-1.5">
            <Text class={`min-w-0 shrink truncate ${uiType("sm")} ${agent.available ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
            <If when={selected()}>
              <View
                testID="onboarding-agent-default-badge"
                class="shrink-0 rounded-full bg-brand-soft px-1.5 py-0.5"
              >
                <Text class={`${uiType("2xs")} font-medium text-brand-text`}>{tr("Default", "默认")}</Text>
              </View>
            </If>
            <If when={ready()}>
              <View
                testID={`onboarding-agent-ready-badge-${agent.id}`}
                class="shrink-0 flex-row items-center gap-0.5 rounded-full bg-success/12 px-1.5 py-0.5"
              >
                <Icon name="check" size={9} tone="success" />
                <Text class={`${uiType("2xs")} font-medium text-success`}>{tr("Ready", "已接入")}</Text>
              </View>
            </If>
          </View>
          <View class="max-w-full flex-row items-center gap-1">
            <If when={!agent.available}><Icon name={copiedInstallAgent() === agent.id ? "check" : "copy"} size={10} tone="subtle" /></If>
            <Text class={`shrink truncate ${uiType("2xs")} ${agent.available ? "text-muted-foreground" : "text-subtle"}`}>{status()}</Text>
          </View>
        </View>
      </BaseButton>
    );
  };

  const permissionTile = (mode: RuntimeMode) => {
    const selected = () => preferredRuntimeMode() === mode;
    const copy = runtimeModeText(mode);
    return (
      <BaseButton
        testID={`onboarding-mode-${mode}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={copy.label}
        onPress={() => updatePreferredRuntimeMode(mode)}
        class={`${uiHeight(32)} min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-md corner-squircle border-[0.5px] px-2 ${PRESS} ${FOCUS_RING} ${
          selected()
            ? "border-primary/45 bg-card shadow-field dark:border-primary/50 dark:bg-card dark:shadow-field-dark"
            : "border-transparent hover:bg-accent/70"
        }`}
      >
        <Icon name={runtimeModeIcon(mode)} size={14} tone={selected() ? "brand-text" : "muted-foreground"} />
        <Text class={`truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{copy.label}</Text>
      </BaseButton>
    );
  };

  const detectionSummary = () => {
    if (probing()) return tr("Checking your PATH…", "正在检测 PATH…");
    const count = installedCount();
    if (count > 1) {
      return tf(
        "All {count} ready to use · click one to set as default",
        "已自动接入全部 {count} 个智能体 · 点选其一作为默认",
        { count },
      );
    }
    if (count === 1) {
      return tr("1 agent ready · set as default", "已自动接入 1 个智能体 · 将作为默认引擎");
    }
    return tf("{count} agents found", "找到 {count} 个智能体", { count });
  };

  const stepAgents = () => {
    const missing = fallbackInstallAgent();
    return (
      <StepFrame>
        <StepTitle title={tr("Your coding agents", "你的编码智能体")} lead={tr("Already at home in your terminal. Now, at home here.", "终端里熟悉的伙伴，现在也在这里。")} />
        <Card class="mt-5">
          <View class="gap-4 px-5 py-5">
            <View class="flex-row items-center justify-between gap-3">
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <Icon name={probing() ? "clock" : installedCount() > 0 ? "check" : "terminal"} size={14} tone={installedCount() > 0 ? "success" : "subtle"} />
                <Text testID="onboarding-detection-summary" class={`shrink ${uiType("sm")} ${installedCount() > 0 && !probing() ? "text-foreground" : "text-muted-foreground"}`}>
                  {detectionSummary()}
                </Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-1.5">
                <If when={!probing() && installedCount() === 0 && !!missing}>
                  <BaseButton
                    testID="onboarding-copy-install"
                    onPress={() => missing && copyInstallCommand(missing)}
                    class={`h-7 flex-row items-center justify-center gap-1.5 rounded-full bg-secondary px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-secondary/80`}
                  >
                    <Icon name="copy" size={12} tone="muted-foreground" />
                    <Text class={`${uiType("xs")} text-secondary-foreground`}>{tr("Copy install command", "复制安装命令")}</Text>
                  </BaseButton>
                </If>
                <BaseButton testID="onboarding-rescan" disabled={probing()} onPress={() => void rescanAgents()} class={`h-7 flex-row items-center gap-1.5 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}>
                  <Icon name="refresh" size={12} tone="muted-foreground" />
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Check again", "重新检测")}</Text>
                </BaseButton>
              </View>
            </View>
            <View class="w-full gap-2">
              {chunkRows(agentTiles(), 3).map((row) => (
                <View class="w-full flex-row gap-2">
                  {row.map(agentTile)}
                  {Array.from({ length: 3 - row.length }, () => (
                    <View class="min-w-0 flex-1 border border-transparent px-3" />
                  ))}
                </View>
              ))}
            </View>
            <View testID="onboarding-agent-status" class="h-5 flex-row items-center justify-center gap-2 overflow-hidden">
              <If when={!!copiedInstallAgent()}>
                <Text testID="onboarding-install-help" class={`max-w-full truncate text-center ${uiType("xs")} text-brand-text`}>
                  {tr("Paste it in your terminal, finish setup, then check again.", "在终端中粘贴并完成安装，再回来重新检测。")}
                </Text>
              </If>
              <If when={!copiedInstallAgent() && !probing() && installedCount() === 0 && !!missing}>
                <Text class={`max-w-full truncate text-center ${uiType("sm")} text-muted-foreground`}>
                  {tr("No coding agent found yet. Install one now, or continue and set it up later.", "还没有检测到编码智能体。可以现在安装，也可以稍后再设置。")}
                </Text>
              </If>
            </View>
          </View>
          <Rule />
          <View class="gap-3 px-5 py-4">
            <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Permission mode", "运行权限")}</Text>
            <View
              testID="onboarding-mode-segmented"
              class="w-full flex-row items-center gap-0.5 rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/70 p-0.5 dark:bg-background/40"
            >
              {RUNTIME_MODES.map(permissionTile)}
            </View>
            <Text class={`${uiType("sm")} text-subtle`}>{runtimeModeText(preferredRuntimeMode()).hint}</Text>
          </View>
        </Card>
      </StepFrame>
    );
  };

  const starterSquadCardWidth = (count: number) => {
    const footerWidth = Math.max(0, windowSize().width - 64);
    const labelAndGaps = 44 + count * 8;
    return Math.min(176, Math.max(118, Math.floor((footerWidth - labelAndGaps) / Math.max(1, count))));
  };
  const starterPresetCard = (preset: PresetDefinition) => {
    const selected = () => starterPresetEnabled(preset.id);
    return (
      <BaseButton
        testID={`onboarding-squad-${preset.id}`}
        role="checkbox"
        selected={selected()}
        accessibilityLabel={`${preset.shortName()} — ${preset.tagline()}`}
        onPress={() => toggleStarterPreset(preset.id)}
        style={{ width: starterSquadCardWidth(starterPresets().length) }}
        class={`h-12 shrink-0 flex-row items-center gap-2 rounded-xl corner-squircle border px-2 text-left ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary/45 bg-brand-soft/40" : "border-hairline bg-card/90 hover:border-hairline-hover"
        }`}
      >
        <View class="size-7 shrink-0 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-sunken">
          <PersonaAvatar coat={preset.preferredCoat} size={28} mood={selected() ? "happy" : "idle"} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate ${uiType("xs")} font-medium text-foreground`}>{preset.shortName()}</Text>
          <Text class={`truncate ${uiType("2xs")} text-muted-foreground`}>{preset.tagline()}</Text>
        </View>
        <Icon name={selected() ? "check" : "plus"} size={12} tone={selected() ? "brand" : "subtle"} class="shrink-0" />
      </BaseButton>
    );
  };

  const starterSquadStrip = () => {
    const presets = starterPresets();
    if (!presets.length || step() !== stepCount() - 1) return null;
    return (
      <Scroll horizontal testID="onboarding-starter-squad" class="max-w-full overflow-hidden" contentClass="flex-row items-center justify-center gap-2 px-1">
        <View class="shrink-0 flex-row items-center gap-1">
          <Text class={`${uiType("2xs")} font-medium text-subtle`}>{tr("Optional", "可选")}</Text>
        </View>
        {presets.map(starterPresetCard)}
      </Scroll>
    );
  };

  const stepPersona = () => (
    <StepFrame>
      <StepTitle
        title={tr("Meet your Super Agent", "认识你的 Super Agent")}
        lead={tr("Stays with you across projects and coordinates coding sessions.", "跨项目陪你协作，并替你协调各个编码会话。")}
      />
      <View class="mt-5 w-full items-center">
        <OnboardingPersonaStep
          active={() => isOnboardingOpen()}
          folder={() => workspaceFolder()}
          onFolderChange={(folder) => workspaceFolder.set(folder)}
          seedCoat={() => stepCoatPick()}
          seedEngine={() => stepEnginePick()}
          onChange={(value) => {
            personaPick.set(value);
            if (stepCoatPick() && value.coat !== stepCoatPick()) stepCoatPick.set(undefined);
            if (stepEnginePick() && value.agentId !== stepEnginePick()) stepEnginePick.set(undefined);
          }}
          onInputFocusChange={(focused) => inputFocused.set(focused)}
        />
      </View>
    </StepFrame>
  );

  const stepImport = () => (
    <StepFrame>
      <StepTitle
        title={tr("Bring your bots along", "发现你电脑上的已有 Bot")}
        lead={tr(
          "They join as Super Agents of their own. Your Pip stays exactly as it is.",
          "它们会作为新的 Super Agent 加入侧边栏，你的默认 Pip 保持不变。",
        )}
      />
      <Card class="mt-7">
        <View class="w-full p-3">
          <BotImportList
            bots={unimportedBots}
            selected={importSelection}
            onSelectionChange={(keys) => importSelection.set(keys)}
            scanning={botsScanning}
            scanned={botsScanned}
            coats={() => coatsForBots(unimportedBots())}
            testIDPrefix="onboarding-import"
          />
        </View>
      </Card>
    </StepFrame>
  );

  const stepBody = () => {
    if (step() === 0) return stepWelcome();
    if (step() === 1) return stepLook();
    if (step() === 2) return stepAgents();
    if (onImportStep()) return stepImport();
    return stepPersona();
  };

  const mainActionLabel = () => {
    const presetCount = selectedStarterPresets().length;
    if (onImportStep()) {
      const count = selectedImportBots().length;
      if (count > 0 && presetCount > 0) return tf("Import {count} and create {presets}", "导入 {count} 个、新建 {presets} 个并开始", { count, presets: presetCount });
      if (count > 0) return tf("Import {count} and start", "导入 {count} 个并开始使用", { count });
      if (presetCount > 0) return tf("Create {count} and start", "新建 {count} 个并开始", { count: presetCount });
      return tr("Start using pipi", "开始使用 pipi");
    }
    if (step() === stepCount() - 1) {
      return presetCount > 0
        ? tf("Create {count} and start", "新建 {count} 个并开始", { count: presetCount })
        : tr("Start using pipi", "开始使用 pipi");
    }
    if (step() === 2 && !probing() && installedCount() === 0) return tr("Set up later", "稍后设置");
    return tr("Continue", "继续");
  };

  const bottomBar = (inline = false) => (
    <View class={`${inline ? "mt-7" : onImportStep() ? "h-32 px-8" : "h-28 px-8"} shrink-0 items-center justify-center gap-1.5 ${finishing() ? "opacity-0 pointer-events-none" : ""}`}>
      {!inline ? starterSquadStrip() : null}
      <View class="flex-row items-center justify-center gap-3">
        <View class="size-9 shrink-0 items-center justify-center">
          <If when={step() > 0}>
            <BaseButton
              testID="onboarding-back"
              accessibilityLabel={tr("Back", "返回")}
              onPress={back}
              class={`size-9 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Icon name="arrowLeft" size={15} tone="muted-foreground" />
            </BaseButton>
          </If>
        </View>
        <BaseButton
          testID="onboarding-continue"
          onPress={advance}
          disabled={finishing()}
          class={`${uiHeight(36)} min-w-36 flex-row items-center justify-center gap-3 rounded-lg corner-squircle bg-primary px-5 ${PRESS} ${FOCUS_RING} hover:bg-primary/90 active:bg-primary/80`}
        >
          <Text class={`${uiType("base")} font-medium text-primary-foreground`}>{mainActionLabel()}</Text>
          <Icon name="arrowRight" size={14} tone="brand-foreground" />
        </BaseButton>
        <View class="size-9 shrink-0" />
      </View>
      <If when={onImportStep()}>
        <BaseButton
          testID="onboarding-import-not-now"
          onPress={() => finish(true)}
          class={`rounded-full px-2 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Text class={`${uiType("2xs")} text-subtle`}>{tr("Not now, just start", "暂不导入，直接开始")}</Text>
        </BaseButton>
      </If>
    </View>
  );

  return (
    <If when={mounted()}>
      <View
        testID="onboarding-root"
        class={`absolute inset-0 z-50 bg-background ${isOnboardingOpen() ? "" : "pointer-events-none"}`}
        style={{ opacity: overlayOpacity }}
      >
        <WallpaperUnderlay />
        <View class="flex-1">
          {topBar()}
          <View class="min-h-0 flex-1">
            <Scroll class="flex-1" contentClass={`min-h-full w-full items-center justify-center px-8 ${step() === 3 ? "py-2" : "py-4"}`}>
              <View class={`w-full items-center ${step() === 3 ? "max-w-192 py-2" : "max-w-160 py-4"}`}>
                <If when={finishing()} else={stepBody}>
                  <StepFrame>
                    <View testID="onboarding-farewell" class="items-center gap-6">
                      <Pip size={112} coat={personaPick()?.coat ?? pipCoat()} mood="happy" still={reduceMotion()} />
                      <Text class={`text-center ${uiType("2xl")} font-medium tracking-[-0.02em] text-foreground`}>{tr("Make something wonderful.", "去创造一点了不起。")}</Text>
                    </View>
                  </StepFrame>
                </If>
              </View>
            </Scroll>
          </View>
          <If when={step() > 0}>{bottomBar()}</If>
        </View>
      </View>
    </If>
  );
}
