import { describe, expect, test } from "bun:test";
import { ACTIONS, keyAction } from "../src/controls";

const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
  keyAction({ key: k, metaKey: false, ctrlKey: false, altKey: false, ...mods });

describe("controls", () => {
  test("built-in keys map to actions", () => {
    expect(key(" ")).toEqual({ action: "toggle", consume: true });
    expect(key("N")?.action).toBe("next");
    expect(key("=")?.action).toBe("faster");
    expect(key("x")?.action).toBe("resetVoice");
    expect(key("R")?.action).toBe("resetVoice");
    expect(key("n", { metaKey: true })).toBeNull(); // Obsidian's shortcuts stay theirs
  });

  test("Escape pauses and still does its usual job", () => {
    expect(key("Escape")).toEqual({ action: "pause", consume: false });
  });

  test("no key is bound twice; command ids are unique and the old ones kept", () => {
    const keys = ACTIONS.flatMap((a) => a.keys);
    expect(new Set(keys).size).toBe(keys.length);
    const commands = ACTIONS.flatMap((a) => (a.command ? [a.command] : []));
    expect(new Set(commands).size).toBe(commands.length);
    // Hotkeys people set on 0.20 keep working.
    for (const id of ["toggle", "next-section", "prev-section", "faster", "slower", "toggle-voice", "reset-voice"]) {
      expect(commands).toContain(id);
    }
  });
});
