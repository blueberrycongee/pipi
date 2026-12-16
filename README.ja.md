<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>コーディングエージェントを束ねるネイティブデスクトップアプリ</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <strong>日本語</strong> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">ダウンロード</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=%E3%83%80%E3%82%A6%E3%83%B3%E3%83%AD%E3%83%BC%E3%83%89" alt="ダウンロード">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="pipi のメインウィンドウ：完了したレートリミッター修復セッションと、複数のコーディングエージェントの最近のセッションを並べたサイドバー" src="assets/promo/chat.png">
</picture>

pipi は、[nsh](https://nsh.dev) で書かれたクロスプラットフォームのネイティブデスクトップアプリです（Electron ではありません）。お使いのマシンにすでにインストールされているコーディングエージェントを、ひとつのウィンドウに集めます。拡張機能、サインイン状態、サブスクリプション、APIキー、セッション履歴はそのまま引き継がれ、ターミナルで使えるものなら、pipi を開いてそのまま続けられます。

> pipi はまだ初期段階です。作者が nsh を本気で試すプロジェクトとして始まりましたが、今は実際に使えるデスクトップアプリを目指しています。それでも、粗さや不安定さは残っています。

## ひとつのウィンドウに、すべてのエージェント

pipi は、マシンにインストール済みのエージェントを自動で見つけます。現在 **20 種類** が組み込み済みで、ACP 互換のコマンドなら追加もできます。一覧は下記のとおりです。

- **並行作業は並行のまま。** セッションを切り替えても、実行中のタスクは止まりません。バックグラウンドの進行、承認待ち、未読の回答はサイドバーで確認できます。
- **同じタスクを複数のエージェントへ。** `⌘⇧O` で同じタスクを複数のセッションに同時に渡せます。それぞれ別のエージェントが答えるので、回答を並べて比較できます。
- **引き継ぎにコピー＆ペーストは不要。** 会話は、必要なコンテキストを絞り込んだ状態で別のエージェントに引き継げます。大きなタスクは、子セッションに分けて並行で進めることもできます。
- **境界は保たれたまま。** 子セッションの権限が親セッションを超えることはありません。隔離が必要なときは、並行セッションをそれぞれ独立した Git worktree で実行できます。

## Pip と、さらに多くの Super Agent

Pip はデフォルトの Super Agent で、サイドバーの上部に固定されています。タスクのたびにあなたを知り直すアシスタントではなく、長く一緒に働く同僚です。`PERSONA.md` には Pip がどんな存在かが書かれていて（自分で編集できます）、`MEMORY.md` は会話をまたいで残しておくノートです。

Super Agent はほかにも作れます。それぞれに専用のフォルダ、名前、アバター、見た目があり、エンジン、モデル、思考レベル、モデル設定も個別に選べます。小さなおばけの Pip には、猫が 7 種類、犬が 7 種類、合わせて **14 種類の姿**があります。

会話は iMessage 風の吹き出しで進みます。回答は自然な間隔でいくつかの吹き出しに分かれて届き、前の答えが十分でなければ、その場で修正できます。すべてのバージョンが残ります。長文や構造化された結果を吹き出しに押し込む必要はありません。`present_files` は Markdown レポート、画像、動画、音声、PDF、その他の成果物を会話の中に直接表示でき、`.md` は pipi のネイティブなドキュメントタブとして開きます。

コーディングが必要になると、Super Agent は適切なエージェントに子タスクを渡します。セッションカードには進行状況がリアルタイムに表示され、ワンクリックで開いて確認できます。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="Pip の会話：iMessage 風の吹き出し、編集済みマーカー、インライングラフ、2 件の委任セッションカード" src="assets/promo/pip.png">
</picture>

## 「これを見張っておいて」

どの会話でも、そのまま言ってください。「このページを見張って、値下がりしたら教えて」。Super Agent はその一文をオートメーションに変え、返信の上に「オートメーションを作成 ⚡ 名前」という一行を残します。押せば表示・一時停止・編集・削除ができます。Super Agent が見張っているものはすべてそのパネルにあります。会話上部のアバターと名前を押す（または ⇧⌘I）と開き、1 件ずつオン／オフしたり、+ から手動で作成したりできます。

イベントソースは 7 種類あります。

- `http`：Web ページ、JSON API、RSS/Atom、価格や GitHub release の監視
- `fs`：ファイルやフォルダの変更
- Standard Webhooks：外部サービスがイベントを送信できる、署名付きのローカルエンドポイント
- `pipi emit`：スクリプトや外部ツールから使えるトピックバス
- `command`：スクリプトを定期実行し、出力が変わったとき、出力が空でないとき、終了コードが 0 以外のときに発火
- `schedule`：cron 式、または指定日時に一度だけ実行
- `session`：別のセッションの完了、失敗、承認待ち

ポーリング、抽出、フィルタリング、重複排除、デバウンス、クールダウン、レート制限は、エージェントを起動する前に行われます。そのため、**監視自体にトークンはかかりません**。本当に意味のあるイベントだけが、あなたの指示と一緒にセッションに入ります。`once` を指定すると、一度検出した時点で監視を終えます。`<pipi-noop/>` は「知らせるほどではない」という合図で、そのチェックは静かに終わります。

## ドキュメント、分割ビュー、日常の手触り

- **Markdown ドキュメントは第一級の存在です。** 実際のファイルとしてローカルフォルダに保存され、その場所は設定で変えられます。セッションで `@` メンションして取り込んだり、ドキュメント側から明示的にセッションへ送ったりできます。エージェントや別のエディタが変更した内容は、開いているドキュメントに先に取り込まれます。まだ読んでいない変更が黙って上書きされることはありません。
- **DocOrb はドキュメントのそばにいます。** 文章を選ぶか、そのまま質問すると、その場で置き換えたり、挿入したり、書き直したりできます。使うエンジン、モデル、思考レベル、権限モードは個別に選べます。変更はハイライトされ、ワンクリックで元に戻せます。必要になれば、いつでも通常のチャットへ移れます。
- **分割ビューは、直接動かすだけ。** タブやサイドバーのセッションを左右のドロップゾーンにドラッグすると、Super Agent、コーディングセッション、Markdown ドキュメントを 2 つ並べて置けます。幅はドラッグで変えられ、左右も入れ替えられます。
- **インターフェースは 8 つの言語に対応しています。** 初回起動時に、English、简体中文、繁體中文、日本語、한국어、Français、Deutsch、Español から選べます。あとから設定でシステムに合わせたり、個別に選び直したりできます。
- **細部もきちんと作り込まれています。** コマンドパレット（`⌘K` / `Ctrl+K`）、スラッシュコマンド、画像の貼り付け、セッションのアーカイブ、推定ではなく各エンジンが実際に報告した使用量、フォントサイズの調整、そして静止画から動画、Wallpaper Engine の `project.json`、ライブシェーダーまで対応する壁紙システムがあります。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="pipi の設定画面：外観、言語、壁紙、14 種類の猫と犬の姿" src="assets/promo/settings.png">
</picture>

## ダウンロード

最新ビルドは [GitHub Releases](https://github.com/blueberrycongee/pipi/releases) からダウンロードできます。

| プラットフォーム | パッケージ | 必要条件 |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14 以降、署名・公証済み |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14 以降、署名・公証済み |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809) 以降。現在のビルドは未署名のため、SmartScreen で確認が表示される場合があります |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14 以降（Ubuntu 24.04 以降） |

> pipi はデスクトップ専用アプリです。利用前に、対応するコーディングエージェントを少なくとも 1 つインストールしてサインインしてください（または **設定** で APIキーを追加してください）。各エージェント自身の実行要件は、引き続き公式ドキュメントに従ってください。JavaScript CLI の実行には、pipi 内部専用の Node 22 LTS ランタイムが最後の手段として同梱されていますが、自分でインストールした Node やエージェント本体より優先されることはありません。

## 対応するコーディングエージェント

**組み込み（20 種類）：**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**カスタム：** ACP 互換コマンドなら追加できます（ローカルの実行ファイル、`npx`、`uvx`）。

## フィードバック

不具合や提案は [Issues](https://github.com/blueberrycongee/pipi/issues) からお寄せください。開発者の方は [AGENTS.md](AGENTS.md) をご覧ください。

pipi は nsh に支えられ、これらのエージェント CLI と ACP エコシステムの成果の上に成り立っています。
