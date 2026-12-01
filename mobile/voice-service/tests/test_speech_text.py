import io
import wave
from unittest.mock import Mock

import numpy as np
import pytest

from app.speech_provider import LocalVoice, VoiceError
from app.speech_text import normalize_speech_text


@pytest.mark.parametrize("language, original, spoken", [
    ("ar", "الباب على بعد ٢٫٥ متر.", "الباب على بعد 2.5 متر."),
    ("ar", "المسافة ۱٬۲۳۴٫۵ متر، البطارية ٥٠٪.", "المسافة 1234.5 متر، البطارية 50%."),
    ("en", "The temperature is −2٫5 degrees.", "The temperature is -2.5 degrees."),
    ("fr", "La porte est à ٢٫٥\u00a0mètres. Cafe\u0301.", "La porte est à 2,5 mètres. Café."),
    ("ar", "\u200fأمامك باب\u200e", "أمامك باب"),
    ("fr", "Écoutez : l’entrée est à gauche !", "Écoutez : l’entrée est à gauche !"),
])
def test_equivalent_numeric_text_preserves_language(language, original, spoken):
    assert normalize_speech_text(original, language) == spoken


def voice_with_model():
    voice = LocalVoice()
    voice.model = Mock(sample_rate=44100)
    voice.style = object()
    voice.model.synthesize.return_value = (np.zeros((1, 4410)), None)
    return voice


def test_provider_normalizes_before_inference_and_returns_valid_wav():
    voice = voice_with_model()
    data = voice.tts("الباب على بعد ٢٫٥ متر.", "ar", 1)
    assert voice.model.synthesize.call_args.args == ("الباب على بعد 2.5 متر.",)
    assert voice.model.synthesize.call_args.kwargs["lang"] == "ar"
    with wave.open(io.BytesIO(data)) as wav:
        assert (wav.getnchannels(), wav.getframerate(), wav.getnframes()) == (1, 44100, 4410)
    assert not voice.lock.locked()


def test_unsupported_character_does_not_poison_next_request():
    voice = voice_with_model()
    voice.model.synthesize.side_effect = ValueError("Found 1 unsupported character(s): ['test']")
    with pytest.raises(VoiceError) as failure:
        voice.tts("unsupported", "en", 1)
    assert (failure.value.code, failure.value.status) == ("unsupported_voice_text", 422)
    assert not voice.lock.locked()
    voice.model.synthesize.side_effect = None
    assert voice.tts("Hello", "en", 1).startswith(b"RIFF")


def test_formatting_only_input_is_rejected_without_inference():
    voice = voice_with_model()
    with pytest.raises(VoiceError) as failure:
        voice.tts("\u200f\u200e", "ar", 1)
    assert failure.value.code == "invalid_text"
    voice.model.synthesize.assert_not_called()
    assert not voice.lock.locked()
