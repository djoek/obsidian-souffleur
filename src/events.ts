// The event layer: what happened in a prompter, for whoever wants to know.
//
// The transport (movement) and the prompter (rendering) emit these; the view
// turns them into lifecycle hooks, run notes and voice-process messages.
// Nothing here knows who listens.

import type { Action, Source } from "./controls";

export interface PrompterEvents {
  /** Playing started: by Play, or voice tracking switching on. */
  play: void;
  /** Playing stopped: by Pause, a jump in auto-scroll, or the end of the script. */
  pause: void;
  /** Voice mode: still playing, but at speed 0 until it hears you. */
  hold: void;
  /** Voice mode: it heard you; moving again. */
  resume: void;
  /** The block on the eye line changed. */
  block: number;
  /** A section started (scrolled or jumped into, a retake, or by voice). */
  section: number;
  /** Voice mode: a section was read to its end. */
  sectionDone: { section: number; seconds: number; words: number };
  /** A jump: `word` is the first word you'll say next. */
  seek: number;
  /** Voice mode: you're saying `word`; `retake` if that's back in the text. */
  heard: { word: number; retake: boolean };
  /** The speed changed (+/−). */
  wpm: number;
  /** The words as numbered on screen, the word you're at, each section's first word. */
  script: { words: string[]; word: number; sections: number[] };
  /** An action ran, from a key, command, pedal, MIDI or a spoken direction. */
  action: { action: Action; source: Source };
}

type Args<T> = [T] extends [void] ? [] : [T];
type Listener<T> = (...args: Args<T>) => void;

/** A small typed event emitter. */
export class Emitter<E> {
  private listeners = new Map<keyof E, Set<Listener<never>>>();

  /** Listen to `event`; returns a function that stops listening. */
  on<K extends keyof E>(event: K, fn: Listener<E[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as Listener<never>);
    return () => set.delete(fn as Listener<never>);
  }

  emit<K extends keyof E>(event: K, ...args: Args<E[K]>): void {
    for (const fn of this.listeners.get(event) ?? []) (fn as Listener<E[K]>)(...args);
  }
}
