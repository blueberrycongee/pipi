import { computed, View } from "nsh";
import { currentView } from "../store/app";
import { GroupChat } from "./GroupChat";

/**
 * Groups sit in the same surface layer as documents: Settings may pass over
 * them, but leaving the group itself returns to the ordinary chat underneath.
 */
export function GroupDeck() {
  let under = "";
  const active = computed(() => {
    const v = currentView();
    if (v.name === "group") return (under = v.groupId);
    if (v.name === "settings") return under;
    return (under = "");
  });

  return (
    <If when={Boolean(active())}>
      <View class="absolute inset-0 z-10 bg-background" testID="group-deck">
        <GroupChat groupId={active()} />
      </View>
    </If>
  );
}
