<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>把你电脑里的所有 AI Agent，装进一个像 iMessage 一样顺手的原生桌面。</strong></p>
  <p>
    <strong>简体中文</strong> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">下载</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=%E4%B8%8B%E8%BD%BD%E9%87%8F" alt="下载量">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-zh-dark.png">
  <img alt="pipi 主界面" src="assets/promo/chat-zh.png">
</picture>

不用 Electron。pipi 用 [nsh](https://nsh.dev) 写成，打开即用——你终端里已经装好、登好的 Claude Code、Codex、Devin、Cursor、Gemini CLI、Pi……全都会自动认出来，订阅、API Key、扩展和历史记录原样接上。

> pipi 还在快速迭代。最初只是拿来认真折腾 nsh 的副项目，现在已经是每天都在用的主力工具，但粗糙和小脾气依然会有。

---

## 像聊天一样，同时指挥一整排 Agent

切到窄边视图，左边是一排常驻的 **Super Agent**，右边是干净的 iMessage 气泡。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/compact-rail-zh-dark.png">
  <img alt="pipi 窄边视图：左侧常驻一排 Super Agent，右侧 iMessage 式气泡对话" src="assets/promo/compact-rail-zh.png">
</picture>

它们不是用完就丢的一次性窗口，而是真的「长期同事」：
* 每个 Super Agent 都有自己的名字、头像、文件夹和模型配置。你可以编辑 `PERSONA.md` 来设定它的工作方式，长期记忆由 pipi 保存在本机。小幽灵还能换上 **14 款猫狗外观**。
* 窄侧栏里，新助手排在最上方。你可以拖动头像排序，这里的顺序独立于宽侧栏的置顶。试试让 Pip 给另一个空闲助手换模型，或请它删除你创建的助手。删除前，桌面会请你确认。
* **聊完直接交活**：遇到写代码、查资料、跑脚本，Super Agent 会自己把子任务派给合适的编码 Agent，卡片实时滚进度，点进去就能督战。
* **真并行，不打架**：切走会话不会掐断任务；按 `⌘⇧O` 还能把同一件事同时甩给好几家 Agent 赛马，并排看谁写得更好；需要隔离时各自进独立的 Git worktree。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-zh-dark.png">
  <img alt="Pip 对话：气泡、内联文件与委派会话卡片" src="assets/promo/pip-zh.png">
</picture>

---

## 「帮我盯着 xx」——没动静时，0 Token

在对话里随口说一句：「帮我盯着这个页面，降价了告诉我」或者「这个脚本报错了叫我」。

Super Agent 会直接帮你建好一条自动化，盯网页、盯 GitHub Release、盯本地文件变化、盯定时命令、盯其他会话跑完。**所有轮询、过滤和去重都在本地完成，没触发时一分钱 Token 都不花**，真有事了再叫醒 Agent 来找你。

---

## 一些做得很认真、用起来很爽的小东西

* **Markdown 文档即真实文件**：报告和长结果直接展成原生文档标签页，不会硬塞进窄气泡里。旁边自带 **DocOrb**，圈选一段文字就能就地改写、一键撤回。
* **拖一下就分屏**：把任意会话或文档拖到左右两边，一边和 Super Agent 聊天，一边看代码或改文档。
* **壁纸有点好玩**：支持静态图、视频、实时着色器，甚至直接吃 Wallpaper Engine 的 `project.json`。
* **八种语言**：中 / 英 / 繁 / 日 / 韩 / 法 / 德 / 西，开箱即用。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-zh-dark.png">
  <img alt="pipi 设置面板：外观、壁纸与 14 款猫狗外观" src="assets/promo/settings-zh.png">
</picture>

---

## 下载

直接去 [GitHub Releases](https://github.com/blueberrycongee/pipi/releases) 下对应安装包：

* **macOS (Apple Silicon)**：`pipi-*-mac-arm64.dmg`（macOS 14+）
* **macOS (Intel)**：`pipi-*-mac-x64.dmg`（macOS 14+）
* **Windows (x64)**：`pipi-*-windows-x64*.zip` / `setup.exe`
* **Linux (x64)**：`pipi-*-linux-x64.tar.gz`（GTK 4.14+）

> 使用前电脑里至少装好一个你常用的编码 Agent 并登录即可。

---

## 支持的智能体（内置 20 种 + 任意 ACP）

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

以及任何 ACP 兼容命令（本地二进制、`npx`、`uvx`）。

---

## 反馈

遇到 Bug 或有好点子，欢迎直接提 [Issue](https://github.com/blueberrycongee/pipi/issues)（带上截图最快）。开发者指南见 [AGENTS.md](AGENTS.md)。
