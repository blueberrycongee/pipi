import { cleanup, effect, signal, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import { tr } from "../lib/i18n";
import type { CreatedPersonaCard } from "../lib/persona-card";
import type { CoatId } from "../mascot/geometry";
import { daemonSessionOfId } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { Button } from "../ui/Button";
import { AgentLogo } from "../ui/AgentLogo";
import { notePersonaCardMounted, clearCollapsedPersonaBirth } from "../ui/persona-birth";
import { uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";

function modelLabel(card: CreatedPersonaCard): string {
  const model = card.model?.id;
  const thinking = card.thinkingLevel;
  return [card.agentName, model, thinking].filter(Boolean).join(" · ");
}

/** The first-class creation receipt `persona_create` leaves in the conversation. */
export function PersonaCreatedCard(props: { card: CreatedPersonaCard }) {
  const card = () => props.card;
  const avatarNode = signal<ViewRef | undefined>(undefined);
  effect(() => {
    const node = avatarNode();
    if (!node) return;
    const unregister = notePersonaCardMounted(card(), node);
    if (unregister) cleanup(unregister);
  });
  const session = () => daemonSessionOfId(card().sessionId);
  const missing = () => !session();
  const open = () => {
    clearCollapsedPersonaBirth(card().personaId);
    if (!missing()) openDaemonSessionTab(card().sessionId);
  };
  return (
    <View testID={`persona-created-${card().personaId}`} class="w-full max-w-120 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card shadow-raised">
      <View class="flex-row items-center gap-3 px-3.5 py-3">
        <View
          ref={(node: ViewRef | undefined) => avatarNode.set(node)}
          testID="persona-created-avatar"
          class="size-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted"
        >
          <PersonaAvatar avatar={card().avatar} coat={() => card().coat as CoatId | undefined} size={34} still framed />
        </View>
        <View class="min-w-0 flex-1">
          <Text class={`${uiType("base")} font-semibold text-foreground`}>{card().name}</Text>
          {card().description ? <Text class={`mt-0.5 ${uiType("sm")} leading-5 text-muted-foreground`}>{card().description}</Text> : null}
          <View class="mt-1.5 flex-row items-center gap-1.5">
            <AgentLogo id={card().agentId} size={13} status="ready" />
            <Text class={`truncate ${uiType("xs")} text-subtle`}>{modelLabel(card())}</Text>
          </View>
        </View>
        <Button
          label={missing() ? tr("Removed", "已移除") : tr("Start chat →", "开始对话 →")}
          size="sm"
          variant={missing() ? "ghost" : "primary"}
          disabled={missing()}
          testID="persona-created-open"
          onPress={open}
        />
      </View>
    </View>
  );
}
