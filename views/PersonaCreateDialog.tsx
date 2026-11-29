import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { tr } from "../lib/i18n";
import { COAT_IDS, COATS, type CoatId } from "../mascot/geometry";
import { activeAgentId, availableAgents, createPersonalAgent, nextUnusedPersonaCoat, setPersonalAgentAvatar } from "../store/app";
import { backend } from "../store/backend";
import { openDaemonSessionTab } from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { FloatingLayer } from "../ui/motion";
import { FOCUS_RING, FIELD_SURFACE, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

export const personaCreateOpen = signal(false);

export function openPersonaCreate() {
  personaCreateOpen.set(true);
}

type Preset = { id: string; label: () => string; description: () => string };

const PRESETS: Preset[] = [
  { id: "general", label: () => tr("General", "全能"), description: () => tr("A warm all-round assistant who knows how I work.", "温暖全能的助手，懂我的工作方式。") },
  { id: "coding", label: () => tr("Coding", "编码"), description: () => tr("A pragmatic pair programmer who knows my projects.", "务实的结对程序员，熟悉我的项目。") },
  { id: "design", label: () => tr("Design", "设计"), description: () => tr("A restrained design critic with a sharp eye.", "克制敏锐的设计伙伴，注重细节。") },
  { id: "writing", label: () => tr("Writing", "写作"), description: () => tr("A careful writing companion for clear ideas.", "细心的写作伙伴，帮我表达清楚。") },
  { id: "research", label: () => tr("Research", "调研"), description: () => tr("A patient researcher who gathers and synthesizes.", "耐心的调研助手，擅长收集和归纳。") },
];

/** One compact creation panel: appearance, name, optional role, and engine in a single pass. */
export function PersonaCreateDialog() {
  const busy = signal(false);
  const name = signal("");
  const description = signal("");
  const coat = signal<CoatId>("ginger");
  const image = signal<string | undefined>(undefined);
  const engine = signal(activeAgentId());
  const coatTouched = signal(false);
  let wasOpen = false;

  effect(() => {
    const open = personaCreateOpen();
    if (open && !wasOpen) {
      coat.set(nextUnusedPersonaCoat());
      coatTouched.set(false);
      image.set(undefined);
      engine.set(activeAgentId());
    }
    wasOpen = open;
  });

  const engines = () => availableAgents().filter((agent) => agent.available);
  const close = () => {
    personaCreateOpen.set(false);
    name.set("");
    description.set("");
    image.set(undefined);
    busy.set(false);
  };

  const pickImage = async () => {
    try {
      const picked = backend().pickImage
        ? await backend().pickImage!(tr("Choose avatar", "选择头像"))
        : await backend().pickFile?.(tr("Choose avatar", "选择头像"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) image.set(picked);
    } catch {
      // The system picker simply answers nothing when unavailable or cancelled.
    }
  };

  const choosePreset = (preset: Preset) => {
    const next = preset.description();
    description.set(next);
    if (!coatTouched()) coat.set(nextUnusedPersonaCoat(preset.id));
  };

  const submit = async () => {
    if (busy() || !name().trim()) return;
    busy.set(true);
    try {
      const id = await createPersonalAgent(name(), description(), { coat: coat(), agentId: engine() });
      if (id) {
        if (image()) await setPersonalAgentAvatar(id, image()!);
        close();
        openDaemonSessionTab(id);
      }
    } finally {
      busy.set(false);
    }
  };

  const coatButton = (id: CoatId) => {
    const selected = () => coat() === id;
    const label = () => tr(COATS[id].name.en, COATS[id].name.zh);
    return (
      <BaseButton
        testID={`persona-create-coat-${id}`}
        role="radio"
        selected={selected()}
        accessibilityLabel={label()}
        onPress={() => {
          coat.set(id);
          coatTouched.set(true);
        }}
        class={`size-10 items-center justify-center rounded-xl corner-squircle border ${PRESS} ${FOCUS_RING} ${
          selected() ? "border-hairline-hover bg-accent" : "border-transparent hover:bg-accent"
        }`}
      >
        <PersonaAvatar size={29} coat={id} mood={selected() ? "happy" : "idle"} still={!selected()} accessibilityLabel={label()} />
      </BaseButton>
    );
  };

  return (
    <FloatingLayer open={personaCreateOpen()} onClose={close} closeLabel={tr("Close", "关闭")} panelClass="w-full max-w-105" testID="persona-create-layer">
      <View testID="persona-create-form" class="items-center p-5">
        <Text class={`${uiType("base")} font-medium text-foreground`}>{tr("New personal agent", "新建个人智能体")}</Text>

        <View class="mt-3 size-18 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card shadow-raised">
          <PersonaAvatar avatar={() => image()} coat={() => coat()} size={52} mood="happy" testID="persona-create-avatar-preview" />
        </View>

        <View testID="persona-create-coat-picker" class="mt-3 flex-row flex-wrap justify-center gap-1">
          {COAT_IDS.map((id) => coatButton(id))}
        </View>
        <View class="mt-1.5 flex-row items-center gap-2">
          <BaseButton
            testID="persona-create-upload-image"
            onPress={() => void pickImage()}
            class={`${uiHeight(24)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
          >
            <Icon name="image" size={11} tone="muted-foreground" />
            <Text class={`${uiType("xs")} text-muted-foreground`}>{image() ? tr("Change Image…", "更换图片…") : tr("Upload Image…", "上传图片…")}</Text>
          </BaseButton>
          {image() ? (
            <BaseButton
              testID="persona-create-remove-image"
              onPress={() => image.set(undefined)}
              class={`${uiHeight(24)} items-center rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
            >
              <Text class={`${uiType("xs")} text-subtle`}>{tr("Remove", "移除")}</Text>
            </BaseButton>
          ) : null}
        </View>

        <Input
          autoFocus
          value={name()}
          placeholder={tr("Name", "名字")}
          accessibilityLabel={tr("Personal agent name", "个人智能体名字")}
          testID="persona-name-input"
          onChange={({ value }) => name.set(value)}
          onSubmit={() => void submit()}
          class={`${uiHeight(32)} mt-4 w-full rounded-lg corner-squircle px-3 text-center ${uiType("base")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />

        <Scroll horizontal class="mt-2.5 w-full" contentClass="flex-row justify-center gap-1.5 px-1">
          {PRESETS.map((preset) => {
            const selected = () => description() === preset.description();
            return (
              <BaseButton
                testID={`persona-preset-${preset.id}`}
                onPress={() => choosePreset(preset)}
                class={`${uiHeight(24)} shrink-0 items-center rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                  selected() ? "border-hairline-hover bg-accent" : "border-hairline hover:bg-accent"
                }`}
              >
                <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{preset.label()}</Text>
              </BaseButton>
            );
          })}
        </Scroll>

        <Input
          value={description()}
          placeholder={tr("Role or personality (optional)", "角色或性格（可选）")}
          accessibilityLabel={tr("Personal agent description", "个人智能体描述")}
          testID="persona-description-input"
          onChange={({ value }) => description.set(value)}
          onSubmit={() => void submit()}
          class={`${uiHeight(32)} mt-2.5 w-full rounded-lg corner-squircle px-3 ${uiType("base")} text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />

        {engines().length >= 2 ? (
          <Scroll horizontal class="mt-2.5 w-full" contentClass="flex-row justify-center gap-1.5 px-1">
            {engines().map((agent) => {
              const selected = () => engine() === agent.id;
              return (
                <BaseButton
                  testID={`persona-engine-${agent.id}`}
                  role="radio"
                  selected={selected()}
                  accessibilityLabel={agent.name}
                  onPress={() => engine.set(agent.id)}
                  class={`${uiHeight(26)} shrink-0 flex-row items-center gap-1.5 rounded-full border-[0.5px] px-2.5 ${PRESS} ${FOCUS_RING} ${
                    selected() ? "border-hairline-hover bg-accent" : "border-hairline hover:bg-accent"
                  }`}
                >
                  <AgentLogo id={agent.id} size={13} />
                  <Text class={`${uiType("xs")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{agent.name}</Text>
                </BaseButton>
              );
            })}
          </Scroll>
        ) : null}

        <View class="mt-4 w-full flex-row justify-end gap-2">
          <Button size="sm" variant="ghost" testID="persona-create-cancel" label={tr("Cancel", "取消")} onPress={close} />
          <Button size="sm" variant="primary" testID="persona-create-submit" disabled={!name().trim() || busy()} label={tr("Create", "创建")} onPress={() => void submit()} />
        </View>
      </View>
    </FloatingLayer>
  );
}
