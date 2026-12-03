"""Local inference. Only model weights are persisted; audio stays in RAM."""
import io
import os
import threading
import wave
import numpy as np
from app.speech_text import normalize_speech_text

# A voice error with its code and HTTP status.
class VoiceError(Exception):
    # Keeps the code, message and status.
    def __init__(self, code, message, status=503):
        self.code, self.message, self.status = code, message, status

# ---------- the local speech models ----------

# The local text-to-speech and speech-to-text models. Used by routes.py.
class LocalVoice:
    # Nothing is loaded until load().
    def __init__(self):
        self.role = os.getenv("VOICE_ROLE", "tts")
        self.model = None
        self.lock = threading.Lock()
        self.failed = False

    # Loads the models (startup).
    def load(self):
        try:
            if self.role == "tts":
                from supertonic import TTS
                model = TTS(model="supertonic-3", auto_download=True,
                    intra_op_num_threads=int(os.getenv("VOICE_THREADS", "4")), inter_op_num_threads=1)
                self.style = model.get_voice_style(os.getenv("TTS_VOICE", "F1"))
            else:
                from faster_whisper import WhisperModel
                model = WhisperModel(os.getenv("STT_MODEL", "small"),
                    device=os.getenv("STT_DEVICE", "cpu"), compute_type=os.getenv("STT_COMPUTE_TYPE", "int8"),
                    cpu_threads=int(os.getenv("VOICE_THREADS", "4")), num_workers=1, download_root="/models/whisper")
            self.model = model
        except Exception as error:
            self.model = None
            self.failed = True
            print(f"Local {self.role} model initialization failed ({type(error).__name__}). Check download access and cache permissions.", flush=True)

    # True when the models are loaded.
    def ready(self):
        if self.model is None:
            raise VoiceError("voice_unavailable", "Local voice model is downloading or unavailable.")
        # One request runs at a time. A second one (e.g. a reply right after a greeting) waits its turn
        # instead of failing at once; failing made the phone drop to its own, slower voice.
        if not self.lock.acquire(timeout=float(os.getenv("VOICE_WAIT_SECONDS", "20"))):
            raise VoiceError("voice_busy", "Local voice is busy. Please try again.", 429)

    # Text -> WAV in the given language and speed.
    def tts(self, text, lang, speed):
        self.ready()
        try:
            spoken = normalize_speech_text(text, lang)
            if not spoken:
                raise VoiceError("invalid_text", "Send text to speak.", 422)
            # 5 steps: a sentence is ready in about 0.9 s on 4 CPU cores (8 steps took about 1.4 s).
            samples, _ = self.model.synthesize(spoken, voice_style=self.style, lang=lang,
                                               speed=speed, total_steps=int(os.getenv("TTS_STEPS", "5")), verbose=False)
            pcm = (np.clip(samples.flatten(), -1, 1) * 32767).astype("<i2").tobytes()
            output = io.BytesIO()
            with wave.open(output, "wb") as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(self.model.sample_rate)
                wav.writeframes(pcm)
            return output.getvalue()
        except ValueError as error:
            if "unsupported character(s)" in str(error):
                raise VoiceError("unsupported_voice_text", "Local voice cannot read a character in this text.", 422) from None
            raise VoiceError("voice_failed", "Local speech could not be generated.") from None
        finally:
            self.lock.release()

    # WAV -> text; detects the language when lang is auto.
    def stt(self, audio, lang):
        import av
        chunks, count = [], 0
        try:
            with av.open(io.BytesIO(audio)) as container:
                resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
                for frame in container.decode(audio=0):
                    for converted in resampler.resample(frame):
                        data = converted.to_ndarray().flatten()
                        count += data.size
                        if count > 320000:
                            raise VoiceError("audio_too_long", "Record up to 20 seconds at a time.", 413)
                        chunks.append(data)
                for frame in resampler.resample(None):
                    chunks.append(frame.to_ndarray().flatten())
            if not chunks:
                raise ValueError("empty")
            samples = np.concatenate(chunks).astype(np.float32) / 32768
            if len(samples) > 320000:
                raise VoiceError("audio_too_long", "Record up to 20 seconds at a time.", 413)
        except VoiceError:
            raise
        except Exception:
            raise VoiceError("invalid_audio", "Send a valid short audio recording.", 422) from None
        self.ready()
        try:
            # Interface language is not the microphone language. Auto mode chooses
            # among the three languages supported by the app, without translation.
            detected = lang
            if lang == "auto":
                from faster_whisper.vad import VadOptions
                _, _, probabilities = self.model.detect_language(samples, vad_filter=True,
                    vad_parameters=VadOptions(min_silence_duration_ms=300))
                supported = [(code, score) for code, score in probabilities if code in ("en", "ar", "fr")]
                if not supported:
                    raise VoiceError("language_unavailable", "Could not identify the spoken language.", 422)
                detected = max(supported, key=lambda item: item[1])[0]
            # The language given (the phone sends the app's language): about 2.5 s on 8 cores instead of about 6 s
            # for "auto" (auto runs the model twice). Beam 5 + hints for the app's own words ("narration" was
            # heard as "variation") cost about the same time as beam 1 in tests.
            segments, _ = self.model.transcribe(samples, language=detected, task="transcribe",
                beam_size=int(os.getenv("STT_BEAM_SIZE", "5")), hotwords=os.getenv("STT_HOTWORDS", "Aether, narration") or None,
                vad_filter=True, condition_on_previous_text=False, vad_parameters={"min_silence_duration_ms": 300})
            return " ".join(segment.text.strip() for segment in segments).strip(), detected
        finally:
            self.lock.release()

provider = LocalVoice()
