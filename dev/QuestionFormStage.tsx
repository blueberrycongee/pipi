import { mount, View } from "nsh";
import type { ExtensionUiForm } from "../pi/protocol";
import { QuestionForm } from "../views/QuestionForm";

const noop = () => undefined;

const fruitOptions = [
  { value: "1", label: "Apple" },
  { value: "2", label: "Pear" },
];

const toppingOptions = [
  { value: "1", label: "Honey" },
  { value: "2", label: "Yogurt" },
];

const single: ExtensionUiForm = {
  type: "extension_ui_request",
  id: "single",
  method: "form",
  agent: "Antigravity",
  title: "",
  message: "",
  fields: [{ id: "answer", label: "Pick one fruit?", required: true, kind: "choice", options: fruitOptions }],
};

const shortMulti: ExtensionUiForm = {
  type: "extension_ui_request",
  id: "short-multi",
  method: "form",
  agent: "Antigravity",
  title: "",
  message: "",
  fields: [
    { id: "q1", label: "Which fruit?", required: true, kind: "choice", options: fruitOptions },
    { id: "q2", label: "Which toppings?", required: true, kind: "multiChoice", options: toppingOptions },
  ],
};

const longMulti: ExtensionUiForm = {
  ...shortMulti,
  id: "long-multi",
  fields: [
    {
      ...shortMulti.fields[0],
      label: "Which fruit should we use for the recipe when the question is long enough to wrap naturally across several lines?",
    },
    shortMulti.fields[1],
  ],
};

const introduced: ExtensionUiForm = {
  type: "extension_ui_request",
  id: "introduced",
  method: "form",
  agent: "Antigravity",
  title: "Recipe planning",
  message: "I need a couple of decisions before changing the layout.",
  fields: [
    { id: "q1", label: "Which fruit?", required: true, kind: "choice", options: fruitOptions },
    { id: "q2", label: "Which toppings?", required: true, kind: "multiChoice", options: toppingOptions },
  ],
};

function Card(props: { testID: string; width: number; request: ExtensionUiForm; persona?: boolean; compact?: boolean }) {
  return (
    <View testID={props.testID} class="rounded-2xl corner-squircle border border-border bg-card p-3" style={{ width: props.width }}>
      <QuestionForm request={props.request} onAnswer={noop} persona={props.persona} compact={props.compact} />
    </View>
  );
}

mount(() => (
  <View class="flex-1 flex-row items-start gap-4 bg-background p-4">
    <Card testID="stage-single" width={270} request={single} persona />
    <Card testID="stage-short-multi" width={270} request={shortMulti} persona />
    <Card testID="stage-long-multi" width={270} request={longMulti} persona />
    <Card testID="stage-introduced" width={300} request={introduced} compact />
  </View>
));
