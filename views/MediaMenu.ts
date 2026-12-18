import { openUrl } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { isEditorFile } from "../lib/editors";
import { tr } from "../lib/i18n";
import type { MediaItem } from "../lib/media";
import { copyText, openLocalFile, revealLocalFile } from "../store/app";
import { revealLabel } from "../store/editors";
import { copyImage, saveImageAs, type ImageSource } from "../store/image-actions";
import { editorMenuItems } from "./EditorOpen";

type Location = Pick<MediaItem, "path" | "remoteUrl">;

export function imageMenuItems(item: ImageSource): MenuItem[] {
  return [
    { label: tr("Copy Image", "拷贝图像"), onSelect: () => void copyImage(item) },
    { label: tr("Save Image As…", "存储图像为…"), onSelect: () => void saveImageAs(item) },
  ];
}

export function copyLocationItems({ path, remoteUrl }: Location): MenuItem[] {
  return [
    ...(path ? [{ label: tr("Copy Path", "复制路径"), onSelect: () => void copyText(path) }] : []),
    ...(remoteUrl ? [{ label: tr("Copy Link", "复制链接"), onSelect: () => void copyText(remoteUrl) }] : []),
  ];
}

export function openMediaItems({ path, remoteUrl }: Location, inline = false): MenuItem[] {
  const openLabel = tr("Open", "打开");
  return [
    ...(path ? [{ label: openLabel, onSelect: () => void openLocalFile(path) }] : []),
    ...(path && isEditorFile(path) ? [{ label: tr("Open With", "打开方式"), submenu: editorMenuItems(path) }] : []),
    ...(path ? [{ label: revealLabel(), onSelect: () => void revealLocalFile(path) }] : []),
    ...(remoteUrl ? [{ label: inline ? tr("Open Link", "打开链接") : openLabel, onSelect: () => void openUrl(remoteUrl) }] : []),
  ];
}
