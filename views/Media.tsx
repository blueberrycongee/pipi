import * as fs from "fs/promises";
import { AudioPlayer, cleanup, context, createAnimatedValue, effect, Image, openUrl, PanResponder, platform, reduceMotion, signal, Text, untracked, Video, View, windowSize, type GestureResponderEvent, type VideoRef, type ViewRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Menu } from "nsh/desktop";
import { createFileProbeCache, type FileProbe } from "../lib/file-probe-cache";
import { compactPath, tildePath } from "../lib/format";
import { tr } from "../lib/i18n";
import { fitImageBox, imageSizeFromBase64, type ImageDimensions } from "../lib/image-size";
import { hapticLight } from "../lib/layout";
import {
  collectTranscriptImages,
  extensionLabel,
  findMediaImageIndex,
  formatBytes,
  formatMediaDuration,
  inlineMediaSrc,
  isPreviewableImage,
  mediaImageSrc,
  mediaSource,
  type MediaItem,
  type MediaKind,
} from "../lib/media";
import { readVideoDimensions } from "../lib/video-size";
import { remoteMediaEntry, type RemoteMediaEntry } from "../remote/media-cache";
import { openLocalFile, revealLocalFile, transcriptRows, workspacePath } from "../store/app";
import { backend } from "../store/backend";
import { revealLabel } from "../store/editors";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { FOCUS_RING, GLASS_CLEAR, GLASS_CONTROL_SURFACE, GLASS_PILL_SURFACE, GLASS_REGULAR, GLASS_SURFACE_WASH, HOVER_REVEAL, PRESS, PRESS_SCALE, surfaceForOs } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiScale, uiType } from "../ui/typography";
import { closeZoom, isZoomOpen, LIGHTBOX_HUD_INTERACTIVE, LIGHTBOX_HUD_SURFACE, openZoom, zoomStageSafeY } from "../ui/Zoom";
import { EditorSplitButton } from "./EditorOpen";
import { copyLocationItems, imageMenuItems, openMediaItems } from "./MediaMenu";
import { ZoomImage, type ZoomGalleryEntry } from "./ZoomImage";

/**
 * The enclosing conversation's ordered previewable image stream, plus whether
 * its lightboxes use that stream at all. Normal sessions do: opening any photo
 * lets `←` / `→` step across neighboring photos. A personal agent instead
 * keeps each lightbox inside the clicked message or presented-file group — a
 * long-running companionship never becomes one endless filmstrip.
 */
export interface MediaStreamScope {
  images: () => readonly MediaItem[];
  isolateGroups?: () => boolean;
}

export const MediaStreamContext = context<MediaStreamScope | undefined>(undefined);

// ── File probe cache & single-playback coordination ───────────────────────────

const FILE_PROBE_CACHE_ENTRIES = 512;
const probingPaths = new Set<string>();
const videoDimsAttempted = new Set<string>();
const fileProbes = createFileProbeCache(FILE_PROBE_CACHE_ENTRIES, (path) => probingPaths.has(path));
const probeBackendIds = new WeakMap<object, number>();
let probeBackendSeq = 0;

/** A path's meaning belongs to one backend/connection; the same POSIX path on another computer is another file. */
function probeKey(filePath: string): string {
  const current = backend() as object;
  let id = probeBackendIds.get(current);
  if (!id) {
    id = ++probeBackendSeq;
    probeBackendIds.set(current, id);
  }
  return `${id}:${filePath}`;
}

/** True once a file path has been probed and confirmed absent on the machine that owns it. */
export function isKnownMissingPath(filePath: string): boolean {
  return fileProbes.read(probeKey(filePath))?.exists === false;
}

/** Active inline playback item id so starting one video/audio pauses any sibling player. */
const activePlaybackId = signal<string | undefined>(undefined);

export type FileProbeDimsMode = boolean | "image" | "video";

export function useFileProbe(filePath: () => string | undefined, wantImageSize: () => FileProbeDimsMode): () => FileProbe | undefined {
  effect(() => {
    const target = filePath();
    const rawDims = wantImageSize();
    const dimsKind: false | "image" | "video" = rawDims === true ? "image" : rawDims;
    if (!target) return;
    const key = probeKey(target);
    const cached = fileProbes.peek(key);
    if (cached) {
      const dimsReady = !dimsKind || !cached.exists || cached.width !== undefined || (dimsKind === "video" && videoDimsAttempted.has(key));
      const statReady = !cached.exists || cached.size !== undefined;
      if (dimsReady && statReady) return;
    }
    if (probingPaths.has(key)) return;
    probingPaths.add(key);
    void (async () => {
      let next: FileProbe = { exists: false };
      try {
        const remoteStat = backend().statRemoteFile;
        if (remoteStat) {
          // A transcript opened on a phone names paths on the computer. Probing
          // those names against the phone's own filesystem is how real files
          // used to turn into the red "not found" state; ask the host instead.
          const st = await remoteStat(target).catch(() => undefined);
          if (st?.exists) next = { exists: true, size: st.size };
        } else {
          const st = await fs.stat(target).catch(() => undefined);
          if (st?.isFile()) {
            let dims: { width: number; height: number } | undefined;
            if (dimsKind === "image") {
              dims = await Image.getSize(target).catch(() => undefined);
            } else if (dimsKind === "video") {
              dims = await readVideoDimensions(target).catch(() => undefined);
              if (videoDimsAttempted.size > FILE_PROBE_CACHE_ENTRIES * 2) videoDimsAttempted.clear();
              videoDimsAttempted.add(key);
            }
            next = {
              exists: true,
              size: st.size,
              ...(dims && dims.width > 0 && dims.height > 0 ? { width: dims.width, height: dims.height } : {}),
            };
          }
        }
      } catch {
        next = { exists: false };
      }
      probingPaths.delete(key);
      if (next.exists) fileProbes.merge(key, next);
      else fileProbes.complete(key, next);
    })();
  });
  return () => {
    const target = filePath();
    return target ? fileProbes.read(probeKey(target)) : undefined;
  };
}

function kindIcon(kind: MediaKind): IconName {
  if (kind === "image") return "image";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "archive") return "archive";
  return "file";
}

function remoteHost(url?: string): string {
  if (!url) return "";
  const hit = /^https?:\/\/([^/]+)/i.exec(url);
  return hit ? hit[1] : url;
}

const hasInlineImagePayload = (item: MediaItem) => Boolean(item.data || item.src?.startsWith("data:"));

function remoteImageEntry(item: MediaItem): RemoteMediaEntry | undefined {
  if (!item.path || !backend().readRemoteFile || hasInlineImagePayload(item)) return undefined;
  return remoteMediaEntry(item.path, "base64");
}

/** The image source to draw. On a phone the path is the computer's name for the file, so the cached host bytes outrank the path itself. */
function displayMediaImageSrc(item: MediaItem): string | undefined {
  if (item.path && backend().readRemoteFile) {
    if (item.src?.startsWith("data:")) return item.src;
    if (item.data) return inlineMediaSrc(item.data, item.mimeType, item);
    const remote = remoteImageEntry(item);
    return remote?.status === "ready" ? remote.src : undefined;
  }
  return mediaImageSrc(item);
}

function remoteImageLoading(item: MediaItem): boolean {
  return remoteImageEntry(item)?.status === "loading";
}

function openMediaItem(item: MediaItem) {
  if (item.path) void openLocalFile(item.path);
  else if (item.remoteUrl) void openUrl(item.remoteUrl);
}

function showMediaPopup(item: MediaItem, pos: { x: number; y: number }, canZoom = false, zoomOptions?: MediaZoomOptions) {
  if (!platform.desktop) return;
  const remotePreview = (item.kind === "image" || item.kind === "video") && /^https:\/\//i.test(item.remoteUrl ?? "");
  const preview = canZoom || remotePreview;
  const entries = [
    ...(preview ? [{ label: tr("Preview", "预览"), onSelect: () => openMediaZoom(item, zoomOptions) }] : []),
    ...(preview && item.kind === "image" ? imageMenuItems(item) : []),
    ...openMediaItems(item, true),
    ...copyLocationItems(item),
  ];
  if (entries.length) Menu.popup(entries, pos);
}

// ── Zoom Layer Preview (Images & Video) ───────────────────────────────────────

export interface MediaZoomOptions {
  startAtSeconds?: number;
  /** Primary ordered image gallery (typically the conversation's full photo stream). */
  gallery?: readonly MediaItem[];
  /** Local sibling gallery fallback when the clicked item isn't in `gallery`. */
  fallbackGallery?: readonly MediaItem[];
}

/**
 * Resolves the gallery a clicked image belongs to. The stream remains primary
 * in ordinary coding sessions; an isolated scope (Personal Agent) makes the
 * clicked item's own siblings the whole gallery, with an empty array standing
 * for "just this one" rather than asking for the transcript fallback.
 */
export function mediaZoomOptions(scope: MediaStreamScope | undefined, siblings?: readonly MediaItem[]): MediaZoomOptions {
  if (scope?.isolateGroups?.()) return { gallery: siblings ?? [] };
  return { gallery: scope?.images(), fallbackGallery: siblings };
}

function ZoomActions(props: { item: MediaItem }) {
  return (
    <If when={props.item.path || props.item.remoteUrl}>
      <View class="flex-row items-center gap-0.5">
        <IconButton
          icon="external"
          size="sm"
          tone="lightbox-ink"
          class={`size-7 rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
          label={tr("Open", "打开")}
          onPress={() => openMediaItem(props.item)}
        />
        <If when={props.item.path}>
          {(p) => (
            <IconButton
              icon="folder"
              size="sm"
              tone="lightbox-ink"
              class={`size-7 rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
              label={revealLabel()}
              onPress={() => void revealLocalFile(p())}
            />
          )}
        </If>
        <View class="mx-0.5 h-3.5 w-px bg-lightbox-border" />
      </View>
    </If>
  );
}

function ZoomVideoPlayer(props: { src: string; item: MediaItem; startAt?: number; natural?: ImageDimensions; onMeasureNatural?: (dims: ImageDimensions) => void }) {
  const paused = signal(false);
  const muted = signal(false);
  const dims = signal<ImageDimensions | undefined>(props.natural);
  const win = untracked(windowSize);
  const stage = signal<ImageDimensions>({
    width: Math.max(360, win.width || 1120),
    height: Math.max(240, win.height || 820),
  });
  let videoRef: VideoRef | undefined;
  let sought = false;
  const box = () => {
    const s = stage();
    const safeY = zoomStageSafeY();
    const maxWidth = Math.max(320, Math.floor(s.width - 64));
    const maxHeight = Math.max(200, Math.floor(s.height - safeY * 2));
    return fitImageBox(dims(), {
      maxWidth,
      maxHeight,
      minWidth: Math.min(360, maxWidth),
      minHeight: Math.min(200, maxHeight),
      fallback: { width: Math.min(maxWidth, 960), height: Math.min(maxHeight, 540) },
      upscale: false,
    });
  };

  return (
    <View
      class="size-full items-center justify-center"
      onContextMenu={platform.desktop ? (e) => {
        const item = props.item;
        void Menu.popup([
          { label: paused() ? tr("Play", "播放") : tr("Pause", "暂停"), onSelect: () => paused.update((v) => !v) },
          { label: muted() ? tr("Unmute", "取消静音") : tr("Mute", "静音"), onSelect: () => muted.update((v) => !v) },
          Boolean(item.path || item.remoteUrl) && { type: "separator" },
          ...openMediaItems(item),
          ...copyLocationItems(item),
        ], e.pagePosition);
      } : undefined}
      onPress={(e) => {
        const s = untracked(stage);
        const b = untracked(box);
        const left = (s.width - b.width) / 2;
        const top = (s.height - b.height) / 2;
        if (e.position.x < left || e.position.x > left + b.width || e.position.y < top || e.position.y > top + b.height) {
          closeZoom();
        }
      }}
      onLayout={(e) => {
        const w = Math.round(e.bounds.size.width);
        const h = Math.round(e.bounds.size.height);
        if (w > 0 && h > 0) stage.set({ width: w, height: h });
      }}
    >
      <View class="overflow-hidden rounded-xl corner-squircle border-[0.5px] border-lightbox-border shadow-popover" style={{ width: box().width, height: box().height }}>
        <Video
          ref={(r) => {
            videoRef = r;
          }}
          src={props.src}
          testID="zoom-video"
          controls
          muted={muted()}
          paused={paused() || !isZoomOpen()}
          audioSession="playback"
          class="size-full"
          style={{ width: box().width, height: box().height }}
          onLoad={(e) => {
            if (e.size.width > 0 && e.size.height > 0) {
              const next = { width: e.size.width, height: e.size.height };
              dims.set(next);
              props.onMeasureNatural?.(next);
            }
            if (!sought && props.startAt && props.startAt > 0.25) {
              sought = true;
              videoRef?.seek(props.startAt);
            }
          }}
          onEnd={() => paused.set(true)}
        />
      </View>
    </View>
  );
}

function resolveGallery(item: MediaItem, options?: MediaZoomOptions): { items: MediaItem[]; index: number } {
  const filterPreviewable = (list?: readonly MediaItem[]) =>
    (list ?? []).filter((entry) => isPreviewableImage(entry, isKnownMissingPath));

  const candidates: readonly (readonly MediaItem[] | undefined)[] = [
    options?.gallery,
    options?.fallbackGallery,
    options?.gallery === undefined && options?.fallbackGallery === undefined
      ? collectTranscriptImages(untracked(transcriptRows), {
          cwd: untracked(workspacePath),
          home: backend().home(),
          isMissingPath: isKnownMissingPath,
        })
      : undefined,
  ];

  for (const list of candidates) {
    const valid = filterPreviewable(list);
    if (!valid.length) continue;
    const hit = findMediaImageIndex(valid, item);
    if (hit >= 0) return { items: valid, index: hit };
  }
  return { items: [item], index: 0 };
}

function ZoomImageStage(props: {
  items: readonly MediaItem[];
  activeIndex: () => number;
  setIndex: (index: number) => void;
  natural: () => ImageDimensions | undefined;
  onMeasureNatural: (dims: ImageDimensions) => void;
}) {
  const current = () => props.items[props.activeIndex()] ?? props.items[0];
  // Probe on-disk size/dimensions for whichever stream photo is currently shown (even if scrolled off-screen earlier).
  useFileProbe(
    () => current().path,
    () => Boolean(current().path),
  );
  const galleryEntries: ZoomGalleryEntry[] = props.items.map((entry, idx) => ({
    id: `${idx}:${entry.id}`,
    src: () => displayMediaImageSrc(entry) ?? "",
    title: entry.title,
  }));

  const step = (delta: number) => {
    const next = props.activeIndex() + delta;
    if (next < 0 || next >= props.items.length) return;
    props.setIndex(next);
  };

  return (
    <ZoomImage
      item={current()}
      src={displayMediaImageSrc(current()) ?? ""}
      title={current().title}
      natural={props.natural()}
      gallery={galleryEntries}
      activeIndex={props.activeIndex()}
      canPrev={props.activeIndex() > 0}
      canNext={props.activeIndex() < props.items.length - 1}
      onPrev={() => step(-1)}
      onNext={() => step(1)}
      onSelectIndex={(idx) => {
        if (idx >= 0 && idx < props.items.length) props.setIndex(idx);
      }}
      onMeasureNatural={props.onMeasureNatural}
      onClose={closeZoom}
    />
  );
}

export function openMediaZoom(item: MediaItem, startOrOptions?: number | MediaZoomOptions) {
  const options: MediaZoomOptions | undefined =
    typeof startOrOptions === "number" ? { startAtSeconds: startOrOptions } : startOrOptions;
  activePlaybackId.set(undefined);
  // Link cards only load remote media after an explicit Preview.
  if (item.remoteUrl && /^https:\/\//i.test(item.remoteUrl) && !mediaSource(item)) item = { ...item, src: item.remoteUrl };
  const videoSrc = item.kind === "video" ? mediaSource(item) : undefined;
  if (item.kind === "video" && videoSrc) {
    const measuredVideoDims = signal<ImageDimensions | undefined>(untracked(() => inlineVideoNaturalDims(item)));
    const currentVideoNatural = (): ImageDimensions | undefined => inlineVideoNaturalDims(item) ?? measuredVideoDims();
    openZoom({
      layout: "stage",
      title: item.title,
      subtitle: () => {
        const nat = currentVideoNatural();
        const sizeText = formatBytes(item.size ?? (item.path ? fileProbes.read(probeKey(item.path))?.size : undefined));
        const dimText = nat ? `${nat.width} × ${nat.height}` : "";
        return [dimText, sizeText].filter(Boolean).join(" · ") || undefined;
      },
      actions: () => <ZoomActions item={item} />,
      render: () => (
        <ZoomVideoPlayer
          src={videoSrc}
          item={item}
          startAt={options?.startAtSeconds}
          natural={currentVideoNatural()}
          onMeasureNatural={(dims) => {
            measuredVideoDims.set(dims);
            rememberInlineVideoDimensions(item.path, dims.width, dims.height);
          }}
        />
      ),
    });
    return;
  }

  const src = displayMediaImageSrc(item);
  const waitsForRemote = item.kind === "image" && Boolean(item.path && backend().readRemoteFile);
  if (!src && !waitsForRemote) {
    openMediaItem(item);
    return;
  }

  const { items, index: initialIndex } = resolveGallery(item, options);
  const activeIndex = signal(initialIndex);
  const measuredDims = signal<Record<string, ImageDimensions>>({});

  const current = () => items[activeIndex()] ?? items[0];
  const currentKey = () => `${activeIndex()}:${displayMediaImageSrc(current()) ?? current().id}`;
  const currentProbe = () => {
    const p = current().path;
    return p ? fileProbes.read(probeKey(p)) : undefined;
  };
  const currentNatural = (): ImageDimensions | undefined => {
    const it = current();
    if (it.width && it.height) return { width: it.width, height: it.height };
    const p = currentProbe();
    if (p?.width && p?.height) return { width: p.width, height: p.height };
    if (it.data) {
      const parsed = imageSizeFromBase64({ data: it.data, mimeType: it.mimeType ?? "image/png" });
      if (parsed) return parsed;
    }
    return measuredDims()[currentKey()];
  };

  openZoom({
    layout: "stage",
    badge: () => (items.length > 1 ? `${activeIndex() + 1} / ${items.length}` : undefined),
    title: () => current().title,
    subtitle: () => {
      const it = current();
      const p = currentProbe();
      const nat = currentNatural();
      const sizeText = formatBytes(it.size ?? p?.size);
      const dimText = nat ? `${nat.width} × ${nat.height}` : "";
      return [dimText, sizeText].filter(Boolean).join(" · ") || undefined;
    },
    actions: () => <ZoomActions item={current()} />,
    render: () => (
      <ZoomImageStage
        items={items}
        activeIndex={activeIndex}
        setIndex={(idx) => activeIndex.set(idx)}
        natural={currentNatural}
        onMeasureNatural={(dims) => {
          const key = untracked(currentKey);
          const prev = untracked(measuredDims)[key];
          if (prev && prev.width === dims.width && prev.height === dims.height) return;
          measuredDims.update((map) => ({ ...map, [key]: dims }));
        }}
      />
    ),
  });
}

// ── File / Document / Fallback Card ───────────────────────────────────────────

export function InlineFileCard(props: { item: MediaItem; compact?: boolean; statusNote?: string }) {
  const probe = useFileProbe(() => props.item.path, () => false);
  const home = backend().home();
  const isMissing = () => props.item.missing === true || (props.item.path !== undefined && probe()?.exists === false);
  const targetTip = () => {
    const target = props.item.path ? tildePath(props.item.path, home) : props.item.remoteUrl;
    return target && target !== props.item.title ? tip(target) : undefined;
  };
  const byteSize = () => props.item.size ?? probe()?.size;
  const ext = () => extensionLabel(props.item.path ?? props.item.remoteUrl ?? props.item.title, props.item.mimeType);
  const metaText = () => {
    const parts: string[] = [ext()];
    if (isMissing()) parts.push(tr("File not found", "文件不存在"));
    else if (props.statusNote) parts.push(props.statusNote);
    else {
      const sz = formatBytes(byteSize());
      if (sz) parts.push(sz);
      if (props.item.path) parts.push(compactPath(tildePath(props.item.path, home), props.compact ? 26 : 38));
      else if (props.item.remoteUrl) parts.push(remoteHost(props.item.remoteUrl));
    }
    return parts.filter(Boolean).join(" · ");
  };

  return (
    <View
      testID="media-file-card"
      class={`group flex-row items-center overflow-hidden rounded-xl corner-squircle border border-border bg-card ${
        props.compact ? "max-w-88" : "w-full max-w-120"
      }`}
      onContextMenu={(e: { pagePosition: { x: number; y: number } }) => showMediaPopup(props.item, e.pagePosition)}
    >
      <BaseButton
        onPress={() => openMediaItem(props.item)}
        disabled={isMissing()}
        accessibilityLabel={props.item.title}
        tooltip={targetTip()}
        class={`min-w-0 flex-1 flex-row items-center gap-2.5 px-2.5 py-2 ${PRESS} ${FOCUS_RING} hover:bg-accent/45 disabled:opacity-65`}
      >
        <View class={`size-9 shrink-0 items-center justify-center rounded-lg corner-squircle ${isMissing() ? "bg-destructive/10" : "bg-muted"}`}>
          <Icon name={kindIcon(props.item.kind)} size={16} tone={isMissing() ? "destructive" : "muted-foreground"} />
        </View>
        <View class="min-w-0 flex-1">
          <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{props.item.title}</Text>
          <If when={props.item.caption}>
            {(c) => <Text class={`truncate ${uiType("xs")} text-muted-foreground`}>{c()}</Text>}
          </If>
          <Text class={`truncate ${uiType("xs")} tabular-nums ${isMissing() ? "text-destructive" : "text-subtle"}`}>{metaText()}</Text>
        </View>
      </BaseButton>
      <If when={!isMissing() && (props.item.path || props.item.remoteUrl)}>
        <View class="shrink-0 flex-row items-center pr-2">
          <If
            when={props.item.path}
            else={<IconButton icon="external" size="sm" label={tr("Open", "打开")} onPress={() => openMediaItem(props.item)} />}
          >
            {(p) => <EditorSplitButton path={p()} />}
          </If>
        </View>
      </If>
    </View>
  );
}

// ── Inline Image Card ─────────────────────────────────────────────────────────

export function InlineImageCard(props: {
  item: MediaItem;
  gallery?: boolean;
  compact?: boolean;
  siblings?: readonly MediaItem[];
  fallback?: boolean;
  onError?: () => void;
}) {
  const stream = MediaStreamContext();
  const zoomOptions = (): MediaZoomOptions => mediaZoomOptions(stream, props.siblings);
  const src = () => displayMediaImageSrc(props.item);
  const probe = useFileProbe(
    () => props.item.path,
    () => Boolean(props.item.path && !(props.item.width && props.item.height)),
  );
  const loadedDims = signal<ImageDimensions | undefined>(undefined);
  const errored = signal(false);
  const measuredWidth = signal(0);
  let trackedSrc = untracked(src);
  let frozenBox: ImageDimensions | undefined;

  effect(() => {
    const next = src();
    if (next !== trackedSrc) {
      trackedSrc = next;
      frozenBox = undefined;
      untracked(() => {
        loadedDims.set(undefined);
        errored.set(false);
      });
    }
  });

  const remotePending = () => remoteImageLoading(props.item);
  const isMissing = () => (props.item.missing === true || (props.item.path !== undefined && probe()?.exists === false)) && !remotePending();
  const canRenderNative = () => Boolean(src()) && !props.item.remoteUrl && !isMissing() && !errored();
  const showImageSurface = () => canRenderNative() || remotePending();

  const box = (): ImageDimensions => {
    if (props.compact) return { width: 144, height: 108 };
    if (props.gallery) return { width: 224, height: 152 };
    if (frozenBox) return frozenBox;
    const p = probe();
    const natural =
      (props.item.width && props.item.height ? { width: props.item.width, height: props.item.height } : undefined) ??
      (p?.width && p?.height ? { width: p.width, height: p.height } : undefined) ??
      (props.item.data ? imageSizeFromBase64({ data: props.item.data, mimeType: props.item.mimeType ?? "image/png" }) : undefined) ??
      loadedDims();
    frozenBox = fitImageBox(natural, {
      maxWidth: 520,
      maxHeight: 340,
      minWidth: 120,
      minHeight: 84,
      fallback: { width: 320, height: 210 },
      upscale: false,
    });
    return frozenBox;
  };

  const displayBox = (): ImageDimensions => {
    const base = box();
    const measured = measuredWidth();
    if (measured <= 0 || measured >= base.width) return base;
    const scale = measured / base.width;
    return { width: measured, height: Math.max(1, Math.round(base.height * scale)) };
  };

  return (
    <If
      when={showImageSurface()}
      else={
        props.fallback === false ? undefined : (
          <InlineFileCard item={props.item} compact={props.compact} statusNote={errored() ? tr("Cannot preview", "无法预览") : undefined} />
        )
      }
    >
      <View
        testID="media-image-card"
        class="group relative min-w-0 max-w-full self-start overflow-hidden rounded-xl corner-squircle bg-sunken"
        style={{ width: box().width, height: displayBox().height }}
        onLayout={(e) => {
          const width = e.bounds.size.width;
          if (width > 0 && Math.abs(width - measuredWidth()) > 0.5) measuredWidth.set(width);
        }}
        onContextMenu={(e: { pagePosition: { x: number; y: number } }) => showMediaPopup(props.item, e.pagePosition, true, zoomOptions())}
      >
        <BaseButton
          testID="media-image-preview"
          onPress={() => openMediaZoom(props.item, zoomOptions())}
          accessibilityLabel={props.item.title || tr("Preview image", "预览图片")}
          tooltip={props.item.caption ? tip(props.item.caption) : undefined}
          class={`size-full ${PRESS} ${FOCUS_RING}`}
        >
          <If
            when={Boolean(src())}
            else={
              <View testID="media-image-loading" class="size-full items-center justify-center bg-secondary/35">
                <Icon name="image" size={22} tone="muted-foreground" />
                <Text class={`mt-2 ${uiType("xs")} text-muted-foreground`}>{tr("Loading image…", "正在载入图片…")}</Text>
              </View>
            }
          >
            <Image
              src={src()!}
              class="size-full"
              style={{ objectFit: props.gallery || props.compact ? "cover" : "contain" }}
              accessibilityLabel={props.item.title}
              onLoad={(e) => {
                if (e.size.width > 0 && e.size.height > 0) loadedDims.set({ width: e.size.width, height: e.size.height });
              }}
              onError={() => {
                errored.set(true);
                props.onError?.();
              }}
            />
          </If>
        </BaseButton>
        <View class="pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] border-hairline-hover" />
        <View
          class={`absolute right-1.5 top-1.5 flex-row items-center gap-0.5 p-0.5 ${GLASS_PILL_SURFACE} ${HOVER_REVEAL}`}
          style={GLASS_CLEAR}
        >
          <IconButton
            icon="expand"
            size="sm"
            tone="foreground"
            label={tr("Expand", "放大")}
            class="rounded-full"
            onPress={() => openMediaZoom(props.item, zoomOptions())}
          />
          <If when={props.item.path}>
            {(p) => (
              <IconButton
                icon="folder"
                size="sm"
                tone="foreground"
                label={revealLabel()}
                class="rounded-full"
                onPress={() => void revealLocalFile(p())}
              />
            )}
          </If>
        </View>
      </View>
    </If>
  );
}

// ── Inline Video Card & Player ────────────────────────────────────────────────

export function inlineVideoNaturalDims(item: Pick<MediaItem, "path" | "width" | "height">): ImageDimensions | undefined {
  if (item.width && item.height) return { width: item.width, height: item.height };
  const probe = item.path ? fileProbes.read(probeKey(item.path)) : undefined;
  if (probe?.width && probe?.height) return { width: probe.width, height: probe.height };
  return undefined;
}

export function rememberInlineVideoDimensions(filePath: string | undefined, width: number, height: number) {
  if (!filePath || width <= 0 || height <= 0) return;
  fileProbes.merge(probeKey(filePath), { exists: true, width, height });
}

export function inlineVideoFrameBox(natural: ImageDimensions | undefined, compact = false): ImageDimensions {
  if (!natural || natural.width <= 0 || natural.height <= 0) {
    return compact ? { width: 224, height: 126 } : { width: 520, height: 293 };
  }
  const { width: nw, height: nh } = natural;
  const isPortrait = nh > nw;
  if (compact) {
    const maxW = isPortrait ? 160 : 240;
    const maxH = 160;
    let scale = Math.min(1, maxW / nw, maxH / nh);
    if (nw * scale < 96 && nh * scale < 96) {
      scale = Math.min(maxW / nw, maxH / nh, Math.max(96 / nw, 96 / nh));
    }
    return {
      width: Math.max(1, Math.round(nw * scale)),
      height: Math.max(1, Math.round(nh * scale)),
    };
  }
  const maxW = isPortrait ? 320 : 520;
  const maxH = isPortrait ? 380 : 340;
  let scale = Math.min(1, maxW / nw, maxH / nh);
  if (nw * scale < 200 && nh * scale < 136) {
    scale = Math.min(maxW / nw, maxH / nh, Math.max(200 / nw, 136 / nh));
  }
  return {
    width: Math.max(1, Math.round(nw * scale)),
    height: Math.max(1, Math.round(nh * scale)),
  };
}

export function scaleInlineVideoBox(base: ImageDimensions, measuredWidth: number): ImageDimensions {
  if (measuredWidth <= 0 || measuredWidth >= base.width) return base;
  const scale = measuredWidth / base.width;
  return { width: measuredWidth, height: Math.max(1, Math.round(base.height * scale)) };
}

export function InlineVideoCard(props: { item: MediaItem; compact?: boolean }) {
  const src = () => mediaSource(props.item);
  const probe = useFileProbe(
    () => props.item.path,
    () => (props.item.path && !(props.item.width && props.item.height) ? "video" : false),
  );
  const paused = signal(true);
  const muted = signal(false);
  const duration = signal(0);
  const currentTime = signal(0);
  const videoDims = signal<ImageDimensions | undefined>(untracked(() => inlineVideoNaturalDims(props.item)));
  const errored = signal(false);
  const scrubWidth = signal(0);
  const measuredWidth = signal(0);
  const hovered = signal(false);
  const hudAwake = signal(false);
  const dragging = signal(false);
  const videoOpacity = createAnimatedValue(0);
  let videoRef: VideoRef | undefined;
  let scrubberRef: ViewRef | undefined;
  let scrubberPageX: number | null = null;
  let scrubberMeasuredW = 0;
  let scrubberMeasureEpoch = 0;
  let hudTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMoveWakeAt = 0;
  let trackedSrc = untracked(src);
  let frozenFrameBox: ImageDimensions | undefined;

  const clearHudTimer = () => {
    if (hudTimer !== undefined) {
      clearTimeout(hudTimer);
      hudTimer = undefined;
    }
  };

  const scheduleHudHide = (delayMs: number) => {
    clearHudTimer();
    if (untracked(paused) || untracked(dragging)) return;
    hudTimer = setTimeout(() => {
      hudTimer = undefined;
      if (!untracked(paused) && !untracked(dragging)) hudAwake.set(false);
    }, delayMs);
  };

  const wakeHud = (delayMs = platform.desktop ? 1800 : 2500) => {
    hudAwake.set(true);
    if (!untracked(paused) && !untracked(dragging)) scheduleHudHide(delayMs);
    else clearHudTimer();
  };

  const resetVideoReveal = () => {
    void videoOpacity.stop();
    videoOpacity.set(0);
  };
  const revealVideo = () => {
    void videoOpacity.stop();
    if (reduceMotion()) videoOpacity.set(1);
    else void videoOpacity.timing(1, { duration: 140, easing: EASING.out });
  };
  const handleVideoLoad = (e: { duration: number; size: ImageDimensions }) => {
    if (e.duration > 0) duration.set(e.duration);
    if (e.size.width > 0 && e.size.height > 0) {
      const dims = { width: e.size.width, height: e.size.height };
      videoDims.set(dims);
      rememberInlineVideoDimensions(props.item.path, dims.width, dims.height);
    }
    revealVideo();
  };

  effect(() => {
    const nextSrc = src();
    if (nextSrc !== trackedSrc) {
      trackedSrc = nextSrc;
      frozenFrameBox = undefined;
      scrubberPageX = null;
      scrubberMeasuredW = 0;
      clearHudTimer();
      untracked(() => {
        if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
        paused.set(true);
        hudAwake.set(false);
        dragging.set(false);
        hovered.set(false);
        duration.set(0);
        currentTime.set(0);
        videoDims.set(inlineVideoNaturalDims(props.item));
        errored.set(false);
        resetVideoReveal();
        videoRef = undefined;
      });
    }
  });

  // Pause automatically if another inline player or the zoom layer takes over.
  effect(() => {
    const active = activePlaybackId();
    if (active !== props.item.id && !untracked(paused)) {
      clearHudTimer();
      untracked(() => {
        paused.set(true);
        hudAwake.set(false);
        dragging.set(false);
      });
    }
  });

  cleanup(() => {
    clearHudTimer();
    if (untracked(activePlaybackId) === props.item.id) activePlaybackId.set(undefined);
    void videoOpacity.stop();
  });

  const isMissing = () => props.item.missing === true || (props.item.path !== undefined && probe()?.exists === false);
  const canRenderNative = () => Boolean(src()) && !props.item.remoteUrl && !isMissing() && !errored();

  const naturalDims = (): ImageDimensions | undefined => inlineVideoNaturalDims(props.item) ?? videoDims();

  const frameBox = () => {
    if (frozenFrameBox) return frozenFrameBox;
    const nat = naturalDims();
    const box = inlineVideoFrameBox(nat, props.compact);
    if (nat) frozenFrameBox = box;
    return box;
  };

  const mediaBox = (): ImageDimensions => scaleInlineVideoBox(frameBox(), measuredWidth());

  const measureCard = (e: { bounds: { size: { width: number } } }) => {
    const width = e.bounds.size.width;
    if (width > 0 && Math.abs(width - measuredWidth()) > 0.5) measuredWidth.set(width);
  };

  const togglePlay = () => {
    if (paused()) {
      activePlaybackId.set(props.item.id);
      paused.set(false);
      wakeHud(platform.desktop ? 1800 : 2500);
    } else {
      clearHudTimer();
      hudAwake.set(false);
      dragging.set(false);
      paused.set(true);
      if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
    }
  };

  const handleFramePress = () => {
    if (platform.desktop || paused()) {
      togglePlay();
      return;
    }
    if (hudAwake()) {
      clearHudTimer();
      hudAwake.set(false);
    } else {
      wakeHud(2500);
    }
  };

  const handleMouseEnter = () => {
    hovered.set(true);
    if (!untracked(paused)) wakeHud(1800);
  };

  const handleMouseMove = () => {
    if (untracked(paused) || untracked(dragging)) return;
    const now = Date.now();
    if (!untracked(hudAwake) || now - lastMoveWakeAt >= 150) {
      lastMoveWakeAt = now;
      wakeHud(1800);
    }
  };

  const handleMouseLeave = () => {
    hovered.set(false);
    if (!untracked(paused) && !untracked(dragging)) scheduleHudHide(350);
  };

  const refreshScrubberMeasure = () => {
    const node = scrubberRef;
    if (!node) return;
    const epoch = ++scrubberMeasureEpoch;
    void node.measure().then((res) => {
      if (!res || epoch !== scrubberMeasureEpoch) return;
      scrubberPageX = res.pagePosition.x;
      if (res.bounds.size.width > 0) {
        scrubberMeasuredW = res.bounds.size.width;
        if (Math.abs(scrubberMeasuredW - untracked(scrubWidth)) > 0.5) scrubWidth.set(scrubberMeasuredW);
      }
    });
  };

  const seekAtLocalX = (localX: number) => {
    const dur = untracked(duration);
    const w = scrubberMeasuredW || untracked(scrubWidth);
    if (dur <= 0 || w <= 0) return;
    const ratio = Math.max(0, Math.min(1, localX / w));
    const nextSec = dur * ratio;
    currentTime.set(nextSec);
    videoRef?.seek(nextSec);
  };

  const seekFromEvent = (e: GestureResponderEvent) => {
    const localX = scrubberPageX !== null ? e.pageX - scrubberPageX : e.locationX;
    seekAtLocalX(localX);
  };

  const shouldCaptureScrubMove = (_e: GestureResponderEvent, g: { dx: number; dy: number }) =>
    Math.abs(g.dx) >= 4 && Math.abs(g.dx) > Math.abs(g.dy);

  const scrubberPan = PanResponder.create({
    onStartShouldSetPanResponder: () => platform.desktop,
    onMoveShouldSetPanResponderCapture: shouldCaptureScrubMove,
    onMoveShouldSetPanResponder: shouldCaptureScrubMove,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (e) => {
      if (scrubberPageX === null && Number.isFinite(e.pageX) && Number.isFinite(e.locationX)) {
        scrubberPageX = e.pageX - e.locationX;
      }
      refreshScrubberMeasure();
      dragging.set(true);
      clearHudTimer();
      hudAwake.set(true);
      seekFromEvent(e);
    },
    onPanResponderMove: (e) => {
      seekFromEvent(e);
    },
    onPanResponderRelease: (e) => {
      seekFromEvent(e);
      dragging.set(false);
      if (!untracked(paused)) wakeHud(platform.desktop ? 1800 : 2500);
    },
    onPanResponderTerminate: () => {
      dragging.set(false);
      if (!untracked(paused)) wakeHud(platform.desktop ? 1800 : 2500);
    },
  });

  const progress = () => (duration() > 0 ? Math.min(1, Math.max(0, currentTime() / duration())) : 0);
  const narrowHud = () => mediaBox().width < 220;
  const showTimeSlot = () => mediaBox().width >= 215;
  const showDualTime = () => mediaBox().width >= 280;
  const hasHours = () => duration() >= 3600;
  const timeSlotWidth = () => Math.round((hasHours() ? 50 : 38) * uiScale());
  const thumbLeft = () => {
    const w = scrubWidth();
    return Math.max(0, Math.min(Math.max(0, w - 10), Math.round(progress() * w) - 5));
  };

  const hudVisibilityClass = () => {
    if (paused()) {
      return platform.desktop
        ? "opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-events-none group-hover:pointer-events-auto focus-within:pointer-events-auto"
        : "opacity-0 focus-within:opacity-100 pointer-events-none focus-within:pointer-events-auto";
    }
    if (hudAwake() || dragging()) return "opacity-100 pointer-events-auto";
    return "opacity-0 focus-within:opacity-100 pointer-events-none focus-within:pointer-events-auto";
  };

  const frameAccessibilityLabel = () => {
    const fallback = paused() ? tr("Play video", "播放视频") : tr("Pause video", "暂停视频");
    const title = props.item.title?.trim();
    if (!title || title === tr("Play", "播放") || title === tr("Pause", "暂停")) return fallback;
    return title;
  };

  if (props.compact) {
    return (
      <If when={canRenderNative()} else={<InlineFileCard item={props.item} compact statusNote={errored() ? tr("Cannot play", "无法播放") : undefined} />}>
        <View
          testID="media-video-card"
          class="group relative min-w-0 max-w-full self-start overflow-hidden rounded-xl corner-squircle bg-sunken"
          style={{ width: frameBox().width }}
          onLayout={measureCard}
          onContextMenu={(e: { pagePosition: { x: number; y: number } }) => showMediaPopup(props.item, e.pagePosition, true)}
        >
          <BaseButton
            testID="media-video-frame"
            onPress={() => openMediaZoom(props.item)}
            accessibilityLabel={frameAccessibilityLabel()}
            class={`relative w-full bg-sunken ${PRESS} ${FOCUS_RING}`}
            style={{ height: mediaBox().height }}
          >
            <Each of={[src()!]} key={(s) => s}>
              {(videoSrc) => (
                <Video
                  src={videoSrc()}
                  paused
                  muted
                  style={{ width: mediaBox().width, height: mediaBox().height, opacity: videoOpacity }}
                  onLoad={handleVideoLoad}
                  onError={() => errored.set(true)}
                />
              )}
            </Each>
            <View class="pointer-events-none absolute inset-0 items-center justify-center">
              <View class={`size-9 items-center justify-center rounded-full ${LIGHTBOX_HUD_SURFACE} transition-colors duration-150 ease-out-quint group-hover:bg-lightbox-hud-hover motion-reduce:transition-none`}>
                <Icon name="play" size={14} tone="lightbox-ink" class="ml-0.5" />
              </View>
            </View>
            <If when={duration() > 0}>
              <View class={`pointer-events-none absolute bottom-1.5 right-1.5 rounded-full px-1.5 py-0.5 ${LIGHTBOX_HUD_SURFACE}`}>
                <Text class={`${uiType("2xs")} font-medium tabular-nums whitespace-nowrap text-lightbox-ink`}>
                  {formatMediaDuration(duration())}
                </Text>
              </View>
            </If>
          </BaseButton>
          <View class="pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] border-hairline-hover" />
        </View>
      </If>
    );
  }

  return (
    <If when={canRenderNative()} else={<InlineFileCard item={props.item} statusNote={errored() ? tr("Cannot play", "无法播放") : undefined} />}>
      <View
        testID="media-video-card"
        class="group relative min-w-0 max-w-full self-start overflow-hidden rounded-xl corner-squircle bg-sunken"
        style={{ width: frameBox().width }}
        onLayout={measureCard}
        onContextMenu={(e: { pagePosition: { x: number; y: number } }) => showMediaPopup(props.item, e.pagePosition, true)}
      >
        <View
          testID="media-video-frame"
          class="relative w-full bg-sunken"
          style={{ height: mediaBox().height }}
          onMouseEnter={handleMouseEnter}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
        >
          <Each of={[src()!]} key={(s) => s}>
            {(videoSrc) => (
              <Video
                ref={(r) => {
                  videoRef = r;
                }}
                src={videoSrc()}
                paused={paused()}
                muted={muted()}
                progressUpdateInterval={200}
                audioSession="playback"
                style={{ width: mediaBox().width, height: mediaBox().height, opacity: videoOpacity }}
                onLoadStart={() => {
                  duration.set(0);
                  currentTime.set(0);
                }}
                onLoad={handleVideoLoad}
                onProgress={(e) => {
                  if (!untracked(dragging)) currentTime.set(e.currentTime);
                  if (e.duration > 0) duration.set(e.duration);
                }}
                onEnd={() => {
                  clearHudTimer();
                  hudAwake.set(false);
                  dragging.set(false);
                  paused.set(true);
                  currentTime.set(0);
                  videoRef?.seek(0);
                  if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
                }}
                onError={() => errored.set(true)}
              />
            )}
          </Each>
          <BaseButton
            onPress={handleFramePress}
            accessibilityLabel={frameAccessibilityLabel()}
            class={`absolute inset-0 items-center justify-center ${FOCUS_RING}`}
          />
          <If when={paused()}>
            <View class="pointer-events-none absolute inset-0 items-center justify-center">
              <View class={`size-12 items-center justify-center rounded-full ${LIGHTBOX_HUD_SURFACE} transition-colors duration-150 ease-out-quint group-hover:bg-lightbox-hud-hover motion-reduce:transition-none`}>
                <Icon name="play" size={18} tone="lightbox-ink" class="ml-0.5" />
              </View>
            </View>
          </If>
          <If when={paused() && duration() > 0}>
            <View
              class={`pointer-events-none absolute bottom-2.5 right-2.5 rounded-full px-2 py-0.5 ${LIGHTBOX_HUD_SURFACE} transition-opacity duration-150 ease-out-quint motion-reduce:transition-none ${
                hovered() ? "opacity-0" : "opacity-100 group-hover:opacity-0"
              }`}
            >
              <Text class={`${uiType("2xs")} font-medium tabular-nums whitespace-nowrap text-lightbox-ink`}>
                {formatMediaDuration(duration())}
              </Text>
            </View>
          </If>
          <View
            class={`absolute right-2 top-2 flex-row items-center gap-0.5 rounded-full p-0.5 ${LIGHTBOX_HUD_SURFACE} transition-opacity duration-150 ease-out-quint motion-reduce:transition-none ${hudVisibilityClass()}`}
          >
            <IconButton
              icon="expand"
              size="sm"
              tone="lightbox-ink"
              class={`size-7 rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
              label={tr("Expand", "放大")}
              onPress={() => {
                clearHudTimer();
                hudAwake.set(false);
                paused.set(true);
                openMediaZoom(props.item, currentTime());
              }}
            />
            <If when={props.item.path}>
              {(p) => (
                <IconButton
                  icon="folder"
                  size="sm"
                  tone="lightbox-ink"
                  class={`size-7 rounded-full ${LIGHTBOX_HUD_INTERACTIVE}`}
                  label={revealLabel()}
                  onPress={() => void revealLocalFile(p())}
                />
              )}
            </If>
          </View>
          <View
            class={`absolute ${narrowHud() ? "inset-x-2 gap-1 px-1.5" : "inset-x-2.5 gap-1.5 px-2"} bottom-2.5 h-8 flex-row items-center rounded-full ${LIGHTBOX_HUD_SURFACE} transition-opacity duration-150 ease-out-quint motion-reduce:transition-none ${hudVisibilityClass()}`}
          >
            <BaseButton
              onPress={() => {
                hapticLight();
                togglePlay();
              }}
              accessibilityLabel={paused() ? tr("Play", "播放") : tr("Pause", "暂停")}
              tooltip={platform.desktop ? tip(paused() ? tr("Play", "播放") : tr("Pause", "暂停"), undefined, "top") : undefined}
              class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} active:scale-[0.94] motion-reduce:active:scale-100 ${FOCUS_RING} ${LIGHTBOX_HUD_INTERACTIVE}`}
            >
              <Icon name={paused() ? "play" : "pause"} size={12} tone="lightbox-ink" class={paused() ? "ml-0.5" : undefined} />
            </BaseButton>
            <If when={showTimeSlot()}>
              <View testID="media-video-time" class="shrink-0 flex-row items-center">
                <If
                  when={showDualTime()}
                  else={
                    <Text
                      class={`shrink-0 whitespace-nowrap text-center ${uiType("2xs")} tabular-nums text-lightbox-ink`}
                      style={{ width: timeSlotWidth() }}
                    >
                      {formatMediaDuration(paused() && currentTime() === 0 && duration() > 0 ? duration() : currentTime())}
                    </Text>
                  }
                >
                  <Text
                    class={`shrink-0 whitespace-nowrap text-center ${uiType("2xs")} tabular-nums text-lightbox-ink`}
                    style={{ width: timeSlotWidth() }}
                  >
                    {formatMediaDuration(currentTime())}
                  </Text>
                  <Text class={`shrink-0 whitespace-nowrap ${uiType("2xs")} text-lightbox-ink-muted`}>/</Text>
                  <Text
                    class={`shrink-0 whitespace-nowrap text-center ${uiType("2xs")} tabular-nums text-lightbox-ink-muted`}
                    style={{ width: timeSlotWidth() }}
                  >
                    {formatMediaDuration(duration())}
                  </Text>
                </If>
              </View>
            </If>
            <View
              ref={(node: ViewRef | undefined) => {
                scrubberRef = node;
              }}
              testID="media-video-scrubber"
              role="adjustable"
              onLayout={(e) => {
                const w = e.bounds.size.width;
                if (w > 0) scrubWidth.set(w);
                refreshScrubberMeasure();
              }}
              onPress={platform.desktop ? undefined : (e) => seekAtLocalX(e.position.x)}
              {...scrubberPan.panHandlers}
              accessibilityLabel={tr("Seek video", "调整播放进度")}
              class="relative h-5 min-w-0 flex-1 justify-center"
            >
              <View class="h-1 w-full overflow-hidden rounded-full bg-lightbox-ink/25">
                <View class="h-full rounded-full bg-lightbox-ink" style={{ width: `${Math.round(progress() * 1000) / 10}%` }} />
              </View>
              <If when={scrubWidth() >= 16}>
                <View
                  class={`pointer-events-none absolute top-[5px] size-2.5 rounded-full bg-lightbox-ink shadow-thumb transition-opacity duration-150 motion-reduce:transition-none ${
                    dragging() ? "opacity-100" : "opacity-85 group-hover:opacity-100"
                  }`}
                  style={{ left: thumbLeft() }}
                />
              </If>
            </View>
            <BaseButton
              onPress={() => {
                hapticLight();
                muted.update((v) => !v);
                if (!untracked(paused)) wakeHud(platform.desktop ? 1800 : 2500);
              }}
              accessibilityLabel={muted() ? tr("Unmute", "取消静音") : tr("Mute", "静音")}
              tooltip={platform.desktop ? tip(muted() ? tr("Unmute", "取消静音") : tr("Mute", "静音"), undefined, "top") : undefined}
              class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} active:scale-[0.94] motion-reduce:active:scale-100 ${FOCUS_RING} ${LIGHTBOX_HUD_INTERACTIVE}`}
            >
              <Icon name={muted() ? "volumeOff" : "volume"} size={13} tone="lightbox-ink" />
            </BaseButton>
          </View>
          <View class="pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] border-hairline-hover" />
        </View>
      </View>
    </If>
  );
}

// ── Inline Audio Player Card ──────────────────────────────────────────────────

export function InlineAudioCard(props: { item: MediaItem; compact?: boolean }) {
  const probe = useFileProbe(() => props.item.path, () => false);
  const playing = signal(false);
  const currentTime = signal(0);
  const duration = signal(0);
  const failed = signal(false);
  const barWidth = signal(0);
  let player: AudioPlayer | undefined;
  let playerSrc: string | undefined;
  let trackedSrc = untracked(() => mediaSource(props.item));

  const isMissing = () => props.item.missing === true || (props.item.path !== undefined && probe()?.exists === false);
  const canPlay = () => Boolean(mediaSource(props.item)) && !props.item.remoteUrl && !isMissing() && !failed();

  const disposePlayer = () => {
    if (player) {
      try {
        player.dispose();
      } catch {}
      player = undefined;
      playerSrc = undefined;
    }
  };

  effect(() => {
    const active = activePlaybackId();
    if (active !== props.item.id && untracked(playing)) {
      untracked(() => {
        playing.set(false);
        try {
          player?.pause();
        } catch {}
      });
    }
  });

  effect(() => {
    const nextSrc = mediaSource(props.item);
    if (nextSrc !== trackedSrc || (player && nextSrc !== playerSrc)) {
      trackedSrc = nextSrc;
      untracked(() => {
        if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
        disposePlayer();
        playing.set(false);
        currentTime.set(0);
        duration.set(0);
        failed.set(false);
      });
    }
  });

  cleanup(() => {
    disposePlayer();
    if (untracked(activePlaybackId) === props.item.id) activePlaybackId.set(undefined);
  });

  const togglePlay = () => {
    const src = mediaSource(props.item);
    if (!src) return;
    if (!player) {
      try {
        const next = new AudioPlayer(src);
        player = next;
        playerSrc = src;
        next.on("load", (e) => {
          if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration);
        });
        next.on("progress", (e) => {
          currentTime.set(e.currentTime);
          if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration);
        });
        next.on("end", () => {
          playing.set(false);
          currentTime.set(0);
          if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
        });
        next.on("error", () => {
          playing.set(false);
          failed.set(true);
          disposePlayer();
        });
      } catch {
        failed.set(true);
        if (props.item.path) void openLocalFile(props.item.path);
        return;
      }
    }

    if (playing()) {
      playing.set(false);
      player.pause();
      if (activePlaybackId() === props.item.id) activePlaybackId.set(undefined);
    } else {
      activePlaybackId.set(props.item.id);
      playing.set(true);
      void player.play().catch(() => {
        playing.set(false);
        failed.set(true);
        disposePlayer();
      });
    }
  };

  const sizeText = () => formatBytes(props.item.size ?? probe()?.size);
  const progress = () => (duration() > 0 ? Math.min(1, Math.max(0, currentTime() / duration())) : 0);

  return (
    <If when={canPlay()} else={<InlineFileCard item={props.item} compact={props.compact} statusNote={failed() ? tr("Open externally", "使用外部应用打开") : undefined} />}>
      <View
        testID="media-audio-card"
        class={`min-w-0 flex-row items-center gap-2.5 rounded-xl corner-squircle border-[0.5px] border-hairline ${surfaceForOs(GLASS_SURFACE_WASH.composerTray)} px-3 py-2.5 ${
          props.compact ? "max-w-88" : "w-full max-w-110"
        }`}
        style={GLASS_REGULAR}
        onContextMenu={(e: { pagePosition: { x: number; y: number } }) => showMediaPopup(props.item, e.pagePosition)}
      >
        <BaseButton
          onPress={togglePlay}
          accessibilityLabel={playing() ? tr("Pause audio", "暂停音频") : tr("Play audio", "播放音频")}
          class={`size-8 shrink-0 items-center justify-center rounded-full ${GLASS_CONTROL_SURFACE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
          style={GLASS_CLEAR}
        >
          <Icon name={playing() ? "pause" : "play"} size={14} tone="foreground" />
        </BaseButton>
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row items-baseline justify-between gap-2">
            <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-foreground`}>{props.item.title}</Text>
            <Text testID="media-audio-time" class={`w-24 shrink-0 truncate text-right ${uiType("2xs")} tabular-nums text-subtle`}>
              {duration() > 0
                ? `${formatMediaDuration(currentTime())} / ${formatMediaDuration(duration())}`
                : [extensionLabel(props.item.path ?? props.item.title, props.item.mimeType), sizeText()].filter(Boolean).join(" · ")}
            </Text>
          </View>
          <View
            role="adjustable"
            onLayout={(e) => barWidth.set(e.bounds.size.width)}
            onPressDown={(e) => {
              const dur = duration();
              const w = barWidth();
              if (!player || dur <= 0 || w <= 0) return;
              const ratio = Math.max(0, Math.min(1, e.position.x / w));
              const nextSec = dur * ratio;
              currentTime.set(nextSec);
              player.seek(nextSec);
            }}
            accessibilityLabel={tr("Seek audio", "调整音频进度")}
            class="h-3 justify-center"
          >
            <View class="h-1 w-full overflow-hidden rounded-full bg-input">
              <View class="h-full rounded-full bg-brand" style={{ width: `${Math.round(progress() * 1000) / 10}%` }} />
            </View>
          </View>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <If when={props.item.path}>
            {(p) => (
              <>
                <IconButton icon="external" size="sm" label={tr("Open", "打开")} onPress={() => void openLocalFile(p())} />
                <IconButton icon="folder" size="sm" label={revealLabel()} onPress={() => void revealLocalFile(p())} />
              </>
            )}
          </If>
        </View>
      </View>
    </If>
  );
}

// ── Media Gallery Layout ──────────────────────────────────────────────────────

export function MediaGallery(props: {
  items: readonly MediaItem[];
  title?: string;
  compact?: boolean;
  align?: "start" | "end";
  class?: string;
}) {
  const images = () => props.items.filter((item) => item.kind === "image");
  const videos = () => props.items.filter((item) => item.kind === "video");
  const audios = () => props.items.filter((item) => item.kind === "audio");
  const files = () => props.items.filter((item) => item.kind !== "image" && item.kind !== "video" && item.kind !== "audio");
  const alignClass = () => (props.align === "end" ? "items-end" : "items-start");
  const rowJustify = () => (props.align === "end" ? "justify-end" : "justify-start");
  const imageErrors = signal<Record<string, true>>({});
  const markImageError = (id: string) => {
    if (imageErrors()[id]) return;
    imageErrors.update((all) => ({ ...all, [id]: true }));
  };
  const imageFallsBack = (item: MediaItem) => !isPreviewableImage(item, isKnownMissingPath);
  const previewImages = () => {
    const errors = imageErrors();
    return images().filter((item) => !imageFallsBack(item) && !errors[item.id]);
  };
  const fallbackImages = () => {
    const errors = imageErrors();
    return images().filter((item) => imageFallsBack(item) || errors[item.id]);
  };

  return (
    <View testID="media-gallery" class={`gap-2 ${alignClass()} ${props.class ?? ""}`}>
      <If when={props.title}>
        {(t) => <Text class={`${uiType("xs")} font-medium text-subtle`}>{t()}</Text>}
      </If>
      <If when={previewImages().length > 0}>
        <View class={`max-w-full flex-row flex-wrap gap-2 ${rowJustify()}`}>
          <Each of={previewImages()} key={(item) => item.id}>
            {(item) => (
              <InlineImageCard
                item={item()}
                gallery={images().length > 1}
                compact={props.compact}
                siblings={images()}
                fallback={false}
                onError={() => markImageError(item().id)}
              />
            )}
          </Each>
        </View>
      </If>
      <If when={fallbackImages().length > 0}>
        <View class={`w-full gap-1.5 ${alignClass()}`}>
          <Each of={fallbackImages()} key={(item) => item.id}>
            {(item) => (
              <InlineFileCard
                item={item()}
                compact={props.compact}
                statusNote={imageErrors()[item().id] ? tr("Cannot preview", "无法预览") : undefined}
              />
            )}
          </Each>
        </View>
      </If>
      <If when={videos().length > 0}>
        <View class={`w-full gap-2 ${alignClass()}`}>
          <Each of={videos()} key={(item) => item.id}>
            {(item) => <InlineVideoCard item={item()} compact={props.compact} />}
          </Each>
        </View>
      </If>
      <If when={audios().length > 0}>
        <View class={`w-full gap-1.5 ${alignClass()}`}>
          <Each of={audios()} key={(item) => item.id}>
            {(item) => <InlineAudioCard item={item()} compact={props.compact} />}
          </Each>
        </View>
      </If>
      <If when={files().length > 0}>
        <View class={`w-full gap-1.5 ${alignClass()}`}>
          <Each of={files()} key={(item) => item.id}>
            {(item) => <InlineFileCard item={item()} compact={props.compact} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
