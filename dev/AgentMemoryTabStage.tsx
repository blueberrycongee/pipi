import { mount, signal, Storage, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { fakeBackend } from "./fake-pi";
import { backend, useBackend } from "../store/backend";
import { receiveMemoryChanged, resetMemoryStoreForTest } from "../store/memory";
import { AgentMemoryTab } from "../views/AgentMemoryTab";
import { Toasts } from "../views/Toasts";

const active = signal(true);
const ready = signal(false);

void Storage.getItem("harness.memories").then((raw) => {
  resetMemoryStoreForTest();
  const memories = JSON.parse(raw ?? "null") ?? undefined;
  const scripted = fakeBackend({ memories });
  const list = scripted.memoryList?.bind(scripted);
  useBackend({
    ...scripted,
    memoryList: list
      ? async (input) => {
          if ((input.limit ?? 0) > 1) {
            const count = Number((await Storage.getItem("harness.memoryTabListCount")) ?? "0") + 1;
            void Storage.setItem("harness.memoryTabListCount", String(count));
          }
          return list(input);
        }
      : undefined,
  });
  ready.set(true);
});

mount(() => (
  <View class="flex-1 bg-background">
    <View class="h-8 shrink-0 flex-row items-center justify-end gap-2 border-b-[0.5px] border-hairline px-3">
      <BaseButton testID="stage-memory-broadcast" accessibilityLabel="Broadcast memory change" onPress={() => receiveMemoryChanged({ personaId: "default", revision: 0, reason: "test" })} class="rounded px-2 py-0.5 hover:bg-accent">
        <Text class="text-xs text-muted-foreground">Broadcast</Text>
      </BaseButton>
      <BaseButton testID="stage-memory-deactivate" accessibilityLabel="Deactivate memory tab" onPress={() => active.set(false)} class="rounded px-2 py-0.5 hover:bg-accent">
        <Text class="text-xs text-muted-foreground">Deactivate</Text>
      </BaseButton>
      <BaseButton testID="stage-memory-activate" accessibilityLabel="Activate memory tab" onPress={() => active.set(true)} class="rounded px-2 py-0.5 hover:bg-accent">
        <Text class="text-xs text-muted-foreground">Activate</Text>
      </BaseButton>
    </View>
    <If when={ready()}>
      <AgentMemoryTab active={active} />
    </If>
    <Toasts />
  </View>
));
