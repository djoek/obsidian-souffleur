# Souffleur

*A prompter teleprompter that follows your voice.*

![Souffleur following a Dutch script by voice: words already said are dimmed, the words just heard are blue, the next words are underlined, and a margin note sits beside its line. Red eye-line markers on both sides, a red status light top right, and a status bar with the section timer at the bottom.](docs/prompter.png)

*Following your voice: what you've said dims, what was just heard is blue, the
words you'll say next are underlined. Stage directions sit in the margin; the
red dot means it's listening.*

In the theatre, the souffleur sits out of sight and follows the actors through
the script, ready with the next line. This Obsidian plugin does the same for
video: 
it reads a note straight from your vault and shows it in a
separate window, which you drag to the prompter display (for example an Elgato
Prompter over DisplayLink) and make fullscreen.

## Install

### With BRAT (recommended: updates itself)

1. Install the community plugin **BRAT** (Obsidian42 - BRAT) and enable it.
2. Command palette → **BRAT: Add a beta plugin for testing**.
3. Paste `https://github.com/djoek/obsidian-souffleur` and confirm.
4. Enable **Souffleur** under *Settings → Community plugins*.

BRAT downloads `main.js`, `manifest.json` and `styles.css` from the latest
GitHub release, and checks for updates.

### From source

```bash
cd "<your vault>/.obsidian/plugins"
git clone https://github.com/djoek/obsidian-souffleur souffleur
cd souffleur
bun install
bun run build
```

Then enable **Souffleur** under *Settings → Community plugins*.

### Upgrading from "Teleprompter" (0.4.0 and earlier)

This plugin used to be called Teleprompter, with the id `teleprompter`. That id
belongs to another plugin, so it is now **Souffleur** (`souffleur`), and Obsidian
treats it as a new plugin:

1. Install Souffleur (BRAT or from source, as above) and enable it. On its first
   start it copies your settings from the old plugin and says so.
2. Disable and remove the old **Teleprompter** plugin.
3. If you set a custom voice start command or address: the voice process is now
   `souffleur-voice`, on port 8791. Default values are updated for you.
4. In notes, the settings block is now `souffleur:` instead of `teleprompter:`.
   A top-level `language:` is unchanged.

## Use

1. Open your script note.
2. Command palette → **Souffleur: Open teleprompter for current note**
   (or **…at cursor** to start at the paragraph your cursor is in).
3. A new window opens. Drag it to the prompter display, click in it, press **F**.

| Key | Action |
|---|---|
| Space | Play / pause |
| N | Next section |
| P | Back to the start of this section; press again for the previous one |
| ↑ / ↓ | One line back / forward |
| PageUp / PageDown | Half a screen back / forward |
| + / − | Speed ±10 words per minute (saved) |
| Home / End | First / last section |
| Esc | Pause (also from the main window, when you go back to editing) |
| H | Show/hide the status bar |
| F | Fullscreen on/off, just the prompter (Esc also leaves) |
| V | Voice tracking on/off |
| X or R | Reset voice matching (see below) |
| D | Diagnostics: frame rate, position, window state |
| Mouse wheel | Scroll by hand |

Play/pause, Play, Pause, next, previous, first and last section, faster,
slower, one line down or up, voice tracking on/off and reset voice matching are
also Obsidian commands, so you can give them hotkeys that work from the main
window, or trigger them from a Stream Deck that sends those hotkeys.

The green button (or Ctrl+Cmd+F) makes the prompter's window full screen
instead; Souffleur then hides Obsidian's tab bar and title bar in that window
too. (The macOS menu bar at the top follows *System Settings → Control Centre →
Automatically hide and show the menu bar*.)

If the text doesn't scroll in macOS full screen (the green button), press **D**:
`raf` counts normal animation frames and `timer` counts frames from the
fallback timer. The prompter keeps moving either way; if both counts move but
the text doesn't, please report what the overlay says.

## Pedals, clickers and MIDI

*Settings → Pedals, clickers and MIDI* lists the actions you can give your own
input: play/pause, play, pause, next section, previous section (retake),
first and last section, faster, slower, one line down or up, voice tracking
on/off, and reset voice matching. Separate Play and Pause suit a pedal with two
switches, or a tool that must know the state it leaves the prompter in. Press **Learn**, then the pedal:

- **A key:** foot pedals and presentation clickers act as keyboards. Works
  while the prompter window is active, and replaces that key's built-in action
  (so a clicker's PageDown can mean "next section").
- **MIDI:** Note On, Control Change (a sustain pedal, CC 64, counts once per
  press) or Program Change. Works whichever window is active.

**MIDI device** and **MIDI channel** limit which messages count, for when a
keyboard or pad controller is connected too: choose a device after **Find
devices**, and a channel 1–16 (or all). A device that's unplugged stays
selected. An action can have several inputs; the × removes one. MIDI is only opened
while learning or when a MIDI input is in use, so without MIDI there's no
permission prompt.

## Settings

The settings are grouped by task: **Prompter** (your rig, set once), **Text**,
**Scrolling** (at a set speed or following your voice; settings that don't
apply to the chosen mode are greyed out), **Script**, **Controls** and
**Advanced**. Rarely used parts are folded away. The search box at the top
filters by name and description, and opens folds that match.

## Lifecycle hooks

*Advanced → Lifecycle hooks* (folded away) runs a shell command at a moment,
so you can connect other tools (OBS, a recorder, chapter markers) yourself:
**Open**, **Play**, **Pause**, **Section** (a section starts: scrolled or
jumped into, a retake, or by voice), **Section done** (voice mode: read to its
end), **Direction** (a spoken direction was heard) and **Close**. The command gets:

| Variable | Value |
|---|---|
| `SOUFFLEUR_EVENT` | `open`, `play`, `pause`, `section`, `sectionDone`, `direction`, `close` |
| `SOUFFLEUR_NOTE` | the note's full path on disk |
| `SOUFFLEUR_SECTION` | the section number, from 1 |
| `SOUFFLEUR_SECTION_TITLE` | its heading |
| `SOUFFLEUR_MODE` | `speed` or `voice` |
| `SOUFFLEUR_SECONDS`, `SOUFFLEUR_WPM` | at *Section done*: the run's time and speed |
| `SOUFFLEUR_DIRECTION`, `SOUFFLEUR_ACTION` | at *Direction*: the phrase (as you set it) and the action(s) it ran |

For example, a *Play* hook `obs-cmd recording start`, or a *Section* hook that
appends `$SOUFFLEUR_SECTION_TITLE` with a timestamp to a file for chapter
markers. Commands don't block the prompter; output goes to the developer
console, a failure to a notice. **Test** runs one with sample values. Hooks can
only be set in the plugin settings, never from a note's frontmatter, so a note
someone shares with you can't run commands on your computer.

## Per-note settings (frontmatter)

A note can override any setting in its frontmatter. All of it is optional.

```yaml
---
language: nl          # or lang: — a code (nl, nl-BE) or a name (Nederlands)
souffleur:
  fontSize: 64
  wpm: 150
  flipH: true
  nextColor: "#ffd166"
---
```

The keys under `souffleur:` are the setting names from `src/settings.ts`
(for example `fontFamily`, `lineHeight`, `eyeLine`, `headingPause`,
`stopAtSection`, `rotation`). Wrong names or values are ignored and listed in
a notice. Voice-process settings (command, address, microphone) are
machine-wide and can't be set per note. With a `wpm` in the note, + and −
change the speed for this session only.

## Status light

A dot in the top right corner (as you read it, also when mirrored) shows the
state at a glance, like a camera's tally light:

- **red:** going
- **red ring:** following your voice, waiting for you (after a silence, or at
  the start of a section); it goes on when it hears the script
- **grey pause symbol:** paused by you
- **amber:** voice tracking is on but not ready yet (starting, loading the
  model, or not connected)

It never blinks, so it doesn't pull your eye off the text. *Reading aids →
Status light* switches it off.

## How the note is read

- `---` on its own line starts a **new section** (one video). Frontmatter at the
  top is skipped. Note: a `---` directly under a line of text is also treated
  as a section break here, even though Markdown would normally make that line a
  heading.
- Headings, paragraphs, list items and `>` quotes each get their own **speed
  multiplier**.
- Headings are **labels**, not text you say: they show, but aren't highlighted,
  matched by voice tracking or counted in the timing (their pause stays). Turn
  on *Pacing → Read headings aloud* if you do say them, or per note with
  `souffleur: { speakHeadings: true }`.
- `%% comments %%` and `<!-- comments -->` are **hidden**: use them for
  directions to yourself.
- `**bold**`, `*italic*`, `==highlight==` and `~~strike~~` look the way your
  theme shows them in reading view. Souffleur only sets what makes it a
  prompter: background, text colour, font, size and spacing.
- What is shown but **not spoken** (unspoken headings, margin notes, section
  labels and `---` separators) shares one look: the *Not spoken* colour, in
  italic, so it's clear at a glance what not to say.
  Links show their text; embeds and images are left out; code blocks are skipped.
- Edits to the note show up in the prompter while it is open, and it keeps
  your place.

## How long is each video?

The status bar shows how long you've been in the current section, and how long
it normally takes at your speed: `1:12 · normally 2:05`. The timer counts up
while the prompter plays or listens, and starts again at 0:00 in every section,
also when you press P for a retake. It doesn't count down and doesn't hurry
you: if a section keeps running long, the text needs shortening.

"Normally" uses the same pacing as auto-scroll: your words per minute, the
speed per block type, and the pause at each heading. A note's own `wpm` (in its
frontmatter) counts.

**After a take:** in voice mode, when you've read a section to its end,
Souffleur notes how long it took, at the end of that section:

```markdown
%% run: 2:15 · 128 wpm · 2026-11-28 14:03 %%
%% run: 2:07 · 136 wpm · 2026-11-28 14:20 %%
```

The speed is your actual words per minute in that run, to compare with your
*Speed* setting.

It's timed from the first word heard to the last (starting over, or P, starts
the clock again). *Pacing → Note the last runs* sets how many to keep per
section (0–9, default 1), oldest first; the oldest drops off. Being comments,
they never show in the prompter.

**Said differently** (off by default, *Pacing → Note what you said
differently*): after a read-through, what the speech model heard for that
section is written under the run times, with the differences marked, ready
for editing before take 2:

```markdown
%% said differently (2026-11-28 14:03):
Ik heb een manager maandenlang horen klagen over hoe het proces ==niet goed== liep. Een ruwe ==schatting== werd genoemd en het moest opgelost zijn ~~voor 2026.~~
%%
```

`==…==` is what you said differently (or added), `~~…~~` what you left out.
The next run replaces it; a run that matched the script removes it. The speech
model sometimes mishears a word, which is marked too.

**While writing:** the command **Show section lengths** opens a sidebar with
every section of the note you're editing, its word count and its normal length,
plus the total. Click a section to go to it. It updates as you type and never
changes the note.

## Starting

- **Countdown:** Play shows 3, 2, 1 before the text moves (*Countdown before
  Play*, 0 to switch off). Not in voice mode, where the text waits for you.
- **Smooth start:** the text eases up to speed over a second (*Smooth start*).
- **Keep the screen awake** while playing or listening (on by default).

## Margin notes

Footnotes in your script show in the margin of the prompter, level with the
line they belong to: stage directions, pronunciation, anything you want to
see at that moment.

```markdown
Dat was het voor vandaag.^[glimlach, kort pauzeren]
Ik werk met Nvidia[^nv] kaarten.

[^nv]: en-VID-ee-uh
```

- `^[…]` is an inline note; `[^id]` refers to a `[^id]: …` definition anywhere
  in the note (indented lines continue it). Both are standard Obsidian footnotes.
- Notes aren't spoken: they don't count for the timing and voice tracking
  ignores them. A note on a line of its own (`^[pauze]`) appears at that spot.
- *Margin notes → Position*: **Before sentence** (the side where lines start)
  or **After sentence**, as you read it, also when mirrored. Or *Hidden*.
- Notes stay visible ahead of the eye line, dim with the text you've read, and
  use the *Not spoken* style.
- `%% comments %%` stay completely hidden: notes to yourself while writing.

## Reading aids

All off by default, under *Reading aids* in the settings (and per note in
`souffleur:` frontmatter):

- **Focus band:** keeps a number of lines from the eye line down bright and
  dims the rest.
- **Bold word starts:** the first letters of each word a little bolder.
- **Pause helper:** in voice mode, when the microphone has been silent for a
  few seconds, the spotlight words get a soft background so your eye finds the
  way back. It goes when you speak again.
- **Words per line** (under *Text*): the font size follows the screen width so
  about that many words fit on a line, also after rotating.

## Fonts and spacing

The **Font** setting lists the fonts it finds on your computer. Fonts designed
or often recommended for dyslexic readers are marked ★ and listed first:
OpenDyslexic, Atkinson Hyperlegible, Lexend and Andika (free downloads), and
Verdana, Tahoma, Trebuchet MS and Comic Sans MS (included with macOS).
To install one:

```bash
brew install --cask font-atkinson-hyperlegible-next
```

```bash
brew install --cask font-lexend
```

OpenDyslexic's Homebrew cask is disabled (its download server went away), but
the author's GitHub repository has the font files. This puts the four styles in
your user font folder:

```bash
for f in Regular Bold Italic BoldItalic; do curl -fL -o ~/Library/Fonts/OpenDyslexic-$f.otf "https://github.com/antijingoist/opendyslexic/raw/main/compiled/OpenDyslexic-$f.otf"; done
```

Then reopen the Souffleur settings so the new font is found.

**Letter spacing** and **word spacing** are separate settings; extra spacing
is worth trying with any font.

## How the scrolling is paced

Speed is set in **words per minute**. For the block on the eye line, the
prompter takes "number of words ÷ words per minute" as the time it should take
to pass, and scrolls that block's height in that time. So a short heading
passes quickly and a dense paragraph slowly, at the same speaking pace. On top
of that:

- each block type has a multiplier (*Heading speed ×*, …);
- headings can hold on the eye line for a moment (*Pause at heading*);
- at a section break it can stop and wait for Space (*Stop at section break*).

Jumping (N, P, Home, End) always pauses, so you get a breath before the take.

## Development

```bash
bun install
bun run dev        # the engine in a browser page, with dev/sample.md
bun run watch      # rebuild main.js on every change
bun test           # unit tests (parser, transport, ...)
bun run typecheck
```

How the code is layered, so each thing is done in one place:

- **Controls** (`src/controls.ts`): the list of actions. Every input becomes an
  action and goes through one `dispatch`: the prompter's keys, Obsidian
  commands, learned keys, MIDI.
- **Transport** (`src/transport.ts`): movement, with no DOM. Paused or playing;
  while playing it can hold (speed 0, voice mode). Speed is your wpm × the block
  type × smooth start × steering. Auto-scroll and voice are two policies on it.
  Tested in `test/transport.test.ts` with a fake layout and clock.
- **Events** (`src/events.ts`): what happened (play, pause, hold, resume,
  section, section done, seek, heard, action). The view turns them into
  lifecycle hooks, run notes and messages to the voice process.
- **Prompter** (`src/prompter.ts`): renders the text, highlights, status bar
  and light from the transport's state.

### Releasing

Raise `version` in `manifest.json` (and `package.json`) and push to `main`.
`.github/workflows/release.yml` sees a version without a release, then tests,
builds and publishes a release tagged with that version (no `v`, as Obsidian
and BRAT expect), with `main.js`, `manifest.json` and `styles.css`.

`bun dev/settings/build.ts` builds the real settings page against a small
stand-in for Obsidian's API (`dev/settings/out/index.html`), to check it in a
browser.

`src/parser.ts` (Markdown → blocks and sections) and `src/prompter.ts` (the
scroll engine) don't import Obsidian, so they can be tested and tried outside
of it. `src/view.ts` and `src/main.ts` are the Obsidian glue.

## Voice tracking

Instead of scrolling at a fixed speed, the prompter can follow your voice: it
scrolls to the word you are saying, fades what you have said, and underlines
the current word. Stop talking and it stops; start a retake with P and it
picks you up there.

It needs a small local process (in `voice/`), which uses Parakeet v3 for
speech recognition on Apple Silicon. Nothing leaves your Mac.

1. Install [uv](https://docs.astral.sh/uv/) if you don't have it.
2. *Settings → Souffleur → Voice tracking*: turn on **Enable voice tracking**.
   The plugin starts the process with the **Start command** (it is filled in
   for you). The first start downloads the model, about 2.5 GB. The
   **Speech model** row in the settings shows a progress bar, and the
   prompter's status bar shows the percentage.
3. Allow microphone access when macOS asks.
4. Choose your **Microphone**, and open the prompter.

The microphone is only open while Souffleur listens: while a prompter plays
in voice mode, while it's paused with spoken directions set, and while
**Learn** waits for a direction. Otherwise it's closed, and macOS doesn't show
it in use. Starting to listen opens it again, which takes a moment.

The process stops by itself when Obsidian is gone (it checks every 2 s, so
also after a crash or a quit that skipped unloading plugins). A newly started
process asks an older one on the same port to quit and takes over, so a
leftover process can't block it or keep running old code. Something else on
the port is left alone.

While you speak, three things show where you are, without pinning you to one
word (the recognition is a moment behind; you track the exact word yourself):

- **Heard:** words Souffleur has heard take the *heard* colour for a moment
  (1.5 s by default), then fade to dimmed.
- **Spotlight:** the next words after those (7 by default), where you'll be
  speaking any moment: underlined (keeps italic, bold and highlight colours),
  or in the *Spotlight* colour (*Reading aids → Spotlight style*).
- **Ahead:** the rest in your normal *Text* colour. Set it a little darker than
  the spotlight (for example 90% white, `#e6e6e6`) so the spotlight stands out.

All under *Colours* and *Reading aids*.

**How it follows you.** The text scrolls at your speed (words per minute),
and your voice steers it: when you're ahead of the text it speeds up, when
you're behind it slows down (*Steering*: gentle, medium or firm). If you skip
or repeat a few lines, it glides to where you are. When you're silent for a
moment (*Wait after silence*, 1.5 s), it holds still, so it doesn't run away;
as soon as you speak the script again it goes on. At the end of a section it
moves to the next one and waits for its first words, so the last word of a
section doesn't need to be recognised. **Space** (or Esc, or a pedal) is a
real pause: talking off-camera doesn't resume it.

The status bar shows a level meter and the last words heard, so you can see
that it works.

### Spoken directions

A word or phrase you say works like a pedal or a MIDI note: "cut" pauses,
"again" goes back to the start of the section for a retake. Set them in
*Controls → Spoken directions* (folded away): per action, phrases separated
by commas. Add the ways the speech model hears you, since it may write "cut"
as *cut*, *kat* or *kut*: **Learn** listens for the next thing you say after a
pause and adds what it heard. It matches whatever Parakeet writes down, in
any language.

A phrase only counts when:

- you said it on its own, after a clear pause (about 0.6 s), and it's the last
  thing you said;
- it isn't in your script just ahead (the next 15 words) or just behind, so
  reading "de kat zat op de mat" never pauses;
- it hasn't counted already: one utterance runs its action once.

When one counts, the prompter shows it ("kat → Pause"), and its words are left
out of the matching and out of *said differently*. While voice tracking holds
(after a silence), it's listening, so that's a natural moment for a direction.
When you pause, Souffleur keeps listening for directions only (it doesn't
follow the script), so a spoken "play" works too; with no directions set, a
pause stops recognition altogether, as before.

Parakeet v3 recognises the language from the first things it hears and then
sticks with it. If it picked the wrong one (or stops following for another
reason), press **X** or **R** in the prompter, use the command **Reset voice matching**,
or the **Reset** button in the settings: it forgets what it heard and starts
listening afresh. Your place in the script stays.

The **language** (from the note's frontmatter, or the default in the settings)
tells the matcher how to read numbers: `2026` is matched as *tweeduizend
zesentwintig* in Dutch, *two thousand twenty-six* in English. Parakeet itself
can't be told the language. **Space** pauses and resumes following; while paused, the voice process stops
recognising (no CPU or GPU used), and on resume it starts listening afresh. There is also a command,
**Toggle voice tracking**, for a hotkey.

How it works, how to tune it, and how to test it on your own recording:
[voice/README.md](voice/README.md).

## Recording a session

Open the script and toggle **Settings → Souffleur → Script → Record audio for this script**.
Check the displayed note path. This writes the per-note YAML property shown below.
Reopen the prompter to start capture. Switching off ends an active recording for that script.

```yaml
---
language: nl-BE
recordAudio: true
---
```

The nested setting `souffleur.recordAudio` also works. The top-level key takes precedence.
Omit it or use `false` for rehearsal. Only open trusted notes with this option enabled.
Opening or restoring an opted-in prompter starts microphone capture automatically.
Wait for the red REC timer to advance. Closing the prompter stops the recording.
Space pauses scrolling only. The microphone continues to record pauses and off-script remarks.
To record a fresh session after changing the flag to true, reopen the prompter.

* P or the corresponding MIDI previous/retake action rejects the active attempt and
  returns to the start of this section in recording mode. Outside recording, P retains
  its previous-track behaviour. Use N to move on. Voice movement alone never rejects a take.
* X or R resets recognition, preserving the recording and take. Voice mode starts
  scrolling on a recognised phrase or two consecutive loud level reports. This simple
  fallback can trigger on sustained background noise. Matched words steer the pace.
* For live transcripts enable voice tracking and use the matching Python service.
  For a checkout, set the voice command to
  `uv run --project "/absolute/path/to/obsidian-souffleur/voice" --extra parakeet souffleur-voice serve`.
  The released command may still point to main. An older server provides only
  heard_text events while following. WAV capture works independently of recognition.
* Select the MacBook microphone in Voice settings or set it as the system default.
  Obsidian needs microphone permission separately from the speech service.

Sessions go beside the note in `Recordings/<note stem>/<UTC timestamp>-<suffix>/`.
Each folder ignores *.wav in Git. Its other files, **including recognised asides**, may
be committed by vault sync. Git ignores do not affect non-Git sync or backups.
The 16 kHz 16-bit mono reference costs 1.92 MB/min. Its header is checkpointed
about once a second. If interrupted, use events.jsonl to recover unfinished notes.

### Production cues

Place standalone Obsidian comments immediately before the paragraph they affect.

```markdown
%% zoom: 1.12 %%

Hier begint de uitleg.

%% reset %%
%% pause: 0.6 %%

Wat zou jij doen?
```

Supported names are zoom, reset, pause, emphasis, overlay, text, marker, background
and cover. The comments stay out of speech. They describe future editing decisions
and do not control playback. See [production handoff](docs/production-handoff.md).
