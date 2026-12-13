// Exercise the shipped CommonJS bundle. Source tests cannot detect browser
// builds that replace Node's filesystem module with a stub.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const source = fs.readFileSync(process.argv[2] || "main.js", "utf8");
const obsidian = { ItemView: class {}, Plugin: class {}, PluginSettingTab: class {} };
const load = new Function("require", "module", source + "\nreturn Session;");
const Session = load(id => id === "obsidian" ? obsidian : require(id), { exports: {} });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "souffleur-bundle-"));
try {
  const session = new Session(path.join(dir, "Script.md"), "## 5. Test\n\nHallo", {});
  session.audio(new Int16Array(16000).fill(123));
  session.close();
  const wav = fs.readFileSync(path.join(session.dir, "reference.wav"));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 32000);
  assert.equal(wav.readInt16LE(44), 123);
  assert.equal(wav.length, 32044);
  console.log("Bundled session created, WAV written and finalised.");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
