import { safeArea, View } from "nsh";
import { Pip } from "../mascot/Pip";
import { remoteStage } from "../remote/store";
import { watchAttention } from "./attention";
import { Toasts } from "../views/Toasts";
import { Session } from "./Session";
import { Setup } from "./Setup";

/**
 * pipi on a phone. It has no agents of its own — a phone cannot run them —
 * so it is a remote control for the ones on the user's computer: first the
 * way to a computer (`Setup`), then that computer's sessions (`Session`).
 */
export function MobileApp() {
  // Remote-notification presses can be the reason the app launched at all; the
  // listener therefore lives at the phone shell root, before Setup/Session routing.
  watchAttention();
  return (
    <View class="flex-1 bg-background">
      <If when={remoteStage() === "loading"}>
        {/* Reading what the phone remembers takes a beat: Pip waits it out, as empty lists have it wait. */}
        <View class="flex-1 items-center justify-center" style={{ paddingTop: safeArea().top }}>
          <Pip size={88} mood="sleep" />
        </View>
      </If>
      <If when={remoteStage() === "setup"}>
        <Setup />
        <Toasts />
      </If>
      <If when={remoteStage() === "session"}>
        <Session />
      </If>
    </View>
  );
}
