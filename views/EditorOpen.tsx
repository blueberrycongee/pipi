import { Image, signal, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { openLabel, type ChoiceOptions, type EditorChoice } from "../lib/editors";
import { tr } from "../lib/i18n";
import { copyText, revealLocalFile } from "../store/app";
import { editorChoicesFor, editorFor, openWithEditor, refreshEditors, revealLabel, warmEditors } from "../store/editors";
import { Icon, type IconName } from "../ui/Icon";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";

/** Icons that would not draw, by path: asked for once, then the built-in glyph stands. */
const broken = signal<Record<string, true>>({});

const drawable = (icon?: string) => (icon && !broken()[icon] ? icon : undefined);

function glyph(choice: EditorChoice): IconName {
  if (choice.builtin === "system") return "external";
  if (choice.builtin === "pipi") return "fileEdit";
  return "code";
}

/** A choice's icon in a fixed 16×16 box: the editor's own where it was read, else a built-in glyph — never a hole. */
export function EditorGlyph(props: { choice: EditorChoice }) {
  return (
    <View class="size-4 shrink-0 items-center justify-center">
      <If when={drawable(props.choice.icon)} else={<Icon name={glyph(props.choice)} size={16} tone="muted-foreground" />}>
        {(src) => (
          <Image
            src={src()}
            class="size-4"
            style={{ objectFit: "contain" }}
            accessibilityElementsHidden
            onError={() => broken.set({ ...broken(), [src()]: true })}
          />
        )}
      </If>
    </View>
  );
}

/** What a row of the list is called: an editor by its name, pipi's page and the system's handler by what they do. */
export function choiceLabel(choice: EditorChoice): string {
  return choice.builtin === "pipi" ? openLabel(choice) : choice.name;
}

/** The file's "open with" rows: picking one opens the file there and keeps it as the preference. */
export function editorMenuItems(filePath: string, options: ChoiceOptions = {}): MenuItem[] {
  const current = editorFor(filePath, options).id;
  return editorChoicesFor(filePath, options).map((choice) => ({
    label: choiceLabel(choice),
    checked: choice.id === current,
    icon: drawable(choice.icon),
    onSelect: () => void openWithEditor(choice.id, filePath, { remember: true }),
  }));
}

function showEditorMenu(filePath: string, options: ChoiceOptions) {
  // An editor installed since the last look is in the next menu, not this one: a menu never waits.
  void refreshEditors();
  void Menu.popup([
    ...editorMenuItems(filePath, options),
    { type: "separator" },
    { label: revealLabel(), onSelect: () => void revealLocalFile(filePath) },
    { label: tr("Copy Path", "复制路径"), onSelect: () => void copyText(filePath) },
  ]);
}

/**
 * Opens a file where the person edits: the left half opens it in the editor
 * shown, the right half lists the others. Its size never changes — the icon
 * swaps inside a fixed box — so nothing beside it moves.
 */
export function EditorSplitButton(props: { path: string; inDoc?: boolean; disabled?: boolean }) {
  void warmEditors();
  const options = (): ChoiceOptions => ({ inDoc: props.inDoc });
  const choice = () => editorFor(props.path, options());
  return (
    <View
      testID="editor-split"
      class={`h-7 w-[54px] shrink-0 flex-row items-stretch overflow-hidden rounded-lg corner-squircle border-[0.5px] border-hairline bg-secondary/70 hover:border-hairline-hover ${
        props.disabled ? "opacity-40" : ""
      }`}
    >
      <BaseButton
        testID="editor-open"
        disabled={props.disabled}
        onPress={() => void openWithEditor(choice().id, props.path)}
        accessibilityLabel={openLabel(choice())}
        tooltip={props.disabled ? undefined : tip(openLabel(choice()), undefined, props.inDoc ? "top" : "bottom")}
        class={`flex-1 items-center justify-center ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
      >
        <EditorGlyph choice={choice()} />
      </BaseButton>
      <View class="my-1.5 w-px bg-border" />
      <BaseButton
        testID="editor-menu"
        disabled={props.disabled}
        onPress={() => showEditorMenu(props.path, options())}
        accessibilityLabel={tr("Open With", "打开方式")}
        tooltip={props.disabled ? undefined : tip(tr("Open With", "打开方式"), undefined, props.inDoc ? "top" : "bottom")}
        class={`w-5 items-center justify-center ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
      >
        <Icon name="chevronDown" size={12} tone="muted-foreground" />
      </BaseButton>
    </View>
  );
}
