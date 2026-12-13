import { Buffer } from "buffer";
import * as fs from "fs";
import * as path from "path";
import { parseScript } from "./parser";

import { RATE } from "./rate";
export { RATE };

export function header(samples: number): Buffer {
  const b = Buffer.alloc(44);
  b.write("RIFF");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24);
  b.writeUInt32LE(RATE * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

// Cue lines are ordinary Obsidian comments. Anchor each to the next spoken
// paragraph, retaining line numbers for offline alignment after paraphrasing.
export function cues(text: string) {
  const script = parseScript(text);
  return text.split(/\r?\n/).flatMap((line, i) => {
    const m = /^\s*%%\s*(zoom|reset|pause|emphasis|overlay|text|marker|background|cover)\s*(?::\s*(.*?))?\s*%%\s*$/.exec(line);
    if (!m) return [];
    const block = script.blocks.find(b => b.line > i && (b.words || b.type === "separator"));
    const next = block?.type === "separator" || block?.type === "heading" ? undefined : block;
    return [{ cue: m[1], value: m[2] ?? "", line: i + 1,
      anchor: next ? next.line + 1 : null, title: next ? script.sections[next.section]?.title : null }];
  });
}

type Data = Record<string, unknown>;
type Take = { id: number; section: number; title: string; start: number; end?: number;
  status: "incomplete" | "complete" | "rejected" };

export class Session {
  readonly dir: string;
  private fd: number;
  private samples = 0;
  private started = performance.now();
  private takes: Take[] = [];
  private active?: Take;
  private closed = false;
  private lastHeader = 0;

  constructor(file: string, text: string, settings: Data) {
    const root = path.join(path.dirname(file), "Recordings", path.basename(file, path.extname(file)));
    fs.mkdirSync(root, { recursive: true });
    const date = new Date();
    this.dir = fs.mkdtempSync(path.join(root, date.toISOString().replace(/:/g, "-") + "-"));
    this.save(".gitignore", "*.wav\n");
    this.save("script.md", text);
    this.save("session.json", { version: 1, started: date.toISOString(), note: path.basename(file),
      rate: RATE, settings, cues: cues(text), sections: parseScript(text).sections.map(s => s.title) });
    this.fd = fs.openSync(path.join(this.dir, "reference.wav"), "wx");
    try {
      this.write(header(0), 0);
      this.log("opened");
    } catch (e) { fs.closeSync(this.fd); throw e; }
  }

  private save(name: string, data: unknown) {
    fs.writeFileSync(path.join(this.dir, name), typeof data === "string" ? data : JSON.stringify(data, null, 2));
  }

  private write(data: Buffer, at: number) {
    for (let i = 0; i < data.length;) {
      const n = fs.writeSync(this.fd, data, i, data.length - i, at + i);
      if (!n) throw Error("No space for recording");
      i += n;
    }
  }

  audio(pcm: Int16Array) {
    if (this.closed) return;
    this.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44 + 2 * this.samples);
    this.samples += pcm.length;
    if (this.samples - this.lastHeader >= RATE) {
      this.write(header(this.samples), 0);
      this.lastHeader = this.samples;
    }
  }

  get seconds() { return this.samples / RATE; }

  log(event: string, fields: Data = {}) {
    if (this.closed) return;
    const row = { ...fields, event, t: (performance.now() - this.started) / 1000, sample: this.samples };
    const file = event === "observation" ? "transcript.jsonl" : "events.jsonl";
    fs.appendFileSync(path.join(this.dir, file), JSON.stringify(row) + "\n");
  }

  input(action: string, source: string, section?: number) {
    this.log("input", { action, source, section });
    if (action === "prev" && source !== "voice") this.finish(true);
    else if (["next", "prev", "first", "last"].includes(action)) this.finish();
  }

  begin(section: number, title: string) {
    if (this.active?.section === section) return;
    this.finish();
    this.active = { id: this.takes.length + 1, section, title, start: this.seconds, status: "incomplete" };
    this.takes.push(this.active);
    this.log("take", { ...this.active });
  }

  complete(section: number) {
    if (this.active?.section === section) {
      this.active.status = "complete";
      this.active.end = this.seconds;
      this.log("complete", { id: this.active.id });
    }
  }

  finish(reject = false) {
    const a = this.active;
    if (!a) return;
    if (reject) a.status = "rejected";
    a.end ??= this.seconds;
    this.log("take_end", { ...a });
    this.active = undefined;
    this.save("takes.json", this.takes);
  }

  close(reason = "closed") {
    if (this.closed) return;
    try {
      this.write(header(this.samples), 0);
      this.finish();
      this.log(reason);
      this.save("takes.json", this.takes);
      const lines = this.takes.map(a =>
        "- " + a.id + " · " + a.title + " · " + a.start.toFixed(2) + "–" +
        a.end?.toFixed(2) + " s · " + a.status);
      this.save("production-notes.md", ["# Production notes", "",
        "Provisional times in reference.wav. Verify against camera audio.", "", ...lines, ""].join("\n"));
    } finally { this.closed = true; fs.closeSync(this.fd); }
  }
}
