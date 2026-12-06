import { Scroll, signal, View } from "nsh";
import { tr } from "../lib/i18n";
import { activeAgentId, createPersonalAgent, openDaemonSession, setPersonalAgentAvatar } from "../store/app";
import { MobileSheet } from "../ui/MobileSheet";
import { personaCreateOpen } from "../views/PersonaCreateDialog";
import { PersonaForm, type PersonaFormValue } from "../views/PersonaForm";
import { openConversation } from "./nav";

/**
 * The phone's answer to the desktop floating creation layer: the same shared
 * persona form in a native bottom sheet, landing directly in the new Super
 * Agent's mobile conversation instead of a desktop tab.
 */
export function PersonaCreateSheet() {
  const busy = signal(false);

  const close = () => {
    personaCreateOpen.set(false);
    busy.set(false);
  };

  const submit = async (value: PersonaFormValue) => {
    if (busy() || !value.name.trim()) return;
    busy.set(true);
    try {
      const id = await createPersonalAgent(value.name, value.description, {
        coat: value.coat,
        agentId: value.agentId,
        ...(value.model ? { model: value.model } : {}),
        ...(value.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
        ...(value.modelConfigs && Object.keys(value.modelConfigs).length ? { modelConfigs: value.modelConfigs } : {}),
      });
      if (id) {
        if (value.image) await setPersonalAgentAvatar(id, value.image);
        close();
        openDaemonSession(id);
        openConversation();
      }
    } finally {
      busy.set(false);
    }
  };

  return (
    <MobileSheet
      open={personaCreateOpen()}
      onClose={close}
      title={tr("New Super Agent", "新建 Super Agent")}
      heightClass="h-[92%]"
      accessibilityLabel={tr("Create a Super Agent", "创建 Super Agent")}
    >
      <View testID="mobile-persona-create" class="min-h-0 flex-1">
        <Scroll testID="mobile-persona-create-scroll" class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive">
          <PersonaForm
            active={() => personaCreateOpen()}
            initialEngine={() => activeAgentId()}
            hideTitle
            autoFocus={false}
            busy={() => busy()}
            onSubmit={(value) => void submit(value)}
            onCancel={close}
          />
        </Scroll>
      </View>
    </MobileSheet>
  );
}
