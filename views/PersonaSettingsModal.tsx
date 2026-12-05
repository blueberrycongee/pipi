import { effect, signal, untracked, windowSize } from "nsh";
import { tr } from "../lib/i18n";
import { activePersonaSession } from "../store/app";
import { FloatingLayer } from "../ui/motion";
import { PersonaPanelContent } from "./PersonaHeader";

/**
 * The Super Agent's identity panel, over the whole window (`PersonaInfoDrawer`'s
 * gear and engine row open it): its avatar, coat, name, engine and models, and
 * deletion. PERSONA.md and MEMORY.md stay with the drawer behind it.
 *
 * It is the window's own layer, not the chat's floating capsule's popover: on an
 * empty welcome the capsule is not on screen at all, and over a conversation the
 * panel belongs to the Super Agent — typing in its drawer must not throw a panel
 * up at the chat's top edge. Mounted on first open (`LazyMount` in `Shell`).
 */
const open = signal(false);

/** Whether the Super Agent's settings layer is up. */
export const isPersonaPanelOpen = () => open();
export function openPersonaPanel() {
  open.set(true);
}
export function closePersonaPanel() {
  open.set(false);
}

export function PersonaSettingsModal() {
  // It stands for the Super Agent in front: a coding session, another Super
  // Agent, or the one it shows being deleted takes the layer with it.
  let last = untracked(() => activePersonaSession()?.id);
  effect(() => {
    const id = activePersonaSession()?.id;
    if (open() && (!id || id !== last)) untracked(closePersonaPanel);
    last = id;
  });

  return (
    <FloatingLayer
      open={open()}
      onClose={closePersonaPanel}
      closeLabel={tr("Close", "关闭")}
      panelClass="max-h-[86%] rounded-[22px]"
      testID="persona-settings-modal"
    >
      <PersonaPanelContent
        open={open}
        topInset={0}
        availableWidth={() => windowSize().width - 48}
        inModal
        onRequestClose={closePersonaPanel}
      />
    </FloatingLayer>
  );
}
