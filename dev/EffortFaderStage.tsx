import { mount, signal, Storage, Text, View } from "nsh";
import type { ThinkingLevel } from "../pi/protocol";
import { loadPrefs } from "../store/prefs";
import { EffortFader } from "../ui/EffortFader";

async function readLevels(): Promise<ThinkingLevel[]> {
  const raw = await Storage.getItem("fader.levels");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as ThinkingLevel[];
    } catch {}
  }
  return ["off", "minimal", "low", "medium", "high", "xhigh"];
}

async function readInitial(list: readonly ThinkingLevel[]): Promise<ThinkingLevel | undefined> {
  const raw = await Storage.getItem("fader.initial");
  if (raw && list.includes(raw as ThinkingLevel)) return raw as ThinkingLevel;
  return list[0];
}

void (async () => {
  await loadPrefs();
  const initialLevels = await readLevels();
  const initialValue = await readInitial(initialLevels);
  const initialDisabled = (await Storage.getItem("fader.disabled")) === "1";

  const levels = signal<ThinkingLevel[]>(initialLevels);
  const disabled = signal(initialDisabled);
  const vSelected = signal<ThinkingLevel | undefined>(initialValue);
  const vPreview = signal<ThinkingLevel | undefined>(undefined);
  const vCommits = signal<ThinkingLevel[]>([]);
  const hSelected = signal<ThinkingLevel | undefined>(initialValue);
  const hPreview = signal<ThinkingLevel | undefined>(undefined);
  const hCommits = signal<ThinkingLevel[]>([]);

  const syncStorage = () => {
    void Storage.setItem(
      "fader.state",
      JSON.stringify({
        vSelected: vSelected(),
        vPreview: vPreview(),
        vCommits: vCommits(),
        hSelected: hSelected(),
        hPreview: hPreview(),
        hCommits: hCommits(),
      }),
    );
  };

  syncStorage();

  mount(() => (
    <View class="flex-1 flex-row items-center justify-around bg-background p-6">
      <View class="h-[240px] w-[64px] items-center justify-center rounded-xl border-[0.5px] border-border bg-card p-2">
        <EffortFader
          orientation="vertical"
          levels={levels}
          value={vSelected}
          disabled={disabled}
          onSelect={(lvl) => {
            vSelected.set(lvl);
            vCommits.update((prev) => [...prev, lvl]);
            syncStorage();
          }}
          onPreviewChange={(lvl) => {
            vPreview.set(lvl);
            syncStorage();
          }}
          testIDPrefix="v-thinking"
        />
      </View>

      <View class="w-[240px] gap-3 rounded-xl border-[0.5px] border-border bg-card p-4">
        <Text testID="v-status">{`v:${vSelected() ?? "none"}|p:${vPreview() ?? "none"}|c:${vCommits().length}`}</Text>
        <Text testID="h-status">{`h:${hSelected() ?? "none"}|p:${hPreview() ?? "none"}|c:${hCommits().length}`}</Text>
        <EffortFader
          orientation="horizontal"
          levels={levels}
          value={hSelected}
          disabled={disabled}
          onSelect={(lvl) => {
            hSelected.set(lvl);
            hCommits.update((prev) => [...prev, lvl]);
            syncStorage();
          }}
          onPreviewChange={(lvl) => {
            hPreview.set(lvl);
            syncStorage();
          }}
          testIDPrefix="h-thinking"
        />
      </View>
    </View>
  ));
})();
