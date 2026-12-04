import { mount, signal, Text, View } from "nsh";
import { useEditHistoryReveal } from "../views/PipPresence";

const rowId = signal("row");
const open = signal(false);

function Stage() {
  const reveal = useEditHistoryReveal(rowId, open);
  setTimeout(() => {
    open.set(true);
    reveal.measure(120);
  }, 100);
  return (
    <View class="flex-1 bg-background">
      <View testID="history-region" style={{ height: reveal.height() }}>
        <View style={reveal.style} />
      </View>
      <Text>{`H:${reveal.height()}`}</Text>
    </View>
  );
}

mount(() => <Stage />);
