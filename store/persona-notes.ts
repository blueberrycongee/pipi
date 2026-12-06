import { signal } from "nsh";

/** UI-neutral open request for a Super Agent notebook; mobile owns the sheet. */
export interface PersonaNoteTarget {
  personaId: string;
  sessionId?: string;
  title?: string;
}

const target = signal<PersonaNoteTarget | undefined>(undefined);

export const personaNotesTarget = () => target();

export function openPersonaNotes(next: PersonaNoteTarget) {
  target.set(next);
}

export function closePersonaNotes() {
  target.set(undefined);
}
