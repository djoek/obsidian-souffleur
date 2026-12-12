// The control layer: one list of actions, and one way in.
//
// Every input ends up as an Action: the prompter's built-in keys, Obsidian
// commands (and so hotkeys, Stream Deck), learned pedal and clicker keys,
// MIDI, and spoken directions. The plugin's dispatch() runs it; the prompter's
// perform() does what it means there. Nothing else interprets inputs.

export type Action =
  | "toggle"
  | "play"
  | "pause"
  | "next"
  | "prev"
  | "first"
  | "last"
  | "faster"
  | "slower"
  | "lineDown"
  | "lineUp"
  | "pageDown"
  | "pageUp"
  | "toggleVoice"
  | "resetVoice"
  | "toggleHud"
  | "fullscreen"
  | "diagnostics";

/** Where an action came from. */
export type Source = "key" | "command" | "midi" | "voice";

export interface ActionInfo {
  id: Action;
  name: string;
  /** Built-in keys in the prompter, by KeyboardEvent.key. */
  keys: string[];
  /** Obsidian command id (usable from any window). Kept stable: hotkeys use it. */
  command?: string;
  /** Offered in Settings → Controls for pedals, MIDI and spoken directions. */
  learn: boolean;
}

export const ACTIONS: ActionInfo[] = [
  { id: "toggle", name: "Play / pause", keys: [" "], command: "toggle", learn: true },
  { id: "play", name: "Play", keys: [], command: "play", learn: true },
  { id: "pause", name: "Pause", keys: ["Escape"], command: "pause", learn: true },
  { id: "next", name: "Next section", keys: ["n", "N"], command: "next-section", learn: true },
  {
    id: "prev",
    name: "Previous section / retake",
    keys: ["p", "P"],
    command: "prev-section",
    learn: true,
  },
  { id: "first", name: "First section", keys: ["Home"], command: "first-section", learn: true },
  { id: "last", name: "Last section", keys: ["End"], command: "last-section", learn: true },
  { id: "faster", name: "Faster", keys: ["+", "="], command: "faster", learn: true },
  { id: "slower", name: "Slower", keys: ["-", "_"], command: "slower", learn: true },
  { id: "lineDown", name: "One line down", keys: ["ArrowDown"], command: "line-down", learn: true },
  { id: "lineUp", name: "One line up", keys: ["ArrowUp"], command: "line-up", learn: true },
  { id: "pageDown", name: "Half a screen down", keys: ["PageDown"], learn: false },
  { id: "pageUp", name: "Half a screen up", keys: ["PageUp"], learn: false },
  {
    id: "toggleVoice",
    name: "Voice tracking on / off",
    keys: ["v", "V"],
    command: "toggle-voice",
    learn: true,
  },
  {
    id: "resetVoice",
    name: "Reset voice matching",
    keys: ["r", "R", "x", "X"],
    command: "reset-voice",
    learn: true,
  },
  { id: "toggleHud", name: "Status bar on / off", keys: ["h", "H"], learn: false },
  { id: "fullscreen", name: "Full screen", keys: ["f", "F"], learn: false },
  { id: "diagnostics", name: "Diagnostics", keys: ["d", "D"], learn: false },
];

/** Actions that belong to the plugin (the voice process), not to one prompter. */
export const PLUGIN_ACTIONS: ReadonlySet<Action> = new Set<Action>(["toggleVoice", "resetVoice"]);

export function actionName(action: Action): string {
  return ACTIONS.find((a) => a.id === action)?.name ?? action;
}

const BY_KEY = new Map<string, Action>(ACTIONS.flatMap((a) => a.keys.map((k) => [k, a.id] as const)));

/**
 * The built-in action for a key press in the prompter, or null. `consume`
 * false: the key still does its usual job too (Escape also leaves full
 * screen, and in the main window goes back to editing).
 */
export function keyAction(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">): {
  action: Action;
  consume: boolean;
} | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  const action = BY_KEY.get(e.key);
  if (!action) return null;
  return { action, consume: e.key !== "Escape" };
}
