// The phone's reader for a Markdown/text file that lives on the paired computer.
// The file never has to exist on the phone: `remote/media-cache` shares one
// host RPC across the card probe, this page, and its copy button.
import { computed, openUrl, safeArea, Scroll, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { parentPathOf } from "../lib/file-path";
import { basename } from "../lib/format";
import { tr } from "../lib/i18n";
import { resolveMediaTarget } from "../lib/media";
import { mendSettledStrongEmphasis } from "../lib/mend";
import { remoteTextEntry } from "../remote/media-cache";
import { copyText, openLocalFile } from "../store/app";
import { backend } from "../store/backend";
import { GlassButton } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { proseClasses } from "../views/Prose";
import { PageBar, Spinner } from "./kit";

function openDocLink(url: string, documentPath: string) {
  const resolved = resolveMediaTarget(url, parentPathOf(documentPath), backend().home());
  if (resolved?.path) {
    void openLocalFile(resolved.path);
    return;
  }
  void openUrl(url);
}

export function DocViewer(props: { path: string; title?: string; onBack: () => void }) {
  const entry = () => remoteTextEntry(props.path);
  const body = () => (entry()?.status === "ready" ? entry()?.data ?? "" : "");
  const document = computed(() => TextView.parse(mendSettledStrongEmphasis(body()), { streaming: false }));
  const title = () => props.title || basename(props.path) || props.path;
  const state = () => entry()?.status ?? "loading";

  const copyAll = () => {
    const text = body();
    if (text) void copyText(text);
  };

  return (
    <View testID="mobile-doc-page" class="flex-1 bg-background">
      <View style={{ paddingTop: safeArea().top }}>
        <PageBar
          title={title()}
          onBack={props.onBack}
          backLabel={tr("Back", "返回")}
          trailing={
            <GlassButton
              testID="doc-copy"
              icon="copy"
              size="sm"
              label={tr("Copy full text", "复制全文")}
              disabled={state() !== "ready" || !body()}
              onPress={copyAll}
            />
          }
        />
      </View>
      <View testID="mobile-doc-viewer" class="min-h-0 flex-1">
        <If when={state() === "loading"}>
          <View class="flex-1 items-center justify-center gap-3 px-8">
            <Spinner size={20} />
            <Text class="text-sm text-muted-foreground">{tr("Loading document…", "正在载入文档…")}</Text>
          </View>
        </If>
        <If when={state() === "error"}>
          <View class="flex-1 items-center justify-center gap-3 px-8">
            <Icon name="file" size={28} tone="muted-foreground" />
            <Text class="text-center text-base font-medium text-foreground">{tr("Could not open the document", "无法打开文档")}</Text>
            <Text class="text-center text-sm text-muted-foreground">{entry()?.error ?? ""}</Text>
          </View>
        </If>
        <If when={state() === "ready"}>
          <Scroll class="flex-1" contentClass="px-5 pb-10 pt-2" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
            <TextView
              document={document()}
              classes={proseClasses()}
              selectable
              links="report"
              onLinkPress={({ url }) => openDocLink(url, props.path)}
            />
          </Scroll>
        </If>
      </View>
    </View>
  );
}
