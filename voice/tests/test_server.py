"""The server loop with a fake microphone, recognizer and prompter."""

import asyncio
import json

import numpy as np
import pytest

from souffleur_voice.directions import Word
from souffleur_voice.server import VoiceServer

WORDS = ["Hallo", "welkom", "bij", "deze", "video", "vandaag", "vertel", "ik", "je", "waarom"]


class FakeMic:
    name = "Fake mic"
    closed = False

    def close(self) -> None:
        self.closed = True

    def read(self) -> np.ndarray:
        return np.full(4000, 0.1, dtype=np.float32)


@pytest.fixture(autouse=True)
def fake_microphone(monkeypatch):
    """Opening the microphone opens a fake one, and counts how often."""
    opened: list[str | None] = []

    def open_mic(self: VoiceServer, name: str | None) -> None:
        opened.append(name)
        self.mic = FakeMic()  # ty: ignore[invalid-assignment]

    monkeypatch.setattr(VoiceServer, "open_mic", open_mic)
    return opened


class FakeRecognizer:
    """'Hears' one more word of the script on every call."""

    name = "fake"

    def __init__(self, model_id: str = "fake") -> None:
        self.n = 0
        self.resets = 0
        self.languages: list[str | None] = []

    def set_language(self, language: str | None) -> None:
        self.languages.append(language)

    def said(self) -> str:
        return "Hallo welkom bij deze clip vandaag vertel ik je waarom"

    def recent(self) -> list[Word]:
        return []

    def feed(self, audio: np.ndarray) -> list[str]:
        self.n += 1
        return WORDS[: self.n][-10:]

    def reset(self) -> None:
        self.resets += 1
        self.n = 0


class FakeClient:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send(self, raw: str) -> None:
        self.sent.append(json.loads(raw))


def test_listen_sends_positions(monkeypatch):
    monkeypatch.setattr("souffleur_voice.server.TICK", 0.001)

    async def scenario() -> list[dict]:
        rec = FakeRecognizer()
        server = VoiceServer(lambda model_id: rec, model="fake", device=None)
        server.mic = FakeMic()  # ty: ignore[invalid-assignment]
        server.recognizer = rec
        server.state = "ready"
        client = FakeClient()
        server.client = client  # ty: ignore[invalid-assignment]
        await server.on_message({"type": "script", "words": WORDS, "word": 0})
        assert rec.resets == 1
        await server.on_message({"type": "listen", "on": True})
        task = asyncio.create_task(server.listen())
        await asyncio.sleep(0.2)
        task.cancel()
        return client.sent

    sent = asyncio.run(scenario())
    positions = [m["word"] for m in sent if m["type"] == "position"]
    assert positions, sent
    assert positions == sorted(positions)
    assert positions[-1] == len(WORDS) - 1
    assert any(m["type"] == "level" for m in sent)
    assert any(m["type"] == "heard" for m in sent)


def test_startup_reports_download_progress(monkeypatch):
    monkeypatch.setattr("souffleur_voice.server.VoiceServer.open_mic", lambda self, name: None)

    def prepare(model_id, on_progress):
        for done in range(0, 1001, 100):
            on_progress(done, 1000)

    async def scenario() -> list[dict]:
        server = VoiceServer(FakeRecognizer, model="fake", device=None, prepare=prepare)
        server.mic = FakeMic()  # ty: ignore[invalid-assignment]
        client = FakeClient()
        server.client = client  # ty: ignore[invalid-assignment]
        await server.start()
        await asyncio.sleep(0.05)  # let scheduled sends run
        return [m for m in client.sent if m["type"] == "status"]

    statuses = asyncio.run(scenario())
    states = [s["state"] for s in statuses]
    # Every "downloading" message comes before "loading", then "ready".
    assert states[-2:] == ["loading", "ready"]
    assert set(states[:-2]) == {"downloading"}
    progress = [s["progress"]["done"] for s in statuses if s["state"] == "downloading"]
    assert progress == sorted(progress), "bar went backwards"
    assert progress[-1] == 1000, "bar must end full"
    assert all(s["progress"] is None for s in statuses if s["state"] != "downloading")


def test_language_reaches_recognizer_and_aligner():
    async def scenario() -> tuple[FakeRecognizer, VoiceServer]:
        rec = FakeRecognizer()
        server = VoiceServer(lambda model_id: rec, model="fake", device=None)
        server.recognizer = rec
        await server.on_message({"type": "script", "words": WORDS, "language": "fr"})
        await server.on_message({"type": "script", "words": WORDS})  # back to auto
        return rec, server

    rec, server = asyncio.run(scenario())
    assert rec.languages == ["fr", None]
    assert server.aligner is not None and server.aligner.lang == "nl"  # fallback for numbers


def test_reset_keeps_place_and_restarts_recognition():
    async def scenario() -> tuple[FakeRecognizer, VoiceServer]:
        rec = FakeRecognizer()
        server = VoiceServer(lambda model_id: rec, model="fake", device=None)
        server.recognizer = rec
        await server.on_message({"type": "script", "words": WORDS, "word": 4})
        await server.on_message({"type": "reset"})
        return rec, server

    rec, server = asyncio.run(scenario())
    assert rec.resets == 2  # script + reset
    assert server.aligner is not None and server.aligner.word == 4


def test_paused_does_no_recognition(monkeypatch):
    monkeypatch.setattr("souffleur_voice.server.TICK", 0.001)

    async def scenario() -> tuple[FakeRecognizer, list[dict], list[dict]]:
        rec = FakeRecognizer()
        server = VoiceServer(lambda model_id: rec, model="fake", device=None)
        server.mic = FakeMic()  # ty: ignore[invalid-assignment]
        server.recognizer = rec
        server.state = "ready"
        client = FakeClient()
        server.client = client  # ty: ignore[invalid-assignment]
        await server.on_message({"type": "script", "words": WORDS})
        await server.on_message({"type": "listen", "on": False})
        task = asyncio.create_task(server.listen())
        await asyncio.sleep(0.1)
        paused = list(client.sent)
        assert rec.n == 0  # the model wasn't fed while paused
        resets = rec.resets
        await server.on_message({"type": "listen", "on": True})
        assert rec.resets == resets + 1  # fresh start after the pause
        await asyncio.sleep(0.1)
        task.cancel()
        return rec, paused, client.sent

    rec, paused, sent = asyncio.run(scenario())
    assert paused == []  # no level, no words while paused
    assert rec.n > 0 and any(m["type"] == "position" for m in sent)


def test_said_reports_differences():
    async def scenario() -> list[dict]:
        rec = FakeRecognizer()
        server = VoiceServer(lambda model_id: rec, model="fake", device=None)
        server.recognizer = rec
        client = FakeClient()
        server.client = client  # ty: ignore[invalid-assignment]
        await server.on_message({"type": "script", "words": WORDS})
        await server.on_message({"type": "said", "section": 0, "from": 0, "to": len(WORDS)})
        return [m for m in client.sent if m["type"] == "said"]

    (reply,) = asyncio.run(scenario())
    assert reply["changes"] == [{"script": "video", "said": "clip"}]
    assert reply["heard"] == "Hallo welkom bij deze clip vandaag vertel ik je waarom"


class SpeakingRecognizer(FakeRecognizer):
    """Hears a fixed, timed transcript: some script, a pause, then 'Kat.'"""

    def __init__(self, model_id: str = "fake") -> None:
        super().__init__(model_id)
        self.timed = [Word("Hallo", 0.0, 0.3), Word("welkom", 0.4, 0.7), Word("Kat.", 2.0, 2.3)]

    def feed(self, audio: np.ndarray) -> list[str]:
        self.n += 1
        return [w.text for w in self.timed]

    def recent(self) -> list[Word]:
        return list(self.timed)


def run_listening(server: VoiceServer, seconds: float = 0.1) -> None:
    async def go() -> None:
        task = asyncio.create_task(server.listen())
        await asyncio.sleep(seconds)
        task.cancel()

    asyncio.run(go())


def speaking_server(monkeypatch) -> tuple[VoiceServer, SpeakingRecognizer, FakeClient]:
    monkeypatch.setattr("souffleur_voice.server.TICK", 0.001)
    rec = SpeakingRecognizer()
    server = VoiceServer(lambda model_id: rec, model="fake", device=None)
    server.mic = FakeMic()  # ty: ignore[invalid-assignment]
    server.recognizer = rec
    server.state = "ready"
    client = FakeClient()
    server.client = client  # ty: ignore[invalid-assignment]
    asyncio.run(server.on_message({"type": "script", "words": WORDS}))
    asyncio.run(server.on_message({"type": "listen", "on": True}))
    return server, rec, client


def test_a_direction_is_sent_once_and_kept_out_of_matching(monkeypatch):
    server, _, client = speaking_server(monkeypatch)
    asyncio.run(server.on_message({"type": "directions", "phrases": ["cut", "kat"]}))
    run_listening(server)
    directions = [m for m in client.sent if m["type"] == "direction"]
    assert directions == [{"type": "direction", "phrase": "kat", "heard": "Kat."}]
    heard = [m["text"] for m in client.sent if m["type"] == "heard"]
    assert heard and "Kat." not in heard[-1]


def test_paused_with_directions_listens_but_does_not_follow(monkeypatch):
    server, rec, client = speaking_server(monkeypatch)
    asyncio.run(server.on_message({"type": "directions", "phrases": ["kat"]}))
    asyncio.run(server.on_message({"type": "listen", "on": True, "follow": False}))
    run_listening(server)
    types = {m["type"] for m in client.sent}
    assert "direction" in types
    assert "position" not in types and "heard" not in types
    assert rec.n > 0


def test_learn_sends_what_you_said_after_a_pause(monkeypatch):
    server, _, client = speaking_server(monkeypatch)
    monkeypatch.setattr("souffleur_voice.server.QUIET_RMS", 1.0)  # the fake mic counts as quiet
    asyncio.run(server.on_message({"type": "listen", "on": False}))  # works while paused
    asyncio.run(server.on_message({"type": "learn", "on": True}))
    run_listening(server)
    learned = [m for m in client.sent if m["type"] == "learned"]
    assert learned == [{"type": "learned", "text": "Kat."}]
    assert not server.learning


def test_directions_are_left_out_of_said(monkeypatch):
    server, rec, client = speaking_server(monkeypatch)
    server.spoken = ["kat"]
    rec.said = lambda: "Hallo welkom bij deze kat video vandaag vertel ik je waarom"
    asyncio.run(server.on_message({"type": "said", "section": 0, "from": 0, "to": len(WORDS)}))
    (reply,) = [m for m in client.sent if m["type"] == "said"]
    assert reply["changes"] == []


def test_the_microphone_is_open_only_while_listening(fake_microphone):
    """macOS shows the microphone in use whenever it's open: only then."""

    async def scenario() -> list[str]:
        server = VoiceServer(FakeRecognizer, model="fake", device=None)
        server.client = FakeClient()  # ty: ignore[invalid-assignment]
        steps = []
        mic = lambda: "open" if server.mic else "closed"  # noqa: E731
        await server.start()
        steps.append(f"started: {mic()}")
        await server.on_message({"type": "listen", "on": True})
        steps.append(f"playing: {mic()}")
        await server.on_message({"type": "listen", "on": False})
        steps.append(f"paused: {mic()}")
        await server.on_message({"type": "listen", "on": True, "follow": False})
        steps.append(f"paused, directions: {mic()}")
        await server.on_message({"type": "listen", "on": False})
        await server.on_message({"type": "learn", "on": True})
        steps.append(f"learning: {mic()}")
        await server.on_message({"type": "learn", "on": False})
        steps.append(f"learning cancelled: {mic()}")
        await server.on_message({"type": "device", "name": "USB mic"})
        steps.append(f"microphone chosen while paused: {mic()}")
        await server.on_message({"type": "listen", "on": True})
        steps.append(f"playing again: {mic()}")
        return steps

    assert asyncio.run(scenario()) == [
        "started: closed",
        "playing: open",
        "paused: closed",
        "paused, directions: open",
        "learning: open",
        "learning cancelled: closed",
        "microphone chosen while paused: closed",
        "playing again: open",
    ]
    # The chosen microphone is the one opened next.
    assert fake_microphone[-1] == "USB mic"


def test_no_prompter_no_microphone():
    async def scenario() -> bool:
        server = VoiceServer(FakeRecognizer, model="fake", device=None)
        await server.on_message({"type": "listen", "on": True})  # not connected
        return server.mic is None

    assert asyncio.run(scenario())


def test_a_microphone_problem_is_reported(monkeypatch):
    def broken(self: VoiceServer, name: str | None) -> None:
        raise OSError("no such device")

    monkeypatch.setattr(VoiceServer, "open_mic", broken)

    async def scenario() -> dict:
        server = VoiceServer(FakeRecognizer, model="fake", device=None)
        client = FakeClient()
        server.client = client  # ty: ignore[invalid-assignment]
        await server.start()
        await server.on_message({"type": "listen", "on": True})
        return client.sent[-1]

    status = asyncio.run(scenario())
    assert status["state"] == "error"
    assert "no such device" in status["error"]


def test_recording_while_paused_observes_without_following(monkeypatch):
    server, _, client = speaking_server(monkeypatch)
    asyncio.run(server.on_message(dict(type="listen", on=True, follow=False, observe=True)))
    run_listening(server)
    rows = [m for m in client.sent if m["type"] == "observation"]
    assert rows and rows[-1]["text"] and rows[-1]["words"]
    assert not any(m["type"] == "position" for m in client.sent)
