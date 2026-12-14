import { mount, signal, Text, View } from "nsh";
import { clearProseState, PipBubbleBlocks, pipBubbleRows, ProseBlock, proseRows } from "../views/Prose";

const STEP = signal(0);
const selectedText = signal("");
const selectionClears = signal(0);

clearProseState();

const paraRows = () =>
  proseRows({
    id: "blur-para",
    text: STEP() === 0 ? "Settled prefix with `stable` before" : "Settled prefix with `stable` before `fx`",
    streaming: true,
  });

const headingRows = () =>
  proseRows({
    id: "blur-heading",
    text: STEP() === 0 ? "## Heading alpha" : "## Heading alpha beta",
    streaming: true,
  });

const listRows = () =>
  proseRows({
    id: "blur-list",
    text: STEP() === 0 ? "- Item one base" : "- Item one base tail",
    streaming: true,
  });

const quoteRows = () =>
  proseRows({
    id: "blur-quote",
    text: STEP() === 0 ? "> Quote base" : "> Quote base end",
    streaming: true,
  });

const tableRows = () =>
  proseRows({
    id: "blur-table",
    text: STEP() === 0 ? "| Col | Val |\n| --- | --- |\n| Row | base |" : "| Col | Val |\n| --- | --- |\n| Row | base+ |",
    streaming: true,
  });

const codeRows = () =>
  proseRows({
    id: "blur-code",
    text: STEP() === 0 ? "```ts\nconst a = 1;" : "```ts\nconst a = 1;\n//ok",
    streaming: true,
  });

const bubbleRows = () =>
  proseRows({
    id: "blur-bubble",
    text: STEP() === 0 ? "Bubble base" : "Bubble base `fx`",
    streaming: true,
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
        {paraRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="heading-case">
        {headingRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="list-case">
        {listRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="quote-case">
        {quoteRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="table-case">
        {tableRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="code-case">
        {codeRows().map((r) => (
          <ProseBlock row={r} />
        ))}
      </View>

      <View testID="bubble-case">
        {bubbleRows().map((r) => (
          <ProseBlock row={r} inBubble />
        ))}
      </View>

      <View testID="pip-bubble-case">
        {pipRows.map((row) => (
          <PipBubbleBlocks row={row} />
        ))}
      </View>

      <View testID="history-case">
        {historyRows.map((row) => (
          <ProseBlock row={row} />
        ))}
      </View>

      <Text testID="selection-probe">{JSON.stringify({ text: selectedText(), clears: selectionClears() })}</Text>
    </View>
  );
}

mount(App);
