"""Spoken directions: a word or phrase that works like a MIDI note.

You say "cut" (or "kat", or whatever the model makes of it) and the prompter
pauses, like pressing a pedal. To keep it from firing while you read, a
phrase only counts when:

1. it stands alone: a clear pause (`pause` seconds, about 0.6) before it,
   and it's the last thing heard so far;
2. it isn't the script: not among the next words you'd read (`ahead`), nor
   the last few (`behind`), so reading "kat" in a sentence never pauses;
3. it hasn't fired already for this utterance (the model re-hears the same
   audio for a while; a phrase at the same moment fires once).

Words come with times (`Word`). Only differences between times matter (the
pause before a phrase), so their zero point can be anything, as long as it's
the same within one call and roughly the same between calls (for 3).
"""

from collections.abc import Sequence
from dataclasses import dataclass, field

from souffleur_voice.normalize import normalize


@dataclass(frozen=True)
class Word:
    text: str
    start: float  # seconds
    end: float


@dataclass(frozen=True)
class Hit:
    phrase: str  # as configured
    heard: str  # as heard, e.g. "Kat."
    start: float
    end: float


def phrase_tokens(phrase: str, lang: str = "nl") -> tuple[str, ...]:
    """'Cut, again!' → ('cut', 'again'): the comparable form."""
    return tuple(t for t in (normalize(w, lang) for w in phrase.split()) if t)


@dataclass
class Directions:
    phrases: Sequence[str] = ()
    lang: str = "nl"
    pause: float = 0.6
    ahead: int = 15
    behind: int = 3
    # Fired phrases: (tokens, start); the same phrase starting within
    # `same_moment` seconds is the same utterance.
    same_moment: float = 1.0
    _fired: list[tuple[tuple[str, ...], float]] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.set_phrases(self.phrases)

    def set_phrases(self, phrases: Sequence[str]) -> None:
        self.phrases = list(phrases)
        # Longest first: "cut again" wins over "cut".
        tokens = {phrase_tokens(p, self.lang): p for p in self.phrases}
        self._phrases = sorted(((t, p) for t, p in tokens.items() if t), key=lambda tp: -len(tp[0]))

    def reset(self) -> None:
        """Recognition restarted: times start over."""
        self._fired.clear()

    def check(self, words: Sequence[Word], script: Sequence[str] = ()) -> Hit | None:
        """A direction at the end of `words`, or None.

        `script`: the normalized script words around where you are (a few
        behind, then ahead), which a direction may not be.
        """
        if not self._phrases or not words:
            return None
        heard = [normalize(w.text, self.lang) for w in words]
        # Drop trailing tokens that are only punctuation.
        while heard and not heard[-1]:
            heard.pop()
        for tokens, phrase in self._phrases:
            n = len(tokens)
            if len(heard) < n or tuple(heard[-n:]) != tokens:
                continue
            first = len(heard) - n
            start, end = words[first].start, words[len(heard) - 1].end
            spoken_before = (w for w in reversed(words[:first]) if normalize(w.text, self.lang))
            before = next(spoken_before, None)
            gap = start - before.end if before else start
            if gap < self.pause:
                continue  # part of a sentence
            if _contains(script, tokens):
                continue  # you're reading it
            if any(t == tokens and abs(s - start) < self.same_moment for t, s in self._fired):
                continue  # already fired for this utterance
            self._fired = [*self._fired[-20:], (tokens, start)]
            heard_text = " ".join(w.text for w in words[first : len(heard)])
            return Hit(phrase=phrase, heard=heard_text, start=start, end=end)
        return None


def _contains(haystack: Sequence[str], needle: Sequence[str]) -> bool:
    n = len(needle)
    return any(tuple(haystack[i : i + n]) == tuple(needle) for i in range(len(haystack) - n + 1))


def without(words: Sequence[Word], hits: Sequence[Hit]) -> list[Word]:
    """`words` minus those that were part of a direction (so they aren't
    matched against the script)."""
    return [w for w in words if not any(h.start - 0.05 <= w.start <= h.end + 0.05 for h in hits)]
