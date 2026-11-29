"""Spoken directions, from timed fake transcripts."""

from types import SimpleNamespace

from souffleur_voice.asr import tokens_to_words
from souffleur_voice.directions import Directions, Word, phrase_tokens, without


def timed(text: str, start: float = 0.0, gap: float = 0.1, per_word: float = 0.3) -> list[Word]:
    """Words of `text` one after another; '|' is a 1-second pause."""
    words, t = [], start
    for w in text.split():
        if w == "|":
            t += 1.0
            continue
        words.append(Word(w, t, t + per_word))
        t += per_word + gap
    return words


CUT = Directions(["cut", "cute", "kat", "kut", "kuut", "cut again"])


def fresh() -> Directions:
    return Directions(list(CUT.phrases))


def test_phrases_compare_like_heard_words():
    assert phrase_tokens("Cut again!") == ("cut", "again")
    assert phrase_tokens(" KAT. ") == ("kat",)


def test_after_a_pause_it_fires():
    d = fresh()
    hit = d.check(timed("en zo werkt het | Kat."))
    assert hit is not None
    assert (hit.phrase, hit.heard) == ("kat", "Kat.")


def test_inside_a_sentence_it_does_not():
    assert fresh().check(timed("en toen zag ik een kat")) is None


def test_only_when_it_is_the_last_thing_heard():
    assert fresh().check(timed("klaar | kat en dan verder")) is None


def test_not_when_it_is_the_script_you_are_reading():
    script = ["de", "kat", "zat", "op", "de", "mat"]
    assert fresh().check(timed("klaar | kat"), script) is None
    assert fresh().check(timed("klaar | kat"), ["iets", "anders"]) is not None


def test_once_per_utterance():
    d = fresh()
    words = timed("klaar | kat")
    assert d.check(words) is not None
    # The model hears the same audio again a moment later.
    again = [Word(w.text, w.start + 0.05, w.end + 0.05) for w in words]
    assert d.check(again) is None
    # Said again later: fires again.
    assert d.check(timed("klaar | kat | | kat", start=0)) is not None


def test_reset_forgets_what_fired():
    d = fresh()
    assert d.check(timed("| kat")) is not None
    d.reset()
    assert d.check(timed("| kat")) is not None


def test_the_longest_phrase_wins():
    hit = fresh().check(timed("klaar | cut again"))
    assert hit is not None and hit.phrase == "cut again"


def test_at_the_start_of_listening_the_silence_counts():
    assert fresh().check(timed("kat", start=1.5)) is not None
    assert fresh().check(timed("kat", start=0.1)) is None


def test_no_phrases_no_hits():
    assert Directions([]).check(timed("| kat")) is None


def test_direction_words_are_left_out_of_matching():
    d = fresh()
    words = timed("dit is | kat")
    hit = d.check(words)
    assert hit is not None
    assert [w.text for w in without(words, [hit])] == ["dit", "is"]


def test_model_tokens_become_timed_words():
    tok = lambda text, start, dur: SimpleNamespace(text=text, start=start, duration=dur)  # noqa: E731
    tokens = [tok(" Hal", 0.0, 0.2), tok("lo", 0.2, 0.2), tok(" kat", 1.5, 0.3), tok(".", 1.8, 0.1)]
    words = tokens_to_words(tokens, offset=10.0)
    assert [w.text for w in words] == ["Hallo", "kat."]
    assert [(round(w.start, 2), round(w.end, 2)) for w in words] == [(10.0, 10.4), (11.5, 11.9)]
