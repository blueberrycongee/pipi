import { Keyboard, keyboardFrame, mount, signal, View, windowSize } from "nsh";
import { Button, createNavStack, NavPage, NavStack } from "nsh/base";
import { MobileApp } from "../mobile/App";
import { openConversation } from "../mobile/nav";
import { loadRemote } from "../remote/store";
import { newSession, sidecarPhase } from "../store/app";

function KeyboardApp() {
  const stack = createNavStack(["app"]);
  const landscape = signal(false);
  return (
    <NavStack state={stack} class="flex-1">
      {() => (
        <NavPage headerVisible={false} class="flex-1" ios={{ supportedOrientations: [landscape() ? "landscape-right" : "portrait"] }}>
          <View testID="keyboard-test-window" class="flex-1">
            <MobileApp />
            <Button testID="keyboard-test-new-session" disabled={sidecarPhase().name !== "ready"} class="absolute right-24 top-0 size-8" onPress={() => { void newSession(); openConversation(); }} />
            <Button testID="keyboard-test-rotate" class="absolute right-12 top-0 size-8" onPress={() => landscape.set(!landscape())} />
            <Button testID="keyboard-test-dismiss" class="absolute right-3 top-0 size-8" onPress={() => Keyboard.dismiss()} />
            <View testID="keyboard-test-viewport" class="pointer-events-none absolute inset-x-0 top-0" style={{ height: Math.max(0, windowSize().height - keyboardFrame().height) }} />
          </View>
        </NavPage>
      )}
    </NavStack>
  );
}

void loadRemote();
mount(KeyboardApp);
