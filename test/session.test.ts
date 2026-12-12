import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { noteOverrides } from "../src/frontmatter";
import { Session, RATE, cues } from "../src/session";
import { parseScript } from "../src/parser";

test("recording requires explicit boolean frontmatter", () => {
  for (const fm of [{}, { recordAudio: "true" }, { recordAudio: false }, { souffleur: { recordAudio: 1 } }])
    expect(noteOverrides(fm).recordAudio).toBeFalsy();
  expect(noteOverrides({recordAudio: true}).recordAudio).toBe(true);
  expect(noteOverrides({souffleur: {recordAudio: true}}).recordAudio).toBe(true);
});

const script = "## 14. Intro\n\n%% zoom: 1.12 %%\n\nHallo daar\n\n---\n\n## 21. Next\n\nDag";
test("cue stays out of spoken words and retains numbered heading", () => {
  expect(cues(script)).toEqual([{ cue: "zoom", value: "1.12", line: 3, anchor: 5, title: "14. Intro" }]);
  expect(parseScript(script).blocks.map(b => b.words)).toEqual(parseScript(script.replace("%% zoom: 1.12 %%","")).blocks.map(b => b.words));
});

test("continuous PCM across pause, restart, voice reset and close", () => {
  const root = mkdtempSync(join(tmpdir(), "sf-test-"));
  try {
    const s = new Session(join(root, "A.md"), script, { wpm: 140 });
    const read = (file: string) => readFileSync(join(s.dir, file));
    s.begin(0, "14. Intro");
    s.audio(new Int16Array(RATE).fill(100));
    expect(read("reference.wav").readUInt32LE(40)).toBe(RATE * 2);
    s.log("pause");
    s.audio(new Int16Array(RATE / 2));
    s.input("prev", "midi", 0);
    s.begin(0, "14. Intro");
    s.input("resetVoice", "key", 0);
    s.begin(0, "14. Intro");
    s.log("observation", {text:"Hallo daar"});
    s.audio(new Int16Array(RATE).fill(-100));
    s.complete(0);
    s.close();
    s.close();
    const wav = read("reference.wav");
    expect(wav.length).toBe(80044);
    expect(wav.readUInt32LE(40)).toBe(80000);
    expect(wav.readInt16LE(44)).toBe(100);
    expect(wav.readInt16LE(80042)).toBe(-100);
    expect(read(".gitignore").toString()).toContain("*.wav");
    expect(JSON.parse(read("takes.json").toString()).map((t:any)=>[t.status,t.start,t.end]))
      .toEqual([["rejected",0,1.5],["complete",1.5,2.5]]);
    expect(JSON.parse(read("transcript.jsonl").toString()).sample).toBe(24000);
  } finally { rmSync(root, {recursive:true}); }
});
