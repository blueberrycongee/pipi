import { mount, signal, Text, View } from "nsh";
import { VEIL_MIST_MAX_BLOCK_CHARS } from "../lib/veil";
import { clearProseState, PipBubbleBlocks, pipBubbleRows, ProseBlock, proseRows } from "../views/Prose";

const STEP = signal(0);
const STREAMING = signal(true);
const selectedText = signal("");
const selectionClears = signal(0);

clearProseState();

const LONG_PREFIX = "Long streaming paragraph body ".repeat(Math.ceil((VEIL_MIST_MAX_BLOCK_CHARS + 40) / 30)).trim();
const CROSSING_PREFIX = "Crossing cap ".repeat(Math.floor((VEIL_MIST_MAX_BLOCK_CHARS - 20) / 13)).trim();

const paraRows = () =>
  proseRows({
    id: "blur-para",
    text:
      STEP() === 0
        ? "Settled prefix with `stable` before"
        : STEP() === 1
          ? "Settled prefix with `stable` before `fx`"
          : "Settled prefix with `stable` before `fx` `fx2`",
    streaming: STREAMING(),
  });

const headingRows = () =>
  proseRows({
    id: "blur-heading",
    text:
      STEP() === 0
        ? "## Heading alpha"
        : STEP() === 1
          ? "## Heading alpha beta"
          : "## Heading alpha beta gamma",
    streaming: STREAMING(),
  });

const listRows = () =>
  proseRows({
    id: "blur-list",
    text:
      STEP() === 0
        ? "- Item one base"
        : STEP() === 1
          ? "- Item one base tail"
          : "- Item one base tail next",
    streaming: STREAMING(),
  });

const quoteRows = () =>
  proseRows({
    id: "blur-quote",
    text:
      STEP() === 0
        ? "> Quote base"
        : STEP() === 1
          ? "> Quote base end"
          : "> Quote base end more",
    streaming: STREAMING(),
  });

const tableRows = () =>
  proseRows({
    id: "blur-table",
    text: STEP() === 0 ? "| Col | Val |\n| --- | --- |\n| Row | base |" : "| Col | Val |\n| --- | --- |\n| Row | base+ |",
    streaming: STREAMING(),
  });

const codeRows = () =>
  proseRows({
    id: "blur-code",
    text: STEP() === 0 ? "```ts\nconst a = 1;" : "```ts\nconst a = 1;\n//ok",
    streaming: STREAMING(),
  });

const bubbleRows = () =>
  proseRows({
    id: "blur-bubble",
    text: STEP() === 0 ? "Bubble base" : "Bubble base `fx`",
    streaming: STREAMING(),
  });

const longParaRows = () =>
  proseRows({
    id: "blur-long-para",
    text: STEP() === 0 ? LONG_PREFIX : `${LONG_PREFIX} \`long_fx\``,
    streaming: STREAMING(),
  });

const longListRows = () =>
  proseRows({
    id: "blur-long-list",
    text: STEP() === 0 ? `- ${LONG_PREFIX}` : `- ${LONG_PREFIX} tail`,
    streaming: STREAMING(),
  });

const crossingParaRows = () =>
  proseRows({
    id: "blur-crossing-para",
    text: STEP() === 0 ? CROSSING_PREFIX : `${CROSSING_PREFIX} ${"overflow ".repeat(8)}tail`,
    streaming: STREAMING(),
  });

const historyRows = proseRows({
  id: "blur-history",
  text: "Historical settled reply with `old_code` never blurs.",
  streaming: false,
});

const pipRows = pipBubbleRows({
  id: "blur-pip-bubble",
  text: "Pip bubble reply with `bubble_code` stays untouched.",
});

function App() {
  return (
    <View class="flex-1 gap-3 bg-background p-5">
      <View class="flex-row gap-2">
        <View testID="btn-stream-delta" onPress={() => STEP.set(1)}>
          <Text>Stream delta</Text>
        </View>
        <View
          testID="btn-stream-delta-auto-end"
          onPress={() => {
            STEP.set(1);
            setTimeout(() => STREAMING.set(false), 360);
          }}
        >
          <Text>Stream delta auto end</Text>
        </View>
        <View testID="btn-stream-delta-2" onPress={() => STEP.set(2)}>
          <Text>Stream delta 2</Text>
        </View>
        <View testID="btn-stream-end" onPress={() => STREAMING.set(false)}>
          <Text>Stream end</Text>
        </View>
      </View>

      <View
        testID="para-case"
        class="self-start"
        selectable
        onSelectionChange={(e) => {
          if (selectedText() && !e.text) selectionClears.update((n) => n + 1);
          selectedText.set(e.text);
        }}
      >
        <Each of={paraRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="heading-case">
        <Each of={headingRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="list-case">
        <Each of={listRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="quote-case">
        <Each of={quoteRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="table-case">
        <Each of={tableRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="code-case">
        <Each of={codeRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="bubble-case">
        <Each of={bubbleRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} inBubble />}</Each>
      </View>

      <View testID="pip-bubble-case">
        <Each of={pipRows} key={(r) => r.id}>{(r) => <PipBubbleBlocks row={r()} />}</Each>
      </View>

      <View testID="history-case">
        <Each of={historyRows} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="long-para-case">
        <Each of={longParaRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="long-list-case">
        <Each of={longListRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <View testID="crossing-para-case">
        <Each of={crossingParaRows()} key={(r) => r.id}>{(r) => <ProseBlock row={r()} />}</Each>
      </View>

      <Text testID="selection-probe">{JSON.stringify({ text: selectedText(), clears: selectionClears() })}</Text>
    </View>
  );
}

mount(App);
