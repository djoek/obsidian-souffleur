// Pedals, clickers and MIDI controllers: learn any input, bind it to an action.
//
// An input is a string id:
//   "key:KeyB"        a keyboard key (pedals and clickers act as keyboards),
//                     by KeyboardEvent.code, so it doesn't depend on layout
//   "midi:note:64"    MIDI Note On (the channel is filtered separately)
//   "midi:cc:64"      MIDI Control Change, counted when it rises past 64
//   "midi:pc:3"       MIDI Program Change
//
// Keys work while the prompter window has focus. MIDI works regardless of
// focus: handy for a foot switch while you look at the camera.

import { ACTIONS, type Action } from "./controls";

export interface Binding {
  action: Action;
  input: string;
}

const ACTION_IDS = new Set<string>(ACTIONS.map((a) => a.id));
const INPUT_ID = /^(key:[A-Za-z0-9]+|midi:(note|cc|pc):\d{1,3}|voice:[^,%\n]{1,60})$/;

/**
 * A spoken direction as stored: lowercase, single spaces, no punctuation at
 * the ends ("Kat." → "kat"). The voice process compares it its own way too.
 */
export function cleanPhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[,%\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .slice(0, 60);
}

/** "CUT, Cute,  kat," → ["cut", "cute", "kat"]: no empties, no repeats. */
export function parsePhrases(text: string): string[] {
  return [...new Set(text.split(",").map(cleanPhrase).filter(Boolean))];
}

/** The spoken directions in use. */
export function voicePhrases(bindings: Binding[]): string[] {
  return [...new Set(bindings.filter((b) => b.input.startsWith("voice:")).map((b) => b.input.slice(6)))];
}

/** Keep only well-formed bindings (saved data is not trusted blindly). */
export function cleanBindings(value: unknown): Binding[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (b): b is Binding =>
      !!b &&
      typeof b === "object" &&
      ACTION_IDS.has((b as Binding).action) &&
      typeof (b as Binding).input === "string" &&
      INPUT_ID.test((b as Binding).input),
  );
}

export function keyInput(e: KeyboardEvent): string | null {
  // Modifier keys alone, and unidentified keys, can't be bound.
  if (!e.code || /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(e.code)) return null;
  return `key:${e.code}`;
}

/**
 * Turn a raw MIDI message into an input id when it is a "press", else null.
 * `cc` remembers the last value per channel and controller, to see a CC rise
 * past 64 once (a sustain pedal sends one message down and one up).
 * `channel` 1–16 only accepts that channel; 0 accepts all.
 */
export function midiInput(
  data: ArrayLike<number>,
  cc: Map<number, number>,
  channel = 0,
): string | null {
  const status = data[0] ?? 0;
  const kind = status & 0xf0;
  const ch = (status & 0x0f) + 1; // channels are numbered 1–16 on devices
  if (channel && ch !== channel) return null;
  const a = data[1] ?? 0;
  const b = data[2] ?? 0;
  switch (kind) {
    case 0x90: // Note On; velocity 0 means Note Off
      return b > 0 ? `midi:note:${a}` : null;
    case 0xb0: {
      const key = ch * 128 + a;
      const before = cc.get(key) ?? 0;
      cc.set(key, b);
      return before < 64 && b >= 64 ? `midi:cc:${a}` : null;
    }
    case 0xc0:
      return `midi:pc:${a}`;
    default:
      return null;
  }
}

const CC_NAMES: Record<number, string> = { 64: "sustain", 65: "portamento", 66: "sostenuto", 67: "soft" };

/** "Key B", "MIDI note 64", "MIDI CC 64 (sustain)", "MIDI program 3". */
export function describeInput(id: string): string {
  const [kind, a, b] = id.split(":");
  if (kind === "voice") return `“${id.slice(6)}”`;
  if (kind === "key" && a) {
    return "Key " + a.replace(/^Key(?=[A-Z]$)/, "").replace(/^Digit/, "").replace(/^Arrow/, "Arrow ");
  }
  if (kind === "midi" && b !== undefined) {
    const n = Number(b);
    if (a === "note") return `MIDI note ${n}`;
    if (a === "cc") return `MIDI CC ${n}` + (CC_NAMES[n] ? ` (${CC_NAMES[n]})` : "");
    if (a === "pc") return `MIDI program ${n}`;
  }
  return id;
}

export function actionsFor(bindings: Binding[], input: string): Action[] {
  return bindings.filter((b) => b.input === input).map((b) => b.action);
}

// ── MIDI access (browser) ─────────────────────────────────────────────────

/**
 * Listens to every MIDI input, including ones plugged in later. `onInput`
 * gets the input id of each press.
 */
export class Midi {
  private access: MIDIAccess | null = null;
  /** Only this device triggers anything; "" = every device. */
  private device = "";
  /** Only this channel (1–16); 0 = every channel. */
  private channel = 0;
  private cc = new Map<number, number>();
  private listeners = new Set<(input: string) => void>();
  error = "";

  async start(): Promise<boolean> {
    if (this.access) return true;
    if (!navigator.requestMIDIAccess) {
      this.error = "This version of Obsidian has no MIDI support.";
      return false;
    }
    try {
      this.access = await navigator.requestMIDIAccess();
    } catch (e) {
      this.error = `MIDI was refused: ${e instanceof Error ? e.message : String(e)}`;
      return false;
    }
    this.error = "";
    this.attachAll();
    this.access.onstatechange = () => this.attachAll();
    return true;
  }

  stop(): void {
    if (!this.access) return;
    this.access.onstatechange = null;
    for (const input of this.access.inputs.values()) input.onmidimessage = null;
    this.access = null;
  }

  get running(): boolean {
    return this.access !== null;
  }

  /** Listen to one device by name, or "" for all. */
  setDevice(name: string): void {
    this.device = name;
    this.attachAll();
  }

  /** Listen to one channel (1–16), or 0 for all. */
  setChannel(channel: number): void {
    this.channel = channel;
  }

  /** Names of the connected MIDI inputs. */
  devices(): string[] {
    return this.access ? [...this.access.inputs.values()].map((i) => i.name ?? "MIDI input") : [];
  }

  on(fn: (input: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private attachAll(): void {
    for (const input of this.access?.inputs.values() ?? []) {
      if (this.device && input.name !== this.device) {
        input.onmidimessage = null;
        continue;
      }
      input.onmidimessage = (e) => {
        if (!e.data) return;
        const id = midiInput(e.data, this.cc, this.channel);
        if (id) this.listeners.forEach((fn) => fn(id));
      };
    }
  }
}
