// The answer of GET /api/meters: how much of the week and of the last five hours is used (top bar, docs/design/screens.md).
// Pure types; no I/O.

/** One meter: the share used, 0 to 100 or more, and when the window ends (milliseconds), if it is known. */
export type Meter = { usedPct: number; resetsAt: number | null };

/** `null` when no provider has reported a usable figure for that window. */
export type MetersAnswer = { week: Meter | null; fiveHour: Meter | null };
