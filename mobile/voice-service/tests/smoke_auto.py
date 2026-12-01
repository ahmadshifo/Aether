"""Real local synthesis and automatic ASR checks. Synthetic audio stays in RAM."""
import io
import json
import os
import re
import time
import unicodedata
import urllib.request
import wave
from difflib import SequenceMatcher

ORIGIN = os.getenv("VOICE_TEST_URL", "http://127.0.0.1:8001")
SAMPLES = {
    "en": "There is a wooden chair on your left. A closed door is directly ahead. A blue bag is beside the table. Keep using your cane and move carefully. This is the end of the answer.",
    "fr": "Il y a une chaise en bois sur votre gauche. Une porte fermée est juste devant vous. Un sac bleu est posé à côté de la table. Continuez à utiliser votre canne. Ceci est la fin de la réponse.",
    "ar": "يوجد كرسي خشبي على يسارك. الباب المغلق أمامك مباشرة. توجد حقيبة زرقاء بجانب الطاولة. استمر في استخدام عصاك وتحرك بحذر. هذه نهاية الإجابة.",
}


def post(path, body, mime):
    request = urllib.request.Request(ORIGIN + path, data=body, headers={"Content-Type": mime})
    with urllib.request.urlopen(request, timeout=90) as response:
        return response.read()


def normalized(text):
    text = "".join(c for c in unicodedata.normalize("NFD", text.lower()) if not unicodedata.combining(c))
    return " ".join(re.findall(r"\w+", text))


for language, source in SAMPLES.items():
    started = time.perf_counter()
    audio = post("/api/v1/voice/tts", json.dumps({"text": source, "lang": language}).encode(), "application/json")
    synthesized = time.perf_counter()
    result = json.loads(post("/api/v1/voice/stt?lang=auto", audio, "audio/wav"))
    with wave.open(io.BytesIO(audio)) as handle:
        duration = handle.getnframes() / handle.getframerate()
    original, recognized = normalized(source), normalized(result["text"])
    final_sentence = normalized(source.rstrip(".").split(".")[-1])
    complete = final_sentence in recognized
    similarity = SequenceMatcher(None, original, recognized).ratio()
    print(json.dumps({"lang": language, "detected_lang": result["lang"],
        "tts_ms": round((synthesized - started) * 1000),
        "stt_ms": round((time.perf_counter() - synthesized) * 1000),
        "audio_seconds": round(duration, 2), "text_similarity": round(similarity, 3),
        "last_sentence_present": complete, "recognized_text": result["text"]}, ensure_ascii=False), flush=True)
    assert result["lang"] == language, "Wrong detected language"
    assert complete and similarity >= .9, "Review omitted/changed words in the generated speech or its transcription"

silence = io.BytesIO()
with wave.open(silence, "wb") as handle:
    handle.setnchannels(1); handle.setsampwidth(2); handle.setframerate(16000)
    handle.writeframes(b"\0\0" * 16000)
result = json.loads(post("/api/v1/voice/stt?lang=auto", silence.getvalue(), "audio/wav"))
assert not result["text"].strip(), "Silence must not generate a question"
print(json.dumps({"silence": "passed"}), flush=True)
