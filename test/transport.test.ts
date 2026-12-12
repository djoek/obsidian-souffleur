import { describe, expect, test } from "bun:test";
import { Emitter, type PrompterEvents } from "../src/events";
import { spokenWords } from "../src/pacing";
import { parseScript } from "../src/parser";
import { DEFAULT_SETTINGS, type PrompterSettings } from "../src/settings";
import { Transport } from "../src/transport";

// Three sections. 8 words per line, 40 px per line.
const LINE = 40;
const PER_LINE = 8;
const words = (n: number, w = "woord") => Array.from({ length: n }, () => w).join(" ");
const SCRIPT = `# Een

${words(24)}

${words(16)}

---

# Twee

${words(40)}

---

# Drie

${words(16)}
`;

/** A transport on a fake layout and a fake clock, recording its events. */
function setup(patch: Partial<PrompterSettings> = {}) {
  const settings: PrompterSettings = {
    ...DEFAULT_SETTINGS,
    wpm: 160,
    smoothStart: 0,
    countdown: 0,
    headingPause: 0,
    ...patch,
  };
  const script = parseScript(SCRIPT);
  const events = new Emitter<PrompterEvents>();
  let time = 1000;
  const t = new Transport(settings, events, () => time);

  const blockWord: number[] = [];
  const tops: number[] = [];
  let word = 0;
  let y = 0;
  for (const b of script.blocks) {
    blockWord.push(word);
    tops.push(y);
    const n = spokenWords(b, settings);
    word += n;
    y += Math.max(1, Math.ceil(n / PER_LINE)) * LINE;
  }
  /** The spoken block word `w` is in, or -1. */
  const blockOf = (w: number) => {
    for (let i = blockWord.length - 1; i >= 0; i--) {
      if (blockWord[i]! <= w && spokenWords(script.blocks[i]!, settings) > 0) return i;
    }
    return -1;
  };
  t.setScript({ script, blockWord, wordCount: word });
  t.setGeometry({
    tops,
    total: y,
    lineHeight: LINE,
    wordY: (w) => {
      const b = blockOf(w);
      return b < 0 ? null : tops[b]! + Math.floor((w - blockWord[b]!) / PER_LINE) * LINE;
    },
  });
  t.goToBlock(t.startBlock(0), false);
  t.settle();

  const log: string[] = [];
  const done: PrompterEvents["sectionDone"][] = [];
  for (const name of ["play", "pause", "hold", "resume"] as const) events.on(name, () => log.push(name));
  events.on("section", (n) => log.push(`section ${n}`));
  events.on("seek", (w) => log.push(`seek ${w}`));
  events.on("sectionDone", (d) => done.push(d));
  t.tick(time);

  /** Let `ms` pass, in frames of 16 ms. */
  const run = (ms: number, each?: () => void) => {
    for (const end = time + ms; time < end; ) {
      time += 16;
      each?.();
      t.tick(time);
    }
  };
  /** Say words `from`..`to` at `perSecond` words a second. */
  const say = (from: number, to: number, perSecond: number) => {
    for (let w = from; w <= to; w++) {
      t.heard(w);
      t.level(0.05);
      run(1000 / perSecond);
    }
  };
  return { t, log, done, run, say, tops, blockWord, settings, events };
}

describe("auto-scroll", () => {
  test("moves at the block's speed: 24 words at 160 wpm is 9 s for 3 lines", () => {
    const { t, tops, run } = setup();
    const start = t.pos;
    expect(start).toBe(tops[1]!); // the paragraph; the heading isn't spoken
    t.play();
    run(3000);
    expect(t.pos - start).toBeCloseTo(LINE, -1); // a line in 3 s
  });

  test("play and pause are events only when they change", () => {
    const { t, log } = setup();
    log.length = 0;
    t.play();
    t.play();
    t.pause();
    t.pause();
    expect(log).toEqual(["play", "pause"]);
  });

  test("a jump pauses; its section counts when it arrives, once", () => {
    const { t, log, run, tops } = setup();
    t.play();
    log.length = 0;
    expect(t.nextSection()).toBe(true);
    expect(t.playing).toBe(false);
    run(600);
    expect(log).toEqual(["pause", "seek 40", "section 1"]);
    expect(t.pos).toBe(tops[5]!);
  });

  test("Previous: well into a section it's a retake, at its start it goes back", () => {
    const { t, run, tops } = setup();
    t.nextSection();
    run(600);
    t.lines(2);
    run(600);
    t.prevSection();
    run(600);
    expect(t.section).toBe(1); // retake
    t.prevSection();
    run(600);
    expect(t.section).toBe(0);
    expect(t.pos).toBe(tops[1]!);
  });

  test("Stop at section: at the --- it goes to the next section's start and pauses", () => {
    const { t, run, tops } = setup({ stopAtSection: true });
    t.play();
    run(20_000);
    expect(t.playing).toBe(false);
    expect(t.section).toBe(1);
    expect(t.pos).toBe(tops[5]!);
  });

  test("without Stop at section, a --- is stepped over (not a jump to the end)", () => {
    const { t, run } = setup({ stopAtSection: false });
    t.play();
    run(17_000);
    expect(t.section).toBe(1);
    expect(t.playing).toBe(true);
    expect(t.pos).toBeLessThan(t.total);
  });

  test("Pause at headings: the text rests on a heading it reaches", () => {
    const { t, run, tops } = setup({ stopAtSection: false, headingPause: 2 });
    t.play();
    run(15_100); // section 0's 40 words, then over the ---
    expect(t.pos).toBe(tops[4]!); // the heading "Twee"
    run(1500);
    expect(t.pos).toBe(tops[4]!);
    run(1500);
    expect(t.pos).toBeGreaterThan(tops[4]!);
  });

  test("the 3-2-1 holds the text, then it moves", () => {
    const { t, run } = setup({ countdown: 3 });
    const start = t.pos;
    t.play();
    run(1500);
    expect(t.countdownLeft(2500)).toBe(2);
    expect(t.pos).toBe(start);
    run(3000);
    expect(t.countdownLeft(6000)).toBe(0);
    expect(t.pos).toBeGreaterThan(start);
  });
});

describe("voice", () => {
  test("waits for your first words, then goes", () => {
    const { t, log, run, say } = setup();
    log.length = 0;
    t.setVoice(true);
    expect(log).toEqual(["hold", "play"]);
    const start = t.pos;
    run(2000);
    expect(t.pos).toBe(start); // holding: speed 0
    say(0, 3, 2.5);
    expect(t.holding).toBe(false);
    expect(t.pos).toBeGreaterThan(start);
  });

  test("steers: speaking fast speeds it up, slow slows it down", () => {
    const fast = setup();
    fast.t.setVoice(true);
    fast.say(0, 20, 5);
    const slow = setup();
    slow.t.setVoice(true);
    slow.say(0, 10, 2);
    expect(fast.t.steer).toBeGreaterThan(1.1);
    expect(slow.t.steer).toBeLessThan(1);
  });

  test("silence holds (still playing); speaking resumes", () => {
    const { t, log, run, say } = setup();
    t.setVoice(true);
    say(0, 5, 2.5);
    log.length = 0;
    run(2000); // silenceHold is 1.5 s
    expect(t.holding).toBe(true);
    expect(t.playing).toBe(true);
    say(6, 7, 2.5);
    expect(t.holding).toBe(false);
    expect(log).toEqual(["hold", "resume"]);
  });

  test("Pause is real: talking doesn't resume it", () => {
    const { t, say } = setup();
    t.setVoice(true);
    say(0, 3, 2.5);
    t.pause();
    say(4, 8, 2.5);
    expect(t.playing).toBe(false);
    expect(t.said).toBe(3);
  });

  test("a section ends near its end even if the last words weren't heard", () => {
    const { t, done, run, say } = setup();
    t.setVoice(true);
    say(0, 37, 2.5); // section 0 has words 0–39; 38 and 39 are never heard
    run(2500);
    expect(done).toHaveLength(1);
    expect(done[0]!.section).toBe(0);
    expect(done[0]!.words).toBe(38);
    expect(done[0]!.seconds).toBeCloseTo(37 / 2.5, 0);
    run(600);
    expect(t.section).toBe(1);
    expect(t.holding).toBe(true); // the next section waits for you
  });

  test("silence in the middle of a section doesn't end it", () => {
    const { t, done, run, say } = setup();
    t.setVoice(true);
    say(0, 15, 2.5);
    run(3000);
    expect(done).toHaveLength(0);
    expect(t.section).toBe(0);
  });

  test("a jump in voice mode doesn't pause, it waits for you", () => {
    const { t, run, say } = setup();
    t.setVoice(true);
    say(0, 5, 2.5);
    t.nextSection();
    run(600);
    expect(t.playing).toBe(true);
    expect(t.holding).toBe(true);
    expect(t.said).toBe(39);
  });

  test("voice off: paused, not holding, nothing said", () => {
    const { t, say } = setup();
    t.setVoice(true);
    say(0, 5, 2.5);
    t.setVoice(false);
    expect(t.playing).toBe(false);
    expect(t.holding).toBe(false);
    expect(t.said).toBe(-1);
  });
});

test("speech moves before alignment, silence holds, pause wins", () => {
  const { t, run, done } = setup();
  t.setVoice(true);
  const start = t.pos;
  t.level(0.06);
  run(250);
  expect(t.holding).toBe(true);
  t.level(0.04);
  run(500);
  expect(t.pos).toBeGreaterThan(start);
  run(2000);
  expect(t.holding).toBe(true);
  t.speech();
  expect(t.holding).toBe(false);
  t.pause();
  const paused = t.pos;
  t.speech();
  run(800, () => t.level(0.05));
  expect(t.pos).toBe(paused);
  expect(done).toEqual([]);
});
