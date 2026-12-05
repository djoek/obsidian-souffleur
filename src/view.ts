import {
  FileSystemAdapter,
  ItemView,
  Notice,
  TFile,
  debounce,
  type ViewStateResult,
  type WorkspaceLeaf,
} from "obsidian";
import { PLUGIN_ACTIONS, actionName, type Action } from "./controls";
import { noteOverrides, type NoteOverrides } from "./frontmatter";
import { isFullscreen, windowState } from "./fullscreen";
import type { HookContext, HookEvent } from "./hooks";
import type SouffleurPlugin from "./main";
import { formatDuration } from "./pacing";
import { blockAtLine, parseScript, type Script } from "./parser";
import { Prompter } from "./prompter";
import { addRun, setSaid } from "./runlog";
import type { PrompterSettings } from "./settings";

export const VIEW_TYPE = "souffleur";

interface State {
  file?: string;
  /** Source line to start at (from the editor cursor). */
  line?: number;
}

export class PrompterView extends ItemView {
  prompter: Prompter | null = null;
  private filePath: string | null = null;
  private script: Script | null = null;
  private overrides: NoteOverrides = { settings: {}, language: null, problems: [] };
  private shownProblems = "";

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: SouffleurPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    const name = this.filePath?.split("/").pop()?.replace(/\.md$/, "");
    return name ? `Souffleur: ${name}` : "Souffleur";
  }

  getIcon(): string {
    return "scroll-text";
  }

  /** Plugin settings with this note's frontmatter overrides on top. */
  settings(): PrompterSettings {
    return { ...this.plugin.settings, ...this.overrides.settings };
  }

  /** The script's language: the note's, else the plugin default, else null. */
  language(): string | null {
    return this.overrides.language ?? (this.plugin.settings.language || null);
  }

  /** Re-apply settings after the plugin settings or the frontmatter changed. */
  refreshSettings(): void {
    this.prompter?.applySettings(this.settings());
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    const p = new Prompter(this.contentEl, this.settings());
    this.prompter = p;
    // What happens in the prompter, to the rest of the world.
    const e = p.events;
    e.on("wpm", (wpm) => {
      // A note that sets its own speed keeps +/− to this session.
      if (this.overrides.settings.wpm === undefined) void this.plugin.updateSettings({ wpm }, false);
    });
    e.on("script", ({ words, word, sections }) =>
      this.plugin.voice?.sendScript(words, word, this.language(), sections),
    );
    e.on("seek", (word) => this.plugin.voice?.seek(word));
    e.on("play", () => {
      this.plugin.syncListening();
      this.hook("play");
    });
    e.on("pause", () => {
      this.plugin.syncListening();
      this.hook("pause");
    });
    e.on("section", (section) => this.hook("section", { section }));
    e.on("sectionDone", ({ section, seconds, words }) => {
      void this.noteRun(section, seconds, words);
      this.hook("sectionDone", { section, seconds, wpm: seconds > 0 ? (words / seconds) * 60 : 0 });
    });
    this.plugin.syncVoice(this);

    // Keys go to whichever window this view lives in (the popout).
    this.registerDomEvent(
      this.contentEl.win,
      "keydown",
      (e: KeyboardEvent) => {
        if (this.app.workspace.getActiveViewOfType(PrompterView) !== this) return;
        const t = e.target as HTMLElement | null;
        if (t?.isContentEditable || t?.tagName === "INPUT" || t?.tagName === "TEXTAREA") return;
        if (this.plugin.handleKey(e, this)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { capture: true },
    );

    // Full screen by the window (the green button): hide Obsidian's tab bar
    // and title bar there too, as F does. Only in a prompter's own window;
    // the main window keeps its tabs.
    const win = this.contentEl.win;
    this.registerDomEvent(win, "resize", this.syncChrome);
    this.registerDomEvent(win.document, "fullscreenchange", this.syncChrome);
    this.syncChrome();

    // Live reload: edit the note in the main window, the prompter follows.
    // "changed" fires once Obsidian has re-read the note's frontmatter;
    // reading on "modify" could still see the old frontmatter.
    const reload = debounce(() => void this.loadScript(true), 300, true);
    this.registerEvent(
      this.app.metadataCache.on("changed", (f) => {
        if (f.path === this.filePath) reload();
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (oldPath === this.filePath) {
          this.filePath = f.path;
        }
      }),
    );
  }

  /**
   * A spoken direction: run its actions here (the plugin ran its own, like
   * voice tracking on/off), say so on screen, and run the Direction hook.
   */
  direction(phrase: string, heard: string, actions: Action[]): void {
    const p = this.prompter;
    if (!p) return;
    for (const a of actions) if (!PLUGIN_ACTIONS.has(a)) this.plugin.dispatch(a, "voice", this);
    p.toast(`${heard.replace(/[.,!?;:]+$/, "")} → ${actions.map(actionName).join(", ")}`);
    this.hook("direction", { direction: phrase, action: actions.join(",") });
  }

  /** Run a lifecycle hook with this prompter's note and section. */
  private hook(event: HookEvent, extra: Partial<HookContext> = {}): void {
    const p = this.prompter;
    const section = extra.section ?? p?.section ?? -1;
    const adapter = this.app.vault.adapter;
    const note =
      this.filePath && adapter instanceof FileSystemAdapter
        ? adapter.getFullPath(this.filePath)
        : (this.filePath ?? "");
    this.plugin.runHook(event, {
      note,
      section,
      sectionTitle: p?.sectionTitle(section) ?? "",
      mode: p?.voiceMode ? "voice" : "speed",
      ...extra,
    });
  }

  /** Hide Obsidian's bars while this prompter's own window is full screen. */
  private syncChrome = (): void => {
    const win = this.contentEl.win;
    const own = win !== window; // a popout, not the main window
    win.document.body.classList.toggle("sf-chromeless", own && isFullscreen(windowState(win)));
  };

  async onClose(): Promise<void> {
    this.contentEl.win.document.body.classList.remove("sf-chromeless");
    this.hook("close");
    this.prompter?.destroy();
    this.prompter = null;
    // The last prompter closed: stop listening (the microphone closes).
    window.setTimeout(() => this.plugin.syncListening(), 0);
  }

  getState(): Record<string, unknown> {
    return { file: this.filePath };
  }

  async setState(state: State, result: ViewStateResult): Promise<void> {
    const opened = !!state.file && state.file !== this.filePath;
    if (state.file) this.filePath = state.file;
    await this.loadScript(false);
    if (opened) this.hook("open");
    if (this.script && state.line !== undefined) {
      this.prompter?.goToBlock(blockAtLine(this.script, state.line), false);
    }
    await super.setState(state, result);
  }

  private async loadScript(keepPlace: boolean): Promise<void> {
    if (!this.filePath || !this.prompter) return;
    const file = this.app.vault.getAbstractFileByPath(this.filePath);
    if (!(file instanceof TFile)) return;

    // Frontmatter first: the language travels with the script below.
    this.overrides = noteOverrides(this.app.metadataCache.getFileCache(file)?.frontmatter);
    this.reportProblems();
    this.refreshSettings();

    this.script = parseScript(await this.app.vault.cachedRead(file));
    this.prompter.setScript(this.script, keepPlace);
  }

  /** Write the section's "last run" comment into the note. */
  private async noteRun(section: number, seconds: number, words: number): Promise<void> {
    const { runsToKeep: keep, noteSaid } = this.settings();
    if ((keep < 1 && !noteSaid) || !this.filePath) return;
    const file = this.app.vault.getAbstractFileByPath(this.filePath);
    if (!(file instanceof TFile)) return;
    const when = new Date();
    if (keep >= 1) {
      await this.app.vault.process(file, (text) => addRun(text, section, seconds, when, keep, words));
      this.prompter?.toast(`Section ${section + 1}: ${formatDuration(seconds)}`);
    }
    if (noteSaid) {
      // Wait a moment: the last words are still being recognised.
      await new Promise((r) => window.setTimeout(r, 1500));
      const [from, to] = this.prompter?.sectionRange(section) ?? [0, 0];
      const said = await this.plugin.voice?.said(section, from, to);
      if (said) await this.app.vault.process(file, (text) => setSaid(text, section, said, when));
    }
  }

  /** Say once (per distinct set) which frontmatter keys were ignored. */
  private reportProblems(): void {
    const text = this.overrides.problems.join("\n");
    if (text && text !== this.shownProblems) {
      new Notice(`Souffleur ignored some frontmatter:\n${text}`, 10_000);
    }
    this.shownProblems = text;
  }
}
