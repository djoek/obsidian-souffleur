// The prompter: renders the script and the transport's position. Knows about
// the DOM, not about Obsidian, so it can also run in a plain browser page
// (see dev/index.html).
//
// Layers:
//   controls.ts   actions: what any input (key, command, pedal, MIDI, voice) asks
//   transport.ts  movement: play/pause/hold, position, speed, the voice policy
//   events.ts     what happened: the view turns it into hooks, notes, messages
//   this file     the screen: text, highlights, status bar, light, countdown
//
// Position model: the transport's `pos` is the y-coordinate *inside the text*
// that sits on the eye line; drawing translates the text to line it up.

import { actionName, type Action, type Source } from "./controls";
import { Emitter, type PrompterEvents } from "./events";
import { formatDuration, sectionLengths } from "./pacing";
import type { Run, Script } from "./parser";
import type { PrompterSettings } from "./settings";
import { Transport } from "./transport";

/**
 * If no animation frame arrives within this time, run the loop from a timer.
 * Some setups (macOS full screen on a DisplayLink display) stop delivering
 * requestAnimationFrame callbacks; the timer keeps the prompter moving.
 */
const FRAME_FALLBACK_MS = 50;

export class Prompter {
  /** Everything that happens here; the view listens. */
  readonly events = new Emitter<PrompterEvents>();
  /** Movement. Rendering reads it; actions go to it. */
  readonly transport: Transport;

  private win: Window;
  private doc: Document;
  private stage: HTMLElement;
  private rotor: HTMLElement;
  private content: HTMLElement;
  private eye: HTMLElement;
  private hud: HTMLElement;
  private toastEl: HTMLElement;
  /** Status light, top right as you read it: like a camera's tally light. */
  private lightEl: HTMLElement;
  private countdownEl: HTMLElement;
  /** Voice tracking is on, but the voice process isn't ready yet. */
  private voiceWaiting = false;

  private script: Script = { blocks: [], sections: [] };
  private els: HTMLElement[] = [];
  private wordEls: HTMLElement[] = [];
  /** Margin notes: the note, its anchor in the text, and its block. */
  private notes: { el: HTMLElement; anchor: HTMLElement; block: number }[] = [];
  private notesEl: HTMLElement;
  private bandEl: HTMLElement;
  /** Index of the first word in each block. */
  private blockWord: number[] = [];

  private frame = 0;
  private frameTimer = 0;
  // Diagnostics (D key): frames per second, and how many came from the timer.
  private diag = false;
  private diagEl: HTMLElement;
  private frames = { raf: 0, timer: 0, since: 0 };
  private toastTimer = 0;
  private resizeObserver: ResizeObserver;

  /** Words just heard, with when: they keep data-heard for `heardHold` s. */
  private heard: { word: number; at: number }[] = [];
  /** Highlight bookkeeping: words up to here carry data-said. */
  private marked = -1;
  private voiceInfo = "";
  /** The section timer's second shown in the status bar. */
  private shownSecond = -1;
  /** How long each section normally takes. */
  private lengths: number[] = [];

  private wakeLock: WakeLockSentinel | null = null;
  /** Font size in use: the setting, or fitted to "words per line". */
  private fontPx = 0;

  constructor(
    host: HTMLElement,
    private settings: PrompterSettings,
  ) {
    this.doc = host.ownerDocument;
    // Use the window this element lives in: a popout is a separate window
    // with its own animation clock.
    this.win = this.doc.defaultView ?? window;
    this.transport = new Transport(settings, this.events, () => this.win.performance.now());

    this.stage = this.el("div", "sf-stage", host);
    this.rotor = this.el("div", "sf-rotor", this.stage);
    // "markdown-rendered": your theme styles italic, bold, highlight etc. here
    // the way it does in reading view.
    this.content = this.el("article", "sf-content markdown-rendered", this.rotor);
    this.notesEl = this.el("div", "sf-notes", this.content);
    this.bandEl = this.el("div", "sf-band", this.rotor);
    this.eye = this.el("div", "sf-eyeline", this.rotor);
    this.hud = this.el("footer", "sf-hud", this.rotor);
    this.toastEl = this.el("output", "sf-toast", this.rotor);
    this.lightEl = this.el("div", "sf-light", this.rotor);
    this.lightEl.setAttribute("role", "status");
    this.countdownEl = this.el("output", "sf-countdown", this.rotor);
    this.countdownEl.hidden = true;
    this.diagEl = this.el("pre", "sf-diag", this.rotor);
    this.diagEl.hidden = true;

    this.listen();
    this.stage.addEventListener("wheel", this.onWheel, { passive: false });
    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(this.stage);
    this.doc.addEventListener("visibilitychange", this.onVisibility);
    this.applySettings(settings);
    // Web fonts change line widths once they load: lay out again then.
    void this.doc.fonts?.ready.then(() => this.layout());
    this.schedule();
  }

  /** The screen follows the transport. */
  private listen(): void {
    const e = this.events;
    const hud = () => this.updateHud();
    e.on("play", () => {
      this.syncWake();
      hud();
    });
    e.on("pause", () => {
      this.syncWake();
      hud();
    });
    e.on("hold", hud);
    e.on("resume", hud);
    e.on("section", () => {
      this.shownSecond = 0;
      hud();
    });
    e.on("block", () => {
      this.updateRead();
      hud();
    });
    e.on("seek", (word) => {
      this.clearHeard();
      this.highlight(word - 1);
      this.updateRead();
      hud();
    });
    e.on("heard", ({ word, retake }) => {
      const at = this.win.performance.now();
      if (retake) {
        this.clearHeard(); // a retake: nothing stays coloured
      } else if (this.settings.heardHold > 0) {
        for (let w = Math.max(0, this.marked + 1); w <= word; w++) {
          this.wordEls[w]?.setAttribute("data-heard", "");
          this.heard.push({ word: w, at });
        }
      }
      this.highlight(word);
    });
    e.on("wpm", (wpm) => {
      this.settings = { ...this.settings, wpm };
      this.toast(`${wpm} wpm`);
      hud();
    });
  }

  /** Ask for the next frame from both sources; whichever fires first wins. */
  private schedule(): void {
    this.frame = this.win.requestAnimationFrame((t) => this.runFrame(t, "raf"));
    this.frameTimer = this.win.setTimeout(
      () => this.runFrame(this.win.performance.now(), "timer"),
      FRAME_FALLBACK_MS,
    );
  }

  private runFrame(now: number, source: "raf" | "timer"): void {
    this.win.cancelAnimationFrame(this.frame);
    this.win.clearTimeout(this.frameTimer);
    this.frames[source]++;
    this.tick(now);
    if (this.diag) this.updateDiag(now);
    this.schedule();
  }

  destroy(): void {
    this.win.cancelAnimationFrame(this.frame);
    this.win.clearTimeout(this.frameTimer);
    this.resizeObserver.disconnect();
    this.doc.removeEventListener("visibilitychange", this.onVisibility);
    void this.releaseWake();
    this.stage.remove();
  }

  // ── Content ────────────────────────────────────────────────────────────

  /** Render a script. With `keepPlace`, stay on the same block after a reload. */
  setScript(script: Script, keepPlace = false): void {
    // A reload that only changed comments (e.g. a run note) keeps the same
    // words: then the voice process needn't start over.
    const wordsBefore = this.words().join("\u0001");
    this.script = script;
    this.computeLengths();
    this.render();
    this.content.dataset.margin = this.notes.length ? this.settings.marginNotes : "off";
    this.geometry();
    this.measure(keepPlace);
    if (!keepPlace) this.transport.goToBlock(this.transport.startBlock(0), false);
    // A re-render made fresh spans: restore the marks on them.
    this.marked = -1;
    this.highlight(this.transport.said);
    this.transport.settle();
    if (!keepPlace || this.words().join("\u0001") !== wordsBefore) this.announce();
  }

  /** Tell listeners (the voice process) the words and where we are. */
  announce(): void {
    this.events.emit("script", {
      words: this.words(),
      word: this.transport.wordAtPos,
      sections: this.transport.sectionStarts,
    });
  }

  words(): string[] {
    return this.wordEls.map((el) => el.textContent ?? "");
  }

  private render(): void {
    this.content.replaceChildren(this.notesEl);
    this.notesEl.replaceChildren();
    this.notes = [];
    this.els = [];
    this.wordEls = [];
    this.blockWord = [];
    this.wordIndex = 0;
    const total = this.script.sections.length;
    let sectionEl = this.el("section", "", this.content);
    sectionEl.dataset.label = this.sectionLabel(0, total);
    let list: HTMLElement | null = null;

    for (const block of this.script.blocks) {
      if (block.type !== "list") list = null;
      let el: HTMLElement;
      switch (block.type) {
        case "separator":
          el = this.el("hr", "", this.content);
          sectionEl = this.el("section", "", this.content);
          sectionEl.dataset.label = this.sectionLabel(block.section, total);
          break;
        case "heading":
          el = this.el(`h${block.level}`, "", sectionEl);
          break;
        case "list": {
          const tag = block.level > 0 ? "ol" : "ul";
          if (!list || list.tagName.toLowerCase() !== tag) list = this.el(tag, "", sectionEl);
          el = this.el("li", "", list);
          if (block.level > 0) el.setAttribute("value", String(block.level));
          break;
        }
        case "quote":
          el = this.el("blockquote", "", sectionEl);
          break;
        default:
          el = this.el("p", "", sectionEl);
      }
      this.blockWord.push(this.wordIndex);
      const spoken = block.type !== "heading" || this.settings.speakHeadings;
      el.toggleAttribute("data-unspoken", !spoken);
      this.renderRuns(el, block.runs, this.els.length, spoken);
      this.els.push(el);
    }
    this.transport.setScript({
      script: this.script,
      blockWord: this.blockWord,
      wordCount: this.wordEls.length,
    });
  }

  private sectionLabel(index: number, total: number): string {
    const title = this.script.sections[index]?.title;
    return `${index + 1} / ${total}${title ? ` · ${title}` : ""}`;
  }

  /** Words become <span data-w="n">: ready for voice-tracked highlighting. */
  private wordIndex = 0;
  /** `spoken` false: show the text, but not as words to say (no word spans,
   * so no highlighting and no voice matching). */
  private renderRuns(parent: HTMLElement, runs: Run[], block: number, spoken = true): void {
    for (const run of runs) {
      if (run.note !== undefined) {
        // An empty marker in the text; the note itself goes in the margin.
        const anchor = this.el("span", "sf-anchor", parent);
        const el = this.el("aside", "sf-note", this.notesEl);
        el.textContent = run.note;
        this.notes.push({ el, anchor, block });
        continue;
      }
      let target = parent;
      if (run.bold) target = this.el("strong", "", target);
      if (run.italic) target = this.el("em", "", target);
      if (run.mark) target = this.el("mark", "", target);
      if (run.strike) target = this.el("s", "", target);
      if (!spoken) {
        target.append(run.text);
        continue;
      }
      for (const part of run.text.split(/(\s+)/)) {
        if (part === "") continue;
        if (/^\s+$/.test(part)) {
          target.append(" ");
        } else {
          const span = this.el("span", "", target);
          span.dataset.w = String(this.wordIndex++);
          this.fillWord(span, part);
          this.wordEls.push(span);
        }
      }
    }
  }

  // ── Layout ─────────────────────────────────────────────────────────────

  applySettings(s: PrompterSettings): void {
    // Word numbering changes when headings start or stop being words.
    const renumber = this.settings.speakHeadings !== s.speakHeadings;
    const restyle = renumber || this.settings.boldStarts !== s.boldStarts;
    this.settings = s;
    this.transport.setSettings(s);
    const st = this.stage.style;
    st.setProperty("--sf-font", s.fontFamily);
    st.setProperty("--sf-size", `${s.fontSize}px`);
    st.setProperty("--sf-line", String(s.lineHeight));
    st.setProperty("--sf-letter", `${s.letterSpacing}em`);
    st.setProperty("--sf-word", `${s.wordSpacing}em`);
    st.setProperty("--sf-width", `${s.textWidth}%`);
    st.setProperty("--sf-align", s.textAlign);
    st.setProperty("--sf-fg", s.textColor);
    st.setProperty("--sf-bg", s.backgroundColor);
    st.setProperty("--sf-eye", s.eyeLineColor);
    st.setProperty("--sf-next", s.nextColor);
    st.setProperty("--sf-heard", s.heardColor);
    st.setProperty("--sf-spotlight", s.spotlightColor);
    st.setProperty("--sf-eye-pos", `${s.eyeLine}%`);
    this.eye.hidden = !s.showEyeLine;
    this.hud.hidden = !s.showHud;
    this.lightEl.hidden = !s.showLight;
    this.stage.toggleAttribute("data-dim-read", s.dimRead);
    this.stage.dataset.spotlight = s.spotlightStyle;
    st.setProperty("--sf-unspoken", s.unspokenColor);
    st.setProperty("--sf-band-lines", String(s.focusBand));
    this.content.dataset.margin = this.notes.length ? s.marginNotes : "off";
    this.notesEl.hidden = s.marginNotes === "off";
    this.bandEl.hidden = s.focusBand <= 0;
    if (restyle) this.rerender(renumber);
    this.computeLengths();
    this.syncWake();
    this.layout();
    this.updateHud();
  }

  /** Size and orient the rotor. Rotation by 90/270 swaps width and height. */
  private layout(): void {
    this.geometry();
    this.measure();
    this.draw();
  }

  /** Rotation, flips, notes margin and font size, from the stage size. */
  private geometry(): void {
    const w = this.stage.clientWidth;
    const h = this.stage.clientHeight;
    const { rotation, flipH, flipV } = this.settings;
    const sideways = rotation === 90 || rotation === 270;
    this.rotor.style.width = `${sideways ? h : w}px`;
    this.rotor.style.height = `${sideways ? w : h}px`;
    // Read right to left: flip first (in text space), then rotate, then centre.
    this.rotor.style.transform =
      `translate(-50%, -50%) rotate(${rotation}deg) ` +
      `scale(${flipH ? -1 : 1}, ${flipV ? -1 : 1})`;
    const rotorWidth = sideways ? h : w;
    this.stage.style.setProperty("--sf-margin", `${this.marginPx(rotorWidth)}px`);
    this.fontPx = this.fitFont(rotorWidth);
    this.stage.style.setProperty("--sf-size", `${this.fontPx}px`);
  }

  /** A word, optionally with its first letters a little bolder. */
  private fillWord(span: HTMLElement, word: string): void {
    if (!this.settings.boldStarts || word.length < 2) {
      span.textContent = word;
      return;
    }
    const letters = [...word];
    const n = letters.length <= 3 ? 1 : Math.ceil(letters.length * 0.4);
    this.el("b", "sf-start", span).textContent = letters.slice(0, n).join("");
    span.append(letters.slice(n).join(""));
  }

  /** Render again in place (a setting changed how words look). With
   * `renumber`, word numbers changed: clear the marks and tell the voice
   * process the new word list. */
  private rerender(renumber = false): void {
    if (renumber) this.transport.forgetWords();
    this.heard = []; // the spans are new
    this.render();
    this.measure();
    this.marked = -1;
    this.highlight(this.transport.said);
    this.updateRead();
    if (renumber) this.announce();
  }

  /** Measure the blocks and hand the layout to the transport. */
  private measure(keepPlace = true): void {
    const tops = this.els.map((el) => this.offsetIn(el));
    this.placeNotes();
    const lineHeight = this.lineHeightPx();
    this.transport.setGeometry(
      {
        tops,
        total: this.content.scrollHeight,
        lineHeight,
        // The middle of the word's line, so the markers point at it.
        wordY: (w) => {
          const el = this.wordEls[w];
          return el ? this.offsetIn(el) + el.offsetHeight / 2 - lineHeight / 2 : null;
        },
      },
      keepPlace,
    );
  }

  /** Each note level with its anchor's line, pushed down if the note above
   * would overlap it. */
  private placeNotes(): void {
    let below = 0;
    const gap = this.lineHeightPx() * 0.15;
    for (const { el, anchor } of this.notes) {
      const top = Math.max(this.offsetIn(anchor), below);
      el.style.top = `${top}px`;
      below = top + el.offsetHeight + gap;
    }
  }

  /** y of `el` relative to the content, regardless of nesting. */
  private offsetIn(el: HTMLElement): number {
    let y = 0;
    let node: HTMLElement | null = el;
    while (node && node !== this.content) {
      y += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    return y;
  }

  private eyeY(): number {
    return (this.rotor.clientHeight * this.settings.eyeLine) / 100;
  }

  private lineHeightPx(): number {
    return (this.fontPx || this.settings.fontSize) * this.settings.lineHeight;
  }

  /** Width of the notes margin: a share of the text block, if notes show. */
  private marginPx(rotorWidth: number): number {
    const s = this.settings;
    if (this.content.dataset.margin === "off" || s.marginNotes === "off") return 0;
    return (rotorWidth * s.textWidth * s.marginWidth) / 10000;
  }

  /**
   * "Words per line": measure how wide this font's letters are on average,
   * then pick the size at which that many words (about 6 characters each,
   * with the space) fill the text column.
   */
  private fitFont(rotorWidth: number): number {
    const s = this.settings;
    if (s.wordsPerLine <= 0) return s.fontSize;
    const column = (rotorWidth * s.textWidth) / 100 - this.marginPx(rotorWidth);
    const ctx = this.doc.createElement("canvas").getContext("2d");
    if (!ctx) return s.fontSize;
    ctx.font = `100px ${s.fontFamily}`;
    const sample = "Hallo en welkom, vandaag vertel ik je waarom dit zo werkt.";
    const perChar = ctx.measureText(sample).width / sample.length / 100;
    const size = column / (s.wordsPerLine * 6 * perChar);
    return Math.max(12, Math.min(300, Math.floor(size)));
  }

  /** `pos` is the top of the line you read; shift by half a line so the
   * middle of that line sits on the eye line, level with the markers. */
  private draw(): void {
    const y = this.eyeY() - this.transport.pos - this.lineHeightPx() / 2;
    this.content.style.transform = `translateY(${y}px)`;
  }

  // ── The frame ──────────────────────────────────────────────────────────

  private tick(now: number): void {
    this.transport.tick(now);
    this.updateCountdown(now);
    const second = Math.floor(this.transport.elapsed);
    if (second !== this.shownSecond) {
      this.shownSecond = second;
      this.updateHud();
    }
    this.updatePauseHint(now);
    this.expireHeard(now);
    this.draw();
  }

  private updateCountdown(now: number): void {
    const left = this.transport.countdownLeft(now);
    if (left > 0) this.countdownEl.textContent = String(left);
    if (this.countdownEl.hidden !== left <= 0) this.countdownEl.hidden = left <= 0;
  }

  toggleDiag(): void {
    this.diag = !this.diag;
    this.diagEl.hidden = !this.diag;
    this.frames = { raf: 0, timer: 0, since: this.win.performance.now() };
  }

  private updateDiag(now: number): void {
    const secs = (now - this.frames.since) / 1000;
    if (secs < 0.5) return;
    const { raf, timer } = this.frames;
    const t = this.transport;
    const fs = this.doc.fullscreenElement ? "element" : "no";
    this.diagEl.textContent =
      `frames/s  ${((raf + timer) / secs).toFixed(0)}  (raf ${raf}, timer ${timer})\n` +
      `pos       ${t.pos.toFixed(0)} / ${t.total}\n` +
      `playing   ${t.playing}   holding ${t.holding}   voice ${t.voice}   steer ${t.steer.toFixed(2)}\n` +
      `size      ${this.stage.clientWidth}×${this.stage.clientHeight}  ` +
      `dpr ${this.win.devicePixelRatio}  fullscreen ${fs}\n` +
      `visible   ${this.doc.visibilityState}  focus ${this.doc.hasFocus()}`;
    this.frames = { raf: 0, timer: 0, since: now };
  }

  /** Heard words lose their colour after `heardHold` seconds (CSS fades). */
  private expireHeard(now: number): void {
    const hold = this.settings.heardHold * 1000;
    while (this.heard.length && now - this.heard[0]!.at >= hold) {
      this.wordEls[this.heard.shift()!.word]?.removeAttribute("data-heard");
    }
  }

  private clearHeard(): void {
    for (const { word } of this.heard) this.wordEls[word]?.removeAttribute("data-heard");
    this.heard = [];
  }

  /**
   * Pause helper: only on a real silence. Both must be true for `pauseHint`
   * seconds: no new word recognised, and no sound from the microphone. So it
   * doesn't appear while you speak and the matching catches up.
   */
  private updatePauseHint(now: number): void {
    const t = this.transport;
    const wait = this.settings.pauseHint * 1000;
    const quiet = t.quietSince;
    const paused = wait > 0 && t.voice && t.playing && quiet > 0 && now - quiet > wait;
    if (paused !== this.stage.hasAttribute("data-paused")) {
      this.stage.toggleAttribute("data-paused", paused);
    }
  }

  private computeLengths(): void {
    this.lengths = sectionLengths(this.script, this.settings).map((l) => l.seconds);
  }

  // ── Keep the screen awake ──────────────────────────────────────────────

  private async holdWake(): Promise<void> {
    if (!this.settings.keepAwake || this.wakeLock || this.doc.visibilityState !== "visible") return;
    try {
      this.wakeLock = await this.win.navigator.wakeLock.request("screen");
      this.wakeLock.addEventListener("release", () => {
        this.wakeLock = null;
      });
    } catch {
      // Not allowed or not supported here: the screen just follows the OS.
    }
  }

  private async releaseWake(): Promise<void> {
    const lock = this.wakeLock;
    this.wakeLock = null;
    await lock?.release().catch(() => {});
  }

  private syncWake(): void {
    const t = this.transport;
    if (this.settings.keepAwake && (t.playing || t.voice)) void this.holdWake();
    else void this.releaseWake();
  }

  /** The OS drops a wake lock when the window is hidden; take it back. */
  private onVisibility = (): void => {
    if (this.doc.visibilityState === "visible") this.syncWake();
  };

  // ── Actions ────────────────────────────────────────────────────────────

  /**
   * Do what an action means in this prompter. Every input comes through
   * here (see controls.ts); `source` only changes the feedback.
   */
  perform(action: Action, source: Source = "key"): void {
    const t = this.transport;
    switch (action) {
      case "toggle":
        t.toggle();
        break;
      case "play":
        t.play();
        break;
      case "pause":
        t.pause();
        break;
      case "next":
        if (!t.nextSection()) this.toast("Last section");
        break;
      case "prev":
        t.prevSection();
        break;
      case "first":
        t.goToSection(0);
        break;
      case "last":
        t.lastSection();
        break;
      case "faster":
        t.adjustWpm(10);
        break;
      case "slower":
        t.adjustWpm(-10);
        break;
      case "lineDown":
        t.lines(1);
        break;
      case "lineUp":
        t.lines(-1);
        break;
      case "pageDown":
        t.nudge(this.rotor.clientHeight / 2);
        break;
      case "pageUp":
        t.nudge(-this.rotor.clientHeight / 2);
        break;
      case "toggleHud":
        this.hud.hidden = !this.hud.hidden;
        break;
      case "fullscreen":
        // Just the stage: no tab bar, no title bar.
        if (this.doc.fullscreenElement) void this.doc.exitFullscreen();
        else void this.stage.requestFullscreen();
        break;
      case "diagnostics":
        this.toggleDiag();
        break;
      case "toggleVoice":
      case "resetVoice":
        return; // the plugin's (controls.ts: PLUGIN_ACTIONS)
    }
    this.events.emit("action", { action, source });
    // A spoken direction gets a word of feedback: you can't see a key press.
    if (source === "voice") this.toast(`→ ${actionName(action)}`);
  }

  /** Jump to block `i` (opening at the editor's cursor). */
  goToBlock(i: number, animate = true): void {
    this.transport.goToBlock(i, animate);
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.transport.scrollBy(e.deltaY);
  };

  // ── State, for the view ────────────────────────────────────────────────

  get isPlaying(): boolean {
    return this.transport.playing;
  }

  get isHolding(): boolean {
    return this.transport.holding;
  }

  get section(): number {
    return this.transport.section;
  }

  get voiceMode(): boolean {
    return this.transport.voice;
  }

  sectionTitle(n: number): string {
    return this.script.sections[n]?.title ?? "";
  }

  /** Word numbers [from, to) of section `n`. */
  sectionRange(n: number): [number, number] {
    return this.transport.sectionRange(n);
  }

  // ── Voice mode ─────────────────────────────────────────────────────────

  /** Voice tracking on/off. While on, Space pauses/resumes following. */
  setVoice(active: boolean): void {
    if (active === this.transport.voice) return;
    this.stage.toggleAttribute("data-voice", active);
    this.transport.setVoice(active);
    if (active) {
      this.highlight(this.marked); // place the spotlight before the first word is heard
    } else {
      this.clearHeard();
      this.highlight(-1);
    }
    this.updateHud();
  }

  /** The voice process says you're saying word `i`. */
  followWord(i: number): void {
    this.transport.heard(i);
  }

  /** The microphone level, from the voice process (4× a second). */
  setLevel(rms: number): void {
    this.transport.level(rms);
  }

  setVoiceInfo(text: string): void {
    this.voiceInfo = text;
    this.updateHud();
  }

  /**
   * Words up to `now` get data-said, later ones lose it. Only the range that
   * changed is touched, so a step of a few words costs a few DOM writes.
   */
  private highlight(now: number): void {
    const before = this.marked;
    for (let w = Math.max(0, Math.min(now, before) + 1); w <= Math.max(now, before); w++) {
      this.wordEls[w]?.toggleAttribute("data-said", w <= now);
    }
    // Spotlight: the words right after the last one heard, where you'll be
    // speaking any moment. (A handful of elements: clear and set again.)
    for (const el of this.stage.querySelectorAll("[data-next]")) el.removeAttribute("data-next");
    if (this.transport.voice) {
      for (let w = now + 1; w <= now + this.settings.nextWords; w++) {
        this.wordEls[w]?.setAttribute("data-next", "");
      }
    }
    this.marked = now;
  }

  // ── Status display ─────────────────────────────────────────────────────

  private updateRead(): void {
    const current = this.transport.block;
    this.els.forEach((el, i) => el.toggleAttribute("data-read", i < current));
    for (const n of this.notes) n.el.toggleAttribute("data-read", n.block < current);
  }

  /** Voice tracking is switched on but not ready: the light shows amber. */
  setVoiceWaiting(waiting: boolean): void {
    this.voiceWaiting = waiting;
    this.updateHud();
  }

  private updateLight(): void {
    const t = this.transport;
    const state = this.voiceWaiting ? "standby" : !t.playing ? "paused" : t.holding ? "hold" : "on";
    if (this.lightEl.dataset.state === state) return;
    this.lightEl.dataset.state = state;
    this.lightEl.setAttribute(
      "aria-label",
      {
        on: "Going",
        hold: "Waiting for you",
        paused: "Paused",
        standby: "Voice tracking not ready yet",
      }[state],
    );
  }

  private updateHud(): void {
    const t = this.transport;
    this.updateLight();
    const n = t.section;
    const total = this.script.sections.length;
    const title = this.script.sections[n]?.title ?? "";
    const state = !t.playing ? "❚❚" : t.holding ? "◌ waiting for you" : "▶";
    const mode = t.voice ? "🎙 voice" : `${this.settings.wpm} wpm`;
    const info = this.voiceInfo ? `  ·  ${this.voiceInfo}` : "";
    const normally = this.lengths[n];
    const timer =
      this.settings.showSectionTimer && normally !== undefined
        ? `  ·  ${formatDuration(t.elapsed)} · normally ${formatDuration(normally)}`
        : "";
    this.hud.textContent = `${state}  ${mode}  ·  ${n + 1}/${total}  ${title}${timer}${info}`;
  }

  toast(text: string): void {
    this.toastEl.textContent = text;
    this.toastEl.toggleAttribute("data-show", true);
    this.win.clearTimeout(this.toastTimer);
    this.toastTimer = this.win.setTimeout(
      () => this.toastEl.toggleAttribute("data-show", false),
      1200,
    );
  }

  private el(tag: string, cls: string, parent: HTMLElement): HTMLElement {
    const e = this.doc.createElement(tag);
    if (cls) e.className = cls;
    parent.append(e);
    return e;
  }
}
