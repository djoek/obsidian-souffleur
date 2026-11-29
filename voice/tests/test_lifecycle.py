"""The process stops when it should: Obsidian gone, or a newer one taking over."""

import asyncio
import os
import socket
import subprocess
import sys

import pytest

from souffleur_voice import server as srv
from souffleur_voice.server import VoiceServer, alive, replace_old, serve_forever, watch_parent


class NoRecognizer:
    name = "none"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def quiet_server() -> VoiceServer:
    """A server with no microphone and no model, that serves and can stop."""
    s = VoiceServer(lambda model_id: NoRecognizer(), model="fake", device=None)  # ty: ignore[invalid-argument-type]

    async def start() -> None:
        s.state = "ready"

    s.start = start  # ty: ignore[invalid-assignment]
    return s


def test_alive():
    assert alive(os.getpid())
    p = subprocess.Popen([sys.executable, "-c", "pass"])
    p.wait()
    assert not alive(p.pid)


def test_stops_when_obsidian_is_gone(monkeypatch):
    monkeypatch.setattr(srv, "PARENT_CHECK", 0.01)
    parent = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.2)"])

    async def scenario() -> bool:
        server = quiet_server()
        watcher = asyncio.create_task(watch_parent(server, parent.pid))
        await asyncio.sleep(0.05)
        assert not server.stopping.is_set()  # Obsidian still runs
        parent.wait()
        await asyncio.wait_for(server.stopping.wait(), timeout=2)
        watcher.cancel()
        return server.stopping.is_set()

    assert asyncio.run(scenario())


def test_a_new_process_replaces_the_old_one():
    port = free_port()

    async def scenario() -> tuple[bool, bool]:
        old = quiet_server()
        running = asyncio.create_task(serve_forever(old, "127.0.0.1", port))
        await asyncio.sleep(0.3)
        replaced = await replace_old("127.0.0.1", port)
        await asyncio.wait_for(running, timeout=3)  # the old one stopped
        return replaced, old.stopping.is_set()

    assert asyncio.run(scenario()) == (True, True)


def test_leaves_something_else_on_the_port_alone():
    port = free_port()

    async def scenario() -> bool:
        async def other(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            writer.close()  # not a WebSocket server at all

        async with await asyncio.start_server(other, "127.0.0.1", port):
            return await replace_old("127.0.0.1", port)

    assert asyncio.run(scenario()) is False


def test_nothing_on_the_port():
    assert asyncio.run(replace_old("127.0.0.1", free_port())) is False


@pytest.mark.parametrize("message", [{"type": "quit"}])
def test_quit_message_stops(message):
    async def scenario() -> bool:
        server = quiet_server()
        await server.on_message(message)
        return server.stopping.is_set()

    assert asyncio.run(scenario())
