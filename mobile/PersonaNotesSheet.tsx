import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { tr } from "../lib/i18n";
import { hapticNotification } from "../lib/layout";
import { backend } from "../store/backend";
import { closePersonaNotes, personaNotesTarget } from "../store/persona-notes";
import { toast } from "../store/app";
import { GlassPill } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { FIELD_SURFACE, PRESS } from "../ui/styles";

type NoteFile = "PERSONA.md" | "MEMORY.md";

/**
 * Remote, scope-enforced access to the two notebook files that define a Super
 * Agent. Reading is available to read-only devices; saving is refused by the
 * host unless the device is full-control.
 */
export function PersonaNotesSheet() {
  const file = signal<NoteFile>("PERSONA.md");
  const content = signal("");
  const draft = signal("");
  const loading = signal(false);
  const saving = signal(false);
  const editing = signal(false);
  const error = signal("");

  const target = () => personaNotesTarget();
  const open = () => Boolean(target());
  const close = () => closePersonaNotes();

  const load = async () => {
    const now = target();
    if (!now) return;
    const read = backend().personaRead;
    if (!read) {
      error.set(tr("This connection cannot open Super Agent notebooks.", "当前连接无法打开 Super Agent 笔记。"));
      return;
    }
    loading.set(true);
    error.set("");
    try {
      const note = await read({ personaId: now.personaId, ...(now.sessionId ? { sessionId: now.sessionId } : {}), file: file() });
      content.set(note.content);
      if (!editing()) draft.set(note.content);
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void file();
    const now = target();
    editing.set(false);
    if (now) void load();
  });

  cleanup(() => {
    editing.set(false);
  });

  const chooseFile = (next: NoteFile) => {
    if (file() === next) return;
    file.set(next);
  };

  const save = async () => {
    const now = target();
    const write = backend().personaWrite;
    if (!now || !write) return;
    saving.set(true);
    try {
      await write({ personaId: now.personaId, ...(now.sessionId ? { sessionId: now.sessionId } : {}), file: file(), content: draft() });
      content.set(draft());
      editing.set(false);
      hapticNotification("success");
      toast("success", tr("Saved", "已保存"));
    } catch (cause) {
      hapticNotification("error");
      toast("error", tr("The note could not be saved. Try again.", "笔记未保存，请重试。"));
    } finally {
      saving.set(false);
    }
  };

  const selector = (id: NoteFile, label: string) => (
    <View
      testID={id === "PERSONA.md" ? "persona-note-persona" : "persona-note-memory"}
      role="button"
      accessibilityLabel={label}
      onPress={() => chooseFile(id)}
      class={`min-h-9 flex-1 items-center justify-center rounded-full px-3 py-1.5 ${PRESS} ${file() === id ? "bg-accent" : "bg-transparent"}`}
    >
      <Text class={`text-sm font-medium ${file() === id ? "text-accent-foreground" : "text-muted-foreground"}`}>{label}</Text>
    </View>
  );

  return (
    <MobileSheet
      open={open()}
      onClose={close}
      title={target()?.title || tr("Super Agent Notebook", "Super Agent 笔记")}
      subtitle={file()}
      heightClass="h-[88%]"
      headerTrailing={
        <GlassPill
          testID="persona-note-edit-toggle"
          accessibilityLabel={editing() ? tr("Preview notebook", "预览笔记") : tr("Edit notebook", "编辑笔记")}
          label={editing() ? tr("Preview", "预览") : tr("Edit", "编辑")}
          icon="pencil"
          size="sm"
          onPress={() => {
            if (editing()) editing.set(false);
            else {
              draft.set(content());
              editing.set(true);
            }
          }}
        />
      }
      footer={
        editing() ? (
          <View class="flex-row justify-end gap-2">
            <GlassPill
              testID="persona-note-cancel"
              accessibilityLabel={tr("Cancel notebook edit", "取消编辑笔记")}
              label={tr("Cancel", "取消")}
              size="sm"
              onPress={() => {
                draft.set(content());
                editing.set(false);
              }}
            />
            <GlassPill
              testID="persona-note-save"
              accessibilityLabel={tr("Save notebook", "保存笔记")}
              label={saving() ? tr("Saving…", "保存中…") : tr("Save", "保存")}
              icon="check"
              size="sm"
              disabled={saving()}
              onPress={() => void save()}
            />
          </View>
        ) : undefined
      }
    >
      <View class="min-h-0 flex-1 gap-3 px-4 pb-3">
        <View class="h-10 flex-row items-center rounded-full bg-muted p-0.5">
          {selector("PERSONA.md", tr("Persona", "人格"))}
          {selector("MEMORY.md", tr("Memory", "记忆"))}
        </View>
        <If when={Boolean(error())}>
          <View class="flex-row items-start gap-2 rounded-2xl bg-destructive/10 px-3 py-2.5">
            <Icon name="alert" size={16} tone="destructive" />
            <Text class="min-w-0 flex-1 text-sm leading-relaxed text-destructive">{error()}</Text>
          </View>
        </If>
        <If when={loading()}>
          <Text class="px-1 text-sm text-muted-foreground">{tr("Loading notebook…", "正在加载笔记…")}</Text>
        </If>
        <If
          when={editing()}
          else={
            <Scroll class="min-h-0 flex-1" contentClass="pb-6">
              <Text testID="persona-note-preview" class="text-base leading-relaxed text-foreground">
                {content() || tr("This notebook is empty.", "这份笔记还是空的。")}
              </Text>
            </Scroll>
          }
        >
          <Input
            testID="persona-note-editor"
            value={draft()}
            onChange={({ value }) => draft.set(value)}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={tr("Notebook Markdown", "笔记 Markdown")}
            class={`min-h-0 flex-1 rounded-2xl p-3 font-mono text-sm leading-relaxed text-foreground ${FIELD_SURFACE}`}
          />
        </If>
      </View>
    </MobileSheet>
  );
}
