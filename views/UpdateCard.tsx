import { cleanup, computed, createAnimatedValue, createMotion, effect, lifecycle, openUrl, reduceMotion, signal, Text, untracked, View } from "nsh";
import { TextView } from "nsh/base";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { mendStreamingMarkdown } from "../lib/mend";
import { Pip } from "../mascot/Pip";
import { appUpdate, appUpdateVisible, beginAppUpdate, dismissAppUpdate, installAppUpdate } from "../store/update";
import { Button, IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { BREATH_MS, EASING, Presence, SPRING } from "../ui/motion";
import { traceMotion } from "../ui/motion-trace";
import { POPUP } from "../ui/styles";
import { uiRowHeight, uiType } from "../ui/typography";
import { proseClasses } from "./Prose";

/**
 * The update card, floating bottom-right: an update the checker found lands
 * here — its version and notes, and the whole width of the card's foot is the
 * download's track. Pip rides the fill's leading edge toward the right end,
 * where the card's one action sits as a block parked just over a standing
 * Pip's head: "Update", then a dim "Downloading…" it waits under, then — the
 * download done — Pip's happy jump knocks it awake into "Restart".
 *
 * Errors never show here — they go to a toast, like every app error.
 */

const TRACK_W = 320; // the card is w-80 and the track is its whole foot
const TRACK_H = 6;
const PIP_W = 22;
const PIP_H = (PIP_W * 50) / 64;
const BLOB_W = TRACK_W * 0.3;
/** The block's seat: this far in from the track's right end, hovering a hair
    over Pip's head, so a happy jump's peak — ~310ms in — is the frame they meet. */
const SEAT_INSET = 8;
/** The lead-in at the track's start, so a resting Pip is not kissing the corner. */
const LEAD_INSET = 6;
const BLOCK_BOTTOM = TRACK_H + PIP_H + 2;
const sceneHeight = () => BLOCK_BOTTOM + uiRowHeight(24) + 9;
/** The beat of the jump at which Pip's head tops out and strikes the block. */
const BONK_MS = 310;

const fmtBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

/** The notes' height in the card: ~180 chars of their Markdown, cut mid-source
    and mended (`**` half-open, a code span, a link's URL) so what shows never
    reads as raw syntax. */
const NOTES_LIMIT = 180;

const HR_LINE_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const PLATFORM_SECTION_HEADING_RE =
  /^#{1,6}\s+(?:platforms?|installation|install(?:ing)?|downloads?|signing|verification|安装说明|平台说明)\s*$/i;
const PLATFORM_BOILERPLATE_PATTERNS = [
  /^\*\*macOS\*\*\s*:[\s\S]*(?:Apple Developer ID|notariz|Gatekeeper|stapled|disk image|pipi\.app)/i,
  /^\*\*Windows\*\*\s*:[\s\S]*(?:pipi-\*-windows|pipi\.exe|SmartScreen|unsigned|setup installer)/i,
  /^\*\*Linux\*\*\s*:[\s\S]*(?:pipi-\*-linux|GTK\s*4|Ubuntu)/i,
];
const REDUNDANT_VERSION_LINE_RE =
  /^(?:#{1,6}\s+)?(?:(?:pipi|release)\s+)?\[?v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\]?(?:\([^)]*\))?(?:\s*(?:[-–—]\s*\d{4}-\d{2}-\d{2}|\([^)]+\)))?\s*$/i;
const REDUNDANT_GENERIC_HEADING_RE =
  /^#{1,6}\s+(?:what['’]s\s+new|highlights?|release\s+notes?|changelog|changes|updates?|更新内容|更新亮点|更新日志|更新说明|新特性|版本亮点)\s*$/i;

type LangBucket = "zh" | "zh-hant" | "en";

function isPlatformBoilerplateParagraph(block: string): boolean {
  const trimmed = block.trim();
  return trimmed.length > 0 && PLATFORM_BOILERPLATE_PATTERNS.some((re) => re.test(trimmed));
}

function isPlatformBoilerplateTail(tail: string): boolean {
  const blocks = tail
    .trim()
    .split(/\n[ \t]*\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length === 0) return false;
  const start = PLATFORM_SECTION_HEADING_RE.test(blocks[0]) ? 1 : 0;
  if (start >= blocks.length) return true;
  return blocks.slice(start).every(isPlatformBoilerplateParagraph);
}

function stripPlatformBoilerplate(src: string): string {
  const lines = src.split("\n");
  let end = lines.length;
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && HR_LINE_RE.test(lines[i])) {
      if (isPlatformBoilerplateTail(lines.slice(i + 1).join("\n"))) {
        end = i;
        break;
      }
    }
  }

  const head = lines.slice(0, end).join("\n").trim();
  if (!head) return "";

  const kept = head.split(/\n[ \t]*\n+/).filter((block) => !isPlatformBoilerplateParagraph(block));
  while (kept.length > 0 && HR_LINE_RE.test(kept[0].trim())) kept.shift();
  while (kept.length > 0 && HR_LINE_RE.test(kept[kept.length - 1].trim())) kept.pop();
  return kept.join("\n\n").trim();
}

function stripRedundantHeadings(src: string): string {
  const lines = src.split("\n");
  let start = 0;
  while (start < lines.length) {
    const trimmed = lines[start].trim();
    if (!trimmed || HR_LINE_RE.test(trimmed)) {
      start++;
      continue;
    }
    if (REDUNDANT_VERSION_LINE_RE.test(trimmed) || REDUNDANT_GENERIC_HEADING_RE.test(trimmed)) {
      start++;
      continue;
    }
    break;
  }
  return lines.slice(start).join("\n").trim();
}

function classifyLangHeading(label: string): LangBucket | null {
  const clean = label.replace(/\s+#+$/, "").trim();
  if (/^(?:繁体中文|繁體中文|正體中文|zh-hant|zh-tw|zh-hk)(?:\s*[（(][^）)]+[）)])?$/i.test(clean)) {
    return "zh-hant";
  }
  if (/^(?:简体中文|簡體中文|中文(?:说明|更新|亮点|日志|版)?|Chinese|zh(?:-hans|-cn)?)(?:\s*[（(][^）)]+[）)])?$/i.test(clean)) {
    return "zh";
  }
  if (/^(?:English|EN)(?:\s*[（(][^）)]+[）)])?$/i.test(clean)) {
    return "en";
  }
  return null;
}

function selectLanguageSection(src: string, lang: string): string {
  const lines = src.split("\n");
  const headings: { index: number; level: number; bucket: LangBucket }[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = trimmed.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (!match) continue;
    const bucket = classifyLangHeading(match[2]);
    if (bucket) headings.push({ index: i, level: match[1].length, bucket });
  }

  if (headings.length === 0) return src;

  const sections = new Map<LangBucket, string>();
  for (let h = 0; h < headings.length; h++) {
    const cur = headings[h];
    let bodyEnd = lines.length;
    let fence = false;
    for (let i = cur.index + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
        fence = !fence;
        continue;
      }
      if (fence) continue;
      const nextHeading = trimmed.match(/^(#{1,6})\s+/);
      if (nextHeading && nextHeading[1].length <= cur.level) {
        bodyEnd = i;
        break;
      }
    }
    const bodyLines = lines.slice(cur.index + 1, bodyEnd);
    while (bodyLines.length > 0 && (!bodyLines[0].trim() || HR_LINE_RE.test(bodyLines[0]))) bodyLines.shift();
    while (bodyLines.length > 0 && (!bodyLines[bodyLines.length - 1].trim() || HR_LINE_RE.test(bodyLines[bodyLines.length - 1]))) {
      bodyLines.pop();
    }
    const body = bodyLines.join("\n").trim();
    if (body && !sections.has(cur.bucket)) sections.set(cur.bucket, body);
  }

  const normalized = (lang || "en").trim().replace(/_/g, "-").toLowerCase();
  const isZh = normalized === "zh" || normalized.startsWith("zh-");
  const isZhHant =
    isZh &&
    (normalized.includes("hant") || normalized.includes("-tw") || normalized.includes("-hk") || normalized.includes("-mo"));

  const order: LangBucket[] = isZhHant ? ["zh-hant", "zh", "en"] : isZh ? ["zh", "zh-hant", "en"] : ["en", "zh", "zh-hant"];
  for (const bucket of order) {
    const picked = sections.get(bucket);
    if (picked) return picked;
  }
  return "";
}

/**
 * Cleans release notes for the compact update card: strips legacy platform
 * signing boilerplate and redundant version titles, selects the section
 * matching `lang` when bilingual headings are present, and truncates cleanly
 * with Markdown mending.
 */
export function formatUpdateNotes(notes: string | null | undefined, lang = "en"): string {
  if (!notes) return "";
  const normalized = notes.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";

  const withoutBoilerplate = stripPlatformBoilerplate(normalized);
  if (!withoutBoilerplate) return "";

  const withoutTopHeading = stripRedundantHeadings(withoutBoilerplate);
  if (!withoutTopHeading) return "";

  const localized = stripRedundantHeadings(selectLanguageSection(withoutTopHeading, lang));
  if (!localized) return "";

  const chars = [...localized];
  if (chars.length <= NOTES_LIMIT) return localized;

  let head = chars.slice(0, NOTES_LIMIT).join("").trimEnd();
  head = head.replace(/\n[ \t]*(?:[-*+]|#{1,6}|>)[ \t]*$/, "").trimEnd();
  return mendStreamingMarkdown(`${head}…`).source;
}

export function shortNotes(notes: string | null | undefined, lang = "en"): string {
  return formatUpdateNotes(notes, lang);
}

/** The notes' typography: the card's scale — small, muted, headings only set off by weight. */
const notesClasses = computed(() => {
  const xs = uiType("xs");
  return {
    ...proseClasses(),
    root: `gap-1.5 ${xs} text-muted-foreground`,
    heading1: xs,
    heading2: xs,
    heading3: xs,
    heading4: xs,
    heading5: xs,
    heading6: xs,
    code: "rounded-sm corner-squircle bg-muted px-1 text-foreground",
    tableCell: `px-3 py-1.5 ${xs}`,
  };
});

/** One spark of the struck-block burst, popping then gone at its own delay. */
function Spark(props: { x: number; y: number; delay: number; size?: number }) {
  const m = createMotion();
  effect(() => {
    // Under reduceMotion this lands at its last frame — opacity 0, invisible.
    void m.play({
      keyframes: { opacity: [0, 1, 1, 0], scale: [0.2, 1.2, 1, 0.9], translateY: [3, 0, -1, -4] },
      duration: 640,
      delay: props.delay,
      easing: EASING.signature,
    });
  });
  cleanup(() => m.stop());
  return (
    <View class="pointer-events-none absolute" style={[{ left: props.x, top: props.y }, m.style]}>
      <Icon name="sparkle" size={props.size ?? 12} tone="brand" />
    </View>
  );
}

export function UpdateCard() {
  /** The known-total fill, 0..1. */
  const fill = createAnimatedValue(0);
  /** Where Pip stands on the track, in points — driven the way the bar is. */
  const pipPos = createAnimatedValue(LEAD_INSET);
  /** The indeterminate drift, 0..1 ping-ponging while a download's size is unknown. */
  const blob = createAnimatedValue(0);
  let blobRunning = false;
  /** The block's jolt when Pip's head strikes it at the jump's peak: it kicks
      up with a squash, and that frame flips it from its dim seat to "Restart". */
  const bump = createMotion();
  let bumpDone = false;
  /** Flips the block from its dim placeholder to "Restart" on the striking frame. */
  const woke = signal(false);
  let bumpTimer: ReturnType<typeof setTimeout> | undefined;

  /** Where the track's right end puts Pip: tucked under the block's seat. */
  const END_X = TRACK_W - PIP_W - SEAT_INSET;
  /** Pip's ride on the drifting blob: the blob's trailing end, either way it drifts. */
  const TAIL_LO = BLOB_W - PIP_W;
  const TAIL_HI = TRACK_W - PIP_W;
  const blobFillX = blob.mul(TRACK_W - BLOB_W);
  const motionActive = () => appUpdateVisible() && lifecycle() === "active";
  effect(() => {
    if (!appUpdateVisible()) return;
    traceMotion(() => "updatecard", { pipPos, blob });
  });

  const stopBlob = () => {
    if (!blobRunning) return;
    blobRunning = false;
    void blob.stop();
    void pipPos.stop();
  };
  const clearBumpTimer = () => {
    if (bumpTimer === undefined) return;
    clearTimeout(bumpTimer);
    bumpTimer = undefined;
  };
  const stopTrackMotion = () => {
    stopBlob();
    clearBumpTimer();
    void fill.stop();
    void pipPos.stop();
    void bump.stop();
  };

  effect(() => {
    const s = appUpdate();
    const reduced = reduceMotion();
    const active = motionActive();
    untracked(() => {
      if (!active) {
        stopTrackMotion();
        return;
      }
      if (s.phase !== "downloading") {
        stopBlob();
        if (s.phase === "available") {
          // Back from a failed download: the card's rest pose is an empty
          // track, not the last fraction it reached.
          void fill.stop();
          fill.set(0);
          pipPos.set(LEAD_INSET);
        }
        if (s.phase === "ready" || s.phase === "installing") {
          if (reduced) {
            fill.set(1);
            pipPos.set(END_X);
          } else {
            void fill.spring(1, SPRING.snappy);
            void pipPos.spring(END_X, SPRING.snappy);
          }
        }
        // The block wakes on the frame Pip's head reaches it (~310ms into the
        // 620ms happy jump); under reduceMotion it is simply awake already.
        if (s.phase === "ready") {
          if (reduced) {
            clearBumpTimer();
            bumpDone = true;
            void bump.stop();
            woke.set(true);
          } else if (!bumpDone && bumpTimer === undefined) {
            bumpTimer = setTimeout(() => {
              bumpTimer = undefined;
              bumpDone = true;
              woke.set(true);
              void bump.play({
                keyframes: { translateY: [0, -8, 1.5, 0], scale: [1, 1.08, 0.96, 1] },
                duration: 380,
                easing: EASING.expressive,
              });
            }, BONK_MS);
          }
        } else {
          clearBumpTimer();
          bumpDone = false;
          woke.set(false);
        }
        return;
      }
      if (s.total && s.total > 0) {
        stopBlob();
        const frac = Math.min(1, s.received / s.total);
        const x = LEAD_INSET + frac * (END_X - LEAD_INSET);
        if (reduced) {
          fill.set(frac);
          pipPos.set(x);
        } else {
          void fill.spring(frac, SPRING.gentle);
          void pipPos.spring(x, SPRING.gentle);
        }
      } else if (reduced) {
        stopBlob();
        blob.set(0.5);
        pipPos.set((TAIL_LO + TAIL_HI) / 2);
      } else if (!blobRunning) {
        blobRunning = true;
        // Two breaths a drift: the wait here keeps the working labels' tempo.
        void blob.keyframes([0, 1, 0], { duration: BREATH_MS * 2, easing: "easeInOut", iterations: "infinite", frameRate: 20 });
        void pipPos.keyframes([TAIL_LO, TAIL_HI, TAIL_LO], { duration: BREATH_MS * 2, easing: "easeInOut", iterations: "infinite", frameRate: 20 });
      }
    });
  });
  cleanup(() => {
    stopTrackMotion();
  });

  const phase = () => appUpdate().phase;
  const update = () => {
    const s = appUpdate();
    return "update" in s ? s.update : undefined;
  };
  const indeterminate = () => {
    const s = appUpdate();
    return s.phase === "downloading" && !(s.total && s.total > 0);
  };

  const title = () => {
    const v = update()?.version ?? "";
    switch (phase()) {
      case "downloading":
        return tf("Downloading pipi {v}", "正在下载 pipi {v}", {"v": v});
      case "ready":
        return tf("pipi {v} is ready", "pipi {v} 已就绪", {"v": v});
      case "installing":
        return tf("Restarting pipi {v}", "正在重启 pipi {v}", {"v": v});
      default:
        return tf("pipi {v} is available", "pipi {v} 已发布", {"v": v});
    }
  };

  const subtitle = () => {
    const s = appUpdate();
    if (s.phase === "downloading") {
      if (s.total && s.total > 0) {
        const pct = Math.min(100, Math.round((s.received / s.total) * 100));
        return `${fmtBytes(s.received)} / ${fmtBytes(s.total)} · ${pct}%`;
      }
      return `${fmtBytes(s.received)} · ${tr("downloading…", "下载中…")}`;
    }
    if (s.phase === "ready") return tr("Restart to finish updating", "重启即可完成更新");
    if (s.phase === "installing") return tr("See you in a moment", "稍后见");
    const size = s.phase === "available" ? s.update.size : undefined;
    return size ? `${tr("A new version is out", "新版本可用")} · ${fmtBytes(size)}` : tr("A new version is out", "新版本可用");
  };

  const notes = () => shortNotes(update()?.notes, activeLanguage());

  const mood = () => {
    switch (phase()) {
      case "downloading":
        return "work" as const;
      case "ready":
        return "happy" as const;
      case "installing":
        return "sleep" as const;
      default:
        return "idle" as const;
    }
  };

  const dismissable = () => phase() === "available" || phase() === "ready";

  /**
   * The block's word by phase — one seat over the track's end for all of them,
   * so the card's height never changes through the update.
   */
  const action = (): { label: string; icon?: IconName; disabled?: boolean; run?: () => void } | undefined => {
    const s = appUpdate();
    switch (s.phase) {
      case "available":
        // A code package always installs; a full update may only have a page to send the user to.
        return s.update.kind === "package" || s.update.canInstall
          ? { label: tr("Update", "更新"), icon: "download", run: () => void beginAppUpdate() }
          : { label: tr("Download", "下载"), icon: "external", run: () => void openUrl(s.update.url ?? "") };
      case "downloading":
        return { label: tr("Downloading…", "下载中…"), disabled: true };
      case "ready":
        // Until Pip's jump knocks it awake, the block keeps its dim seat.
        return woke()
          ? { label: tr("Restart", "重启"), icon: "refresh", run: () => void installAppUpdate() }
          : { label: tr("Downloading…", "下载中…"), disabled: true };
      case "installing":
        return { label: tr("Restarting…", "正在重启…"), disabled: true };
      default:
        return undefined;
    }
  };

  return (
    <View class="pointer-events-none absolute bottom-6 right-8">
      <Presence show={appUpdateVisible()} duration={220} scaleFrom={0.96}>
        <View
          testID="update-card"
          class={`pointer-events-auto w-80 gap-2.5 p-4 pb-0 ${POPUP} overflow-hidden`}
          role="alert"
        >
          {/* Head: the version line, and the way to put the card off while it may wait. */}
          <View class="flex-row items-start justify-between gap-2">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class={`shrink ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
              <Text class={`${uiType("xs")} text-muted-foreground`}>{subtitle()}</Text>
            </View>
            <If when={dismissable()}>
              <IconButton icon="x" size="sm" label={tr("Dismiss", "关闭")} tooltip={false} onPress={dismissAppUpdate} />
            </If>
          </View>

          <If when={notes()}>
            <TextView
              markdown={notes()}
              selectable
              links="open"
              codeBlockScrollbar={false}
              tableScrollbar={false}
              classes={notesClasses()}
            />
          </If>

          {/* The stage: the track is the card's whole foot, flush with its bottom
              edge; the block sits over the track's right end and Pip walks it. */}
          <View class="relative -mx-4" style={{ height: sceneHeight() }}>
            <View class="absolute inset-x-0 bottom-0 h-1.5 bg-input" />
            <If when={indeterminate()}>
              <View
                class="absolute bottom-0 left-0 h-1.5 rounded-full bg-primary"
                style={{ width: BLOB_W, transform: [{ translateX: blobFillX }] }}
              />
            </If>
            <If when={!indeterminate()}>
              <View
                class="absolute bottom-0 left-0 h-1.5 bg-primary"
                style={{ width: TRACK_W, transformOrigin: "left center", transform: [{ scaleX: fill }] }}
              />
            </If>
            <View
              class="pointer-events-none absolute"
              style={{ bottom: TRACK_H - 1, transform: [{ translateX: pipPos }] }}
            >
              <Pip size={PIP_W} mood={mood()} still={!motionActive()} />
            </View>
            <View class="absolute" style={{ right: SEAT_INSET, bottom: BLOCK_BOTTOM }}>
              <View style={[{ transformOrigin: "center bottom" }, bump.style]}>
                <If when={action()}>
                  <Button
                    testID="update-card-action"
                    label={action()!.label}
                    icon={action()!.icon}
                    disabled={action()!.disabled}
                    variant="primary"
                    size="sm"
                    class="w-28"
                    onPress={() => action()?.run?.()}
                  />
                </If>
              </View>
            </View>
            <If when={woke()}>
              <Spark x={TRACK_W - 26} y={30} delay={0} size={10} />
              <Spark x={TRACK_W - 50} y={0} delay={90} />
              <Spark x={TRACK_W - 86} y={8} delay={180} size={10} />
            </If>
          </View>
        </View>
      </Presence>
    </View>
  );
}
