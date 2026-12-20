// The shapes the server sends and the web app reads. Both sides import from here, so they cannot drift.

/** A text the system recorded, in both wordings. Simple mode shows `plain`, Advanced shows `tech`. */
export interface Words { tech: string; plain: string }

/** Simple: plain words, technical detail hidden until asked for. Advanced: everything. */
export type Mode = 'simple' | 'advanced';
export const MODES: readonly Mode[] = ['simple', 'advanced'];

/** How setup pages open: one question per step, or everything on one page. Both edit the same settings. */
export type SetupView = 'guided' | 'all';
export const SETUP_VIEWS: readonly SetupView[] = ['guided', 'all'];

/** The four appearances. Kept per device (localStorage), not on the server. */
export type Appearance = 'light' | 'dark' | 'amoled' | 'eink';
export const APPEARANCES: readonly Appearance[] = ['light', 'dark', 'amoled', 'eink'];
export const DEFAULT_APPEARANCE: Appearance = 'dark';

/** GET /api/me (401 when not signed in). PATCH /api/me/prefs answers with the same shape. */
export interface Me {
  user: { id: string; name: string };
  mode: Mode;
  setup: SetupView;
}

/** PATCH /api/me/prefs: send only what changes. A new user starts in `simple` and `guided`. */
export interface PrefsPatch { mode?: Mode; setup?: SetupView }

/** The setup view a mode starts in until the owner chooses one themselves. */
export function defaultSetupView(mode: Mode): SetupView { return mode === 'simple' ? 'guided' : 'all'; }

/** GET /api/stream sends these as server-sent events (`data:` is this as JSON, `id:` a rising number).
 *  A message says what changed, never the data: the screen asks again for what it shows. */
export interface StreamMessage {
  topic: 'tasks' | 'questions' | 'events' | 'loops' | 'machines' | 'providers' | 'plan' | 'prefs';
  project?: string;
}

/** Every failed request answers `{ error: string }` in plain words, with a fitting status. */
export interface ApiProblem { error: string }
