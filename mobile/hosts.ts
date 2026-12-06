import { computed } from "nsh";
import { tr } from "../lib/i18n";
import { hapticLight } from "../lib/layout";
import type { SavedHost } from "../remote/client";
import type { CloudHost } from "../remote/cloud";
import { accountHosts, hostLinkState, savedHosts, switchHost } from "../remote/store";

/** One computer the phone knows: paired here, listed on the account, or both. */
export interface HostItem {
  id: string;
  name: string;
  platform: string;
  /** What the account says about it, when it is listed there. */
  online?: boolean;
  saved?: SavedHost;
  account?: CloudHost;
}

/** Paired computers first, then account-only ones, de-duplicated by id. */
export const hostItems = computed<HostItem[]>(() => {
  const out: HostItem[] = [];
  const seen = new Set<string>();
  for (const host of savedHosts()) {
    seen.add(host.id);
    out.push({
      id: host.id,
      name: host.name,
      platform: host.platform,
      saved: host,
      account: accountHosts().find((entry) => entry.id === host.id),
    });
  }
  for (const host of accountHosts()) {
    if (seen.has(host.id)) continue;
    out.push({ id: host.id, name: host.name, platform: host.platform, online: host.online, account: host });
  }
  return out;
});

/** Whether the phone reaches this computer right now. */
export function hostOnline(item: HostItem): boolean {
  if (hostLinkState(item.id).name === "online") return true;
  return item.online === true;
}

/** How a computer's state is said: plain words, never a dot. */
export function hostStateText(item: HostItem): string {
  const state = hostLinkState(item.id);
  if (state.name === "online") return tr("Online", "在线");
  if (state.name === "connecting") return tr("Connecting", "连接中");
  if (state.name === "approval") return tr("Waiting for your computer", "待电脑确认");
  if (state.name === "reconnecting") return tr("Reconnecting", "正在重新连接");
  if (state.name === "failed") return tr("Offline", "离线");
  if (item.online === true) return tr("Online", "在线");
  if (item.online === false) return tr("Offline", "离线");
  return item.saved ? tr("Paired", "已配对") : tr("Available", "可用");
}

/** Makes a computer the one in hand. */
export function chooseHost(item: HostItem, after?: () => void) {
  hapticLight();
  if (item.saved) switchHost(item.saved);
  else if (item.account) switchHost(item.account);
  else switchHost(item.id);
  after?.();
}
