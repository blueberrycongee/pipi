import { signal } from "nsh";
import { tr } from "../lib/i18n";
import { activeAgentId, createPersonalAgent, setPersonalAgentAvatar } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";
import { FloatingLayer } from "../ui/motion";
import { PersonaForm, type PersonaFormValue } from "./PersonaForm";

export const personaCreateOpen = signal(false);

export function openPersonaCreate() {
  personaCreateOpen.set(true);
}

/**
 * The creation dialog: a `FloatingLayer` around the shared `PersonaForm`.
 * The form owns the dual-wing UI and the engine/model catalog; this wrapper
 * only owns the submit — `createPersonalAgent` + the avatar write + landing
 * on the new persona's conversation.
 */
export function PersonaCreateDialog() {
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
        openDaemonSessionTab(id);
      }
    } finally {
      busy.set(false);
    }
  };

  return (
    <FloatingLayer open={personaCreateOpen()} onClose={close} closeLabel={tr("Close", "关闭")} panelClass="max-w-full" testID="persona-create-layer">
      <PersonaForm
        active={() => personaCreateOpen()}
        initialEngine={() => activeAgentId()}
        busy={() => busy()}
        onSubmit={(value) => void submit(value)}
        onCancel={close}
      />
    </FloatingLayer>
  );
}
