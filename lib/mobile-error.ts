import { tr } from "./i18n";

/**
 * Phone-facing error copy. The computer-side truth can be an English exception,
 * a shell stderr tail, a path, or a protocol capability string; none of those
 * are actionable in a mobile top banner. These helpers classify the failure and
 * replace it with one short action-oriented sentence while the full detail stays
 * on blocking error screens or in diagnostics.
 */
export function rawErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").trim();
}

const TECHNICAL_ERROR = /(?:\bspawn(?:ed|ing)?\b|\bstderr\b|\bstdout\b|\berrno\b|\beacces\b|\beperm\b|\benoent\b|\beconn[a-z]*\b|\betimedout\b|\behost[a-z]*\b|\benotfound\b|\bsocket\b|\bfetch failed\b|\bnetworkerror\b|\bwebsocket\b|capabilities\.process|\bexit code\b|\bsignal sig[a-z]+\b|\bnode(?:\.exe)?\b|\bbun\b|\bdeno\b|\bnpm\b|\bpnpm\b|\byarn\b|\bjsonl\b|\brpc\b|\bstatus code\s+\d{3}\b|\bhttp\/\d|\/users\/|\/opt\/|\/home\/|\/var\/|[a-z]:\\|\bnode_modules\b|\.mjs\b|\.cjs\b|\.js\b|\.ts\b|\bstack trace\b|\btraceback\b|\btypeerror\b|\breferenceerror\b|\bsyntaxerror\b|\bcwd\b)/i;
const MOBILE_JARGON = /(?:\bsession daemon\b|\bdaemon\b|会话守护进程|\brelay\b|中继|\btailscale\b|\bhttps\b|end[- ]to[- ]end|端到端|delegated trust|委托信任|\bapns\b|\bruntime\b|运行环境|\bworktree\b|git 工作树|工作树|\bsub-session\b|子会话|\bprovider\b|模型服务商)/i;

/** True when text carries implementation detail rather than something a phone user can act on. */
export function isTechnicalErrorText(text: string): boolean {
  return TECHNICAL_ERROR.test(text);
}

function hasMobileJargon(text: string): boolean {
  return MOBILE_JARGON.test(text);
}

function punctuate(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim().replace(/[,:：;；]\s*$/, "");
  if (!clean) return clean;
  return /[。.!！?？…]$/.test(clean) ? clean : `${clean}${/[\u3400-\u9fff]/.test(clean) ? "。" : "."}`;
}

function withRetry(text: string): string {
  const clean = punctuate(text);
  if (!clean) return tr("The action could not be completed. Try again.", "操作未完成，请重试。");
  if (/(?:try again|请重试|稍后重试)/i.test(clean)) return clean;
  const withoutStop = clean.replace(/[。.!！]\s*$/, "");
  return /[\u3400-\u9fff]/.test(withoutStop) ? `${withoutStop}，请重试。` : `${withoutStop}. Try again.`;
}

/** Recognizes the shared store's short `what` prefixes and turns them into complete mobile copy. */
function contextualFailure(text: string): string | undefined {
  const value = text.toLowerCase();
  if (/message was not sent|message not sent|消息未能发送|消息未发送/.test(value)) {
    return tr("Message not sent. Check the computer connection and try again.", "消息未发送。检查电脑连接后重试。");
  }
  if (/session daemon|守护进程/.test(value)) {
    return /start|启动/.test(value)
      ? tr("The computer's background service could not start. Reconnect and try again.", "电脑上的后台服务启动失败。请重新连接。")
      : tr("The computer's background service is unavailable. Try again later.", "电脑上的后台服务暂不可用，请稍后重试。");
  }
  if (/could not start|启动失败|无法启动/.test(value)) {
    return tr("The agent could not start. Try again.", "智能体启动失败，请重试。");
  }
  if (/permission mode|权限模式|permission setting|权限设置/.test(value)) {
    return tr("The permission setting was not saved. Try again.", "权限设置未保存，请重试。");
  }
  if (/switch model|切换模型/.test(value)) {
    return tr("The model could not be switched right now.", "暂时无法切换模型。");
  }
  if (/thinking|思考深度|model setting|模型设置|steering|引导模式|follow-up|追问模式|compaction|自动压缩|\bretry\b|自动重试/.test(value)) {
    return tr("The setting was not saved. Try again.", "设置未保存，请重试。");
  }
  if (/could not stop|无法停止/.test(value)) {
    return tr("The current run could not be stopped. Try again.", "无法停止当前运行，请重试。");
  }
  if (/model provider|模型服务商/.test(value)) {
    return tr("No model is available. Configure one in pipi on the computer.", "当前没有可用模型。请在电脑上的 pipi 设置中配置。");
  }
  if (/scan coding agents|usage statistics|list saved sessions|list workspace sessions|saved credentials|无法扫描|无法读取/.test(value)) {
    return tr("The latest computer state could not be loaded. Try again.", "暂时无法读取电脑上的最新状态，请重试。");
  }
  if (/worktree|工作树/.test(value)) {
    return tr("The independent workspace could not be prepared. Try again.", "暂时无法准备独立工作区，请重试。");
  }
  if (/voice input|语音输入/.test(value)) {
    return tr("Voice input is unavailable right now.", "暂时无法使用语音输入。");
  }
  if (/qr|扫码/.test(value)) {
    return tr("The code could not be scanned. Try again or paste the link.", "扫码失败，请重试或改为粘贴链接。");
  }
  if (/copy|复制/.test(value)) {
    return tr("Copying failed. Try again.", "复制失败，请重试。");
  }
  if (/upload|attach|file|folder|photo|上传|附件|文件|文件夹|照片/.test(value)) {
    return tr("The file action could not be completed. Try again.", "文件操作未完成，请重试。");
  }
  return undefined;
}

function categorizedFailure(raw: string): string | undefined {
  const value = raw.toLowerCase();
  if (/revoked|unknown_device|unauthorized|\b401\b|\b403\b|not_allowed|not allowed|forbidden/.test(value)) {
    return tr("This phone is not authorized. Pair it again.", "这台手机未获授权，请重新配对。");
  }
  if (/capabilities\.process|permission denied|access denied|\beacces\b|\beperm\b|not granted/.test(value)) {
    return tr("The computer blocked this action. Open pipi there and try again.", "电脑阻止了这次操作。请在电脑上打开 pipi 后重试。");
  }
  if (/timed?\s*out|timeout|deadline exceeded|\betimedout\b/.test(value)) {
    return tr("The connection timed out. Try again.", "连接超时，请重试。");
  }
  if (/offline|not connected|unreachable|\beconn[a-z]*\b|\benotfound\b|\behost[a-z]*\b|fetch failed|networkerror|socket hang up|connection (?:was )?(?:lost|closed|reset|refused)|no route|host is down|websocket/.test(value)) {
    return tr("The computer is offline. Try again later.", "电脑已离线，请稍后重试。");
  }
  return undefined;
}

/**
 * Converts an arbitrary failure into one mobile-safe sentence. `fallback` is the
 * feature's short user-facing description (usually `attempt`'s `what`); raw
 * details are never surfaced through this path.
 */
export function humanizeMobileError(error: unknown, fallback?: string): string {
  const contextual = fallback ? contextualFailure(fallback) : undefined;
  if (contextual) return contextual;
  const raw = rawErrorText(error);
  const categorized = categorizedFailure(raw);
  if (categorized) return categorized;
  if (fallback?.trim() && !hasMobileJargon(fallback) && !isTechnicalErrorText(fallback)) return withRetry(fallback);
  return tr("The action could not be completed. Try again.", "操作未完成，请重试。");
}

function prefixOf(text: string): string {
  const separators = [": ", "：", " — ", " – ", " - "];
  let end = text.length;
  for (const separator of separators) {
    const at = text.indexOf(separator);
    if (at > 0) end = Math.min(end, at);
  }
  return text.slice(0, end).trim();
}

/**
 * Last-resort cleaner at the phone toast boundary. It leaves ordinary copy
 * untouched, but removes paths, stderr, exception classes and implementation
 * jargon even when a caller forgot to humanize its error first.
 */
export function humanizeMobileToastText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || (!isTechnicalErrorText(clean) && !hasMobileJargon(clean))) return clean;
  return humanizeMobileError(clean, prefixOf(clean));
}
