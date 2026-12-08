import { computed, platform, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr, tf } from "../lib/i18n";
import { activeAgentId, createPersonalAgent, personalAgents, setPersonalAgentAvatar } from "../store/app";
import {
  botsScanned,
  botsScanning,
  coatsForBots,
  defaultSelectionFor,
  discoverBots,
  discoveredBots,
  importDiscoveredBots,
  importedBotIds,
  unimportedBots,
} from "../store/bot-import";
import { openDaemonSessionTab } from "../store/tabs";
import { Icon } from "../ui/Icon";
import { FloatingLayer } from "../ui/motion";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { uiHeight, uiType } from "../ui/typography";
import { BotImportEmpty, BotImportList } from "./BotImportList";
import { PersonaForm, type PersonaFormValue } from "./PersonaForm";
import { PresetGallery, presetGalleryStage } from "./PresetGallery";

export const personaCreateOpen = signal(false);
/** The layer's three same-surface states: preset gallery, the shared creation form, or the bots this Mac already has. */
export const personaCreateMode = signal<"gallery" | "form" | "import">("gallery");

export function openPersonaCreate() {
  personaCreateMode.set("gallery");
  personaCreateOpen.set(true);
}

/** The compact rail's direct custom-creation path; the expanded sidebar keeps the preset gallery first. */
export function openPersonaCreateForm() {
  personaCreateMode.set("form");
  personaCreateOpen.set(true);
}

/** The command palette's and the sidebar's direct path into the import view. */
export function openPersonaImport() {
  personaCreateMode.set("import");
  personaCreateOpen.set(true);
  void discoverBots({ refresh: true });
}

/**
 * The creation dialog: a `FloatingLayer` around the shared `PersonaForm`, with
 * one quiet second way in — the bots this Mac already has. Both views live in
 * the same layer, so importing never feels like another app surface opening.
 */
export function PersonaCreateDialog() {
  const busy = signal(false);
  const importSelection = signal<string[]>([]);
  const importing = signal(false);

  const importBots = () => unimportedBots();

  const close = () => {
    personaCreateOpen.set(false);
    personaCreateMode.set("gallery");
    presetGalleryStage.set("gallery");
    busy.set(false);
    importing.set(false);
    importSelection.set([]);
  };

  const escapePressed = () => {
    if (personaCreateMode() === "gallery" && presetGalleryStage() === "adopt") {
      presetGalleryStage.set("gallery");
      return;
    }
    close();
  };

  const backToGallery = (testID: string) => (
    <BaseButton
      testID={testID}
      accessibilityLabel={tr("Back to presets", "返回预设列表")}
      onPress={() => personaCreateMode.set("gallery")}
      class={`absolute left-2 top-2 z-10 ${uiHeight(28)} w-7 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card/90 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
    >
      <Icon name="arrowLeft" size={13} tone="muted-foreground" />
    </BaseButton>
  );

  const showImport = () => {
    personaCreateMode.set("import");
    // A fresh list arrives with its own quiet defaults (three of them when the
    // scan found more than five).
    importSelection.set([]);
    void discoverBots({ refresh: true }).then((found) => {
      const stillThere = found.filter((bot) => !importedBotIds().has(bot.key));
      if (stillThere.length) importSelection.set(defaultSelectionFor(stillThere));
    });
  };

  const selectedBots = computed(() => {
    const chosen = new Set(importSelection());
    return unimportedBots().filter((bot) => chosen.has(bot.key));
  });

  const runImport = async () => {
    if (importing() || busy()) return;
    const chosen = selectedBots();
    if (!chosen.length) {
      close();
      return;
    }
    importing.set(true);
    try {
      const { imported } = await importDiscoveredBots(chosen);
      if (!imported.length) return;
      const keys = new Set(imported.map((bot) => `${bot.source}:${bot.sourceId}`));
      const landed = personalAgents().find((persona) => {
        const origin = persona.importedFrom;
        return origin ? keys.has(`${origin.source}:${origin.sourceId}`) : false;
      });
      close();
      if (landed) openDaemonSessionTab(landed.id);
    } finally {
      importing.set(false);
    }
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

  const importView = () => (
    <View
      testID="persona-import-form"
      class="relative w-full gap-3 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-popover p-4 shadow-popover"
      style={{ maxWidth: 520 }}
    >
      {backToGallery("persona-import-back-gallery")}
      <View class="items-center gap-1">
        <Text class={`${uiType("lg")} font-semibold text-foreground`}>{tr("Bring your bots along", "发现你电脑上的已有 Bot")}</Text>
        <Text class={`max-w-100 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>
          {tr(
            "They join as Super Agents of their own. Your Pip stays exactly as it is.",
            "它们会作为新的 Super Agent 加入侧边栏，你的默认 Pip 保持不变。",
          )}
        </Text>
      </View>
      <If
        when={discoveredBots().length > 0}
        else={
          <If
            when={!botsScanned()}
            else={<BotImportEmpty onBack={() => personaCreateMode.set("form")} testIDPrefix="persona-import" />}
          >
            <View class="items-center gap-1.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-sunken px-5 py-6">
              <Text class={`${uiType("xs")} text-subtle`}>
                {platform.os === "macos" ? tr("Looking around this Mac…", "正在查看这台电脑…") : tr("Looking around this computer…", "正在查看这台电脑…")}
              </Text>
            </View>
          </If>
        }
      >
        <BotImportList
          bots={discoveredBots}
          imported={importedBotIds}
          selected={importSelection}
          onSelectionChange={(keys) => importSelection.set(keys)}
          scanning={botsScanning}
          scanned={botsScanned}
          coats={() => coatsForBots(discoveredBots())}
          testIDPrefix="persona-import"
          variant="dialog"
        />
      </If>
      <View class="w-full flex-row items-center justify-between gap-2">
        <BaseButton
          testID="persona-import-create-by-hand"
          onPress={() => personaCreateMode.set("form")}
          class={`${uiHeight(28)} flex-row items-center gap-1 rounded-full px-2 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
        >
          <Icon name="arrowLeft" size={13} tone="muted-foreground" />
          <Text class={`${uiType("sm")} text-muted-foreground`}>{tr("Create one by hand", "手动新建")}</Text>
        </BaseButton>
        <BaseButton
          testID="persona-import-submit"
          disabled={importing() || selectedBots().length === 0}
          onPress={() => void runImport()}
          class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-md corner-squircle bg-primary px-3 ${PRESS} ${FOCUS_RING} disabled:opacity-40 hover:bg-primary/90`}
        >
          <Text class={`${uiType("sm")} font-medium text-primary-foreground`}>
            {selectedBots().length > 0
              ? tf("Import {count}", "导入 {count} 个", { count: selectedBots().length })
              : tr("Import", "导入")}
          </Text>
        </BaseButton>
      </View>
    </View>
  );

  return (
    <FloatingLayer open={personaCreateOpen()} onClose={close} onEscape={escapePressed} closeLabel={tr("Close", "关闭")} panelClass="max-h-full max-w-full" testID="persona-create-layer">
      <If
        when={personaCreateMode() === "import"}
        else={
          <If
            when={personaCreateMode() === "form"}
            else={<PresetGallery onCustom={() => personaCreateMode.set("form")} onImport={showImport} onClose={close} />}
          >
            <View class="relative">
              {backToGallery("persona-form-back-gallery")}
              <PersonaForm
              active={() => personaCreateOpen() && personaCreateMode() === "form"}
              initialEngine={() => activeAgentId()}
              busy={() => busy()}
              onSubmit={(value) => void submit(value)}
              onCancel={close}
              footerStartSlot={
                <BaseButton
                  testID="persona-create-import"
                  onPress={showImport}
                  class={`${uiHeight(24)} flex-row items-center gap-1 rounded-md px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Icon name="sparkle" size={12} tone="subtle" />
                  <Text class={`${uiType("sm")} text-muted-foreground`}>
                    {platform.os === "macos" ? tr("Import from this Mac…", "从本机导入…") : tr("Import from this computer…", "从本机导入…")}
                  </Text>
                </BaseButton>
              }
              />
            </View>
          </If>
        }
      >
        {importView()}
      </If>
    </FloatingLayer>
  );
}
