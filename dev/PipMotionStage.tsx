import { List, mount, signal, Storage, Text, View } from "nsh";
import { markRowsSeen } from "../ui/motion";
import { enableMotionTrace, recordMotion } from "../ui/motion-trace";
import { pipBubbleRows } from "../views/Prose";
import { TranscriptRow, type ChatRow } from "../views/Rows";

const rows = signal<ChatRow[]>([]);
const user: ChatRow = {
  kind: "user", id: "sent", text: "A message for Pip", images: 0,
  sms: { first: true, last: true, receipt: "read" },
};
const replies = pipBubbleRows({ id: "reply", text: "Here is the first thought.\n\nAnd a second thought." });
markRowsSeen([]);
enableMotionTrace();

function show(action: string, items: ChatRow[]) {
  rows.set(items);
  void recordMotion(520).then((samples) => Storage.setItem(action, JSON.stringify(samples.filter((s) => s.v.eo !== undefined))));
}

mount(() => (
  <View class="flex-1 bg-background p-8">
    <View testID="deliver" onPress={() => show("deliver", [user, ...replies])}>
      <Text>Deliver</Text>
    </View>
    <View testID="single" onPress={() => show("single", [
      user, ...pipBubbleRows({ id: "single", text: "One complete reply." }),
    ])}>
      <Text>Single reply</Text>
    </View>
    <View testID="remount" onPress={() => {
      rows.set([]);
      setTimeout(() => show("remount", [user, ...replies]), 800);
    }}>
      <Text>Remount</Text>
    </View>
    <View testID="history" onPress={() => {
      rows.set([]);
      markRowsSeen(["sent", "reply"]);
      setTimeout(() => show("history", [user, ...replies]), 800);
    }}>
      <Text>History</Text>
    </View>
    <List each={rows()} keyExtractor={(row) => row.id} estimatedItemSize={60} class="flex-1">
      {(row) => <TranscriptRow row={row()} activityMaxHeight={320} />}
    </List>
  </View>
));
