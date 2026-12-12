"""WebSocket server the Obsidian plugin connects to.

Messages are JSON objects with a "type".

Plugin → server
  {"type": "script", "words": [...], "word": n, "language": "nl" | null,
   "sections": [n, ...]}                          the words, as numbered on screen, and
                                                  the word each section starts at
  {"type": "seek", "word": n}                     you jumped (N, P, Home, ...)
  {"type": "devices"}                             list microphones
  {"type": "device", "name": "..." | null}        switch microphone (null = default)
  {"type": "reset"}                               forget what was heard, start recognition
                                                  afresh (Parakeet re-detects the language)
  {"type": "listen", "on": bool, "follow": bool}  pause (Space) stops recognition; resuming
                                                  starts it afresh. follow false: listen for
                                                  directions only (paused, with directions set)
  {"type": "directions", "phrases": [...]}        spoken directions to listen for
  {"type": "learn", "on": bool}                   learn a direction: the next thing you say
                                                  after a pause, answered with "learned"
  {"type": "quit"}                                stop this process (a newer one takes over)
  {"type": "said", "section": n, "from": a, "to": b}
                                                  how what you said differs from words a..b

Server → plugin
  {"type": "status", "state": "downloading"|"loading"|"ready"|"error", "device": ...,
   "model": ..., "error": ..., "progress": {"done": bytes, "total": bytes} | null}
  {"type": "devices", "devices": [{"name": ..., "default": bool}], "current": ...}
  {"type": "position", "word": n}                 you are saying word n
  {"type": "heard", "text": "..."}                the last words the model heard
  {"type": "observation", "stream": n, "text": "...", "words": [...]}
                                                  raw hypotheses if listen.observe is true
  {"type": "level", "rms": 0..1}                  microphone level, for a meter
  {"type": "said", "section": n, "heard": "..." | null, "marked": "..." | null,
   "changes": [{"script": ..., "said": ...}] | null}
                                                  null: the section wasn't found in what was heard
  {"type": "direction", "phrase": "...", "heard": "..."}
                                                  a direction was spoken (phrase as configured)
  {"type": "learned", "text": "..."}              learn mode: what you said
"""

import asyncio
import contextlib
import json
import logging
import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from typing import TYPE_CHECKING, Any

import numpy as np
from websockets.asyncio.client import connect
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed, WebSocketException

from souffleur_voice.aligner import Aligner
from souffleur_voice.asr import Recognizer
from souffleur_voice.directions import Directions, Hit, Word, without

if TYPE_CHECKING:
    from souffleur_voice.audio import Microphone
from souffleur_voice.normalize import normalize_text
from souffleur_voice.said import section_said

log = logging.getLogger("souffleur_voice")
TICK = 0.25  # seconds between recognition steps
QUIET_RMS = 0.01  # below this a tick counts as silence (learn mode)
LEARN_QUIET_TICKS = 3  # this much silence after you spoke ends learning
PARENT_CHECK = 2.0  # seconds between checks that Obsidian is still running


class VoiceServer:
    def __init__(
        self,
        make_recognizer: Callable[[str], Recognizer],
        model: str,
        device: str | None,
        lang: str = "nl",
        prepare: Callable[[str, Callable[[int, int], None]], None] | None = None,
    ) -> None:
        self.make_recognizer = make_recognizer
        self.prepare = prepare  # (model id, on_progress): fetch the model files
        self.model_id = model
        self._model_lock = asyncio.Lock()
        # Language of the current script (None: let the model decide). `lang`
        # is the fallback for spelling out numbers.
        self.language: str | None = None
        self._latest: tuple[int, int] | None = None
        self._progress_changed = asyncio.Event()
        self.progress: tuple[int, int] | None = None
        self.device_name = device
        self.lang = lang
        self.recognizer: Recognizer | None = None
        self.mic: Microphone | None = None
        self.aligner: Aligner | None = None
        self.client: ServerConnection | None = None
        self.state = "loading"
        self.error: str | None = None
        self.last_heard = ""
        # Whether to listen, as the plugin says (playing, or listening for
        # directions). The microphone is only open while listening or learning
        # (sync_mic), so macOS shows it in use only then. Off until a prompter
        # says otherwise.
        # its audio is dropped and the model does nothing.
        self.listening = False
        # Paused, with directions set: listen for directions only, don't follow.
        self.follow = True
        self.observe = False
        self.stream_id = 0
        self.observed = ""
        self.directions = Directions(lang=lang)
        # Directions heard since recognition restarted (their words are kept
        # out of the matching), and their text this session (kept out of
        # "said differently").
        self.hits: list[Hit] = []
        self.spoken: list[str] = []
        self.learning = False
        self.quiet_ticks = 0
        # Set to stop the process: a "quit" message, or Obsidian is gone.
        self.stopping = asyncio.Event()
        # One thread for all model work.
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="asr")

    # ── plumbing ─────────────────────────────────────────────────────────

    async def run_in_worker(self, fn, *args):  # noqa: ANN001, ANN002
        return await asyncio.get_running_loop().run_in_executor(self.worker, fn, *args)

    async def send(self, **msg: Any) -> None:
        if self.client is None:
            return
        try:
            await self.client.send(json.dumps(msg))
        except ConnectionClosed:
            self.client = None

    async def send_status(self) -> None:
        await self.send(**self.status())

    def status(self) -> dict[str, Any]:
        return dict(
            type="status",
            state=self.state,
            device=self.mic.name if self.mic else self.device_name,
            model=self.model_id,
            error=self.error,
            progress=(
                {"done": self.progress[0], "total": self.progress[1]}
                if self.state == "downloading" and self.progress
                else None
            ),
        )

    def open_mic(self, name: str | None) -> None:
        from souffleur_voice.audio import Microphone  # loads PortAudio

        if self.mic:
            self.mic.close()
            self.mic = None
        self.mic = Microphone(name)
        self.mic.start()
        self.device_name = name
        log.info("Listening on %s (%d Hz)", self.mic.name, self.mic.rate)

    # ── lifecycle ────────────────────────────────────────────────────────

    def _on_progress(self, done: int, total: int) -> None:
        """Called on the worker thread while downloading.

        It stores the numbers directly (replacing a tuple is atomic in Python)
        and only *wakes* the event loop. Callbacks queued from this thread can
        be handled after the download has already returned, so nothing may
        depend on them arriving in time: `_download` reads `_latest` itself.
        """
        if total > 1:  # (1, 1) means "was already cached"
            self._latest = (done, total)
            self.loop.call_soon_threadsafe(self._progress_changed.set)

    def latest_progress(self) -> tuple[int, int] | None:
        """What the worker thread last reported (it writes `_latest`)."""
        return self._latest

    async def _report_progress(self) -> None:
        """While downloading: send the latest progress, at most 4× a second."""
        while True:
            await self._progress_changed.wait()
            self._progress_changed.clear()
            if self._latest:
                self.state, self.progress = "downloading", self._latest
                await self.send_status()
            await asyncio.sleep(0.25)

    def close_mic(self) -> None:
        if self.mic:
            self.mic.close()
            self.mic = None
            log.info("Microphone closed")

    async def sync_mic(self) -> None:
        """Open the microphone only while it's needed: listening (playing, or
        directions while paused) or learning, with a prompter connected.
        A microphone problem is reported, and doesn't stop anything else."""
        want = (self.listening or self.learning) and self.client is not None
        if want and self.mic is None:
            try:
                self.open_mic(self.device_name)
                self.error = None
                if self.recognizer:
                    self.state = "ready"
            except Exception as e:
                self.state, self.error = "error", f"Microphone: {e}"
                log.warning("Could not open microphone: %s", e)
            await self.send_status()
        elif not want and self.mic is not None:
            self.close_mic()

    async def start(self) -> None:
        self.loop = asyncio.get_running_loop()
        await self.load_model(self.model_id)

    async def _download(self, model_id: str) -> None:
        assert self.prepare is not None
        self._latest = None
        self._progress_changed = asyncio.Event()
        reporter = asyncio.create_task(self._report_progress())
        try:
            await self.run_in_worker(self.prepare, model_id, self._on_progress)
        finally:
            reporter.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reporter
        latest = self.latest_progress()  # written by the worker thread meanwhile
        if latest:  # it really downloaded: end on a full bar
            total = latest[1]
            self.state, self.progress = "downloading", (total, total)
            await self.send_status()

    async def load_model(self, model_id: str) -> None:
        """Download (with progress) and load a model; replaces the current one."""
        async with self._model_lock:
            self.model_id = model_id
            self.recognizer = None  # listening pauses while switching
            self.progress = None
            try:
                if self.prepare:
                    await self._download(model_id)
                self.state = "loading"
                await self.send_status()
                log.info("Loading %s ...", model_id)
                recognizer = await self.run_in_worker(self.make_recognizer, model_id)
                await self.run_in_worker(recognizer.set_language, self.language)
                self.recognizer = recognizer
                self.state = "ready"
                log.info("Ready: %s", model_id)
            except Exception as e:  # report to the plugin instead of dying
                self.state, self.error = "error", str(e)
                log.exception("Loading %s failed", model_id)
            await self.send_status()

    async def listen(self) -> None:
        while True:
            await asyncio.sleep(TICK)
            if not self.mic:
                continue
            audio = self.mic.read()
            if audio.size == 0 or not (self.listening or self.learning):
                continue
            rms = float(np.sqrt(np.mean(audio**2)))
            await self.send(type="level", rms=round(rms, 4))
            recognizer = self.recognizer
            if recognizer is None or self.client is None:
                continue
            try:
                stream_id = self.stream_id
                words, timed = await self.run_in_worker(self._recognize, recognizer, audio)
            except Exception:
                log.exception("Recognition failed; continuing")
                continue
            if self.learning:
                await self._learn_step(timed, rms)
                continue
            if stream_id != self.stream_id:
                continue  # a seek/reset happened during inference
            text = " ".join(words)
            if self.observe and text != self.observed:
                self.observed = text
                await self.send(
                    type="observation", text=text, stream=stream_id,
                    words=[dict(text=w.text, start=w.start, end=w.end) for w in timed[-12:]],
                )
            await self._check_direction(timed)
            if not self.follow:
                continue
            aligner = self.aligner
            if aligner is None:
                continue
            if self.hits and timed:
                # Directions aren't script: leave their words out.
                words = [w.text for w in without(timed, self.hits)][-len(words) :] if words else []
            heard = " ".join(words)
            if heard != self.last_heard:
                self.last_heard = heard
                await self.send(type="heard", text=heard)
            moved = aligner.update(normalize_text(heard, aligner.lang))
            if moved is not None:
                await self.send(type="position", word=moved)

    @staticmethod
    def _recognize(recognizer: Recognizer, audio: np.ndarray) -> tuple[list[str], list[Word]]:
        words = recognizer.feed(audio)
        recent = getattr(recognizer, "recent", None)
        return words, (recent() if recent else [])

    def _script_near(self) -> list[str]:
        """The normalized script words around where you are: a direction can't be these."""
        a = self.aligner
        if a is None:
            return []
        d = self.directions
        return a.tokens[max(0, a.pos - d.behind) : a.pos + d.ahead]

    async def _check_direction(self, timed: list[Word]) -> None:
        hit = self.directions.check(timed, self._script_near())
        if hit is None:
            return
        log.info("Direction: %r (heard %r)", hit.phrase, hit.heard)
        self.hits = [*self.hits[-20:], hit]
        self.spoken = [*self.spoken[-50:], hit.heard]
        await self.send(type="direction", phrase=hit.phrase, heard=hit.heard)

    async def _learn_step(self, timed: list[Word], rms: float) -> None:
        """Learn mode: once you've said something and then been quiet, send it."""
        self.quiet_ticks = self.quiet_ticks + 1 if rms < QUIET_RMS else 0
        if not timed or self.quiet_ticks < LEARN_QUIET_TICKS:
            return
        # The last utterance: the words after the last clear pause, at most 4.
        start = 0
        for i in range(1, len(timed)):
            if timed[i].start - timed[i - 1].end >= self.directions.pause:
                start = i
        text = " ".join(w.text for w in timed[start:][-4:])
        log.info("Learned %r", text)
        self.learning = False
        await self.send(type="learned", text=text)
        await self.reset_recognizer()
        await self.sync_mic()

    # ── messages ─────────────────────────────────────────────────────────

    async def handle(self, ws: ServerConnection) -> None:
        # Only one prompter at a time; a new connection takes over.
        self.client = ws
        log.info("Prompter connected")
        await self.send_status()
        try:
            async for raw in ws:
                await self.on_message(json.loads(raw))
        except ConnectionClosed:
            pass
        finally:
            if self.client is ws:
                self.client = None
                self.listening = self.learning = self.observe = False
                self.close_mic()
                log.info("Prompter disconnected")

    async def on_message(self, msg: dict[str, Any]) -> None:
        match msg.get("type"):
            case "script":
                language = msg.get("language") or None
                self.aligner = Aligner(
                    msg["words"],
                    lang=language or self.lang,
                    sections=[int(n) for n in msg.get("sections") or []],
                )
                self.aligner.seek(int(msg.get("word", 0)))
                if language != self.language:
                    self.language = language
                    if self.recognizer:
                        await self.run_in_worker(self.recognizer.set_language, language)
                await self.reset_recognizer()
                log.info("Script: %d words, language %s", len(msg["words"]), language or "auto")
            case "seek" if self.aligner:
                self.aligner.seek(int(msg["word"]))
                await self.reset_recognizer()
            case "listen":
                on = bool(msg.get("on", True))
                follow = on and bool(msg.get("follow", True))
                self.observe = on and bool(msg.get("observe", False))
                if follow and not (self.listening and self.follow):
                    await self.reset_recognizer()  # nothing from the pause is matched
                if (on, follow) != (self.listening, self.follow):
                    log.info(
                        "Listening %s",
                        "on" if follow else "for directions only" if on else "paused",
                    )
                self.listening, self.follow = on, follow
                await self.sync_mic()
            case "directions":
                phrases = [str(p) for p in msg.get("phrases") or [] if str(p).strip()]
                self.directions.set_phrases(phrases)
                log.info("Directions: %s", ", ".join(phrases) or "none")
            case "quit":
                log.info("Asked to quit (a newer voice process is starting)")
                self.stopping.set()
            case "learn":
                self.learning = bool(msg.get("on", True))
                self.quiet_ticks = 0
                await self.reset_recognizer()
                await self.sync_mic()
            case "said" if self.aligner and self.recognizer:
                a, b = int(msg.get("from", 0)), int(msg.get("to", 0))
                transcript = await self.run_in_worker(self.recognizer.said)
                # Directions you gave aren't part of what you said.
                for heard in reversed(self.spoken):
                    at = transcript.rfind(heard)
                    if at >= 0:
                        transcript = transcript[:at] + transcript[at + len(heard) :]
                found = section_said(list(self.aligner.words[a:b]), transcript, self.aligner.lang)
                await self.send(
                    type="said",
                    section=msg.get("section"),
                    heard=None if found is None else found.heard,
                    marked=None if found is None else found.marked,
                    changes=None if found is None else [asdict(c) for c in found.changes],
                )
            case "reset":
                # Your place in the script stays; only what was heard is dropped.
                log.info("Reset requested: restarting recognition")
                await self.reset_recognizer()
            case "devices":
                from souffleur_voice.audio import input_devices

                await self.send(
                    type="devices",
                    devices=[asdict(d) for d in input_devices()],
                    current=self.mic.name if self.mic else None,
                )
            case "device":
                # Remembered; opened now only if the microphone is in use.
                self.device_name = msg.get("name") or None
                if self.mic:
                    try:
                        self.open_mic(self.device_name)
                        self.error = None
                    except Exception as e:
                        self.mic = None
                        self.error = str(e)
                        log.warning("Could not open %r: %s", self.device_name, e)
                await self.send_status()
            case other:
                log.debug("Ignored message %r", other)

    async def reset_recognizer(self) -> None:
        """After a jump, old heard words would pull us back: forget them."""
        self.stream_id += 1
        self.observed = ""
        self.last_heard = ""
        self.directions.reset()  # times start over
        self.hits = []
        if self.mic:
            self.mic.read()  # drop audio from before the jump
        if self.recognizer:
            await self.run_in_worker(self.recognizer.reset)


def alive(pid: int) -> bool:
    """Does process `pid` exist? (Signal 0 checks without sending anything.)"""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # exists, owned by someone else
    return True


async def watch_parent(server: VoiceServer, pid: int) -> None:
    """Stop when the process that started us (Obsidian) is gone, also when it
    quit without stopping us, or crashed."""
    while not server.stopping.is_set():
        await asyncio.sleep(PARENT_CHECK)
        if not alive(pid):
            log.info("Obsidian (process %d) is gone: stopping", pid)
            server.stopping.set()


async def replace_old(host: str, port: int, wait: float = 5.0) -> bool:
    """If an older souffleur-voice holds the port, ask it to quit and wait
    until the port is free. Anything else on the port is left alone.
    Returns True if one was replaced."""
    url = f"ws://{host}:{port}"
    try:
        async with connect(url, open_timeout=1) as ws:
            first = json.loads(await asyncio.wait_for(ws.recv(), timeout=1))
            if not isinstance(first, dict) or first.get("type") != "status":
                return False  # not ours
            await ws.send(json.dumps({"type": "quit"}))
    except (OSError, TimeoutError, WebSocketException, ValueError):
        return False  # nothing there, or not ours
    deadline = asyncio.get_running_loop().time() + wait
    while asyncio.get_running_loop().time() < deadline:
        await asyncio.sleep(0.2)
        try:
            async with connect(url, open_timeout=0.5):
                pass
        except (OSError, TimeoutError):
            log.info("Replaced an older voice process on %s", url)
            return True
        except WebSocketException:
            continue  # something answers, but oddly: keep waiting
    log.warning("The older voice process on %s didn't stop", url)
    return True


async def serve_forever(
    server: VoiceServer, host: str, port: int, parent_pid: int | None = None
) -> None:
    await replace_old(host, port)
    async with serve(server.handle, host, port):
        log.info("Waiting for the prompter on ws://%s:%d", host, port)
        tasks = [asyncio.create_task(server.start()), asyncio.create_task(server.listen())]
        if parent_pid:
            tasks.append(asyncio.create_task(watch_parent(server, parent_pid)))
        await server.stopping.wait()
        for t in tasks:
            t.cancel()
        if server.mic:
            server.mic.close()
        # A model download may still be running in the worker: don't wait for it.
        server.worker.shutdown(wait=False, cancel_futures=True)
