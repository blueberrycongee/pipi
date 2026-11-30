import type { JSX } from "nsh";
import {
  cleanup,
  Clipboard,
  colorScheme,
  createAnimatedValue,
  createMotion,
  effect,
  keymap,
  reduceMotion,
  Scroll,
  Shader,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { AgentHarnessStatus, RuntimeMode } from "../agents/types";
import { basename, tildePath } from "../lib/format";
import { activeLanguage, formatAgentMeta, runtimeModeIcon, runtimeModeText, tr } from "../lib/i18n";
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
  ensurePersonalAgent,
  openWorkspace,
  personalAgents,
  removeWallpaper,
  renamePersonalAgent,
  setPersonalAgentCoat,
  setWallpaperPreset,
  toast,
  updatePreferredRuntimeMode,
} from "../store/app";
import { backend } from "../store/backend";
import { completeOnboarding, isOnboardingOpen, skipOnboarding } from "../store/onboarding";
import {
  appearance,
  language,
  pipCoat,
  preferredAgentId,
  preferredRuntimeMode,
  onboardingCompleted,
  rememberPersonaChoice,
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
import { PersonaAvatar } from "./PersonaAvatar";
import { WallpaperUnderlay } from "./Wallpaper";
import themeJson from "../theme.json";

const STEP_COUNT = 4;
const GREETINGS = ["Hello", "你好", "こんにちは", "Bonjour", "Hallo", "안녕하세요"] as const;
const RUNTIME_MODES: RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

interface LanguageChoice {
  id: Language;
  nativeLabel: () => string;
}

/** The catalog is deliberately data-driven: a future language is one entry, not a new control. */
const LANGUAGE_CATALOG: readonly LanguageChoice[] = [
  { id: "system", nativeLabel: () => tr("System", "跟随系统") },
  { id: "en", nativeLabel: () => "English" },
  { id: "zh", nativeLabel: () => "简体中文" },
];

const ROLE_PRESETS = [
  { id: "general", label: () => tr("General", "全能"), description: () => tr("A warm all-round assistant who knows how I work.", "温暖全能的助手，懂我的工作方式。") },
  { id: "coding", label: () => tr("Coding", "编码"), description: () => tr("A pragmatic pair programmer who knows my projects.", "务实的结对程序员，熟悉我的项目。") },
  { id: "design", label: () => tr("Design", "设计"), description: () => tr("A restrained design critic with a sharp eye.", "克制敏锐的设计伙伴，注重细节。") },
  { id: "writing", label: () => tr("Writing", "写作"), description: () => tr("A careful writing companion for clear ideas.", "细心的写作伙伴，帮我表达清楚。") },
  { id: "research", label: () => tr("Research", "调研"), description: () => tr("A patient researcher who gathers and synthesizes.", "耐心的调研助手，擅长收集和归纳。") },
] as const;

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

/** The first-run guide: a full, opaque surface over the shell, never dependent on backdrop blur. */
export function Onboarding() {
  const step = signal(0);
  const inputFocused = signal(false);
  const workspaceFolder = signal<string | undefined>(undefined);
  const personaName = signal("Pip");
  const personaDescription = signal("");
  const personaEngineOverride = signal<string | undefined>(undefined);
  const agentChoiceTouched = signal(false);
  const personaEngine = () => personaEngineOverride() ?? preferredAgentId();
  const probePatient = signal(false);
  const finishing = signal(false);
  const greetingIndex = signal(0);
  const greetingOpacity = createAnimatedValue(1);
  const welcomeMood = signal<Mood>("sleep");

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
        personaEngineOverride.set(undefined);
        agentChoiceTouched.set(false);
        greetingIndex.set(0);
        greetingOpacity.set(1);
        welcomeMood.set(reduceMotion() ? "idle" : "sleep");
        const existing = personalAgents().find((persona) => (persona.personaId ?? "default") === "default");
        personaName.set(existing?.title || "Pip");
        personaDescription.set(existing?.description ?? "");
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
    if (!isOnboardingOpen() || step() !== 0 || reduceMotion()) return;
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

  effect(() => {
    if (!isOnboardingOpen()) return;
    const timer = setTimeout(() => probePatient.set(true), 3200);
    cleanup(() => clearTimeout(timer));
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

  const finish = (setupPersonalAgent: boolean) => {
    if (finishing()) return;
    finishing.set(true);
    const folder = workspaceFolder();
    const name = personaName().replace(/\s+/g, " ").trim() || "Pip";
    const description = personaDescription().trim();
    const engine = personaEngine() || preferredAgentId();
    completeOnboarding();
    if (setupPersonalAgent) {
      rememberPersonaChoice("default", { agentId: engine });
      // The daemon may be absent or still connecting; the guide never waits on it.
      void ensurePersonalAgent("default", {
        name,
        description: description || undefined,
        coat: pipCoat(),
        agentId: engine,
      })
        .then((sessionId) => {
          if (!sessionId) return;
          // Boot can have auto-started the default Pip while the guide was open:
          // adopt that same session (never a duplicate) and bring its editable identity along.
          const held = personalAgents().find((persona) => persona.id === sessionId);
          if (held?.title !== name) void renamePersonalAgent(sessionId, name);
          if (held && held.coat !== pipCoat()) void setPersonalAgentCoat(sessionId, pipCoat());
        })
        .catch(() => undefined);
    }
    if (folder) void openWorkspace(folder).catch(() => undefined);
  };

  const advance = () => {
    if (finishing()) return;
    if (step() < STEP_COUNT - 1) step.update((n) => n + 1);
    else finish(true);
  };

  const back = () => {
    if (step() > 0) step.update((n) => n - 1);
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
      () => toast("success", tr(`${agent.name} install command copied.`, `${agent.name} 安装命令已复制。`)),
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

  const chooseWorkspaceFolder = async () => {
    try {
      const picked = await backend().pickFolder(tr("Choose a folder to work in", "选择工作文件夹"));
      if (picked) workspaceFolder.set(picked);
    } catch {
      // Headless Linux and cancelled native panels both answer nothing; the row stays optional.
    }
  };

  const welcomeText = () => {
    const name = userDisplayName();
    return name ? tr(`Welcome, ${name}`, `欢迎，${name}`) : tr("Welcome", "欢迎");
  };

  const topBar = () => {
    const area = titleBarArea();
    const sheetInset = wallpaper() ? 0 : SHEET_INSET;
    return (
      <View
        class="shrink-0"
        style={{
          height: TITLE_BAR_HEIGHT + sheetInset,
          paddingTop: sheetInset,
          paddingLeft: Math.max(16, area.left + 12),
          paddingRight: Math.max(16, area.right + 12),
        }}
      >
        <View class="relative flex-row items-center justify-between" style={{ height: TITLE_BAR_HEIGHT }}>
          <View class="h-7 max-w-64 flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card px-2.5">
            <Pip size={15} still />
            <Text testID="onboarding-welcome" class={`shrink truncate ${uiType("sm")} text-muted-foreground`}>{welcomeText()}</Text>
          </View>
          <View class="pointer-events-none absolute inset-x-0 items-center">
            <View class="flex-row items-center gap-1.5">
              {Array.from({ length: STEP_COUNT }, (_, index) => (
                <View class={`h-1.5 rounded-full ${index === step() ? "w-4 bg-primary" : "w-1.5 bg-foreground/15"}`} />
              ))}
            </View>
          </View>
          <BaseButton
            testID="onboarding-skip"
            onPress={skipOnboarding}
            class={`${uiHeight(28)} items-center justify-center rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Skip", "跳过")}</Text>
          </BaseButton>
        </View>
      </View>
    );
  };

  const languageButton = (choice: LanguageChoice) => {
    const selected = () => language() === choice.id;
    const systemDetail = () => (activeLanguage() === "zh" ? "简体中文" : "English");
    return (
      <BaseButton
        testID={`onboarding-language-${choice.id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={choice.nativeLabel()}
        onPress={() => setLanguage(choice.id)}
        class={`min-h-14 w-31 items-center justify-center gap-0.5 rounded-xl corner-squircle border px-3 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <Text class={`${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{choice.nativeLabel()}</Text>
        <If when={choice.id === "system"}>
          <Text class={`${uiType("2xs")} text-subtle`}>{tr("Auto", "自动")} · {systemDetail()}</Text>
        </If>
      </BaseButton>
    );
  };

  const stepWelcome = () => (
    <StepFrame>
      <View class="items-center pt-4">
        <Pip size={92} mood={welcomeMood()} still={reduceMotion()} />
        <View class="mt-7 min-h-10 items-center justify-center" style={{ opacity: greetingOpacity }}>
          <Text testID="onboarding-greeting" class={`${uiType("3xl")} font-semibold tracking-[-0.02em] text-foreground`}>
            {GREETINGS[greetingIndex()]}
          </Text>
        </View>
        <Text class={`mt-3 ${uiType("md")} text-muted-foreground`}>{tr("Choose your language", "选择你的语言")}</Text>
        <View class="mt-8 flex-row justify-center gap-2">
          {LANGUAGE_CATALOG.map(languageButton)}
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
        onPress={() => setPipCoat(id)}
        class={`w-[78px] items-center justify-center gap-1 rounded-lg corner-squircle border px-1 py-1.5 ${PRESS} ${FOCUS_RING} ${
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
          <View class="flex-row flex-wrap justify-center gap-1.5">
            {COAT_IDS.map(coatTile)}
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
          }
          else copyInstallCommand(agent);
        }}
        class={`w-32 items-center justify-center gap-1 rounded-xl corner-squircle border px-2 py-3 ${PRESS} ${FOCUS_RING} ${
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
        class={`min-w-0 flex-1 flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle border py-2 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-transparent hover:bg-card"
        }`}
      >
        <Icon name={runtimeModeIcon(mode)} size={14} tone={selected() ? "brand-text" : "muted-foreground"} />
        <Text class={`${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{copy.label}</Text>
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
            <View class="flex-row flex-wrap justify-center gap-2">
              {agentTiles().map(agentTile)}
            </View>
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
          <Rule />
          <View class="gap-3 px-5 py-4">
            <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Permission mode", "运行权限")}</Text>
            <View class="flex-row gap-2">
              {RUNTIME_MODES.map(permissionTile)}
            </View>
            <Text class={`${uiType("sm")} text-subtle`}>{runtimeModeText(preferredRuntimeMode()).hint}</Text>
          </View>
        </Card>
      </StepFrame>
    );
  };

  const roleChip = (preset: (typeof ROLE_PRESETS)[number]) => {
    const selected = () => personaDescription() === preset.description();
    return (
      <BaseButton
        testID={`onboarding-role-${preset.id}`}
        onPress={() => personaDescription.set(preset.description())}
        class={`${uiHeight(24)} shrink-0 items-center justify-center rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{preset.label()}</Text>
      </BaseButton>
    );
  };

  const engineChip = (agent: AgentHarnessStatus) => {
    const selected = () => personaEngine() === agent.id;
    return (
      <BaseButton
        testID={`onboarding-engine-${agent.id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={agent.name}
        onPress={() => {
          personaEngineOverride.set(agent.id);
        }}
        class={`${uiHeight(26)} shrink-0 flex-row items-center justify-center gap-1.5 rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-primary bg-card shadow-sidebar-row dark:shadow-sidebar-row-dark" : "border-hairline bg-card hover:border-hairline-hover"
        }`}
      >
        <AgentLogo id={agent.id} size={13} />
        <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
      </BaseButton>
    );
  };

  const stepPersona = () => {
    const engines = availableAgents().filter((agent) => agent.available);
    return (
      <StepFrame>
        <StepTitle
          title={tr("Meet your personal agent", "认识你的个人智能体")}
          lead={tr("Stays with you across projects and coordinates coding sessions.", "跨项目陪你协作，并替你协调各个编码会话。")}
        />
        <Card class="mt-7">
          <View class="px-5 py-5">
            <View class="flex-row gap-4">
              <View class="size-18 shrink-0 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card">
                <PersonaAvatar size={54} coat={() => pipCoat()} mood="idle" testID="onboarding-persona-avatar" />
              </View>
              <View class="min-w-0 flex-1 gap-3">
                <View class="gap-1">
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Name", "名字")}</Text>
                  <Input
                    testID="onboarding-name-input"
                    value={personaName()}
                    placeholder="Pip"
                    accessibilityLabel={tr("Personal agent name", "个人智能体名字")}
                    onChange={({ value }) => personaName.set(value)}
                    onFocus={() => inputFocused.set(true)}
                    onBlur={() => inputFocused.set(false)}
                    class={`${uiHeight(32)} w-full rounded-lg corner-squircle border-[0.5px] border-hairline bg-card px-2.5 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle`}
                  />
                </View>
                <View class="gap-1.5">
                  <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Role", "角色")}</Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    {ROLE_PRESETS.map(roleChip)}
                  </View>
                  <Input
                    testID="onboarding-description-input"
                    value={personaDescription()}
                    placeholder={tr("A steady companion (optional)", "沉稳的伙伴（可选）")}
                    accessibilityLabel={tr("Personal agent description", "个人智能体描述")}
                    onChange={({ value }) => personaDescription.set(value)}
                    onFocus={() => inputFocused.set(true)}
                    onBlur={() => inputFocused.set(false)}
                    class={`${uiHeight(32)} w-full rounded-lg corner-squircle border-[0.5px] border-hairline bg-card px-2.5 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle`}
                  />
                </View>
              </View>
            </View>
          </View>
          <Rule />
          <View class="flex-row items-center gap-4 px-5 py-4">
            <Text class={`w-24 shrink-0 ${uiType("sm")} font-medium text-foreground`}>{tr("Engine", "引擎")}</Text>
            <If
              when={engines.length > 0}
              else={
                <Text class={`min-w-0 flex-1 ${uiType("sm")} text-subtle`}>
                  {tr("No engine detected yet — Pip will use Pi once it is installed.", "还没有检测到引擎，安装 Pi 后 Pip 即可使用。")}
                </Text>
              }
            >
              <Scroll horizontal class="min-w-0 flex-1" contentClass="flex-row gap-1.5">
                {engines.map(engineChip)}
              </Scroll>
            </If>
          </View>
          <Rule />
          <View class="flex-row items-center justify-between gap-4 px-5 py-4">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Workspace folder", "工作文件夹")}</Text>
              <Text class={`${uiType("sm")} text-subtle`}>
                {workspaceFolder() ? tildePath(workspaceFolder()!, backend().home()) : tr("Optional. You can start clean.", "可选，也可以直接开始。")}
              </Text>
            </View>
            <View class="flex-row items-center gap-2">
              <If when={workspaceFolder()}>
                {(folder) => (
                  <View class="max-w-44 flex-row items-center gap-1 rounded-full border-[0.5px] border-hairline bg-card py-1 pl-2.5 pr-1">
                    <Text class={`shrink truncate ${uiType("xs")} text-foreground`}>{basename(folder())}</Text>
                    <BaseButton
                      testID="onboarding-workspace-clear"
                      accessibilityLabel={tr("Clear workspace folder", "清除工作文件夹")}
                      onPress={() => workspaceFolder.set(undefined)}
                      class={`size-5 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                    >
                      <Icon name="x" size={10} tone="muted-foreground" />
                    </BaseButton>
                  </View>
                )}
              </If>
              <BaseButton
                testID="onboarding-workspace-choose"
                onPress={() => void chooseWorkspaceFolder()}
                class={`${uiHeight(28)} flex-row items-center justify-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card px-3 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
              >
                <Icon name="folder" size={13} tone="muted-foreground" />
                <Text class={`${uiType("sm")} text-foreground`}>{workspaceFolder() ? tr("Change", "更换") : tr("Choose a folder…", "选择文件夹…")}</Text>
              </BaseButton>
            </View>
          </View>
        </Card>
      </StepFrame>
    );
  };

  const stepBody = () => {
    if (step() === 0) return stepWelcome();
    if (step() === 1) return stepLook();
    if (step() === 2) return stepAgents();
    return stepPersona();
  };

  const bottomBar = () => (
    <View class="relative h-20 shrink-0 px-8">
      <View class="absolute inset-x-0 top-0 bottom-0 flex-row items-center justify-center gap-3">
        <View class="size-9 items-center justify-center">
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
          <Text class={`${uiType("base")} font-medium text-primary-foreground`}>
            {step() === STEP_COUNT - 1 ? tr("Start using pipi", "开始使用 pipi") : tr("Continue", "继续")}
          </Text>
          <Icon name="arrowRight" size={14} tone="brand-foreground" />
        </BaseButton>
      </View>
      <If when={step() === STEP_COUNT - 1}>
        <View class="absolute right-8 top-0 bottom-0 items-center justify-center">
          <BaseButton
            testID="onboarding-skip-persona"
            onPress={() => finish(false)}
            class={`${uiHeight(32)} items-center justify-center rounded-full px-3 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Text class={`${uiType("sm")} text-subtle`}>{tr("Skip for now", "暂时跳过")}</Text>
          </BaseButton>
        </View>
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
            <Scroll class="flex-1" contentClass="min-h-full w-full items-center justify-center px-8 py-4">
              <View class="w-full max-w-160 items-center py-4">{stepBody()}</View>
            </Scroll>
          </View>
          {bottomBar()}
        </View>
      </View>
    </If>
  );
}
