import { describe, expect, test } from "bun:test";
import { isFullscreen, type WindowState } from "../src/fullscreen";

const state = (patch: Partial<WindowState>): WindowState => ({
  bodyFullscreen: false,
  elementFullscreen: false,
  inner: { width: 1024, height: 600 },
  screen: { width: 1920, height: 1080 },
  ...patch,
});

describe("full screen window", () => {
  test("a normal window isn't", () => {
    expect(isFullscreen(state({}))).toBe(false);
  });

  test("Obsidian says so (the green button)", () => {
    expect(isFullscreen(state({ bodyFullscreen: true }))).toBe(true);
  });

  test("F: the prompter itself is full screen", () => {
    expect(isFullscreen(state({ elementFullscreen: true }))).toBe(true);
  });

  test("the window covers its screen, give or take a pixel", () => {
    expect(isFullscreen(state({ inner: { width: 1920, height: 1080 } }))).toBe(true);
    expect(isFullscreen(state({ inner: { width: 1919, height: 1079 } }))).toBe(true);
    // Maximised, but the menu bar and Dock still show: not full screen.
    expect(isFullscreen(state({ inner: { width: 1920, height: 1012 } }))).toBe(false);
  });
});
