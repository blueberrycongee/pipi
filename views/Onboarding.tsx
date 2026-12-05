import type { JSX } from "nsh";
import { cleanup, Clipboard, colorScheme, createAnimatedValue, createMotion, effect, keymap, reduceMotion, Scroll, Shader, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { AgentHarnessStatus, RuntimeMode } from "../agents/types";
import { activeLanguage, formatAgentMeta, getLangMeta, runtimeModeIcon, runtimeModeText, SUPPORTED_LANGUAGES, tr, tf } from "../lib/i18n";
import { SHEET_INSET, TITLE_BAR_HEIGHT, titleBarArea } from "../lib/layout";
import { userDisplayName } from "../lib/user-name";
import {
  DYNAMIC_WALLPAPER_ENABLED,
  WALLPAPER_PRESET_META,
  WALLPAPER_PRESET_SHADERS,
  WALLPAPER_PRESETS,
  wallpaperPresetUniforms,
  type WallpaperPreset,
} from "../lib/wallpaper";
import { COAT_IDS, COATS, type CoatId } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import type { Mood } from "../mascot/Pip";
import {
  availableAgents,
  openWorkspace,
  removeWallpaper,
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
  language,
  pipCoat,
  preferredAgentId,
  preferredRuntimeMode,
  onboardingCompleted,
  setAppearance,
  setLanguage,
  setPipCoat,
  setPreferredAgentId,
  wallpaper,
  type Appearance,
  type Language,
} from "../store/prefs";
import { AgentLogo } from "../ui/AgentLogo";
import { Icon } from "../ui/Icon";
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
import type { PersonaFormValue } from "./PersonaForm";
import { WallpaperUnderlay } from "./Wallpaper";
import themeJson from "../theme.json";

const BASE_STEP_COUNT = 4;
const GREETINGS = SUPPORTED_LANGUAGES.map((item) => item.greeting);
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
    <View class="h-[52px] w-20 flex-row overflow-hidden rounded-md corner-squircle border-[0.5px] border-hairline bg-card">
      <If when={props.appearance === "system"} else={surface(props.appearance === "dark" ? "dark" : "light")}>
        <View class="min-w-0 flex-1 flex-row">
          {surface("light")}
          {surface("dark")}
        </View>
      </If>
    </View>
  );
}

function StepFrame(props: { children: JSX.Element }) {
  const motion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [6, 0] },
      duration: 180,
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
      <Text class={`text-center ${uiType("3xl")} font-semibold tracking-[-0.02em] text-foreground`}>{props.title}</Text>
      <Text class={`max-w-108 text-center ${uiType("md")} leading-relaxed text-muted-foreground`}>{props.lead}</Text>
    </View>
  );
}

function Card(props: { children: JSX.Element; class?: string }) {
  return (
    <View class={`w-full max-w-160 overflow-hidden rounded-2xl corner-squircle border-[0.5px] border-hairline bg-sunken ${props.class ?? ""}`}>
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
  const workspaceFolder = signal<string | undefined>(undefined);
  const personaPick = signal<PersonaFormValue | undefined>(undefined);
  const stepCoatPick = signal<CoatId | undefined>(undefined);
  const stepEnginePick = signal<string | undefined>(undefined);
  const agentChoiceTouched = signal(false);
  const probePatient = signal(false);
  const finishing = signal(false);
  const greetingIndex = signal(0);
  const pinnedGreeting = signal<string | undefined>(undefined);
  const greetingOpacity = createAnimatedValue(1);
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

  const initiallyOpen = untracked(isOnboardingOpen);
  const mounted = signal(initiallyOpen);
  const overlayOpacity = createAnimatedValue(initiallyOpen ? 1 : 0);
  let wasOpen = initiallyOpen;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const open = isOnboardingOpen();
    if (open === wasOpen) return;
    wasOpen = open;
    untracked(() => {
      clearTimeout(exitTimer);
      void overlayOpacity.stop();
      if (open) {
        step.set(0);
        probePatient.set(false);
        finishing.set(false);
        inputFocused.set(false);
        workspaceFolder.set(undefined);
        personaPick.set(undefined);
        stepCoatPick.set(undefined);
        stepEnginePick.set(undefined);
        resetOnboardingPersonaValue();
        importStepLock.set(undefined);
        importSelection.set([]);
        importSeeded.set(false);
        agentChoiceTouched.set(false);
        greetingIndex.set(0);
        pinnedGreeting.set(undefined);
        greetingOpacity.set(1);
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

  // The greeting cycle is a cross-fade driven by two cheap timeouts; reduced motion freezes it.
  effect(() => {
    if (!isOnboardingOpen() || step() !== 0 || reduceMotion() || language() !== "system") return;
    let swapTimer: ReturnType<typeof setTimeout> | undefined;
    let restTimer: ReturnType<typeof setTimeout> | undefined;
    const cycle = () => {
      void greetingOpacity.timing(0, { duration: 150, easing: EASING.exit });
      swapTimer = setTimeout(() => {
        greetingIndex.update((n) => (n + 1) % GREETINGS.length);
        void greetingOpacity.timing(1, { duration: 170, easing: EASING.entrance });
        restTimer = setTimeout(cycle, 2100);
      }, 155);
    };
    restTimer = setTimeout(cycle, 2100);
    cleanup(() => {
      clearTimeout(swapTimer);
      clearTimeout(restTimer);
    });
  });

  // Picking a language pins the large greeting to that language; System resumes the carousel.
  effect(() => {
    if (!isOnboardingOpen() || step() !== 0) return;
    const pref = language();
    const target = pref === "system" ? undefined : getLangMeta(pref).greeting;
    if (target === untracked(pinnedGreeting)) return;
    if (reduceMotion()) {
      pinnedGreeting.set(target);
      greetingOpacity.set(1);
      return;
    }
    let swapTimer: ReturnType<typeof setTimeout> | undefined;
    void greetingOpacity.stop();
    void greetingOpacity.timing(0, { duration: 130, easing: EASING.exit });
    swapTimer = setTimeout(() => {
      pinnedGreeting.set(target);
      void greetingOpacity.timing(1, { duration: 160, easing: EASING.entrance });
    }, 135);
    cleanup(() => clearTimeout(swapTimer));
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

  // Fresh installs inherit the first genuinely installed harness when Pi is absent.
  // Replays and explicit clicks are the user's own choice and are never rewritten.
  effect(() => {
    if (!isOnboardingOpen() || onboardingCompleted() || agentChoiceTouched()) return;
    const list = availableAgents();
    if (!list.length || probing()) return;
    const preferred = list.find((agent) => agent.id === preferredAgentId());
    if (preferred?.available) return;
    const first = list.find((agent) => agent.available && agent.category === "featured") ?? list.find((agent) => agent.available);
    if (first) untracked(() => setPreferredAgentId(first.id));
  });

  const finish = (setupPersonalAgent: boolean, importBots = false) => {
    if (finishing()) return;
    finishing.set(true);
    const folder = workspaceFolder();
    const picked = personaPick() ?? onboardingPersonaValue();
    const chosen = importBots ? selectedImportBots() : [];
    completeOnboarding();
    if (setupPersonalAgent) {
      // The daemon may be absent or still connecting; the guide never waits on it.
      void finishOnboardingPersona(picked).catch(() => undefined);
    }
    if (folder) void openWorkspace(folder).catch(() => undefined);
    // The bots land behind the window that just opened: one quiet write each,
    // and a single failure is a toast, never a rollback of the others.
    if (chosen.length) void importDiscoveredBots(chosen).catch(() => undefined);
  };

  const advance = () => {
    if (finishing()) return;
    if (step() < stepCount() - 1) {
      inputFocused.set(false);
      step.update((n) => n + 1);
    } else finish(true, onImportStep());
  };

  const back = () => {
    if (step() > 0) {
      inputFocused.set(false);
      step.update((n) => n - 1);
    }
  };

  effect(() => {
    if (!isOnboardingOpen()) return;
    const keyAdvance = () => {
      if (!inputFocused()) advance();
    };
    cleanup(keymap.bind("enter", keyAdvance, { when: "always" }));
    cleanup(keymap.bind("space", keyAdvance, { when: "always" }));
  });

  const copyInstallCommand = (agent: AgentHarnessStatus) => {
    const command = agent.installCommand;
    if (!command) return;
    void Clipboard.writeText(command).then(
      () => toast("success", tf("{name} install command copied.", "{name} 安装命令已复制。", {"name": agent.name})),
      () => toast("warning", tr("Could not copy the install command.", "无法复制安装命令。")),
    );
  };

  const checkingAgents = () => availableAgents().some((agent) => !agent.available && /checking/i.test(agent.statusText ?? ""));
  const probing = () => checkingAgents() && !probePatient();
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

  const topBar = () => {
    const area = titleBarArea();
    const sheetInset = wallpaper() ? 0 : SHEET_INSET;
    return (
      <View
        testID="onboarding-titlebar"
        desktop={{ windowDrag: true }}
        class="relative shrink-0"
        style={{
          height: TITLE_BAR_HEIGHT + sheetInset,
          paddingTop: sheetInset,
          paddingLeft: Math.max(16, area.left + 12),
          paddingRight: Math.max(16, area.right + 12),
        }}
      >
        <View desktop={{ windowDrag: true }} class="absolute inset-x-0 top-0" style={{ height: sheetInset }} />
        <View class="flex-row items-center justify-between" style={{ height: TITLE_BAR_HEIGHT }}>
          <View class="h-7 max-w-64 flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card px-2.5">
            <Pip size={15} still />
            <Text testID="onboarding-welcome" class={`shrink truncate ${uiType("sm")} text-muted-foreground`}>{welcomeText()}</Text>
          </View>
          <BaseButton
            testID="onboarding-skip"
            onPress={skipOnboarding}
            class={`${uiHeight(28)} items-center justify-center rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Skip", "跳过")}</Text>
          </BaseButton>
        </View>
        <View
          testID="onboarding-steps"
          class="pointer-events-none absolute inset-x-0 bottom-0 items-center justify-center"
          style={{ height: TITLE_BAR_HEIGHT }}
        >
          <View class="flex-row items-center gap-1.5">
            {Array.from({ length: stepCount() }, (_, index) => (
              <View
                testID={index === step() ? "onboarding-step-active" : "onboarding-step-dot"}
                class={`h-1.5 rounded-full ${index === step() ? "w-4 bg-primary" : "w-1.5 bg-foreground/15"}`}
              />
            ))}
          </View>
        </View>
      </View>
    );
  };

  const systemLanguageButton = () => {
    const selected = () => language() === "system";
    return (
      <BaseButton
        testID="onboarding-language-system"
        role="radio"
        selected={selected()}
        accessibilityLabel={tr("System", "跟随系统")}
        onPress={() => setLanguage("system")}
        class={`h-11 flex-row items-center justify-between rounded-xl corner-squircle border px-4 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <Text class={`${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{tr("System", "跟随系统")}</Text>
        <Text class={`${uiType("xs")} text-subtle`}>
          {tf("Auto · {lang}", "自动 · {lang}", { lang: getLangMeta(activeLanguage()).nativeName })}
        </Text>
      </BaseButton>
    );
  };

  const languageButton = (item: (typeof SUPPORTED_LANGUAGES)[number]) => {
    const selected = () => language() === item.id;
    return (
      <BaseButton
        testID={`onboarding-language-${item.id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={item.nativeName}
        onPress={() => setLanguage(item.id)}
        class={`min-h-12 w-31 items-center justify-center rounded-xl corner-squircle border px-2 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <Text class={`max-w-full truncate text-center ${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{item.nativeName}</Text>
      </BaseButton>
    );
  };

  const stepWelcome = () => (
    <StepFrame>
      <View class="items-center pt-3">
        <Pip size={88} mood={welcomeMood()} still={reduceMotion()} />
        <View class="mt-5 min-h-10 items-center justify-center" style={{ opacity: greetingOpacity }}>
          <Text testID="onboarding-greeting" class={`${uiType("3xl")} font-semibold tracking-[-0.02em] text-foreground`}>
            {pinnedGreeting() ?? GREETINGS[greetingIndex()]}
          </Text>
        </View>
        <Text class={`mt-2.5 ${uiType("md")} text-muted-foreground`}>{tr("Choose your language", "选择你的语言")}</Text>
        <View class="mt-6 w-full max-w-130 gap-2">
          {systemLanguageButton()}
          <View class="flex-row flex-wrap justify-center gap-2">
            {SUPPORTED_LANGUAGES.map(languageButton)}
          </View>
        </View>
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
    const label = () => tr(COATS[id].name.en, COATS[id].name.zh);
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
    const label = () => (preset ? tr(WALLPAPER_PRESET_META[preset].en, WALLPAPER_PRESET_META[preset].zh) : tr("Clean", "纯净"));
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
        class={`w-25 items-center gap-2 rounded-xl corner-squircle border px-2 pt-2 pb-1.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <View class="h-[52px] w-20 overflow-hidden rounded-md corner-squircle border-[0.5px] border-hairline bg-sunken">
          <If
            when={preset}
            else={
              <View class="size-full items-center justify-center">
                <View class="h-px w-9 bg-foreground/10" />
              </View>
            }
          >
            {(id) => (
              <View class="absolute" style={{ width: 176, height: 114, left: -105, top: -6 }}>
                <Shader
                  source={WALLPAPER_PRESET_SHADERS[id()]}
                  uniforms={{ ...wallpaperPresetUniforms(colorScheme() === "dark", 0), unit: 0.7 }}
                  paused
                  class="absolute inset-0"
                />
              </View>
            )}
          </If>
        </View>
        <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label()}</Text>
      </BaseButton>
    );
  };

  const stepLook = () => (
    <StepFrame>
      <StepTitle title={tr("Make pipi yours", "让 pipi 合你心意")} lead={tr("These are easy to change later.", "之后随时可以调整。")} />
      <Card class="mt-7">
        <If
          when={DYNAMIC_WALLPAPER_ENABLED}
          else={
            <View class="items-center gap-4 px-5 py-5">
              <Text class={`self-start ${uiType("sm")} font-medium text-foreground`}>{tr("Appearance", "外观")}</Text>
              <View class="flex-row justify-center gap-2">
                {appearanceTile("system", tr("System", "跟随系统"))}
                {appearanceTile("light", tr("Light", "浅色"))}
                {appearanceTile("dark", tr("Dark", "深色"))}
              </View>
            </View>
          }
        >
          <View class="flex-row">
            <View class="w-[58%] gap-4 px-5 py-5">
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Appearance", "外观")}</Text>
              <View class="flex-row gap-2">
                {appearanceTile("system", tr("System", "跟随系统"))}
                {appearanceTile("light", tr("Light", "浅色"))}
                {appearanceTile("dark", tr("Dark", "深色"))}
              </View>
            </View>
            <View class="w-px self-stretch bg-border" />
            <View class="w-[42%] gap-4 px-5 py-5">
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Backdrop", "背景")}</Text>
              <View class="flex-row gap-2">
                {backdropTile()}
                {WALLPAPER_PRESETS.map((preset) => backdropTile(preset))}
              </View>
            </View>
          </View>
        </If>
        <Rule />
        <View class="gap-4 px-5 py-5">
          <Text class={`${uiType("sm")} font-medium text-foreground`}>Pip</Text>
          <View class="w-full gap-1.5">
            {chunkRows(COAT_IDS, 7).map((row) => (
              <View class="w-full flex-row gap-1.5">
                {row.map(coatTile)}
              </View>
            ))}
          </View>
        </View>
      </Card>
    </StepFrame>
  );

  const agentTile = (agent: AgentHarnessStatus) => {
    const selected = () => preferredAgentId() === agent.id && agent.available;
    const meta = () => formatAgentMeta(agent, backend().home());
    const status = () => (probing() && !agent.available ? tr("Checking…", "检测中…") : meta().statusLabel);
    return (
      <BaseButton
        testID={`onboarding-agent-${agent.id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={agent.name}
        onPress={() => {
          if (agent.available) {
            agentChoiceTouched.set(true);
            setPreferredAgentId(agent.id);
            stepEnginePick.set(agent.id);
          }
          else copyInstallCommand(agent);
        }}
        class={`min-w-0 flex-1 items-center justify-center gap-1 rounded-xl corner-squircle border px-3 py-3 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        } ${agent.available ? "" : "opacity-55"}`}
      >
        <AgentLogo id={agent.id} size={30} status={agent.available ? "ready" : "off"} />
        <Text class={`max-w-full truncate ${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-foreground"}`}>{agent.name}</Text>
        <Text class={`max-w-full truncate ${uiType("2xs")} text-subtle`}>{status()}</Text>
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

  const stepAgents = () => {
    const missing = fallbackInstallAgent();
    return (
      <StepFrame>
        <StepTitle title={tr("Your coding agents", "你的编码智能体")} lead={tr("pipi drives the tools you already have.", "pipi 会驱动你已经安装的工具。")} />
        <Card class="mt-7">
          <View class="gap-4 px-5 py-5">
            <View class="w-full gap-2">
              {chunkRows(agentTiles(), 3).map((row) => (
                <View class="w-full flex-row gap-2">
                  {row.map(agentTile)}
                  {Array.from({ length: 3 - row.length }, () => (
                    <View class="min-w-0 flex-1" />
                  ))}
                </View>
              ))}
            </View>
            <View testID="onboarding-agent-status" class="h-20 items-center justify-center">
              <If when={agentTiles().some((agent) => !agent.available) && installedCount() > 0}>
                <Text class={`text-center ${uiType("xs")} text-subtle`}>
                  {tr("Click an uninstalled agent to copy its install command.", "点击未安装的智能体可复制安装命令。")}
                </Text>
              </If>
              <If when={probing()}>
                <View class="flex-row items-center justify-center gap-2">
                  <Icon name="clock" size={13} tone="subtle" />
                  <Text class={`${uiType("sm")} text-subtle`}>{tr("Checking your PATH…", "正在检测 PATH…")}</Text>
                </View>
              </If>
              <If when={!probing() && installedCount() === 0 && !!missing}>
                <View class="items-center gap-2">
                  <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
                    {tr("No coding agent found yet. Install one now, or continue and set it up later.", "还没有检测到编码智能体。可以现在安装，也可以稍后再设置。")}
                  </Text>
                  <BaseButton
                    testID="onboarding-copy-install"
                    onPress={() => missing && copyInstallCommand(missing)}
                    class={`${uiHeight(28)} flex-row items-center justify-center gap-1.5 rounded-full bg-secondary px-3 ${PRESS} ${FOCUS_RING} hover:bg-secondary/80`}
                  >
                    <Icon name="copy" size={13} tone="muted-foreground" />
                    <Text class={`${uiType("sm")} text-secondary-foreground`}>{tr("Copy install command", "复制安装命令")}</Text>
                  </BaseButton>
                </View>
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
    if (onImportStep()) {
      const count = selectedImportBots().length;
      return count > 0
        ? tf("Import {count} and start", "导入 {count} 个并开始使用", { count })
        : tr("Start using pipi", "开始使用 pipi");
    }
    return step() === stepCount() - 1 ? tr("Start using pipi", "开始使用 pipi") : tr("Continue", "继续");
  };

  const bottomBar = () => (
    <View class="h-20 shrink-0 items-center justify-center gap-0.5 px-8">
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
          class={`${uiHeight(36)} flex-row items-center justify-center gap-2 rounded-full bg-primary px-5 ${PRESS} ${FOCUS_RING} hover:bg-primary/90 active:bg-primary/80`}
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
              <View class={`w-full items-center ${step() === 3 ? "max-w-192 py-2" : "max-w-160 py-4"}`}>{stepBody()}</View>
            </Scroll>
          </View>
          {bottomBar()}
        </View>
      </View>
    </If>
  );
}
