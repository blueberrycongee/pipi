import { effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { basename, tildePath } from "../lib/format";
import { tr } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import {
  ensurePersonalAgent,
  personalAgents,
  renamePersonalAgent,
  setPersonalAgentAvatar,
  setPersonalAgentCoat,
} from "../store/app";
import { backend } from "../store/backend";
import {
  pipCoat,
  preferredAgentId,
  rememberPersonaChoice,
  setPipCoat,
  storedPersonaAgentChoice,
  type AgentSessionChoice,
} from "../store/prefs";
import { Icon } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { PersonaForm, type PersonaFormValue } from "./PersonaForm";

/**
 * Onboarding Step 3 — the shared `PersonaForm` embedded under the guide's own
 * step title and bottom bar (built-in title and footer hidden).
 *
 * Wiring into `Onboarding.tsx` (Step 3's outer column must relax `max-w-160`
 * to `max-w-192`/`max-w-full` — the unfolded dual wing is 720pt wide):
 *
 * ```tsx
 * const personaPick = signal<PersonaFormValue | undefined>(undefined);
 * // inside stepPersona's frame:
 * <OnboardingPersonaStep
 *   folder={() => workspaceFolder()}
 *   onFolderChange={(f) => workspaceFolder.set(f)}
 *   onChange={(v) => personaPick.set(v)}
 *   onInputFocusChange={(f) => inputFocused.set(f)}
 *   active={() => isOnboardingOpen()}
 * />
 * // finish(true): void finishOnboardingPersona(personaPick());
 * ```
 */

/** The step's last reported selection; survives the step unmounting during back/forward navigation. */
const lastValue = signal<PersonaFormValue | undefined>(undefined);

/** The step's current full selection (name, description, coat, image, engine, model, thinking, modelConfigs). */
export function onboardingPersonaValue(): PersonaFormValue | undefined {
  return lastValue();
}

/** Drops the preserved selection — a fresh guide re-seeds from the persona record again. */
export function resetOnboardingPersonaValue() {
  lastValue.set(undefined);
}

const defaultPersona = () => personalAgents().find((persona) => (persona.personaId ?? "default") === "default");

export function OnboardingPersonaStep(props: {
  /** Defaults to always-on; the host passes `isOnboardingOpen` so a closing guide clears preserved input. */
  active?: () => boolean;
  folder?: () => string | undefined;
  onFolderChange?: (folder: string | undefined) => void;
  /** Explicit coat picked on Step 1 — takes precedence over a stale cached coat when revisiting Step 3. */
  seedCoat?: () => CoatId | undefined;
  /** Explicit engine picked on Step 2 — takes precedence over a stale cached engine when revisiting Step 3. */
  seedEngine?: () => string | undefined;
  onChange?: (value: PersonaFormValue) => void;
  onSubmit?: (value: PersonaFormValue) => void;
  onInputFocusChange?: (focused: boolean) => void;
}) {
  const active = () => props.active?.() ?? true;
  const folder = () => props.folder?.();
  const report = (value: PersonaFormValue) => {
    lastValue.set(value);
    props.onChange?.(value);
  };

  // A closing guide restores the persona record's seeds next time rather than
  // resurrecting a typed-but-unfinished form.
  effect(() => {
    if (!active()) untracked(() => lastValue.set(undefined));
  });

  const chooseFolder = async () => {
    try {
      const picked = await backend().pickFolder(tr("Choose a folder to work in", "选择工作文件夹"));
      if (picked) props.onFolderChange?.(picked);
    } catch {
      // Headless Linux and cancelled native panels both answer nothing; the row stays optional.
    }
  };

  const folderRow = (
    <View
      testID="onboarding-workspace-row"
      class="w-full rounded-2xl corner-squircle border-[0.5px] border-hairline bg-muted/45 dark:bg-muted/32"
    >
      <View class="w-full flex-row items-center gap-2.5 px-3 py-2.5">
        <View class="size-7 shrink-0 items-center justify-center rounded-full bg-card">
          <Icon name="folder" size={13} tone="muted-foreground" />
        </View>
        <View class="min-w-0 flex-1 gap-px">
          <Text class={`${uiType("sm")} font-medium text-foreground`}>{tr("Workspace folder", "工作文件夹")}</Text>
          <Text class={`truncate ${uiType("2xs")} text-subtle`}>
            {folder() ? tildePath(folder()!, backend().home()) : tr("Optional. You can start clean.", "可选，也可以直接开始。")}
          </Text>
        </View>
        <If when={Boolean(folder())}>
          <View class="max-w-30 flex-row items-center gap-1 rounded-full border-[0.5px] border-hairline bg-card py-1 pl-2.5 pr-1">
            <Text class={`shrink truncate ${uiType("xs")} text-foreground`}>{basename(folder()!)}</Text>
            <BaseButton
              testID="onboarding-workspace-clear"
              accessibilityLabel={tr("Clear workspace folder", "清除工作文件夹")}
              onPress={() => props.onFolderChange?.(undefined)}
              class={`size-5 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="x" size={10} tone="muted-foreground" />
            </BaseButton>
          </View>
        </If>
        <BaseButton
          testID="onboarding-workspace-choose"
          onPress={() => void chooseFolder()}
          class={`${uiHeight(28)} shrink-0 flex-row items-center justify-center rounded-full border-[0.5px] border-hairline bg-card px-3 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover`}
        >
          <Text class={`${uiType("sm")} text-foreground`}>{folder() ? tr("Change", "更换") : tr("Choose…", "选择…")}</Text>
        </BaseButton>
      </View>
    </View>
  );

  return (
    <View testID="onboarding-persona-step" class="w-full items-center">
      <View class="overflow-hidden rounded-2xl corner-squircle border-[0.5px] border-hairline bg-popover shadow-popover">
        <PersonaForm
          active={active}
          testIDPrefix="onboarding"
          hideTitle
          hideFooter
          autoFocus={false}
          initialName={() => lastValue()?.name ?? defaultPersona()?.title ?? "Pip"}
          initialDescription={() => lastValue()?.description ?? defaultPersona()?.description ?? ""}
          initialCoat={() => props.seedCoat?.() ?? lastValue()?.coat ?? defaultPersona()?.coat ?? pipCoat()}
          initialCoatTouched={() => Boolean(props.seedCoat?.())}
          initialImage={() => lastValue()?.image ?? defaultPersona()?.avatar}
          initialEngine={() => props.seedEngine?.() ?? lastValue()?.agentId ?? preferredAgentId()}
          preferredChoice={(agentId) => storedPersonaAgentChoice("default", agentId)}
          leftFooterSlot={folderRow}
          onChange={report}
          onSubmit={props.onSubmit}
          onInputFocusChange={props.onInputFocusChange}
        />
      </View>
    </View>
  );
}

/**
 * The Step-3 finish: persists the picked engine/model/thinking/modelConfigs in
 * the persona's own scope (per-engine entries survive even when a held
 * session's daemon truth wins the top-level `agentId`), starts or adopts the
 * `default` personal agent through `ensurePersonalAgent`, applies a custom
 * avatar, and syncs name/coat onto an adopted session — an existing persona's
 * `PERSONA.md`/`MEMORY.md` bodies are never rewritten here.
 */
export async function finishOnboardingPersona(value?: PersonaFormValue): Promise<string | undefined> {
  const picked = value ?? untracked(lastValue);
  const name = (picked?.name ?? "").replace(/\s+/g, " ").trim() || "Pip";
  const description = picked?.description.trim() || undefined;
  const agentId = picked?.agentId || preferredAgentId();
  const coat = picked?.coat ?? pipCoat();
  const explicit: AgentSessionChoice = {
    ...(picked?.model ? { model: picked.model } : {}),
    ...(picked?.thinkingLevel ? { thinkingLevel: picked.thinkingLevel } : {}),
    ...(picked?.modelConfigs && Object.keys(picked.modelConfigs).length ? { modelConfigs: picked.modelConfigs } : {}),
  };
  const hasExplicit = Boolean(explicit.model || explicit.thinkingLevel || explicit.modelConfigs);
  rememberPersonaChoice("default", {
    agentId,
    ...(hasExplicit ? { ...explicit, agents: { [agentId]: explicit } } : {}),
  });
  // The guide's Pip coat and the persona's coat are one mascot choice.
  setPipCoat(coat);
  const sessionId = await ensurePersonalAgent("default", {
    name,
    description,
    coat,
    agentId,
    model: picked?.model,
    thinkingLevel: picked?.thinkingLevel,
    modelConfigs: picked?.modelConfigs,
  });
  if (!sessionId) return undefined;
  if (picked?.image) await setPersonalAgentAvatar(sessionId, picked.image).catch(() => false);
  // A session the daemon already held is adopted, never duplicated — but the
  // guide's picked name/coat still land on it (title + avatar fields only).
  const held = personalAgents().find((persona) => persona.id === sessionId);
  if (held?.title !== name) void renamePersonalAgent(sessionId, name);
  if (held && held.coat !== coat) void setPersonalAgentCoat(sessionId, coat);
  untracked(() => lastValue.set(undefined));
  return sessionId;
}
