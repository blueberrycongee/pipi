import { mount, View } from "nsh";
import { PersonaCreateSheet } from "../mobile/PersonaCreateSheet";
import { openCreate } from "../views/create-sheet";

// The phone persona-creation sheet alone: its form, focus and keyboard room
// are testable without pairing the mobile app to a computer.
openCreate();

mount(() => (
  <View class="flex-1 bg-background">
    <PersonaCreateSheet />
  </View>
));
