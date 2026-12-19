<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>Die native Desktop-Zentrale für Coding-Agenten</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <strong>Deutsch</strong> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">Downloads</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=Downloads" alt="Downloads">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="Das Hauptfenster von pipi: eine abgeschlossene Sitzung zur Reparatur eines Rate-Limiters, dazu die letzten Sitzungen mehrerer Coding-Agenten in der Seitenleiste" src="assets/promo/chat.png">
</picture>

pipi ist eine native, plattformübergreifende Desktop-App, geschrieben mit [nsh](https://nsh.dev) — ganz ohne Electron. Sie holt die Coding-Agenten, die schon auf deinem Rechner installiert sind, in ein gemeinsames Fenster. Erweiterungen, Logins, Abos, API-Schlüssel und Sitzungsverläufe bleiben erhalten; was in deinem Terminal funktioniert, setzt pipi dort nahtlos fort.

> pipi ist noch jung. Begonnen hat es als Projekt, mit dem der Autor nsh richtig kennenlernen wollte; inzwischen ist das Ziel eine echte Desktop-App, aber raue Kanten und gelegentliche Instabilität sind noch da.

## Ein Fenster, alle Agenten

pipi erkennt die Agenten, die bereits auf deinem Rechner sind. **20 Coding-Agent-Engines** sind von Haus aus integriert, und jedes ACP-kompatible Kommando lässt sich hinzufügen — die vollständige Liste steht weiter unten.

- **Parallele Arbeit bleibt parallel.** Der Wechsel zwischen Sitzungen unterbricht keinen Lauf; Fortschritt im Hintergrund, ausstehende Freigaben und ungelesene Antworten sind in der Seitenleiste sichtbar.
- **Eine Aufgabe, mehrere Agenten.** `⌘⇧O` startet dieselbe Aufgabe in getrennten Sitzungen, jede mit ihrem eigenen Agenten, damit du die Antworten nebeneinander vergleichen kannst.
- **Übergaben ohne Kopieren und Einfügen.** Ein Gespräch kann einen sorgfältig bemessenen Ausschnitt seines Kontexts an einen anderen Agenten weitergeben; größere Aufgaben lassen sich in parallele untergeordnete Sitzungen delegieren.
- **Die Grenzen bleiben gewahrt.** Eine untergeordnete Sitzung geht nie über den Berechtigungsmodus ihrer übergeordneten Sitzung hinaus; wenn Isolation wichtig ist, können parallele Sitzungen jeweils in einem eigenen Git-Worktree-Branch arbeiten.

## Pip und weitere Super Agents

Pip ist der Standard-Super Agent. In `PERSONA.md` legst du fest, wie Pip arbeitet. pipi speichert langfristige Erinnerungen lokal auf deinem Computer.

In der schmalen Seitenleiste stehen neue Assistenten ganz oben. Ziehe die Avatare in die gewünschte Reihenfolge. Die angehefteten Einträge in der breiten Seitenleiste bleiben davon unberührt. Du kannst Pip bitten, das Modell eines anderen, gerade inaktiven Assistenten zu wechseln oder einen selbst erstellten Assistenten zu löschen. Das Löschen bestätigst du am Desktop.

Du kannst weitere Super Agents erstellen. Jeder bekommt einen eigenen Ordner, einen eigenen Namen, einen eigenen Avatar und einen eigenen Look — dazu Engine, Modell, Denkstufe und Modellkonfiguration nach Wahl. Pip, der kleine Geist, hat insgesamt **14 Gestalten als Katze oder Hund**: sieben Katzen und sieben Hunde.

Der Chat fühlt sich wie iMessage an: Antworten kommen in einem natürlichen Rhythmus aus Sprechblasen, und eine schwächere Antwort kann an Ort und Stelle überarbeitet werden — jede Version bleibt erhalten. Lange oder strukturierte Ergebnisse müssen nicht in den Chat gequetscht werden: `present_files` kann Markdown-Berichte, Bilder, Videos, Audiodateien, PDFs und andere Ergebnisdateien direkt im Gespräch anzeigen, und `.md`-Dateien öffnen sich als native pipi-Dokumenttabs.

Geht es um Programmierarbeit, kann ein Super Agent den passenden Teil an den passenden Agenten abgeben. Sitzungskarten zeigen den Fortschritt live, und ein Klick führt dich direkt in die Sitzung, damit du die Arbeit beaufsichtigen kannst.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="Ein Gespräch mit Pip: Sprechblasen im iMessage-Stil, eine Bearbeitungsmarkierung, ein Inline-Diagramm und zwei Karten delegierter Sitzungen" src="assets/promo/pip.png">
</picture>

## „Behalte das im Auge“

Sag es in einer beliebigen Unterhaltung: „Behalte diese Seite im Auge und sag mir Bescheid, wenn der Preis fällt.“ Ein Super Agent kann aus diesem Satz eine Automation machen und hinterlässt über seiner Antwort eine Zeile – „Automation erstellt ⚡ Name“ –, die sie zum Ansehen, Pausieren, Bearbeiten oder Löschen öffnet. Alles, was ein Super Agent beobachtet, steht in seinem Panel: Tippe oben im Chat auf seinen Avatar und Namen (oder ⇧⌘I), um jede einzeln ein- oder auszuschalten oder mit + selbst eine anzulegen.

Es gibt sieben Arten von Ereignisquellen:

- `http`: Seiten, JSON-APIs, RSS-/Atom-Feeds, Preise oder Releases
- `fs`: Datei- und Ordneränderungen
- Standard-Webhooks: signierte lokale Endpunkte, an die andere Dienste senden können
- `pipi emit`: ein Nachrichtenbus mit Topics für Skripte und externe Werkzeuge
- `command`: ein Skript zeitgesteuert ausführen und bei geänderter Ausgabe, nicht leerer Ausgabe oder einem Exit-Code ungleich null auslösen
- `schedule`: ein Cron-Ausdruck oder ein genauer Zeitpunkt
- `session`: eine andere Sitzung wird fertig, schlägt fehl oder wartet auf eine Freigabe

Polling, Extraktion, Filterung, Deduplizierung, Entprellung, Abklingzeiten und Ratenbegrenzungen laufen, bevor ein Agent geweckt wird. **Das Beobachten selbst kostet also null Tokens.** Nur ein echtes Ereignis erreicht die Sitzung — zusammen mit deinen Anweisungen. `once` heißt: „Sag mir Bescheid, wenn es passiert, und hör dann auf.“ `<pipi-noop/>` sorgt dafür, dass eine Prüfung ohne Grund zur Unterbrechung leise endet.

## Dokumente, geteilte Ansicht und der Alltag

- **Markdown-Dokumente sind vollwertiger Teil von pipi.** Sie liegen als echte Dateien in einem transparenten, konfigurierbaren lokalen Ordner. In einer Sitzung bindest du eines mit `@` ein, oder du sendest es aus dem Dokument heraus ausdrücklich an eine Sitzung. Wenn ein Agent oder ein anderer Editor die Datei ändert, übernimmt das geöffnete Dokument diese Änderung zuerst — nichts, was du noch nicht gelesen hast, wird still überschrieben.
- **DocOrb bleibt neben dem Dokument.** Wähle eine Passage aus oder frage direkt: DocOrb kann an Ort und Stelle ersetzen, einfügen und umschreiben — mit eigener Engine, eigenem Modell, eigener Denkstufe und eigenem Berechtigungsmodus. Änderungen werden hervorgehoben, ein Klick macht sie rückgängig, und das vollständige Gespräch ist da, wenn die Aufgabe mehr Raum braucht.
- **Geteilte Ansicht ohne Layout-Puzzle.** Ziehe einen Tab oder eine Sitzung aus der Seitenleiste in die linke oder rechte Dropzone, und ein Super Agent, eine Coding-Sitzung und ein Markdown-Dokument finden nebeneinander Platz. Die Trennlinie lässt sich verschieben, die Seiten lassen sich tauschen.
- **Die Oberfläche spricht acht Sprachen.** Beim ersten Start fragt pipi, welche du möchtest: English, 简体中文, 繁體中文, 日本語, 한국어, Français, Deutsch oder Español. Später kannst du in den Einstellungen der Systemsprache folgen oder selbst eine wählen.
- **Auch die kleinen Dinge sind mit Sorgfalt gemacht.** Befehlspalette (`⌘K` / `Ctrl+K`), Slash-Befehle, das Einfügen von Bildern, Sitzungsarchivierung, Nutzungsstatistiken aus den echten Meldungen der Engines, anpassbare Schriftgrößen und ein Hintergrundsystem, das von Standbildern über Videos und Wallpaper-Engine-`project.json`-Dateien bis zu Live-Shadern reicht.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="Die Einstellungen von pipi: Erscheinungsbild, Sprache, Hintergrund und die 14 Gestalten als Katze oder Hund" src="assets/promo/settings.png">
</picture>

## Download

Den aktuellen Build findest du auf [GitHub Releases](https://github.com/blueberrycongee/pipi/releases):

| Plattform | Paket | Anforderungen |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+, signiert und notarisiert |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14+, signiert und notarisiert |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+; der Build ist derzeit nicht signiert, daher kann SmartScreen beim ersten Start eine Bestätigung verlangen |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+ (Ubuntu 24.04 oder neuer) |

> pipi ist eine reine Desktop-App. Installiere zuerst mindestens einen unterstützten Coding-Agenten und melde dich an (oder hinterlege API-Schlüssel in den **Einstellungen**); die eigenen Laufzeitvoraussetzungen der Agenten richten sich weiterhin nach der jeweiligen offiziellen Dokumentation. Für JavaScript-CLIs bringt pipi eine private Node-22-LTS-Laufzeit als letzte Rückfalloption mit — sie kommt nie vor deinem eigenen Node oder dem Agenten selbst zum Zug.

## Unterstützte Coding-Agenten

**Integriert (20):**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**Benutzerdefiniert:** jedes ACP-kompatible Kommando (eine lokale Binärdatei, `npx` oder `uvx`).

## Feedback

Fehler und Ideen sind über [Issues](https://github.com/blueberrycongee/pipi/issues) willkommen. Wer mitentwickeln möchte, findet den Einstieg in [AGENTS.md](AGENTS.md).

pipi wird von nsh angetrieben und baut auf diesen Agenten-CLIs und dem ACP-Ökosystem auf.
