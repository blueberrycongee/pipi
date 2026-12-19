<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>Un centre de contrôle natif pour les agents de codage</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <strong>Français</strong> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">Téléchargements</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=T%C3%A9l%C3%A9chargements" alt="Téléchargements">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="Fenêtre principale de pipi : une session terminée de réparation d’un limiteur de débit, avec les sessions récentes de plusieurs agents de codage dans la barre latérale" src="assets/promo/chat.png">
</picture>

pipi est une application de bureau native et multiplateforme écrite avec [nsh](https://nsh.dev), sans Electron. Elle réunit dans une même fenêtre les agents de codage déjà installés sur votre machine. Vos extensions, vos connexions, vos abonnements, vos clés API et vos historiques de session vous suivent ; si un agent fonctionne dans votre terminal, pipi est conçu pour le retrouver tel quel.

> pipi est encore un jeune projet. Il est né de l’envie de son auteur d’apprendre sérieusement nsh ; il vise désormais à devenir une vraie application de bureau, même s’il reste perfectible et parfois instable.

## Une fenêtre, tous les agents

pipi repère automatiquement les agents installés sur votre machine. **20 agents** sont pris en charge nativement, et toute commande compatible ACP peut être ajoutée ; la liste complète figure plus bas.

- **Les tâches parallèles ne se coupent pas.** Changer de session n’interrompt jamais une exécution ; la progression en arrière-plan, les approbations en attente et les réponses non lues restent visibles dans la barre latérale.
- **Une même tâche, plusieurs agents.** `⌘⇧O` lance la même tâche dans des sessions distinctes, chacune avec son propre agent, pour comparer aisément les réponses côte à côte.
- **Transmission sans copier-coller.** Une conversation peut transmettre à un autre agent une portion de contexte soigneusement calibrée, et les gros chantiers peuvent être délégués à des sessions filles en parallèle.
- **Les limites restent en place.** Une session fille ne dépasse jamais le mode d’autorisation de sa session parente ; lorsque l’isolation compte, les sessions parallèles peuvent travailler chacune dans son propre worktree Git.

## Pip et d’autres Super Agents

Pip est le Super Agent par défaut. Modifiez `PERSONA.md` pour définir sa façon de travailler. pipi conserve ses souvenirs à long terme sur votre ordinateur.

Dans la barre latérale étroite, les nouveaux assistants apparaissent en haut. Faites glisser les avatars pour les réorganiser sans modifier les éléments épinglés dans la barre élargie. Vous pouvez demander à Pip de changer le modèle d’un autre assistant au repos ou de supprimer un assistant que vous avez créé. La suppression nécessite votre confirmation sur le bureau.

Vous pouvez créer d’autres Super Agents. Chacun possède son dossier, son nom, son avatar et son apparence, ainsi que son moteur, son modèle, son niveau de réflexion et sa configuration de modèle. Pip, le petit fantôme, possède **14 apparences** : sept de chat et sept de chien.

La conversation rappelle iMessage : les réponses arrivent en bulles, à un rythme naturel ; une réponse moins réussie peut être révisée sur place, toutes les versions étant conservées. Les résultats longs ou structurés ne sont pas enfermés dans une bulle — `present_files` peut présenter directement dans la conversation des rapports Markdown, des images, des vidéos, des fichiers audio, des PDF et d’autres livrables, et les fichiers `.md` s’ouvrent dans des onglets de document natifs de pipi.

Quand une tâche de codage apparaît, un Super Agent confie la bonne partie au bon agent. Des cartes de session affichent la progression en direct, et un clic suffit pour ouvrir la session et la superviser.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="Une conversation avec Pip : bulles façon iMessage, mention de modification, graphique intégré et deux cartes de sessions déléguées" src="assets/promo/pip.png">
</picture>

## « Garde un œil dessus »

Dites-le dans n’importe quelle conversation : « Surveille cette page et préviens-moi quand le prix baisse. » Un Super Agent peut transformer cette phrase en automatisation et laisse au-dessus de sa réponse une ligne — « Automatisation créée ⚡ nom » — qui l’ouvre pour la consulter, la suspendre, la modifier ou la supprimer. Tout ce qu’un Super Agent surveille se trouve dans son panneau : appuyez sur son avatar et son nom en haut de la conversation (ou ⇧⌘I) pour activer ou désactiver chacune, ou en créer une à la main avec +.

Il existe sept types de sources d’événements :

- `http` : pages, API JSON, flux RSS/Atom, prix ou nouvelles versions
- `fs` : modifications de fichiers et de dossiers
- Standard Webhooks : adresses locales signées où des services externes peuvent publier
- `pipi emit` : un bus de messages organisé par sujets, ouvert aux scripts et aux outils externes
- `command` : exécute périodiquement un script et se déclenche si sa sortie change, si elle n’est pas vide ou si le code de sortie est non nul
- `schedule` : une expression cron ou une date et une heure précises pour une seule exécution
- `session` : une autre session qui se termine, échoue ou attend une approbation

La vérification périodique, l’extraction, le filtrage, la déduplication, l’anti-rebond, les délais entre déclenchements et les limites de débit ont tous lieu avant de réveiller un agent : **la surveillance elle-même ne coûte aucun jeton**. Seul un événement réel entre dans la session, accompagné de vos consignes. `once` signifie « préviens-moi quand cela arrive, puis arrête » ; `<pipi-noop/>` signifie qu’une vérification qui ne trouve rien qui vaille la peine de vous interrompre reste silencieuse.

## Documents, vue scindée et confort quotidien

- **Les documents Markdown ont leur place à part entière.** Ce sont de vrais fichiers, conservés dans un dossier local clairement identifié et configurable. Mentionnez-en un avec `@` dans une session, ou envoyez-le explicitement depuis le document. Quand un agent ou un autre éditeur modifie le fichier, le document ouvert intègre d’abord ce changement ; aucun changement que vous n’avez pas encore lu n’est écrasé en silence.
- **DocOrb reste à côté du document.** Sélectionnez un passage ou posez directement votre question : il peut remplacer, insérer ou réécrire sur place avec son propre moteur, son modèle, son niveau de réflexion et son mode d’autorisation. Les modifications sont surlignées, annulables en un clic, et la conversation complète est là quand la tâche dépasse le cadre du document.
- **La vue scindée se manipule directement.** Faites glisser un onglet ou une session de la barre latérale vers la zone de dépôt de gauche ou de droite : les Super Agents, les sessions de codage et les documents Markdown peuvent ainsi s’afficher côte à côte, deux panneaux à la fois. Faites glisser le séparateur pour ajuster la largeur et inversez les côtés si nécessaire.
- **L’interface parle huit langues.** Au premier lancement, elle vous demande laquelle vous préférez : English, 简体中文, 繁體中文, 日本語, 한국어, Français, Deutsch ou Español. Ensuite, vous pouvez suivre le système ou choisir vous-même une langue dans les réglages.
- **Les détails comptent aussi.** Palette de commandes (`⌘K` / `Ctrl+K`), commandes déclenchées par `/`, collage direct d’images, archivage de sessions, statistiques d’utilisation rapportées par chaque moteur plutôt qu’estimées, tailles de caractères réglables et des fonds d’écran disponibles en image fixe, en vidéo, via les fichiers `project.json` de Wallpaper Engine ou sous forme de shader temps réel.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="Réglages de pipi : apparence, langue, fond d’écran et les 14 apparences de chats et de chiens" src="assets/promo/settings.png">
</picture>

## Téléchargement

Récupérez la dernière version sur [GitHub Releases](https://github.com/blueberrycongee/pipi/releases) :

| Plateforme | Paquet | Configuration requise |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+, avec signature et notarisation Apple |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14+, avec signature et notarisation Apple |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+ ; le paquet n’est pas signé, SmartScreen peut donc demander confirmation au premier lancement |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+ (Ubuntu 24.04 ou plus récent) |

> pipi est une application de bureau. Installez au moins un agent de codage pris en charge et connectez-vous-y avant d’utiliser pipi (ou ajoutez des clés API dans **Réglages**) ; les prérequis propres à chaque agent restent ceux de sa documentation officielle. Pour les CLI JavaScript, pipi embarque un environnement d’exécution Node 22 LTS privé comme hôte de dernier recours ; il ne prend jamais le pas sur votre propre Node ni sur l’agent lui-même.

## Agents pris en charge

**Intégrés (20) :**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**Ajout personnalisé :** toute commande compatible ACP (un binaire local, `npx` ou `uvx`).

## Retours

Les bugs et les idées sont les bienvenus via [Issues](https://github.com/blueberrycongee/pipi/issues). Côté développement, consultez [AGENTS.md](AGENTS.md).

pipi est propulsé par nsh et s’appuie sur les interfaces en ligne de commande de ces agents ainsi que sur l’écosystème ACP.
