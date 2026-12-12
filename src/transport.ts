// The transport: where the text is and how it moves. No DOM, so it can be
// tested on its own (test/transport.test.ts).
//
// State:    paused, or playing; while playing it can hold (speed 0, waiting
//           for you; voice mode only). Pause is yours; holding is automatic.
// Position: `pos`, the y-coordinate inside the text that sits on the eye line.
// Speed:    each block's height in the time it takes to say its words, at your
//           wpm and the block type's speed × smooth start × steering.
//
// Two policies drive it. Auto-scroll: steady speed, dwell at headings, stop at
// sections. Voice: the same scroll, steered by the gap to the word you're
// saying, holding on silence, a section ending when you reach its end.
//
// The prompter gives it the script and the measured layout (Geometry), calls
// tick() every frame, and renders from pos and the events it emits.

import type { Emitter, PrompterEvents } from "./events";
import { blockSeconds, spokenWords } from "./pacing";
import type { Script } from "./parser";
import type { PrompterSettings } from "./settings";

/** A jump or nudge slides there in this time. */
export const JUMP_MS = 450;
/**
 * Voice mode steers the auto-scroll: the gap to the last heard word, in lines,
 * sets a speed factor (gain per line, within limits); the factor changes
 * smoothly (STEER_TAU). A gap of more than GLIDE_LINES glides there directly.
 */
export const STEERING = {
  gentle: { gain: 0.15, min: 0.8, max: 1.25 },
  medium: { gain: 0.3, min: 0.6, max: 1.6 },
  firm: { gain: 0.6, min: 0.4, max: 2.2 },
} as const;
const STEER_TAU = 0.6;
const GLIDE_LINES = 3;
/** Voice: the section can end once you're within this many words of its end. */
export const END_WORDS = 12;
/** Microphone level (RMS) above which we count it as sound: about -40 dBFS,
 * above a quiet room's noise, below speech. */
const SOUND_RMS = 0.01;

/** The measured layout, from the prompter. */
export interface Geometry {
  /** Top of each block, in text coordinates. */
  tops: number[];
  /** Height of the whole text. */
  total: number;
  lineHeight: number;
  /** Where the eye line should be to read word `w`, or null if unknown. */
  wordY: (w: number) => number | null;
}

/** The script, with words numbered as on screen. */
export interface ScriptModel {
  script: Script;
  /** Index of the first word in each block. */
  blockWord: number[];
  wordCount: number;
}

interface Tween {
  from: number;
  to: number;
  start: number;
}

/** A read-through of a section, in voice mode: when and at which word it
 * started, the last word heard and when. */
interface Run {
  section: number;
  start: number;
  word: number;
  last: number;
  lastAt: number;
  done: boolean;
}

const NO_RUN: Run = { section: -1, start: 0, word: 0, last: -1, lastAt: 0, done: false };

export class Transport {
  private model: ScriptModel = { script: { blocks: [], sections: [] }, blockWord: [], wordCount: 0 };
  private geo: Geometry = { tops: [], total: 0, lineHeight: 1, wordY: () => null };
  private starts: number[] = [];

  private _pos = 0;
  private _playing = false;
  private _holding = false;
  private _voice = false;
  /** The block on the eye line at the last tick. */
  private current = -1;
  private tween: Tween | null = null;
  private lastFrame = 0;
  private dwellUntil = 0;
  private countdownUntil = 0;
  private playStart = 0;
  /** A jump in progress: the section it goes to (its events wait for it). */
  private jumpTo: number | null = null;
  private timerSection = -1;
  private _elapsed = 0;

  /** Voice: the word being spoken (-1 = none yet); the steering target. */
  private voiceWord = -1;
  /** Voice: words up to here were said (or skipped by a jump). */
  private _said = -1;
  private run: Run = { ...NO_RUN };
  /** Voice: the speed factor your voice sets (1 = your wpm). */
  private _steer = 1;
  private lastHeardAt = 0;
  private lastSoundAt = 0;
  private loudTicks = 0;

  constructor(
    private settings: PrompterSettings,
    private events: Emitter<PrompterEvents>,
    private now: () => number,
  ) {}

  // ── Inputs from the prompter ───────────────────────────────────────────

  setSettings(s: PrompterSettings): void {
    this.settings = s;
  }

  setScript(model: ScriptModel): void {
    this.model = model;
    this.starts = model.script.sections.map((sec) => model.blockWord[sec.firstBlock] ?? model.wordCount);
    if (this.voiceWord >= model.wordCount) this.voiceWord = -1;
    this._said = Math.min(this._said, model.wordCount - 1);
  }

  /** New measurements. With `keepPlace`, stay at the same spot in the same block. */
  setGeometry(g: Geometry, keepPlace = true): void {
    const anchor = keepPlace ? this.anchor() : null;
    this.geo = g;
    if (anchor) this._pos = this.fromAnchor(anchor);
  }

  /** Word numbers changed (a re-render): forget which were said. */
  forgetWords(): void {
    this._said = -1;
    this.voiceWord = -1;
  }

  /** Take the block on the eye line as the current one (after a load). */
  settle(): void {
    this.current = this.blockAt(this._pos);
    this.events.emit("block", this.current);
  }

  // ── State, for rendering ───────────────────────────────────────────────

  get pos(): number {
    return this._pos;
  }
  get total(): number {
    return this.geo.total;
  }
  get playing(): boolean {
    return this._playing;
  }
  get holding(): boolean {
    return this._holding;
  }
  get voice(): boolean {
    return this._voice;
  }
  get said(): number {
    return this._said;
  }
  get steer(): number {
    return this._steer;
  }
  get wpm(): number {
    return this.settings.wpm;
  }
  /** Seconds in the current section, counted while playing. */
  get elapsed(): number {
    return this._elapsed;
  }
  /** The block on the eye line. */
  get block(): number {
    return this.current;
  }
  get section(): number {
    return this.model.script.blocks[this.blockAt(this._pos)]?.section ?? 0;
  }
  /** The word each section starts at. */
  get sectionStarts(): number[] {
    return this.starts;
  }
  /** The first word of the block on the eye line. */
  get wordAtPos(): number {
    return this.model.blockWord[this.blockAt(this._pos)] ?? 0;
  }

  /** Seconds left in the 3-2-1 (rounded up), 0 if none. */
  countdownLeft(now: number): number {
    return this.countdownUntil ? Math.max(0, Math.ceil((this.countdownUntil - now) / 1000)) : 0;
  }

  /** Voice: since when it's quiet (no sound, no new word); 0 before the first word. */
  get quietSince(): number {
    return Math.max(this.lastHeardAt, this.lastSoundAt);
  }

  /** Word numbers [from, to) of section `n`. */
  sectionRange(n: number): [number, number] {
    return [this.starts[n] ?? 0, this.starts[n + 1] ?? this.model.wordCount];
  }

  // ── The frame ──────────────────────────────────────────────────────────

  tick(now: number): void {
    const dt = this.lastFrame ? Math.min(0.1, (now - this.lastFrame) / 1000) : 0;
    this.lastFrame = now;

    if (this.tween) {
      const t = Math.min(1, (now - this.tween.start) / JUMP_MS);
      const ease = 1 - (1 - t) ** 3;
      this._pos = this.tween.from + (this.tween.to - this.tween.from) * ease;
      if (t >= 1) this.tween = null;
    } else if (this.countdownUntil) {
      if (now >= this.countdownUntil) {
        this.countdownUntil = 0;
        this.playStart = now;
      }
    } else if (this._playing && !this._holding) {
      const step = dt * this.easeIn(now);
      if (this._voice) this.advanceVoice(step, now);
      else if (now >= this.dwellUntil) this.advance(step, now);
    }

    const i = this.blockAt(this._pos);
    if (i !== this.current) {
      this.current = i;
      this.events.emit("block", i);
    }
    this.updateTimer(dt);
    this.updateHold(now);
  }

  /** Smooth start: 0 → 1 over `smoothStart` seconds after Play (ease-in-out). */
  private easeIn(now: number): number {
    const ramp = this.settings.smoothStart * 1000;
    if (ramp <= 0) return 1;
    const t = Math.min(1, (now - this.playStart) / ramp);
    return (1 - Math.cos(Math.PI * t)) / 2;
  }

  /** Move through block `i` at its speed, times `factor`. */
  private move(i: number, dt: number, factor: number): void {
    const block = this.model.script.blocks[i];
    if (!block) return;
    if (block.type === "separator") {
      // A --- takes no time: step over it.
      this._pos = Math.max(this._pos, this.geo.tops[i + 1] ?? this.geo.total);
      return;
    }
    this._pos += (this.blockHeight(i) / blockSeconds(block, this.settings)) * dt * factor;
  }

  /**
   * Auto-scroll. The structure-aware part: speed is "this block's height, in
   * the time it takes to say its words". Short headings pass quickly, dense
   * paragraphs slowly, at the same reading pace.
   */
  private advance(dt: number, now: number): void {
    const i = this.blockAt(this._pos);
    if (!this.model.script.blocks[i]) return;
    this.move(i, dt, 1);
    if (this._pos >= this.geo.total) {
      this._pos = this.geo.total;
      this.pause();
      return;
    }

    const j = this.blockAt(this._pos);
    const block = this.model.script.blocks[j];
    if (j === i || !block) return;
    // We just crossed into block j.
    if (block.type === "separator" && this.settings.stopAtSection) {
      this.goToSection(block.section);
    } else if (block.type === "heading" && this.settings.headingPause > 0) {
      this._pos = this.geo.tops[j] ?? this._pos;
      this.dwellUntil = now + this.settings.headingPause * 1000;
    }
  }

  /**
   * Voice: auto-scroll, with your voice setting the speed. Ahead of the text:
   * faster; behind: slower; far off: glide there. The section only ends once
   * you're near its end; then the next one waits for your first words.
   */
  private advanceVoice(dt: number, now: number): void {
    const line = this.geo.lineHeight;
    const target = this.voiceWord >= 0 && now - this.lastHeardAt < 1200 ? this.geo.wordY(this.voiceWord) : null;
    let desired = 1;
    if (target !== null) {
      const gap = (target - this._pos) / line;
      if (Math.abs(gap) > GLIDE_LINES) {
        this.tween = { from: this._pos, to: target, start: now };
        return;
      }
      const s = STEERING[this.settings.steering] ?? STEERING.medium;
      desired = Math.min(s.max, Math.max(s.min, 1 + s.gain * gap));
    }
    this._steer += (desired - this._steer) * (1 - Math.exp(-dt / STEER_TAU));

    const i = this.blockAt(this._pos);
    const block = this.model.script.blocks[i];
    if (!block) return;
    if (block.type === "separator") {
      if (this.nearEnd()) this.endOfSection();
      else this._pos = this.geo.tops[i] ?? this._pos; // wait at the end for you
      return;
    }
    this.move(i, dt, this._steer);
    if (this._pos >= this.geo.total) {
      this._pos = this.geo.total;
      this.setHolding(true);
    }
  }

  /** Voice: this section is done; the next one starts when it hears you. */
  private endOfSection(): void {
    this.finishRun();
    const next = this.sectionOfWord(Math.max(0, this.voiceWord)) + 1;
    if (next < this.model.script.sections.length) this.goToSection(next);
    this.setHolding(true);
  }

  /**
   * Voice: hold still (speed 0, still playing) after `silenceHold` seconds of
   * silence: no sound and no new word. Near a section's end, the silence ends
   * the section instead, even if its last word wasn't recognised.
   */
  private updateHold(now: number): void {
    const wait = this.settings.silenceHold * 1000;
    if (!this._voice || !this._playing || this._holding || wait <= 0) return;
    if (!this.quietSince || now - this.quietSince < wait) return;
    if (this.nearEnd()) this.endOfSection();
    else this.setHolding(true);
  }

  /** Counts while playing, never during the 3-2-1; a new section (by
   * scrolling, voice or a jump) starts again at 0:00. */
  private updateTimer(dt: number): void {
    const n = this.section;
    if (this.jumpTo !== null) {
      if (n !== this.jumpTo || this.tween) return; // still sliding there
      this.jumpTo = null;
      this.timerSection = -1; // arrived: a new start, even in the same section
    }
    if (n !== this.timerSection) {
      this.timerSection = n;
      this._elapsed = 0;
      this.events.emit("section", n);
    } else if (this._playing && !this.countdownUntil) {
      this._elapsed += dt;
    }
  }

  // ── Read-throughs (voice) ──────────────────────────────────────────────

  /**
   * Time a read-through: from the first word heard in a section to its end
   * (within its last 3 words, as a short last word is sometimes missed).
   * Starting the section over, by voice or a jump, starts the clock again.
   */
  private trackRun(i: number, at: number): void {
    const section = this.sectionOfWord(i);
    if (section !== this.run.section || i < this._said - 3) {
      this.finishRun(); // e.g. its last words were never recognised
      this.run = { section, start: at, word: i, last: i, lastAt: at, done: false };
    }
    this.run.last = i;
    this.run.lastAt = at;
    if (i >= this.lastWordOf(section) - 2) this.finishRun();
  }

  /**
   * Report the read-through as done if it got near the section's end. Timed
   * from the first heard word to the last; words over that span, so a missed
   * start doesn't overstate the speed.
   */
  private finishRun(): void {
    const r = this.run;
    if (r.done || r.section < 0 || r.last < this.lastWordOf(r.section) - END_WORDS) return;
    if (r.lastAt - r.start <= 1000) return;
    r.done = true;
    this.events.emit("sectionDone", {
      section: r.section,
      seconds: (r.lastAt - r.start) / 1000,
      words: r.last - r.word + 1,
    });
  }

  private lastWordOf(section: number): number {
    return (this.starts[section + 1] ?? this.model.wordCount) - 1;
  }

  /** Near the end of its section: the next part may begin. */
  private nearEnd(): boolean {
    const w = this.voiceWord;
    return w >= 0 && w >= this.lastWordOf(this.sectionOfWord(w)) - END_WORDS;
  }

  sectionOfWord(i: number): number {
    let n = 0;
    while (n + 1 < this.starts.length && (this.starts[n + 1] ?? Infinity) <= i) n++;
    return n;
  }

  // ── Commands ───────────────────────────────────────────────────────────

  private setPlaying(on: boolean): void {
    if (on === this._playing) return;
    this._playing = on;
    this.events.emit(on ? "play" : "pause");
  }

  private setHolding(on: boolean): void {
    if (on === this._holding) return;
    this._holding = on;
    this.loudTicks = 0;
    this.events.emit(on ? "hold" : "resume");
  }

  play(): void {
    if (this._pos >= this.geo.total && !this._voice) return;
    const now = this.now();
    // Voice: playing, but it goes on when it hears you.
    this.setHolding(this._voice);
    this.dwellUntil = 0;
    // The 3-2-1 is for auto-scroll; in voice mode the text waits for you.
    if (!this._voice && this.settings.countdown > 0 && !this._playing) {
      this.countdownUntil = now + this.settings.countdown * 1000;
    }
    this.playStart = now;
    this.setPlaying(true);
  }

  pause(): void {
    this.countdownUntil = 0;
    this.setPlaying(false);
  }

  toggle(): void {
    if (this._playing) this.pause();
    else this.play();
  }

  /** Voice tracking on or off. On: playing, waiting for your first words. */
  setVoice(active: boolean): void {
    if (active === this._voice) return;
    this._voice = active;
    if (active) {
      this._steer = 1;
      this.play();
    } else {
      this.pause();
      this.setHolding(false);
      this._said = -1;
      this.voiceWord = -1;
    }
  }

  /** The voice process says you're saying word `i`. */
  heard(i: number): void {
    if (!this._voice || !this._playing || i < 0 || i >= this.model.wordCount) return;
    const at = this.now();
    this.trackRun(i, at);
    const retake = i < this._said;
    this._said = i;
    this.voiceWord = i;
    this.lastHeardAt = at;
    this.events.emit("heard", { word: i, retake });
    if (this._holding) {
      this.playStart = at; // heard you: go on, easing up to speed
      this.setHolding(false);
    }
  }

  /** The microphone level, from the voice process. */
  level(rms: number): void {
    if (!this._voice || !this._playing) return;
    if (rms <= SOUND_RMS) {
      this.loudTicks = 0;
      return;
    }
    const now = this.now();
    this.loudTicks = now - this.lastSoundAt > 600 ? 1 : this.loudTicks + 1;
    this.lastSoundAt = now;
    // Two consecutive level reports filter out isolated clicks.
    if (this.loudTicks >= 2) this.speech();
  }

  /** Speech starts motion, never marks a script word as read. */
  speech(): void {
    if (!this._voice || !this._playing || this._pos >= this.geo.total || this.jumpTo !== null) return;
    this.lastSoundAt = this.now();
    if (this._holding) {
      this._steer = 1;
      this.playStart = this.lastSoundAt;
      this.setHolding(false);
    }
  }

  /**
   * Jump to block `i`. Auto-scroll pauses: you get a breath before the
   * (re)take. Voice doesn't pause, but waits (speed 0) until it hears you.
   */
  goToBlock(i: number, animate = true): void {
    const target = this.geo.tops[i] ?? 0;
    if (!this._voice) this.pause();
    else this.setHolding(true);
    this.current = i;
    const word = this.model.blockWord[i] ?? 0;
    this.loudTicks = 0;
    this.run = { ...NO_RUN }; // a jump: no read-through in progress
    this._said = word - 1;
    this.voiceWord = -1;
    if (animate) {
      this.tween = { from: this._pos, to: target, start: this.now() };
    } else {
      this.tween = null;
      this._pos = target;
    }
    this.events.emit("seek", word);
  }

  /**
   * Where you start speaking in section `n`: its first block with words to
   * say. An unspoken heading (or a line with only a margin note) is skipped,
   * so the eye line lands where you begin, with the heading just above.
   */
  startBlock(n: number): number {
    const { blocks, sections } = this.model.script;
    const sec = sections[n];
    if (!sec) return 0;
    for (let i = sec.firstBlock; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.section !== n) break;
      if (b.type !== "separator" && spokenWords(b, this.settings) > 0) return i;
    }
    return sec.firstBlock;
  }

  goToSection(n: number): void {
    if (!this.model.script.sections[n]) return;
    this.goToBlock(this.startBlock(n));
    // Count the section (and restart its timer, also for a retake) when the
    // jump arrives, not for the sections it slides past.
    this.jumpTo = n;
  }

  /** False if there is no next section. */
  nextSection(): boolean {
    const n = this.section + 1;
    if (n >= this.model.script.sections.length) return false;
    this.goToSection(n);
    return true;
  }

  /**
   * Like "previous track" on a music player: if you're well into a section,
   * go back to its start (a retake); if you're at the start, go one further.
   */
  prevSection(): void {
    const n = this.section;
    const start = this.geo.tops[this.startBlock(n)] ?? 0;
    const target = this._pos - start > this.geo.lineHeight ? n : n - 1;
    this.goToSection(Math.max(0, target));
  }

  lastSection(): void {
    this.goToSection(this.model.script.sections.length - 1);
  }

  /** One line forward (n = 1) or back (n = -1). */
  lines(n: number): void {
    this.nudge(n * this.geo.lineHeight);
  }

  /** Slide by `px`, adding to a slide in progress. */
  nudge(px: number): void {
    const from = this.tween?.to ?? this._pos;
    const to = Math.max(0, Math.min(this.geo.total, from + px));
    this.tween = { from: this._pos, to, start: this.now() };
  }

  /** Move by `px` at once (the mouse wheel). */
  scrollBy(px: number): void {
    this.tween = null;
    this._pos = Math.max(0, Math.min(this.geo.total, this._pos + px));
  }

  adjustWpm(delta: number): void {
    const wpm = Math.max(40, Math.min(400, this.settings.wpm + delta));
    this.settings = { ...this.settings, wpm };
    this.events.emit("wpm", wpm);
  }

  // ── Position helpers ───────────────────────────────────────────────────

  blockAt(pos: number): number {
    // Binary search: last block whose top is <= pos.
    const tops = this.geo.tops;
    let lo = 0;
    let hi = tops.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((tops[mid] ?? 0) <= pos) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  private blockHeight(i: number): number {
    const top = this.geo.tops[i] ?? 0;
    const next = this.geo.tops[i + 1] ?? this.geo.total;
    return Math.max(1, next - top);
  }

  /** "Block i, fraction f": keeps your place through a re-layout. */
  private anchor(): { i: number; f: number } | null {
    if (this.geo.tops.length === 0) return null;
    const i = this.blockAt(this._pos);
    return { i, f: (this._pos - (this.geo.tops[i] ?? 0)) / this.blockHeight(i) };
  }

  private fromAnchor({ i, f }: { i: number; f: number }): number {
    const j = Math.min(i, this.geo.tops.length - 1);
    return (this.geo.tops[j] ?? 0) + f * this.blockHeight(j);
  }
}
