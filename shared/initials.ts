// The short mark for a person, shown in a circle beside their name (docs/design/screens.md "Agent assigning"). Pure.

// A letter or digit as one whole character, with any accent that is stored after it.
const FIRST = /[\p{L}\p{N}]\p{M}*/u;

/** The first letter or digit of the first two words of a name, as capitals; '' for a name that has none. */
export function initials(name: string): string {
  return name.split(/\s+/).flatMap((word) => FIRST.exec(word)?.[0] ?? []).slice(0, 2).join('').toUpperCase();
}
