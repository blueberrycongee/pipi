import { effect, mount, signal, Storage, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { fakeBackend } from "./fake-pi";
import { boot, personalAgents } from "../store/app";
import { useBackend } from "../store/backend";
import {
  finishOnboardingPersona,
  OnboardingPersonaStep,
  onboardingPersonaValue,
} from "../views/OnboardingPersonaStep";

// `OnboardingPersonaStep` on a stage of its own, for `OnboardingPersonaStep.test.tsx`:
// the embedded dual-wing form plus a finish button driving `finishOnboardingPersona`,
// with the live selection mirrored into `stage.value` storage for assertions.
//
//   nsh dev dev/PersonaStepStage.tsx

Storage.getItem("harness.scenario").then(async () => {
  useBackend(
    fakeBackend({
      sessions: [],
      daemonSessions: JSON.parse((await Storage.getItem("harness.daemonSessions")) ?? "null") ?? undefined,
      unannouncedDaemonSessions: JSON.parse((await Storage.getItem("harness.unannouncedDaemonSessions")) ?? "null") ?? undefined,
      pickedFolder: (await Storage.getItem("harness.pickedFolder")) ?? "/Users/pip/code/new-app",
      pickedImage: (await Storage.getItem("harness.pickedImage")) ?? undefined,
      startDelay: Number((await Storage.getItem("harness.startDelay")) ?? 0),
      availableAgentIds: JSON.parse((await Storage.getItem("harness.agents")) ?? "null") ?? undefined,
      catalogs: JSON.parse((await Storage.getItem("harness.catalogs")) ?? "null") ?? undefined,
      prewarmCatalogs: JSON.parse((await Storage.getItem("harness.prewarmCatalogs")) ?? "null") ?? undefined,
    }),
  );
  void boot();
});

mount(() => {
  const folder = signal<string | undefined>(undefined);
  const done = signal("");
  effect(() => {
    void Storage.setItem(
      "stage.personas",
      JSON.stringify(personalAgents().map((p) => ({ id: p.id, personaId: p.personaId, title: p.title, coat: p.coat, avatar: p.avatar, agentId: p.agentId }))),
    );
  });
  return (
    <View class="flex-1 items-center justify-center bg-background">
      <View class="items-center">
        <OnboardingPersonaStep
          folder={() => folder()}
          onFolderChange={(f) => {
            folder.set(f);
            void Storage.setItem("stage.folder", f ?? "");
          }}
          onChange={(v) => void Storage.setItem("stage.value", JSON.stringify(v))}
          onSubmit={(v) => void Storage.setItem("stage.submitted", JSON.stringify(v))}
          onInputFocusChange={(f) => void Storage.setItem("stage.focused", f ? "1" : "0")}
        />
        <BaseButton
          testID="stage-finish"
          onPress={() =>
            void finishOnboardingPersona(onboardingPersonaValue()).then((id) =>
              done.set(id ? `started:${id}` : "failed"),
            )
          }
          class="mt-4 rounded-full border-[0.5px] border-hairline bg-card px-4 py-2"
        >
          <Text testID="stage-done">{done() || "finish"}</Text>
        </BaseButton>
      </View>
    </View>
  );
});
