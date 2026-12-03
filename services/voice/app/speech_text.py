"""Equivalent speech input for model punctuation; never alter saved answers."""
import re
import unicodedata


def normalize_speech_text(text: str, lang: str) -> str:
    # Keep Arabic/French letters and accents. Decimal digits have the same value
    # in all scripts; the model rejects the Arabic decimal/thousands separators.
    text = unicodedata.normalize("NFC", text)
    text = "".join(str(unicodedata.decimal(char)) if char.isdecimal() else char
                   for char in text if unicodedata.category(char) != "Cf")
    text = re.sub(r"(?<=[0-9])\u066c(?=[0-9])", "", text)
    text = text.translate(str.maketrans({
        "\u066b": "," if lang == "fr" else ".", "\u066c": ",", "\u066a": "%",
        "\u2212": "-", "\u00a0": " ", "\u202f": " ",
    }))
    return text.strip()
