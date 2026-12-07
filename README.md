<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>为编码智能体打造的原生桌面控制台</strong></p>
  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">下载安装包</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=%E4%B8%8B%E8%BD%BD%E9%87%8F" alt="下载量">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-zh-dark.png">
  <img alt="pipi 主界面：一个已完成的限流器修复会话，侧边栏列着多个编码智能体的最近会话" src="assets/promo/chat-zh.png">
</picture>

pipi 是一款用 [nsh](https://nsh.dev) 写的跨平台原生桌面应用（不用 Electron）。它把你电脑上已经装好的编码智能体收进同一个窗口：扩展、登录态、订阅、API 密钥和会话历史都原样接上；终端里能用的，打开 pipi 就能接着用。

> pipi 仍在早期。它最初是作者拿来认真试用 nsh 的项目；现在目标已经是一个真正可用的桌面应用，但粗糙和不稳定仍然会有。

## 一个窗口，所有智能体

pipi 会自动发现本机已安装的智能体：当前内置支持 **20 种**，也可以添加任何 ACP 兼容命令。完整清单见下文。

- **并行而不互相打断。** 切换会话不会掐断正在跑的任务；后台进度、等待审批和未读答案，在侧边栏就能看到。
- **同一任务，几家一起做。** `⌘⇧O` 把同一个任务同时交给多个智能体，各自开会话、各自作答，方便你并排比较。
- **交接不必复制粘贴。** 一段对话可以带着精简后的上下文交给另一个智能体继续；活太大时，也可以委派子会话并行完成。
- **边界仍然清楚。** 子会话权限永远不会超过父会话；需要隔离时，并行会话可以进入各自的 Git worktree 分支。

## Pip 和更多 Super Agent

Pip 是默认的 Super Agent，钉在侧边栏顶部。它不是每次任务都重新认识你的助手，而是一位长期同事：`PERSONA.md` 写着它是谁（你可以改），`MEMORY.md` 是它跨会话保留的笔记。

你还可以创建更多 Super Agent。每一位都有自己的文件夹、名字、头像和外观，也可以单独选择引擎、模型、thinking 强度和模型配置。Pip 这只小幽灵一共有 **14 款猫狗外观**：7 款猫，7 款狗。

对话是 iMessage 式气泡：回答按自然的节奏分成几段；前一段说得不好，它可以就地修订，每个版本都留底。真正长或结构化的结果不会硬塞进气泡——`present_files` 能把 Markdown 报告、图片、视频、音频、PDF 和其他交付文件直接展在对话里，`.md` 会打开成 pipi 的原生文档标签页。

遇到编码工作，Super Agent 会把子任务交给合适的智能体去做；会话卡片实时显示进度，点进去就能督战。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-zh-dark.png">
  <img alt="Pip 对话：iMessage 式气泡、已编辑标记、内联图表和两张委派会话卡片" src="assets/promo/pip-zh.png">
</picture>

## 「帮我盯着 xx」

在任意对话里直接说：「帮我盯着这个页面，降价了告诉我。」Super Agent 会把这句话整理成一条自动化，并在回复上方留下一行「已创建自动化 ⚡ 名称」，点一下就能查看、暂停、编辑或删除。某个 Super Agent 名下的全部自动化都在它的面板里：点对话顶部的头像和名字（或按 ⇧⌘I）打开，可以逐条开关，也可以用 + 手动新建。

可选的事件源有七类：

- `http`：网页、JSON API、RSS/Atom、价格或 GitHub release 盯守
- `fs`：文件或文件夹变化
- Standard Webhooks：给外部服务推送的签名本机地址
- `pipi emit`：脚本和外部工具都能使用的主题总线
- `command`：定时运行脚本，按输出差异、非空输出或退出码触发
- `schedule`：cron 表达式，或一次性定时
- `session`：其他会话完成、失败或等待审批

轮询、抽取、过滤、去重、防抖、冷却和限流都在唤醒智能体之前完成，所以**盯守本身零 token**；真的有事后，事件才会带着你的要求进入会话。`once` 表示盯到即停；没什么值得打扰时，`<pipi-noop/>` 会让这次检查安静收场。

## 文档、分屏和日常手感

- **Markdown 文档是第一类公民。** 文档就是真实文件，保存在透明、可配置的本地文件夹里；可以在会话里 `@` 进来，也可以从文档显式发给某个会话。智能体或其他编辑器改过的内容会先合入打开中的文档，不会悄悄覆盖你还没读到的改动。
- **DocOrb 就在文档旁边。** 圈选一段文字或直接提问，它可以就地替换、插入和重写；用的是你单独选择的引擎、模型、thinking 和权限。改动会高亮，能一键撤回，也能随时转入完整对话。
- **分屏不用想象布局。** 把标签或侧边栏里的会话拖向左右落区，就能把 Super Agent、编码会话和 Markdown 文档两两并排；宽度可拖，左右可换。
- **界面说八种语言。** 首次启动就会询问语言：English、简体中文、繁體中文、日本語、한국어、Français、Deutsch、Español；之后也可以在设置里跟随系统或单独选择。
- **小东西也都认真做了。** 命令面板（`⌘K` / `Ctrl+K`）、斜杠命令、图片粘贴、会话归档、按各引擎实际上报统计的用量、可调字号，以及从静态图片到视频、Wallpaper Engine `project.json`、实时着色器的壁纸系统。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-zh-dark.png">
  <img alt="pipi 设置面板：外观、语言、壁纸和 14 款猫狗外观" src="assets/promo/settings-zh.png">
</picture>

## 下载

前往 [GitHub Releases](https://github.com/blueberrycongee/pipi/releases) 下载：

| 平台 | 安装包 | 要求 |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+，已签名公证 |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+；当前安装包未签名，首次运行如遇 SmartScreen 请确认运行 |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+（Ubuntu 24.04 及以上） |

> pipi 是纯桌面应用。使用前请安装至少一个受支持的编码智能体并完成登录（或在 **设置** 中配置 API 密钥）；各智能体自己的运行时要求仍以官方说明为准。对于 JavaScript CLI，pipi 自带一个私有的 Node 22 LTS 作为最后的兜底宿主，但不会抢在你自己的 Node 或智能体前面。

## 支持的编码智能体

**内置（20 种）：**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**自定义：** 任何 ACP 兼容命令（本地二进制、`npx` 或 `uvx`）。

## 反馈

欢迎通过 [Issues](https://github.com/blueberrycongee/pipi/issues) 提交 Bug 与建议。开发者请见 [AGENTS.md](AGENTS.md)。

pipi 由 nsh 驱动，也站在这些智能体 CLI 与 ACP 生态的肩膀上。
