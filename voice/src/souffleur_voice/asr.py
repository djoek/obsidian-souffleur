"""Speech recognizers. Each one takes audio and returns the latest heard words.

Parakeet TDT v3 (parakeet-mlx) is implemented. Other models can plug in by
implementing the `Recognizer` protocol and adding a case to `make_recognizer`.
"""

import logging
from typing import Protocol

import numpy as np

from souffleur_voice.directions import Word

SAMPLE_RATE = 16_000
log = logging.getLogger("souffleur_voice")

PARAKEET = "mlx-community/parakeet-tdt-0.6b-v3"
SAID_LIMIT = 40_000  # characters of transcript kept for "said differently"


def resample(audio: np.ndarray, rate: int) -> np.ndarray:
    """To 16 kHz. Integer ratios (48k, 32k) average blocks, which also filters
    out frequencies the lower rate can't represent; others interpolate."""
    if rate == SAMPLE_RATE:
        return audio
    if rate % SAMPLE_RATE == 0:
        k = rate // SAMPLE_RATE
        n = len(audio) // k * k
        return audio[:n].reshape(-1, k).mean(axis=1)
    n = round(len(audio) * SAMPLE_RATE / rate)
    return np.interp(np.linspace(0, len(audio) - 1, n), np.arange(len(audio)), audio)


class Recognizer(Protocol):
    name: str

    def feed(self, audio: np.ndarray) -> list[str]:
        """Add 16 kHz mono float32 audio; return the most recent heard words."""
        ...

    def reset(self) -> None:
        """Forget everything heard (after a jump in the script)."""
        ...

    def set_language(self, language: str | None) -> None:
        """ISO 639-1 code, or None to let the model decide."""
        ...

    def said(self) -> str:
        """Everything recognised this session (the last ~40,000 characters),
        across resets, as text."""
        ...

    def recent(self) -> list[Word]:
        """The last words heard (some seconds' worth), with times in seconds
        since recognition (re)started. For spoken directions: the pauses
        between words matter. May be empty if the model has no timings."""
        ...


def tokens_to_words(tokens, offset: float = 0.0) -> list[Word]:  # noqa: ANN001
    """Model tokens (word pieces; a leading space starts a word) to words."""
    words: list[Word] = []
    text, start, end = "", 0.0, 0.0
    for t in tokens:
        if t.text.startswith(" ") and text.strip():
            words.append(Word(text.strip(), start, end))
            text = ""
        if not text.strip():
            start = offset + t.start
        text += t.text
        end = offset + t.start + t.duration
    if text.strip():
        words.append(Word(text.strip(), start, end))
    return words


def make_recognizer(model_id: str, portable: bool = False) -> Recognizer:
    return ParakeetRecognizer(model_id, portable=portable)


class ParakeetRecognizer:
    """Parakeet TDT v3 through parakeet-mlx, in streaming mode.

    Streaming mode keeps an encoder cache, so each call only processes the new
    audio. It returns two kinds of tokens: *finalized* (won't change any more)
    and *draft* (the best guess for the last fraction of a second). We use both,
    because a teleprompter cares more about "now" than about "certain".
    """

    def __init__(
        self,
        model_id: str = PARAKEET,
        context: tuple[int, int] = (256, 256),
        keep_words: int = 12,
        portable: bool = False,
    ) -> None:
        # Imported here so the rest of the package works without MLX.
        import mlx.core as mx
        from parakeet_mlx import from_pretrained

        self.name = model_id
        # bfloat16 is native on Apple GPUs but emulated (slow) on other CPUs.
        self.model = from_pretrained(model_id, dtype=mx.float32 if portable else mx.bfloat16)
        self.context = context
        self.keep_words = keep_words
        # `portable` avoids a Metal-only attention kernel; for testing off-Mac.
        self.portable = portable
        self._stream = None
        # Transcript: earlier streams, plus this stream's finalized text. The
        # stream's own token list is trimmed (memory), so text is copied out
        # as tokens get finalized; `_seen` counts the ones already copied.
        self._history = ""
        self._final = ""
        self._seen = 0
        # Seconds of audio fed to this stream: places draft-token times.
        self._fed = 0.0
        self.reset()

    def reset(self) -> None:
        if self._stream is not None:
            # Keep what this stream heard, drafts included, before it goes.
            self._history = self.said() + " "
            self._final = ""
            self._seen = 0
            self._stream.__exit__(None, None, None)
        self._fed = 0.0
        self._stream = self.model.transcribe_stream(
            context_size=self.context, keep_original_attention=self.portable
        ).__enter__()

    def feed(self, audio: np.ndarray) -> list[str]:
        import mlx.core as mx

        s = self._stream
        assert s is not None
        s.add_audio(mx.array(audio.astype(np.float32)))
        self._fed += len(audio) / SAMPLE_RATE
        self._final += "".join(t.text for t in s.finalized_tokens[self._seen :])
        self._final = self._final[-SAID_LIMIT:]
        # Finalized tokens grow forever over an hour of recording; we only ever
        # need the tail, so trim them (the decoder keeps its own state).
        if len(s.finalized_tokens) > 200:
            del s.finalized_tokens[:-100]
        self._seen = len(s.finalized_tokens)
        text = "".join(t.text for t in s.finalized_tokens + s.draft_tokens)
        return text.split()[-self.keep_words :]

    def said(self) -> str:
        draft = "".join(t.text for t in self._stream.draft_tokens) if self._stream else ""
        return (self._history + self._final + draft)[-SAID_LIMIT:]

    def recent(self) -> list[Word]:
        """The draft tokens: the last ~20 s, decoded again on every call, with
        times from the start of that stretch. That stretch is the last
        `drop_size` encoder frames of the audio, so it starts about that long
        before the end of what was fed."""
        s = self._stream
        if s is None:
            return []
        frame = float(getattr(self.model, "time_ratio", 0.08))
        span = float(getattr(s, "drop_size", 256)) * frame
        return tokens_to_words(s.draft_tokens, offset=max(0.0, self._fed - span))

    def set_language(self, language: str | None) -> None:
        # Parakeet v3 has no language input: it guesses from the audio.
        if language:
            log.info("Parakeet v3 can't be told the language (%s); it detects it.", language)

    def close(self) -> None:
        if self._stream is not None:
            self._stream.__exit__(None, None, None)
            self._stream = None
