// Full screen by the window, not by the prompter.
//
// F in the prompter makes just the text full screen. The green button (or
// Ctrl+Cmd+F) makes the whole window full screen instead, and Obsidian keeps
// drawing its tab bar and title bar in it. When a prompter window is full
// screen either way, the view hides those (body class `sf-chromeless`).

export interface WindowState {
  /** Obsidian marks a full-screen window's body with `is-fullscreen`. */
  bodyFullscreen: boolean;
  /** An element is full screen (F). */
  elementFullscreen: boolean;
  inner: { width: number; height: number };
  screen: { width: number; height: number };
}

/**
 * Is this window full screen? Obsidian's body class when it's there; else
 * the window covering its whole screen (1 px of slack for rounding on
 * scaled displays).
 */
export function isFullscreen(w: WindowState): boolean {
  return (
    w.bodyFullscreen ||
    w.elementFullscreen ||
    (w.inner.width >= w.screen.width - 1 && w.inner.height >= w.screen.height - 1)
  );
}

export function windowState(win: Window): WindowState {
  const doc = win.document;
  return {
    bodyFullscreen: doc.body.classList.contains("is-fullscreen"),
    elementFullscreen: !!doc.fullscreenElement,
    inner: { width: win.innerWidth, height: win.innerHeight },
    screen: { width: win.screen.width, height: win.screen.height },
  };
}
