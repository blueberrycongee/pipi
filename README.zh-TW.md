<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>為編碼代理程式打造的原生桌面控制台</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <strong>繁體中文</strong> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">下載安裝檔</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=%E4%B8%8B%E8%BC%89%E9%87%8F" alt="下載量">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-zh-dark.png">
  <img alt="pipi 主介面：一個已完成的限流器修復工作階段，側邊欄列著多個編碼代理程式的最近工作階段" src="assets/promo/chat-zh.png">
</picture>

pipi 是一款用 [nsh](https://nsh.dev) 寫的跨平台原生桌面應用（不用 Electron）。它把你電腦上已經裝好的編碼代理程式收進同一個視窗：擴充功能、登入狀態、訂閱、API 金鑰和工作階段歷史都能無縫接上；終端機裡能用的，開啟 pipi 就能接著用。

> pipi 仍在早期。它最初是作者拿來認真試用 nsh 的專案；現在的目標，是把它做成一個真正可用的桌面應用，但仍免不了有些粗糙與不穩定。

## 一個視窗，所有代理程式

pipi 會自動偵測本機已安裝的代理程式：目前內建支援 **20 種**，也可以新增任何 ACP 相容指令。完整清單見下文。

- **並行而不互相打斷。** 切換工作階段不會打斷正在執行的任務；背景進度、等待核准和未讀答案，在側邊欄就能看到。
- **同一個任務，多個代理程式一起做。** `⌘⇧O` 把同一個任務同時交給多個代理程式，各自建立工作階段、各自作答，方便你並排比較。
- **交接不必複製貼上。** 一段對話可以帶著精簡後的上下文交給另一個代理程式繼續；任務太大時，也可以委派子工作階段並行完成。
- **邊界仍然清楚。** 子工作階段權限永遠不會超過父工作階段；需要隔離時，並行工作階段可以在各自獨立的 Git worktree 中工作。

## Pip 和更多 Super Agent

Pip 是預設的 Super Agent。你可以編輯 `PERSONA.md` 來設定它的工作方式。pipi 會將長期記憶保存在本機。

窄側邊欄會把新助手排在最上方。拖曳頭像即可調整順序，寬側邊欄的釘選不受影響。試著請 Pip 替另一位閒置的助手換模型，或刪除你建立的助手。刪除前，桌面會請你確認。

你還可以建立更多 Super Agent。每一位都有自己的資料夾、名字、頭像和造型，也可以單獨選擇引擎、模型、思考深度和模型設定。Pip 這隻小幽靈一共有 **14 款貓狗造型**：7 款貓，7 款狗。

對話是 iMessage 式對話泡泡：回答按自然的節奏分成幾段；如果前一段不夠好，它可以就地修訂，每個版本都會留存。篇幅長或結構化的結果不會硬塞進泡泡——`present_files` 能把 Markdown 報告、圖片、影片、音訊、PDF 和其他交付檔案直接呈現在對話裡，`.md` 會以 pipi 的原生文件分頁開啟。

遇到編碼工作，Super Agent 會把子任務交給合適的代理程式去做；工作階段卡片即時顯示進度，點進去就能查看。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-zh-dark.png">
  <img alt="Pip 對話：iMessage 式泡泡、已編輯標記、內嵌圖表和兩張委派工作階段卡片" src="assets/promo/pip-zh.png">
</picture>

## 「幫我盯著 xx」

在任意對話裡直接說：「幫我盯著這個頁面，降價了告訴我。」Super Agent 會把這句話整理成一則自動化，並在回覆上方留下一行「已建立自動化 ⚡ 名稱」，點一下就能查看、暫停、編輯或刪除。某個 Super Agent 名下的全部自動化都在它的面板裡：點對話頂部的頭像和名字（或按 ⇧⌘I）打開，可以逐則開關，也可以用 + 手動新增。

可選的事件來源有七類：

- `http`：追蹤網頁、JSON API、RSS/Atom、價格或 GitHub release
- `fs`：檔案或資料夾變化
- Standard Webhooks：供外部服務傳送事件的簽名本機端點
- `pipi emit`：腳本和外部工具都能使用的主題匯流排
- `command`：定時執行腳本，按輸出差異、非空輸出或退出碼觸發
- `schedule`：cron 表達式，或單次排程
- `session`：其他工作階段完成、失敗或等待核准

輪詢、萃取、過濾、去除重複、防抖、冷卻和限流都在喚醒代理程式之前完成，所以**監看本身不耗 token**；真的有狀況時，事件才會帶著你的要求進入工作階段。`once` 表示只要一盯到就停止；沒有什麼值得打擾你時，`<pipi-noop/>` 會讓這次檢查安靜結束。

## 文件、分割畫面和日常手感

- **Markdown 文件是一等公民。** 文件就是真實檔案，保存在明確的本機資料夾裡，位置可自行設定；可以在工作階段裡用 `@` 引用進來，也可以從文件手動傳給某個工作階段。代理程式或其他編輯器改過的內容會先合併進開啟中的文件，不會悄悄覆蓋你還沒讀到的改動。
- **DocOrb 就在文件旁邊。** 圈選一段文字或直接提問，它可以就地取代、插入和重寫；用的是你單獨選擇的引擎、模型、思考深度和權限。改動會醒目標示，能一鍵復原，也能隨時切換到完整對話。
- **分割畫面不用想像版面。** 把分頁或側邊欄裡的工作階段拖向左右兩側的放置區，就能把 Super Agent、編碼工作階段和 Markdown 文件兩兩並排；寬度可拖曳調整，左右也可交換。
- **介面說八種語言。** 首次啟動就會詢問語言：English、简体中文、繁體中文、日本語、한국어、Français、Deutsch、Español；之後也可以在設定裡跟隨系統或單獨選擇。
- **小東西也都認真做了。** 指令面板（`⌘K` / `Ctrl+K`）、斜線指令、圖片貼上、工作階段封存、根據各引擎實際回報的用量統計、可調字號，以及從靜態圖片到影片、Wallpaper Engine `project.json`、即時著色器的桌布系統。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-zh-dark.png">
  <img alt="pipi 設定面板：外觀、語言、桌布和 14 款貓狗造型" src="assets/promo/settings-zh.png">
</picture>

## 下載

前往 [GitHub Releases](https://github.com/blueberrycongee/pipi/releases) 下載：

| 平台 | 安裝檔 | 系統需求 |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+，已簽署並公證 |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14+，已簽署並公證 |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+；目前安裝檔尚未簽署，首次執行若遇 SmartScreen 提示，請確認後繼續執行 |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+（Ubuntu 24.04 以上） |

> pipi 是桌面專用應用。使用前請安裝至少一個支援的編碼代理程式並完成登入（或在 **設定** 中設定 API 金鑰）；各代理程式自己的執行環境要求仍以官方說明為準。對於 JavaScript CLI，pipi 內建一個專屬的 Node 22 LTS 作為最後備援的執行環境，但不會優先於你自己的 Node 或代理程式。

## 支援的編碼代理程式

**內建（20 種）：**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**自訂：** 任何 ACP 相容指令（本機執行檔、`npx` 或 `uvx`）。

## 意見回饋

歡迎透過 [Issues](https://github.com/blueberrycongee/pipi/issues) 回報 Bug 或提出建議。開發者請見 [AGENTS.md](AGENTS.md)。

pipi 由 nsh 驅動，也站在這些代理程式 CLI 與 ACP 生態的肩膀上。
