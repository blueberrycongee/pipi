<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>Un centro de control de escritorio nativo para agentes de programación</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <a href="README.ko.md">한국어</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <strong>Español</strong> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">Descargas</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=Descargas" alt="Descargas">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="La ventana principal de pipi: una sesión terminada de reparación de un limitador de frecuencia, con sesiones recientes de varios agentes de programación en la barra lateral" src="assets/promo/chat.png">
</picture>

pipi es una aplicación de escritorio nativa y multiplataforma escrita con [nsh](https://nsh.dev), sin Electron. Reúne en una sola ventana los agentes de programación que ya tienes instalados en tu equipo. Las extensiones, la autenticación, las suscripciones, las claves de API y el historial de sesiones se conservan; si un agente funciona en tu terminal, pipi está hecho para continuar desde ahí.

> pipi aún está en sus primeras fases. Empezó como el proyecto con el que el autor quería aprender nsh en serio; hoy el objetivo es una aplicación de escritorio real, aunque todavía hay detalles por pulir y puede ser inestable.

## Una ventana, todos los agentes

pipi descubre los agentes que ya están en tu equipo. Hay **20 motores de agentes de programación** integrados, y puedes añadir cualquier comando compatible con ACP; la lista completa está más abajo.

- **El trabajo en paralelo sigue en paralelo.** Cambiar de sesión nunca interrumpe una ejecución; el progreso en segundo plano, las aprobaciones pendientes y las respuestas no leídas se ven en la barra lateral.
- **Una tarea, varios agentes.** `⌘⇧O` inicia la misma tarea en sesiones separadas, cada una con su propio agente, para que compares las respuestas lado a lado.
- **Delega sin copiar y pegar.** Una conversación puede llevar una porción de contexto cuidadosamente delimitada a otro agente, y los trabajos grandes pueden delegarse en sesiones hijas que avanzan en paralelo.
- **Los límites se mantienen intactos.** Una sesión hija nunca supera el modo de permisos de su sesión padre; cuando hace falta aislamiento, las sesiones paralelas pueden trabajar cada una en su propia rama de worktree de Git.

## Pip y más Super Agents

Pip es el Super Agent predeterminado. Edita `PERSONA.md` para definir cómo trabaja. pipi guarda los recuerdos a largo plazo en tu equipo.

En la barra lateral estrecha, los asistentes nuevos aparecen arriba. Arrastra los avatares para ordenarlos sin cambiar los elementos fijados en la barra ancha. Puedes pedirle a Pip que cambie el modelo de otro asistente inactivo o que elimine uno que hayas creado. La aplicación de escritorio te pedirá que confirmes la eliminación.

Puedes crear más Super Agents. Cada uno tiene su propia carpeta, nombre, avatar y pelaje, además de motor, modelo, nivel de razonamiento y configuración de modelo independientes. Pip, el pequeño fantasma, tiene **14 pelajes de gato y perro** en total: siete gatos y siete perros.

La conversación se siente como iMessage: las respuestas llegan en burbujas con un ritmo natural, y una respuesta menos acertada puede corregirse ahí mismo sin perder ninguna versión. Los resultados largos o estructurados no tienen que comprimirse en el chat: `present_files` puede colocar informes Markdown, imágenes, videos, audio, PDF y otros entregables directamente en la conversación, y los `.md` se abren como pestañas de documento nativas de pipi.

Cuando aparece trabajo de programación, un Super Agent puede entregar la parte adecuada al agente adecuado. Las tarjetas de sesión muestran el progreso en vivo, y con un clic entras para supervisar.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="Una conversación con Pip: burbujas al estilo de iMessage, una marca de edición, un gráfico en línea y dos tarjetas de sesiones delegadas" src="assets/promo/pip.png">
</picture>

## «Vigila esto por mí»

Dilo en cualquier conversación: «Vigila esta página y avísame cuando baje el precio.» Un Super Agent puede convertir esa frase en una automatización y deja una línea sobre su respuesta —«Automatización creada ⚡ nombre»— que la abre para verla, pausarla, editarla o eliminarla. Todo lo que vigila un Super Agent está en su panel: pulsa su avatar y su nombre en la parte superior del chat (o ⇧⌘I) para activar o desactivar cada una, o crea una a mano con +.

Hay siete tipos de fuentes de eventos:

- `http`: páginas, API JSON, feeds RSS/Atom, precios o publicaciones de versiones
- `fs`: cambios en archivos y carpetas
- Standard Webhooks: endpoints locales firmados a los que otros servicios pueden enviar eventos
- `pipi emit`: un bus de temas para scripts y herramientas externas
- `command`: ejecuta un script en intervalos y se activa cuando cambia la salida, cuando la salida no está vacía o cuando el código de salida es distinto de cero
- `schedule`: una expresión cron o una hora exacta
- `session`: otra sesión que termina, falla o espera una aprobación

El sondeo, la extracción, el filtrado, la deduplicación, el antirrebote, los periodos de enfriamiento y los límites de frecuencia ocurren antes de despertar a un agente, de modo que **vigilar no cuesta ningún token**. Solo un evento real entra en la sesión, junto con tus instrucciones. `once` significa «avísame cuando ocurra y detente»; `<pipi-noop/>` hace que, si una comprobación no encuentra nada que merezca interrumpirte, todo termine en silencio.

## Documentos, vista dividida y el día a día

- **Los documentos Markdown tienen trato de primera clase.** Son archivos reales en una carpeta local transparente y configurable. Menciona uno con `@` en una sesión o envíalo explícitamente desde el documento. Cuando un agente u otro editor cambia el archivo, el documento abierto integra primero ese cambio: nada que no hayas leído se sobrescribe en silencio.
- **DocOrb permanece junto al documento.** Selecciona un pasaje o pregunta directamente: puede reemplazar, insertar o reescribir ahí mismo con su propio motor, modelo, nivel de razonamiento y modo de permisos. Los cambios se resaltan, deshacer es un clic y la conversación completa está ahí cuando la tarea necesita más espacio.
- **La vista dividida se manipula directamente.** Arrastra una pestaña o una sesión de la barra lateral hacia el borde izquierdo o derecho, y un Super Agent, una sesión de programación y un documento Markdown pueden quedar lado a lado. Arrastra el divisor para cambiar el ancho e intercambia los lados cuando lo necesites.
- **La interfaz habla ocho idiomas.** En el primer inicio pipi pregunta cuál prefieres: English, 简体中文, 繁體中文, 日本語, 한국어, Français, Deutsch o Español. Después puedes seguir el sistema o elegir uno en Ajustes.
- **Los detalles también están cuidados.** Paleta de comandos (`⌘K` / `Ctrl+K`), comandos de barra, pegado de imágenes, archivado de sesiones, estadísticas de uso basadas en lo que reporta cada motor, no en estimaciones, tamaños de letra ajustables y un sistema de fondos que abarca imágenes fijas, videos, archivos `project.json` de Wallpaper Engine y shaders en vivo.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="Los ajustes de pipi: aspecto, idioma, fondo y los 14 pelajes de gato y perro" src="assets/promo/settings.png">
</picture>

## Descargas

Consigue la versión más reciente en [GitHub Releases](https://github.com/blueberrycongee/pipi/releases):

| Plataforma | Paquete | Requisitos |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14+, firmado y notarizado |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14+, firmado y notarizado |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809)+; el paquete no está firmado, así que SmartScreen puede pedir confirmación |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14+ (Ubuntu 24.04 o posterior) |

> pipi es una aplicación puramente de escritorio. Instala primero al menos un agente de programación compatible e inicia sesión en él (o añade claves de API en **Ajustes**); los requisitos de ejecución de cada agente siguen siendo los que indique su documentación oficial. Para los CLI de JavaScript, pipi incluye un entorno de ejecución privado de Node 22 LTS como host de último recurso, sin anteponerse nunca a tu propio Node ni al propio agente.

## Agentes de programación compatibles

**Integrados (20):**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**Personalizados:** cualquier comando compatible con ACP (un binario local, `npx` o `uvx`).

## Comentarios

Los errores y las ideas son bienvenidos en [Issues](https://github.com/blueberrycongee/pipi/issues). Si quieres participar en el desarrollo, consulta [AGENTS.md](AGENTS.md).

pipi funciona gracias a nsh y se construye sobre las herramientas CLI de estos agentes y el ecosistema ACP.
