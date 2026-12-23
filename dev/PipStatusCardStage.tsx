import { mount, signal, Storage, Text, View } from "nsh";
import type { PipLiveStatus } from "../lib/pip-status";
import type { CoatId } from "../mascot/geometry";
import type { PipTurnMeta } from "../pi/turns";
import { uiType } from "../ui/typography";
import { PipAvatarBadge, type PipPresenceScope } from "../views/PipPresence";

type ScenarioId = "long-thinking" | "extreme-thinking" | "tool-detail" | "short-pip" | "long-idle";

interface ScenarioSpec {
  coat: CoatId;
  active: boolean;
  hideAvatar: boolean;
  status: PipLiveStatus;
  turnMeta?: PipTurnMeta;
  triggerLabel?: string;
}

const now = Date.now();
const ELAPSED_13M46S = (13 * 60 + 46) * 1000;
const YESTERDAY_AT = now - 24 * 3_600_000;

const SCENARIOS: Record<ScenarioId, ScenarioSpec> = {
  "long-thinking": {
    coat: "siamese",
    active: true,
    hideAvatar: true,
    triggerLabel: "正在思考",
    status: {
      name: "公司官网架构师 · Neon",
      phase: "thinking",
      active: true,
      headline: "正在思考",
      startedAt: now - ELAPSED_13M46S,
      textStreaming: false,
      textLanded: false,
    },
  },
  "extreme-thinking": {
    coat: "siamese",
    active: true,
    hideAvatar: true,
    triggerLabel: "正在思考",
    status: {
      name: "企业级跨平台全栈架构师与多智能体编排首席技术顾问 · Super Agent Neon Ultra Max",
      phase: "thinking",
      active: true,
      headline: "正在思考",
      startedAt: now - ELAPSED_13M46S,
      textStreaming: false,
      textLanded: false,
    },
  },
  "tool-detail": {
    coat: "siamese",
    active: true,
    hideAvatar: true,
    triggerLabel: "正在处理",
    status: {
      name: "公司官网架构师 · Neon",
      phase: "tool",
      active: true,
      headline: "正在处理",
      detail: "正在运行命令 node scripts/verify-layout-and-assets.mjs --strict",
      startedAt: now - 42_000,
      textStreaming: false,
      textLanded: false,
    },
  },
  "short-pip": {
    coat: "calico",
    active: true,
    hideAvatar: true,
    triggerLabel: "正在思考",
    status: {
      name: "Pip",
      phase: "thinking",
      active: true,
      headline: "正在思考",
      startedAt: now - 18_000,
      textStreaming: false,
      textLanded: false,
    },
  },
  "long-idle": {
    coat: "siamese",
    active: false,
    hideAvatar: false,
    status: {
      name: "公司官网架构师 · Neon",
      phase: "idle",
      active: false,
      headline: "空闲待命",
      textStreaming: false,
      textLanded: true,
      engineLabel: "Antigravity · Gemini Neon (High)",
    },
    turnMeta: {
      turnId: "turn_idle_1",
      durationMs: 14_200,
      at: YESTERDAY_AT,
      hasDetails: true,
      summary: "3 次工具调用",
    },
  },
};

const scenario = signal<ScenarioId>("long-thinking");
const ready = signal(false);
const cardOpen = signal(false);
const processOpen = signal(false);

async function boot() {
  const raw = await Storage.getItem("stage.scenario");
  if (raw && raw in SCENARIOS) scenario.set(raw as ScenarioId);
  ready.set(true);
}

mount(() => {
  const spec = () => SCENARIOS[scenario()];
  const presence: PipPresenceScope = {
    personaName: () => spec().status.name,
    status: () => spec().status,
    avatar: () => undefined,
    coat: () => spec().coat,
    mood: () => (spec().active ? "work" : "idle"),
    active: () => true,
  };

  return (
    <If when={ready()}>
      <View class="flex-1 justify-end bg-background px-10 pb-10 pt-12">
        <View class="mb-20 self-end rounded-[18px] rounded-br-[5px] corner-squircle bg-brand px-3.5 py-2">
          <Text class="text-md text-brand-foreground">帮我调研一下官网的缩放动效和首屏视觉方案</Text>
        </View>

        <View class="h-10 flex-row items-center">
          <PipAvatarBadge
            active={spec().active}
            presence={presence}
            hideAvatar={() => spec().hideAvatar}
            turnMeta={() => spec().turnMeta}
            processOpen={processOpen}
            onToggleProcess={() => processOpen.update((open) => !open)}
            externalOpen={cardOpen}
            onExternalOpenChange={(open) => cardOpen.set(open)}
            testID="stage-status-trigger"
          >
            <If when={Boolean(spec().triggerLabel)}>
              <View class="h-7 justify-center">
                <Text class={`${uiType("xs")} text-muted-foreground`}>{spec().triggerLabel}</Text>
              </View>
            </If>
          </PipAvatarBadge>
          <If when={!spec().active}>
            <View class="ml-3 rounded-[18px] rounded-bl-[5px] corner-squircle bg-sms-incoming px-3.5 py-2">
              <Text class="text-md text-foreground">我已经整理好了首屏缩放动效和版式方案。</Text>
            </View>
          </If>
        </View>
      </View>
    </If>
  );
});

void boot();
