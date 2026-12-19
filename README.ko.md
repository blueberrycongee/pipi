<div align="center">
  <img src="icon.png" width="92" height="92" alt="pipi">
  <h1>pipi</h1>
  <p><strong>코딩 에이전트를 한곳에서 다루는 네이티브 데스크톱 앱</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <strong>한국어</strong> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.de.md">Deutsch</a> ·
    <a href="README.es.md">Español</a> ·
    <a href="https://github.com/blueberrycongee/pipi/releases">다운로드</a>
  </p>
  <p>
    <a href="https://github.com/blueberrycongee/pipi/releases">
      <img src="https://img.shields.io/github/downloads/blueberrycongee/pipi/total?style=flat-square&label=%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C" alt="다운로드">
    </a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/chat-dark.png">
  <img alt="pipi 메인 창: 완료된 레이트 리미터 수정 세션과 사이드바에 나열된 여러 코딩 에이전트의 최근 세션" src="assets/promo/chat.png">
</picture>

pipi는 [nsh](https://nsh.dev)로 만든 크로스 플랫폼 네이티브 데스크톱 앱입니다. Electron은 사용하지 않습니다. 이미 컴퓨터에 설치된 코딩 에이전트를 한 창에 모아 줍니다. 확장 프로그램, 로그인 상태, 구독, API 키, 세션 기록도 그대로 이어집니다. 터미널에서 쓰던 에이전트라면 pipi에서 바로 이어서 쓸 수 있습니다.

> pipi는 아직 초기 단계입니다. 처음에는 개발자가 nsh를 제대로 익혀 보려고 시작한 프로젝트였지만, 지금은 실제로 쓸 수 있는 데스크톱 앱을 목표로 하고 있습니다. 다만 아직 거친 부분과 불안정한 부분이 남아 있습니다.

## 하나의 창, 모든 에이전트

pipi는 컴퓨터에 설치된 에이전트를 자동으로 찾습니다. **20종**을 기본 지원하며, ACP 호환 명령은 무엇이든 추가할 수 있습니다. 전체 목록은 아래에 있습니다.

- **여러 작업이 서로를 방해하지 않습니다.** 세션을 전환해도 실행 중인 작업은 끊기지 않습니다. 백그라운드 진행 상황, 승인 대기, 읽지 않은 답변은 사이드바에서 확인할 수 있습니다.
- **하나의 작업을 여러 에이전트에게 맡깁니다.** `⌘⇧O`를 누르면 같은 작업을 여러 세션에서 동시에 시작해 각기 다른 에이전트에게 맡길 수 있습니다. 답변을 나란히 비교하기 좋습니다.
- **인수인계에 복사 붙여넣기는 필요 없습니다.** 대화의 맥락을 필요한 만큼만 추려 다른 에이전트에게 넘길 수 있고, 큰 작업은 여러 자식 세션에 나눠 병렬로 맡길 수 있습니다.
- **경계는 그대로 유지됩니다.** 자식 세션은 부모 세션의 권한 모드를 넘지 않습니다. 격리가 필요하면 병렬 세션을 각각 독립된 Git 워크트리에서 실행할 수 있습니다.

## Pip, 그리고 더 많은 Super Agent

Pip은 기본 Super Agent입니다. `PERSONA.md`를 편집해 일하는 방식을 정할 수 있습니다. pipi는 장기 기억을 이 컴퓨터에 저장합니다.

좁은 사이드바에서는 새 어시스턴트가 맨 위에 표시됩니다. 아바타를 끌어 순서를 바꿔도 넓은 사이드바에 고정한 항목은 그대로입니다. Pip에게 대기 중인 다른 어시스턴트의 모델을 바꿔 달라고 하거나 직접 만든 어시스턴트를 삭제해 달라고 요청해 보세요. 삭제할 때는 데스크톱에서 확인을 받습니다.

Super Agent를 더 만들 수도 있습니다. 각 Super Agent는 자체 폴더, 이름, 아바타, 외형을 가지며, 엔진, 모델, 추론 수준, 모델 구성도 따로 고를 수 있습니다. 작은 유령 Pip에게는 고양이 7종, 강아지 7종으로 이루어진 **14종의 외형**이 준비되어 있습니다.

대화는 iMessage처럼 말풍선으로 이어집니다. 답변은 자연스러운 리듬으로 여러 말풍선에 나뉘어 도착하고, 아쉬운 답변은 제자리에서 고칠 수 있습니다. 수정 전후의 버전은 모두 남습니다. 길거나 구조화된 결과는 굳이 말풍선 안에 끼워 넣지 않습니다. `present_files`는 Markdown 보고서, 이미지, 비디오, 오디오, PDF와 각종 결과물을 대화 안에 바로 표시하며, `.md` 파일은 pipi의 네이티브 문서 탭으로 열립니다.

코딩 작업이 생기면 Super Agent가 필요한 부분을 가장 적합한 에이전트에게 맡깁니다. 실시간 세션 카드가 진행 상황을 보여 주고, 클릭 한 번으로 그 세션에 들어가 진행을 지켜볼 수 있습니다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/pip-dark.png">
  <img alt="Pip 대화: iMessage 스타일 말풍선, 편집됨 표시, 인라인 차트, 위임된 세션 카드 두 장" src="assets/promo/pip.png">
</picture>

## “이거 지켜봐 줘”

어떤 대화에서든 이렇게 말해 보세요. “이 페이지 좀 지켜보다가 가격이 내려가면 알려 줘.” Super Agent는 이 한 문장을 자동화로 만들고, 답장 위에 “자동화 생성됨 ⚡ 이름” 한 줄을 남깁니다. 누르면 보기, 일시 중지, 수정, 삭제를 할 수 있습니다. Super Agent가 지켜보는 모든 것은 그 패널에 있습니다. 대화 상단의 아바타와 이름을 누르거나 ⇧⌘I를 누르면 열리며, 하나씩 켜고 끄거나 +로 직접 만들 수 있습니다.

이벤트 소스는 일곱 가지입니다.

- `http`: 웹 페이지, JSON API, RSS/Atom 피드, 가격 또는 릴리스 감시
- `fs`: 파일과 폴더 변경
- Standard Webhooks: 외부 서비스가 이벤트를 보낼 수 있는 서명된 로컬 엔드포인트
- `pipi emit`: 스크립트와 외부 도구가 사용할 수 있는 토픽 기반 이벤트 버스
- `command`: 정해진 시간마다 스크립트를 실행하고, 출력이 바뀌거나 출력이 있거나 종료 코드가 0이 아니면 이벤트 발생
- `schedule`: cron 표현식 또는 정확히 한 번 실행할 시각
- `session`: 다른 세션이 완료되거나, 실패하거나, 승인을 기다릴 때

폴링, 추출, 필터링, 중복 제거, 디바운스, 쿨다운, 속도 제한은 에이전트를 깨우기 전에 모두 처리됩니다. 그래서 **감시 자체에는 토큰이 들지 않습니다**. 실제로 의미 있는 일이 생겼을 때만 이벤트가 사용자의 지시와 함께 세션으로 들어갑니다. `once`는 조건이 충족되면 한 번만 알리고 멈추며, `<pipi-noop/>`는 알릴 만한 일이 없을 때 이번 확인을 조용히 끝냅니다.

## 문서, 화면 분할, 그리고 매일의 경험

- **Markdown 문서는 그냥 부가 기능이 아닙니다.** 문서는 실제 파일이며, 저장 위치가 분명하고 설정에서 바꿀 수 있는 로컬 폴더에 보관됩니다. 세션에서 `@`로 불러오거나 문서에서 원하는 세션을 골라 보낼 수 있습니다. 에이전트나 다른 편집기가 파일을 바꾸면 열려 있는 문서에 먼저 그 변경이 반영되고, 아직 확인하지 않은 변경 사항을 조용히 덮어쓰지 않습니다.
- **DocOrb는 문서 옆에 머뭅니다.** 텍스트를 선택하거나 바로 질문하면, 별도로 고른 엔진, 모델, 추론 수준, 권한 모드로 그 자리에서 바꾸거나, 삽입하거나, 다시 쓸 수 있습니다. 변경 사항은 강조 표시되고 한 번 클릭으로 되돌릴 수 있으며, 작업이 커지면 전체 대화로 이어갈 수 있습니다.
- **분할 화면은 손끝에서 바로 만듭니다.** 탭이나 사이드바 세션을 창의 왼쪽이나 오른쪽 가장자리로 끌어 놓으면 Super Agent, 코딩 세션, Markdown 문서를 둘씩 나란히 둘 수 있습니다. 경계를 끌어 너비를 바꾸고 필요하면 좌우를 바꿀 수 있습니다.
- **인터페이스는 8개 언어를 지원합니다.** 처음 실행할 때 English, 简体中文, 繁體中文, 日本語, 한국어, Français, Deutsch, Español 중 하나를 고를 수 있습니다. 이후에는 설정에서 시스템 언어를 따르거나 원하는 언어를 직접 선택할 수 있습니다.
- **작은 부분까지 신경 썼습니다.** 명령 팔레트(`⌘K` / `Ctrl+K`), 슬래시 명령, 이미지 붙여넣기, 세션 보관, 각 엔진이 실제로 보고한 사용량 통계, 글자 크기 조절, 그리고 정적 이미지부터 비디오, Wallpaper Engine `project.json`, 실시간 셰이더까지 아우르는 배경화면 시스템을 갖추고 있습니다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/promo/settings-dark.png">
  <img alt="pipi 설정: 모양, 언어, 배경화면, 고양이와 강아지 외형 14종" src="assets/promo/settings.png">
</picture>

## 다운로드

[GitHub Releases](https://github.com/blueberrycongee/pipi/releases)에서 최신 빌드를 받으세요.

| 플랫폼 | 설치 패키지 | 요구 사항 |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `pipi-*-mac-arm64.dmg` | macOS 14 이상, 서명 및 공증 완료 |
| **macOS** (Intel) | `pipi-*-mac-x64.dmg` | macOS 14 이상, 서명 및 공증 완료 |
| **Windows** (x64) | `pipi-*-windows-x64*.zip` / `setup.exe` | Windows 10 (1809) 이상. 현재 빌드는 서명되어 있지 않으므로 처음 실행할 때 SmartScreen 확인이 나타날 수 있습니다 |
| **Linux** (x64) | `pipi-*-linux-x64.tar.gz` | GTK 4.14 이상(Ubuntu 24.04 이상) |

> pipi는 데스크톱 앱입니다. 사용하려면 먼저 지원되는 코딩 에이전트를 하나 이상 설치하고 로그인하세요. 또는 **설정**에서 API 키를 추가할 수 있습니다. 각 에이전트의 런타임 요구 사항은 공식 문서를 따릅니다. JavaScript CLI를 위해 pipi는 전용 Node 22 LTS 런타임을 최후의 수단으로 함께 제공하지만, 사용자가 설치한 Node나 에이전트보다 우선하지는 않습니다.

## 지원하는 코딩 에이전트

**기본 내장(20종):**

Pi · Claude Code · Codex · Devin · Cursor · OpenCode · Gemini CLI · GitHub Copilot · Grok · Goose · Kimi Code · Qwen Code · MiniMax Code · Qoder CLI · DeepSeek Harness · Antigravity · Hermes · Kiro · Factory Droid · Amp

**사용자 지정:** 어떤 ACP 호환 명령이든 추가할 수 있습니다(로컬 실행 파일, `npx`, `uvx`).

## 피드백

버그와 아이디어는 [Issues](https://github.com/blueberrycongee/pipi/issues)로 보내 주세요. 개발자는 [AGENTS.md](AGENTS.md)를 참고하세요.

pipi는 nsh로 동작하며, 여러 에이전트 CLI와 ACP 생태계라는 토대 위에 서 있습니다.
