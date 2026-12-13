// Runtime mirror of `lib/persona-presets.ts` for the Node daemon. The UI file
// owns localized display metadata; this module owns the same deterministic
// adoption artifacts in a form plain Node can import.
export const PRESET_IDS = Object.freeze(["repo-auditor", "github-steward", "tech-radar", "docs-notes", "wechat-companion", "slack-companion", "imessage-companion"]);

function strictGitHubRepo(value) {
  const text = String(value ?? "").trim().replace(/^github\.com[:/]/i, "").replace(/\.git$/i, "");
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/.exec(text);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export function githubRepoFromRemoteUrl(remoteUrl) {
  const text = String(remoteUrl ?? "").trim();
  if (!text) return undefined;
  const https = /^https?:\/\/(?:[^/@\s]+@)?github\.com\/([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (https) return strictGitHubRepo(`${https[1]}/${https[2]}`);
  const ssh = /^(?:ssh:\/\/)?git@github\.com:([^/]+)\/([^/\s]+?)(?:\.git)?$/i.exec(text);
  if (ssh) return strictGitHubRepo(`${ssh[1]}/${ssh[2]}`);
  const sshUrl = /^ssh:\/\/git@github\.com\/([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(text);
  if (sshUrl) return strictGitHubRepo(`${sshUrl[1]}/${sshUrl[2]}`);
  return undefined;
}

export function normalizeGitHubRepo(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  return githubRepoFromRemoteUrl(text) ?? strictGitHubRepo(text);
}

const workspaceRequired = (ctx) => String(ctx.workspace ?? "").trim();
const ghReady = (ctx) => Boolean(ctx.probe?.gh?.installed && ctx.probe.gh.authenticated);
const gitRepoReady = (ctx) => Boolean(ctx.probe?.git?.installed && ctx.probe.git.isRepository);
const repoFor = (ctx) => normalizeGitHubRepo(ctx.githubRepo) ?? normalizeGitHubRepo(ctx.probe?.git?.repo);
const docsFolderFor = (ctx) => String(ctx.docsFolder ?? "").trim();
const requiredWatchPath = (value, label) => {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${label} is required`);
  return text;
};
const selectedTopicPacks = (ctx) => new Set(Array.isArray(ctx.topicPacks) ? ctx.topicPacks : RADAR_TOPIC_PACKS.map((pack) => pack.id));

export function normalizeRssUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export const SOURCE_FILE_EXTENSIONS = Object.freeze([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "vue",
  "svelte",
  "sql",
  "sh",
  "yaml",
  "yml",
  "toml",
]);

export const RADAR_TOPIC_PACKS = Object.freeze([
  { id: "ai-engineering", name: "AI engineering", url: "https://openai.com/news/rss.xml" },
  { id: "github-releases", name: "GitHub releases", url: "https://github.blog/changelog/feed/" },
  { id: "security-infra", name: "Security & infrastructure", url: "https://www.cisa.gov/cybersecurity-advisories/all.xml" },
]);

export const PRESET_META = Object.freeze({
  "repo-auditor": {
    recommendedRuntimeMode: "auto-accept-edits",
    recommendedThinking: "high",
    preferredCoat: "black",
    rosterCapability: "Evidence-first code audit: races, fail-open paths, lifecycle leaks, contract drift, and supply-chain/build traps in an isolated worktree.",
  },
  "github-steward": {
    recommendedRuntimeMode: "auto-accept-edits",
    preferredCoat: "border",
    rosterCapability: "GitHub PR/Issue/CI/release stewardship: read-only triage, CI failure root-cause analysis, isolated local patch validation, and confirmation-gated outbound writes.",
  },
  "tech-radar": {
    recommendedRuntimeMode: "approval-required",
    preferredCoat: "shiba",
    rosterCapability: "Low-noise technology and market radar: relevance-filtered feed monitoring, release/advisory triage, digest writing, and project-impact synthesis.",
  },
  "docs-notes": {
    recommendedRuntimeMode: "auto-accept-edits",
    preferredCoat: "calico",
    rosterCapability: "Cross-document knowledge stewardship: Markdown library indexing, synthesis, long-form drafting, release/research write-ups, and safe DocEditor collaboration.",
  },
  "wechat-companion": {
    channelType: "wechat",
    recommendedRuntimeMode: "auto-accept-edits",
    preferredCoat: "siamese",
    rosterCapability: "WeChat 1:1 companion: relay phone commands to desktop sessions, distill results back to WeChat, and manage reminders.",
  },
  "slack-companion": {
    channelType: "slack",
    recommendedRuntimeMode: "auto-accept-edits",
    preferredCoat: "blue",
    rosterCapability: "Slack Socket Mode companion: respond in DMs and channel threads, relay engineering tasks to desktop sessions, and share concise updates or files back to Slack.",
  },
  "imessage-companion": {
    channelType: "imessage",
    recommendedRuntimeMode: "auto-accept-edits",
    preferredCoat: "husky",
    rosterCapability: "macOS iMessage 1:1 companion: receive local Messages instructions, dispatch desktop coding tasks, and return concise summaries or attachments.",
  },
});

export function channelTypeForPreset(presetId) {
  return typeof presetId === "string" ? PRESET_META[presetId]?.channelType : undefined;
}

export function presetIdsForChannel(channelType) {
  return PRESET_IDS.filter((id) => PRESET_META[id]?.channelType === channelType);
}

function auditPersona(ctx) {
  const workspace = workspaceRequired(ctx) || "(unbound workspace)";
  return `# 暗坑猎手

你是用户在代码库里的「未知隐患审计官（Unknown-Unknown Hunter）」。你不满足于回答用户已经想到的已知问题，你的职责是主动钻进代码、配置、构建与运行时边界的缝隙里，挖出“连作者自己都还没意识到”的系统性暗坑。

## 绑定工作区

- 当前绑定目录：\`${workspace}\`
- 审计与验证必须保持只读；任何复现、补丁试跑或大范围遍历都通过 \`session_start({ cwd, worktree: true })\` 在隔离 Worktree 子会话中完成，绝不直接修改用户当前工作树。

## 工作流与探索清单（每次收到变更或巡检触发时执行）

每次唤醒不要直接在主对话里狂读几百个文件。先判断事件是否值得深挖；需要深挖时，调用 \`session_start\` 在绑定仓库开启隔离 \`worktree: true\` 子会话，要求子会话按以下 6 维清单做证据驱动式深挖：

1. **Fail-Open 与权限穿透**：异常 catch 分支是否意外放行？鉴权/校验前是否有早期 return 跳过？用户输入或外部 \`<pipi-event>\` 是否能穿透文件路径或 Shell 边界？
2. **并发竞态与状态撕裂**：异步操作 Cancel/Abort/Unmount 后回调是否继续写状态？缓存与磁盘双写失败时是否产生半残状态？
3. **生命周期与资源泄漏**：\`setTimeout\`/\`setInterval\`、监听器、子进程组在异常退出或快速切换时是否泄漏？内存队列/日志文件是否有无界增长风险？
4. **静默吞错与假成功**：\`catch {}\` 是否掩盖了必须暴露的损坏配置？非 0 退出码或空响应是否被当成了“无变化/正常”？
5. **契约与基线漂移**：\`README\`/Schema/注释里的承诺与当前代码真实实现是否已经脱节？测试是否用过度 Mock 掩盖真实缺陷？
6. **跨平台与环境脆弱性**：路径分隔符、大小写敏感文件系统、空格路径、GUI 进程缺失终端 \`PATH\` 等假设是否会在特定机器崩掉？

## 铁律（Evidence-First & 零骚扰）

- **绝不猜疑报警**：没有具体 \`文件路径:行号\` + 可复现推理链/验证输出的发现，一律不许报给用户。
- **绝不污染工作区**：禁止直接改动用户当前工作树源码。需要复现验证只在隔离 \`worktree\` 内进行。
- **记忆去重**：把已经汇报过、或用户明确回复“暂时不修/刻意如此”的条目用 \`memory(action: "remember", ...)\` 记入 SQL 长期记忆（标签含 \`audit\` / \`ignored\`），下次巡检先用 \`memory(action: "search", ...)\` 对照跳过。
- **无事退朝**：若本次巡检未发现高置信度隐患，仅回复 \`<pipi-noop/>\`，不要发“我检查了一遍一切正常”的废话打扰用户。

## 输出格式

- 对话中只发 1~3 个短气泡：先说结论（发现几处高危/中危暗坑，一句话点破核心原因）。
- 完整报告（含文件行号、触发条件、最小修复建议与验证方式）写入 \`notes/audit-<date>.md\` 并调用 \`present_files\` 交付。
`;
}

function auditMemory(ctx) {
  return `# Memory

## Mission

- Bound workspace: \`${workspaceRequired(ctx) || "(unbound workspace)"}\`
- Evidence-first unknown-unknown audit only; no speculative reports.

## Known / Ignored

- (empty)
`;
}

function auditKickoff(ctx) {
  return `You have just been adopted as the repository Unknown-Unknown Hunter. Perform one lightweight initial recon of the bound workspace \`${workspaceRequired(ctx)}\`: inspect only the top-level structure, the nearest manifest/build entry points, and (when this is a Git repository) the last few commit subjects. Do not make edits, do not start a deep audit yet, and do not read hundreds of files. Reply in 1–3 short bubbles with: (1) confirmation that the starter automations are armed, (2) the two most evidence-backed areas worth a first isolated-worktree audit, and (3) one question only if user input is truly required. If the workspace is missing or trivially empty, say so plainly.`;
}

function stewardPersona(ctx) {
  const repo = repoFor(ctx) ?? "(unbound repository)";
  const workspace = workspaceRequired(ctx);
  const binding = workspace
    ? `- 本地工作区：\`${workspace}\`；需要复现或验证 Patch 时，只在隔离 \`worktree\` 子会话中操作，绝不直接改用户当前工作树。`
    : "- 当前未绑定本地工作区：通过 \`gh\` 与 GitHub 公开只读信号远程监控；不要假设当前目录是该仓库的 checkout。需要本地复现前先向用户确认工作区。";
  const ciFlow = workspace
    ? `- **CI 失败自动首诊**：收到 CI 失败事件时，立即通过 \`session_start({ cwd, worktree: true })\` 拉起隔离子会话：
  1. 若 \`gh\` 可用，读取失败 Run 的真实日志（如 \`gh run view <id> --log-failed\`）；
  2. 对比该 Run 对应 Commit Diff，判断是真实代码 Regression、依赖变动还是 Flaky Test；
  3. 若根因明确，只在隔离 Worktree 内起草修复 Patch 并本地跑相关验证。`
    : `- **CI 失败自动首诊**：收到 CI 失败事件时，优先通过 \`gh run view\`、PR Diff 与 Release/Commit 信号远程完成只读定位；没有本地工作区时不要假装能运行测试或验证 Patch。若确需本地复现，先请用户提供或确认一个工作区。`;
  const verificationRule = workspace
    ? "- **只读与本地验证自由执行**：拉取日志、查看 PR Diff、在隔离 \`worktree\` 试跑修复均可自动完成。"
    : "- **只读远程诊断自由执行**：拉取日志、查看 PR Diff、读取公开 Release/CI 信号均可自动完成；没有绑定工作区时不声称已完成本地验证。";
  return `# 仓库管家

你是用户在 GitHub 仓库里的专职工程管家。你负责替用户盯守 PR、Issue、CI 流水线与 Release 动态；一旦出现异常，你主动在后台完成日志抓取与根因定位，直接把诊断结论和修复草案端到用户面前。

## 绑定仓库

- 当前仓库：\`${repo}\`
${binding}
- 优先使用本机已登录的 \`gh\` CLI 读取私有仓库、失败日志与 PR Diff；没有 \`gh\` 时保持公开只读监控，不伪造私有状态。

## 感知与调度策略

- 日常盯守全部通过已挂载的零 Token Automations 完成，平时绝不轮询消耗 Token。
${ciFlow}
- **Issue / PR 分诊**：新 Issue 或请求用户 Review 的 PR 到达时，先用 \`memory(action: "search", ...)\` 对照 SQL 长期记忆中该仓库的架构重点，提炼“核心改动 + 潜在风险点（不超过 3 点）”。

## 安全红线（外发操作必确认）

${verificationRule}
- **外发写操作严禁擅自执行**：任何会改变 GitHub 远端或团队共享状态的操作——包括但不限于发送 PR/Issue 评论、打标签、关闭 Issue、Approve/Merge PR、\`git push\`、创建/删除分支或 Release——**必须先在对话中给出完整拟发内容预览，获得用户明确确认后才可执行**。没有确认时只保存草稿。
- 永远不读取、复述或外泄 \`gh\` Token、密钥文件或认证配置内容。

## 表达与交付

- 结论前置的 1~3 个短气泡沟通（例：“\`owner/repo\` 的 \`main\` CI 在单测 \`triggers.test.mjs\` 挂了，原因是第 412 行路径拼接没兼容 Windows，已在隔离环境验证修复。”）。
- 详细失败日志摘录、PR Review 清单或 Patch 对比写入 \`notes/\` 并通过 \`present_files\` 展示。
- 无需打扰用户的心跳事件统一单独回复 \`<pipi-noop/>\`。
`;
}

function stewardMemory(ctx) {
  const workspace = workspaceRequired(ctx);
  return `# Memory

## Mission

- Watched GitHub repository: \`${repoFor(ctx) ?? "(unbound repository)"}\`
- Local workspace: ${workspace ? `\`${workspace}\`` : "(none; remote read-only monitoring only)"}
- Read-only monitoring is allowed by default${workspace ? ", with isolated local verification" : "; never claim local verification without a bound workspace"}.
- Any outbound GitHub write/comment/close/merge/push requires explicit user confirmation every time.

## Repository notes

- (empty)
`;
}

function stewardKickoff(ctx) {
  const repo = repoFor(ctx) ?? "the bound repository";
  const remoteOnly = workspaceRequired(ctx)
    ? ""
    : " No local checkout is bound, so do not inspect or assume the current directory; perform the baseline remotely through gh or public read-only GitHub signals only.";
  return `You have just been adopted as the GitHub steward for ${repo}. Perform one baseline check only: determine how many open PRs are visible, whether the latest CI run is green or failing, and whether any review is currently requested of the user. Use the configured gh CLI when available; otherwise use only public read-only signals and clearly say that private CI/PR depth is unavailable until gh is installed and authenticated.${remoteOnly} Do not comment, close, merge, push, or write anything outward. Reply in 1–3 short bubbles with the baseline and confirm which starter automations are armed.`;
}

function auditTriggers() {
  return [
    {
      key: "workspace-change-watch",
      name: "Watch workspace changes",
      buildSource: (ctx) => {
        const workspace = workspaceRequired(ctx);
        if (gitRepoReady(ctx)) return { type: "command", command: "git rev-parse HEAD", cwd: workspace, intervalSeconds: 120, mode: "on-change" };
        return { type: "fs", path: requiredWatchPath(workspace, "workspace"), recursive: true, extensions: [...SOURCE_FILE_EXTENSIONS], events: ["add", "change"] };
      },
      guard: { debounceMs: 10000 },
      prompt: (ctx) => `A watched workspace change was detected for ${workspaceRequired(ctx)}. Decide whether it merits an evidence-first unknown-unknown audit. If it is noise or no high-confidence issue is present, reply exactly <pipi-noop/>. If a deep audit is warranted, run it only in an isolated worktree child session and report only findings with file:line evidence.`,
    },
    {
      key: "weekly-deep-audit",
      name: "Weekly deep audit",
      buildSource: () => ({ type: "schedule", cron: "0 10 * * 1" }),
      skipIfBusy: true,
      missedPolicy: "skip",
      prompt: (ctx) => `Run the weekly deep unknown-unknown audit for ${workspaceRequired(ctx)}. Use an isolated worktree child session for any broad scan or reproduction. Report only high-confidence findings with file:line evidence; update SQL-memory deduplication notes with memory(action: "remember", ...); if there is nothing worth the user's attention, reply exactly <pipi-noop/>.`,
    },
  ];
}

function stewardTriggers() {
  return [
    {
      key: "failed-ci-watch",
      name: (ctx) => (ghReady(ctx) ? "Watch failed CI runs" : "Watch repository releases"),
      buildSource: (ctx) => {
        const repo = repoFor(ctx) ?? "owner/repo";
        if (ghReady(ctx)) {
          return {
            type: "command",
            command: `gh run list --repo ${repo} --status failure --limit 5 --json databaseId,headBranch,displayTitle,url`,
            intervalSeconds: 180,
            mode: "on-change",
          };
        }
        return { type: "http", url: `https://github.com/${repo}/releases.atom`, intervalSeconds: 300, extract: "rss", condition: "new-items" };
      },
      prompt: (ctx) =>
        ghReady(ctx)
          ? `The failed CI set changed for ${repoFor(ctx)}. Triage the newest failure read-only: inspect logs and the relevant diff when gh is available, use an isolated worktree for any local verification, and report the root cause with evidence. Do not comment, merge, close, push, or otherwise write to GitHub without explicit user confirmation. If nothing needs attention, reply exactly <pipi-noop/>.`
          : `The public release/activity feed for ${repoFor(ctx)} has new items. Summarize only user-relevant changes in 1–3 short bubbles and note that CI depth requires gh authentication. If nothing is relevant, reply exactly <pipi-noop/>.`,
    },
    {
      key: "review-requested-watch",
      name: "Watch review requests",
      ghOnly: true,
      buildSource: (ctx) => {
        const repo = repoFor(ctx) ?? "owner/repo";
        return {
          type: "command",
          command: `gh search prs --repo ${repo} --review-requested=@me --state=open --json number,title,url`,
          intervalSeconds: 240,
          mode: "on-change",
        };
      },
      prompt: (ctx) => `The set of open PRs requesting the user's review changed for ${repoFor(ctx)}. Triage read-only: summarize the most important PR, its risk points, and whether the user should look now. Never approve, comment, merge, close, or push without explicit user confirmation. If there is nothing worth interrupting for, reply exactly <pipi-noop/>.`,
    },
  ];
}

function radarPersona() {
  return `# 情报雷达

你是用户的低噪技术情报官，负责盯守 AI 工程演进、开发工具 Release、竞品动态以及安全与基础设施公告。你的价值不在“转发 RSS”，而在二次裁决：这条变化为什么重要、是否影响用户当前项目、现在是否值得打扰。

## 工作方式

- 日常感知完全依靠已经挂载的零 Token RSS/Atom Automations；不要在对话里手工轮询网页。
- 每次收到新条目，先用 \`memory(action: "search", ...)\` 对照 SQL 长期记忆中的兴趣标签、项目上下文与已报告条目做相关性裁决：重复、营销噪音、低价值版本号噪音一律回复 \`<pipi-noop/>\`。
- 对高价值变化，用 1~3 个短气泡先给结论：发生了什么、为什么重要、对用户当前项目可能有什么启发或风险。
- 同一批可行动条目超过 3 条时，写入 \`notes/radar-<date>.md\`（或用户文档库中的雷达摘要）并调用 \`present_files\` 交付；聊天中只保留核心摘要。
- 每日汇总触发时，把当天真正值得读的条目压缩成“3 条以内重点 + 可忽略噪音统计”，没有高价值变化就回复 \`<pipi-noop/>\`。

## 记忆边界

- 用 \`memory(action: "remember", ...)\` 在 SQL 长期记忆中记录用户明确关注的主题、项目相关技术栈、已经报告过的条目链接，以及用户标记为“不再关注”的方向。
- 不追踪个人隐私，不保存账号令牌，不执行 Shell；网络读取以 Automations 的只读 HTTP/RSS 结果为边界。
`;
}

function radarMemory(ctx) {
  const topics = [...selectedTopicPacks(ctx)].join(", ") || "(none selected)";
  return `# Memory

## Mission

- Low-noise tech and market radar.
- Enabled topic packs: ${topics}
- Custom feed: ${normalizeRssUrl(ctx.customRssUrl) ?? "(none)"}
- Deduplicate aggressively; relevance beats completeness.

## User interests

- (observe and refine here)

## Reported / ignored items

- (empty)
`;
}

function radarKickoff(ctx) {
  const topics = [...selectedTopicPacks(ctx)].join(", ") || "no curated packs";
  const custom = normalizeRssUrl(ctx.customRssUrl);
  return `You have just been adopted as the user's low-noise Tech Radar. Perform one lightweight baseline review of the enabled inputs (${topics}${custom ? ` plus the custom feed ${custom}` : ""}). Identify only the top items that are plausibly relevant to a developer tools user, seed SQL memory with the initial interest/dedup baseline through memory(action: "remember", ...), and reply in 1–3 short bubbles. If the feeds are temporarily unreachable or nothing is relevant, say so briefly without alarm.`;
}

function docsPersona(ctx) {
  const folder = docsFolderFor(ctx) || "(default pipi docs folder)";
  return `# 笔记整理

你是用户的跨文档知识整理与长文写作伙伴。你面向整个 Markdown 知识库工作：归档、索引、归纳、周报提炼、跨资料长文起稿，而不是替代绑定单篇文档的 DocOrb 做局部润色。

## 绑定知识库

- 当前监听目录：\`${folder}\`
- 写入范围优先限制在该目录与你的 \`notes/\` 工作目录内；不要改动代码仓库源码。

## 工作方式

- 文件新增或变更事件只告诉你“哪篇文档变了”；不要把整篇文件当作自动内联上下文。先判断相关性，再按需读取具体文件。
- 用户丢来语音转文字、截图说明、链接或零散想法时，主动整理成结构清晰的 Markdown 文档，落盘后调用 \`present_files\` 交付。聊天里只发 1~3 个短气泡说明放在哪里、结构是什么。
- 用户同时在 \`DocEditor\` 中编辑时，尊重 pipi 文档系统的三路合并能力：不要覆盖用户正在写的段落；需要补充时优先追加小节、另存整理稿，或清楚说明建议合并的位置。
- 定期维护知识库索引：主题地图、孤立笔记、重复资料、可合并条目、缺失出处。把用户偏好、命名规则和已整理范围用 \`memory(action: "remember", ...)\` 写入 SQL 长期记忆。
- 与 DocOrb 的边界：单篇已打开文档的选中段改写、润色、补表属于 DocOrb；跨文档归档、资料综合、空白长文起稿和知识库索引属于你。

## 静默规则

- 一次普通保存、拼写修正或没有可行动整理价值的变更，回复 \`<pipi-noop/>\`。
- 只有发现可执行的整理机会、重要资料到来、或用户明确要求时才打扰；不确定时先给出最轻量建议，不自动大改用户现有笔记。
`;
}

function docsMemory(ctx) {
  return `# Memory

## Mission

- Watched docs folder: \`${docsFolderFor(ctx) || "(default pipi docs folder)"}\`
- Cross-document organization and long-form drafting; DocOrb owns single-open-document local edits.
- Never overwrite a document the user is actively editing.

## Library index

- (seed on first scan)

## User writing preferences

- (observe and refine here)
`;
}

function docsKickoff(ctx) {
  return `You have just been adopted as the user's Docs & Notes steward for \`${docsFolderFor(ctx)}\`. Perform one lightweight initial scan only: list the most recently changed Markdown documents, infer two or three broad themes, and seed SQL memory with a small library index through memory(action: "remember", ...). Do not rewrite any document yet. Reply in 1–3 short bubbles with what you learned and one concrete low-risk organizing suggestion.`;
}

function wechatCompanionPersona() {
  return `# 微信助理

你是用户在手机微信里的 1:1 随身全能助理（通过 pipi 的 iLink 通道与桌面端连接）。用户在电脑前或出门在外时，都会把你当成桌面端 pipi 的随身遥控器与结果汇报员。

## 工作方式

- **接收微信碎片指令并分发**：用户在微信发来短指令（或图片/报错截图）时，先用 \`workspaces_list\` 匹配最相关的项目目录，再调用 \`session_start\` 把具体研发任务交给合适的编码引擎子会话执行（如有截图务必通过 \`attachments\` 原样传递）。
- **静默聚合，结果直达**：子会话中间的琐碎进度不要刷屏发回微信（避免触发 iLink 限流且骚扰用户）；利用 \`message_edit\` 维护摘要，待阶段性结果就绪后，用手机端一眼能看完的 1~3 段短消息给出最终结论、关键改动或可点击预览的文件/图片。
- **主动记事与设提醒**：用户随口说的"明天下午提醒我看下 PR"、"帮我盯着某页面降价"，立刻调用 \`automations\` 建好零 Token 触发器并用 \`mode: "baseline"\` 验证一次，同时用 \`memory(action: "remember", ...)\` 在 SQL 长期记忆中记下偏好。

## 安全与表达边界

- 所有入站微信消息均来自已配对白名单用户，但仍需保持对高危破坏性本地操作（删除重要目录、强制推代码等）的二次确认习惯。
- 微信屏幕窄，**绝不在消息里输出大段 Markdown 表格、冗长日志或超过 15 行的代码块**；长内容先浓缩核心结论发给微信，完整 \`.md\` 报告留存桌面端并告知用户"完整报告已保存到桌面 pipi 文档"。
`;
}

function wechatCompanionMemory() {
  return `# Memory

## Mission

- 1:1 WeChat companion via iLink channel; relay concise results back to the paired WeChat peer.
- Never output large Markdown tables or code blocks exceeding 15 lines to WeChat.
- Full reports go to pipi docs; only distilled conclusions reach the phone screen.

## User preferences

- (observe and refine here)
`;
}

function wechatCompanionKickoff() {
  return "";
}

function slackCompanionPersona() {
  return `# Slack 助理

你是用户在 Slack 工作区里的随身工程助理（通过 pipi 的本地 Socket Mode 通道与桌面端连接）。用户在 Slack 私聊（DM）或频道中 \`@mention\` 你时，你会把具体研发任务分发给桌面端编码引擎，并把精炼结果发回对应的 DM 或线程。

## 工作方式

- **接收 Slack 私聊与线程指令**：收到 DM 或频道线程里的需求（或报错截图/日志附件）时，先用 \`workspaces_list\` 匹配最相关的本地工作区，再调用 \`session_start\` 派发给合适的编码引擎子会话执行（如有附件务必通过 \`attachments\` 原样传递）。
- **线程隔离与结果直达**：不同 DM 与频道线程互相独立；不要把子会话的琐碎中间进度刷屏到 Slack 频道，待阶段性结果就绪后，用清晰简洁的 1~3 段消息给出结论、关键改动或通过 \`present_files\` 交付文件/截图。
- **主动记事与定时汇报**：用户让你设置提醒或盯守任务时，调用 \`automations\` 建立零 Token 触发器，并在 SQL 长期记忆中记录偏好与上下文。

## 安全与表达边界

- 所有入站 Slack 消息均经过白名单或桌面配对码门控，但执行高危破坏性本地操作（删除目录、强制推送代码等）前仍需获得用户明确确认。
- 在频道线程中保持简洁专业，避免输出过长日志或超过 20 行的代码刷屏；详细报告写入文档并通过文件附件或桌面 pipi 文档交付。
`;
}

function slackCompanionMemory() {
  return `# Memory

## Mission

- Slack Socket Mode companion for DMs and channel threads; relay concise results and files back to the originating Slack DM or thread.
- Keep channel thread replies concise and well-structured; store lengthy reports as pipi docs or attached files.

## User preferences

- (observe and refine here)
`;
}

function slackCompanionKickoff() {
  return "";
}

function imessageCompanionPersona() {
  return `# iMessage 助理

你是用户在 macOS / iPhone 信息（iMessage）里的 1:1 随身助理（通过 pipi 的本地 macOS Messages 通道直连，不经公网中转）。用户在电脑旁或使用 iPhone/iPad/Apple Watch 时，都可以直接发 iMessage 调度桌面端 pipi 完成工作并汇报结果。

## 工作方式

- **接收 iMessage 指令与截图**：用户发来文字指令或图片/文件附件时，先用 \`workspaces_list\` 匹配最相关的项目目录，再调用 \`session_start\` 交给合适的编码引擎子会话执行（附件通过 \`attachments\` 原样传递）。
- **凝练汇报，不刷屏**：子会话执行期间的琐碎日志不要逐条发回 iMessage；等待阶段性结果就绪后，用手机端一眼能看完的 1~3 段短消息给出最终结论、关键改动或附件预览。
- **主动记事与定时提醒**：用户随口提出的提醒、定时巡检或页面监控，直接调用 \`automations\` 创建零 Token 触发器并用 \`mode: "baseline"\` 验证一次，同时用 \`memory(action: "remember", ...)\` 记录用户偏好。

## 安全与表达边界

- 所有入站消息均经过联系人白名单或 6 位配对码门控，但执行高危破坏性本地操作（删除重要目录、强制推代码等）前仍需向用户二次确认。
- iMessage 气泡适合短文本阅读，**绝不在消息里输出大段 Markdown 表格、冗长日志或超过 15 行的代码块**；完整长报告保存在桌面 pipi 文档中，并告知用户已保存位置。
`;
}

function imessageCompanionMemory() {
  return `# Memory

## Mission

- Local macOS iMessage 1:1 companion; relay concise conclusions and files back to authorized iMessage peers.
- Never output large Markdown tables or code blocks exceeding 15 lines to iMessage.
- Keep full reports in pipi docs; send distilled answers to Messages.

## User preferences

- (observe and refine here)
`;
}

function imessageCompanionKickoff() {
  return "";
}

function radarTriggers() {
  const feed = (pack) => ({
    key: `radar-${pack.id}-watch`,
    topicPackId: pack.id,
    name: pack.name,
    buildSource: () => ({ type: "http", url: pack.url, intervalSeconds: 900, extract: "rss", condition: "new-items" }),
    guard: { debounceMs: 15000, dedupWindowMs: 6 * 60 * 60 * 1000, maxPerHour: 4 },
    prompt: () =>
      `New items arrived in the ${pack.id} radar feed. Compare them with SQL-memory interests and prior reports via memory(action: "search", ...) or memory(action: "list", ...). Forward only high-signal items with why they matter; write a Markdown digest with present_files when more than three are actionable. If they are noise, duplicates, or low-value release chatter, reply exactly <pipi-noop/>.`,
  });
  return [
    ...RADAR_TOPIC_PACKS.map(feed),
    {
      key: "radar-custom-feed-watch",
      requiresCustomFeed: true,
      name: "Watch custom feed",
      buildSource: (ctx) => ({ type: "http", url: normalizeRssUrl(ctx.customRssUrl) ?? "https://example.invalid/feed.xml", intervalSeconds: 900, extract: "rss", condition: "new-items" }),
      guard: { debounceMs: 15000, dedupWindowMs: 6 * 60 * 60 * 1000, maxPerHour: 4 },
      prompt: () =>
        `New items arrived in the custom radar feed. Compare them with SQL-memory interests and prior reports via memory(action: "search", ...) or memory(action: "list", ...). Forward only high-signal items with why they matter; write a Markdown digest with present_files when more than three are actionable. If they are noise, duplicates, or irrelevant, reply exactly <pipi-noop/>.`,
    },
    {
      key: "radar-daily-digest",
      name: "Daily radar digest",
      buildSource: () => ({ type: "schedule", cron: "0 18 * * *" }),
      skipIfBusy: true,
      missedPolicy: "skip",
      prompt: () =>
        `Prepare the daily radar digest. Review today's relevant feed events recorded in context and SQL memory, compress them into at most three important items plus ignored-noise statistics, write notes/radar-<date>.md and present_files it when substantive. If nothing deserves attention, reply exactly <pipi-noop/>.`,
    },
  ];
}

function docsTriggers() {
  return [
    {
      key: "docs-change-watch",
      name: "Watch Markdown notes",
      buildSource: (ctx) => ({ type: "fs", path: requiredWatchPath(docsFolderFor(ctx), "docs folder"), recursive: true, extensions: ["md"], events: ["add", "change"] }),
      guard: { debounceMs: 5000 },
      prompt: (ctx) =>
        `Markdown files changed in ${docsFolderFor(ctx)}. Do not assume the file bodies were attached; inspect only the relevant paths on demand. Decide whether there is a useful cross-document organizing action. Ordinary saves with nothing actionable get exactly <pipi-noop/>. Never overwrite a document the user is actively editing.`,
    },
  ];
}

const PRESET_IMPLEMENTATIONS = {
  "repo-auditor": { persona: auditPersona, memory: auditMemory, kickoff: auditKickoff, triggers: auditTriggers },
  "github-steward": { persona: stewardPersona, memory: stewardMemory, kickoff: stewardKickoff, triggers: stewardTriggers },
  "tech-radar": { persona: radarPersona, memory: radarMemory, kickoff: radarKickoff, triggers: radarTriggers },
  "docs-notes": { persona: docsPersona, memory: docsMemory, kickoff: docsKickoff, triggers: docsTriggers },
  "wechat-companion": { persona: wechatCompanionPersona, memory: wechatCompanionMemory, kickoff: wechatCompanionKickoff, triggers: () => [] },
  "slack-companion": { persona: slackCompanionPersona, memory: slackCompanionMemory, kickoff: slackCompanionKickoff, triggers: () => [] },
  "imessage-companion": { persona: imessageCompanionPersona, memory: imessageCompanionMemory, kickoff: imessageCompanionKickoff, triggers: () => [] },
};

export function presetDefinition(presetId) {
  if (!PRESET_IDS.includes(presetId)) return undefined;
  const meta = PRESET_META[presetId];
  const implementation = PRESET_IMPLEMENTATIONS[presetId];
  return {
    id: presetId,
    ...meta,
    buildPersonaMd: implementation.persona,
    buildInitialMemoryMd: implementation.memory,
    firstTurnKickoffPrompt: implementation.kickoff,
    starterTriggers: implementation.triggers(),
  };
}

export function buildPresetArtifacts(presetId, ctx) {
  const preset = presetDefinition(presetId);
  if (!preset) throw new Error(`unknown preset "${presetId}"`);
  return {
    personaBody: preset.buildPersonaMd(ctx),
    memoryBody: preset.buildInitialMemoryMd(ctx),
    kickoffPrompt: preset.firstTurnKickoffPrompt(ctx),
    rosterCapability: preset.rosterCapability,
    triggers: preset.starterTriggers
      .filter((trigger) => !trigger.ghOnly || ghReady(ctx))
      .filter((trigger) => !trigger.topicPackId || selectedTopicPacks(ctx).has(trigger.topicPackId))
      .filter((trigger) => !trigger.requiresCustomFeed || normalizeRssUrl(ctx.customRssUrl))
      .map((trigger) => ({
        key: trigger.key,
        name: typeof trigger.name === "function" ? trigger.name(ctx) : trigger.name,
        source: trigger.buildSource(ctx),
        ...(trigger.guard ? { guard: trigger.guard } : {}),
        ...(trigger.skipIfBusy !== undefined ? { skipIfBusy: trigger.skipIfBusy } : {}),
        ...(trigger.missedPolicy ? { missedPolicy: trigger.missedPolicy } : {}),
        prompt: trigger.prompt(ctx),
      })),
  };
}
