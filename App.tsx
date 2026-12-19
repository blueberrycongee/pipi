import { mount, platform } from "nsh";
import { Scrollbar } from "nsh/base";
import { MobileApp } from "./mobile/App";
import { loadRemote } from "./remote/store";
import { boot } from "./store/app";
import { runAppAction } from "./store/app-actions";
import { loadRemoteAccess } from "./store/remote-access";
import { confirmAppAction } from "./views/PersonaDelete";
import { Shell } from "./views/Shell";

// One scroll bar for every scroll view and list: none. The app's bar draws
// nothing — hidden, it takes no presses — so no surface shows an indicator.
Scrollbar.setTheme({
  vertical: { class: "absolute inset-y-0 right-0 w-3 opacity-0" },
  horizontal: { class: "absolute inset-x-0 bottom-0 h-3 opacity-0" },
});

if (platform.desktop) {
  // A computer runs the agents itself, and may let the user's phone drive them (Settings → Devices).
  void boot({ run: runAppAction, confirm: confirmAppAction }).then(loadRemoteAccess);
  mount(Shell);
} else {
  // A phone drives the agents of a computer it is paired with (`remote/`, `mobile/`).
  void loadRemote();
  mount(MobileApp);
}
