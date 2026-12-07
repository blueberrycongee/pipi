import { mount, signal, Storage, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { TitleBarArea, WindowRef } from "nsh/desktop";
import { bindWindow } from "../lib/layout";
import { toast } from "../store/app";
import { FloatingLayer } from "../ui/Reveal";
import { openZoom, ZoomLayer } from "../ui/Zoom";
import { Sidebar } from "../views/Sidebar";
import { SidebarRail } from "../views/SidebarRail";
import { Toasts } from "../views/Toasts";

const areaSignal = signal<TitleBarArea>({ left: 0, right: 0, height: 0 });
const showFloating = signal(false);
const showRail = signal(false);
const showSidebar = signal(false);

const mockWin = {
  titleBar: () => areaSignal(),
} as unknown as WindowRef;

bindWindow(mockWin);

void Storage.getItem("fixture.titleBar").then((raw) => {
  if (!raw) return;
  try {
    areaSignal.set(JSON.parse(raw) as TitleBarArea);
  } catch {
    // ignore malformed fixture input
  }
});

mount(() => (
  <View class="relative flex-1 bg-background">
    <View class="flex-row flex-wrap gap-2 p-4">
      <BaseButton testID="open-floating" accessibilityLabel="Open floating" onPress={() => showFloating.set(true)}>
        <Text>Open floating</Text>
      </BaseButton>
      <BaseButton
        testID="open-zoom-stage"
        accessibilityLabel="Open zoom stage"
        onPress={() =>
          openZoom({
            layout: "stage",
            title: "Stage preview",
            render: () => <View testID="zoom-stage-body" class="size-full bg-secondary" />,
          })
        }
      >
        <Text>Open zoom stage</Text>
      </BaseButton>
      <BaseButton
        testID="open-zoom-sheet"
        accessibilityLabel="Open zoom sheet"
        onPress={() =>
          openZoom({
            layout: "sheet",
            title: "Sheet preview",
            render: () => <View testID="zoom-sheet-body" class="h-40 w-full bg-secondary" />,
          })
        }
      >
        <Text>Open zoom sheet</Text>
      </BaseButton>
      <BaseButton testID="show-toast" accessibilityLabel="Show toast" onPress={() => toast("info", "Fixture toast", { durationMs: 60_000 })}>
        <Text>Show toast</Text>
      </BaseButton>
      <BaseButton testID="show-rail" accessibilityLabel="Show rail" onPress={() => showRail.set(true)}>
        <Text>Show rail</Text>
      </BaseButton>
      <BaseButton testID="show-sidebar" accessibilityLabel="Show full sidebar" onPress={() => showSidebar.set(true)}>
        <Text>Show full sidebar</Text>
      </BaseButton>
    </View>

    <If when={showRail()}>
      <View class="absolute inset-y-0 left-0 w-[92px]">
        <SidebarRail />
      </View>
    </If>

    <If when={showSidebar()}>
      <View class="absolute inset-y-0 left-0 w-[264px]">
        <Sidebar />
      </View>
    </If>

    <FloatingLayer
      open={showFloating()}
      onClose={() => showFloating.set(false)}
      closeLabel="Close floating"
      testID="fixture-floating"
      panelClass="h-full w-full"
    >
      <View class="flex-1 p-4">
        <Text>Fixture floating content</Text>
      </View>
    </FloatingLayer>

    <ZoomLayer />
    <Toasts />
  </View>
));
