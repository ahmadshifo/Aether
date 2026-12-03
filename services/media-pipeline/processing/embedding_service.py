"""Explicit text embeddings for frame metadata and natural-language queries (Gemini gemini-embedding-001).

Search by meaning: a saved frame's caption, objects and read text become a 1536-number vector; a search
question becomes one too; the closest vectors are the best matches. Uses the same GEMINI_API_KEY as captions
and the AI backend, so no other key is needed.
"""

import argparse
import json
import math
import os
import socket
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from numbers import Integral, Real
from pathlib import Path

import numpy as np
from dotenv import dotenv_values

from .object_detector import normalize_objects

DEFAULT_MODEL = "gemini-embedding-001"
API = "https://generativelanguage.googleapis.com/v1beta/models/{model}:embedContent"
EXPECTED_DIMENSIONS = 1536
# A conservative local byte bound, NOT a token count. No tokenizer download
# is needed; some inputs within the provider's token budget may be rejected.
MAX_INPUT_BYTES = 8192
ENV_FILE = Path(__file__).resolve().parents[1] / "api" / ".env"


# ---------- errors ----------

# Base of the embedding errors.
class EmbeddingServiceError(RuntimeError):
    pass


# No key or bad settings.
class EmbeddingConfigurationError(EmbeddingServiceError):
    pass


# The key was refused.
class EmbeddingAuthenticationError(EmbeddingServiceError):
    pass


# Network failure.
class EmbeddingNetworkError(EmbeddingServiceError):
    pass


# Took too long.
class EmbeddingTimeoutError(EmbeddingServiceError):
    pass


# Too many requests.
class EmbeddingRateLimitError(EmbeddingServiceError):
    pass


# Unreadable reply.
class EmbeddingResponseError(EmbeddingServiceError):
    pass


# ---------- helpers ----------

# A vector and the model that made it.
@dataclass(frozen=True)
class EmbeddingResult:
    model: str
    dimensions: int
    source_text: str = field(repr=False)
    embedding: list[float] = field(repr=False)


# Trimmed text or None.
def _optional_text(value: str | None, name: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise TypeError(f"{name} must be a string or None.")
    return value.strip()


# Used by embed_frame and live_service.
def build_frame_description(ocr_text: str | None = None,
                            objects: list[str] | None = None,
                            caption: str | None = None) -> str:
    """Combine only supplied semantic text in Scene/Objects/Visible text order.

    No punctuation is added to existing captions or OCR text. Object labels
    reuse Task 8 normalization. Empty/missing sections are omitted entirely.
    """
    ocr_text = _optional_text(ocr_text, "ocr_text")
    caption = _optional_text(caption, "caption")
    labels = normalize_objects(objects if objects is not None else [])
    sections = []
    if caption:
        sections.append(f"Scene: {caption}")
    if labels:
        sections.append(f"Objects: {', '.join(labels)}")
    if ocr_text:
        sections.append(f"Visible text: {ocr_text}")
    return "\n".join(sections)


# Checks the text to embed.
def validate_text(text: str) -> str:
    if not isinstance(text, str):
        raise TypeError("Embedding input must be a text string.")
    text = text.strip()
    if not text:
        raise ValueError("Embedding input must not be empty.")
    try:
        byte_count = len(text.encode("utf-8"))
    except UnicodeEncodeError:
        raise ValueError("Embedding input must contain valid Unicode text.") from None
    if byte_count > MAX_INPUT_BYTES:
        raise ValueError(f"Embedding input exceeds the conservative {MAX_INPUT_BYTES}-byte UTF-8 limit; text was not truncated.")
    return text


# Checks the vector is numbers.
def _numeric_vector(vector) -> np.ndarray:
    if not isinstance(vector, (list, tuple, np.ndarray)):
        raise TypeError("Vector must be a list, tuple, or one-dimensional NumPy array.")
    array = np.asarray(vector)
    if array.ndim != 1 or array.size == 0:
        raise ValueError("Vector must be nonempty and one-dimensional.")
    if any(isinstance(value, (bool, np.bool_)) or not isinstance(value, Real) for value in vector):
        raise TypeError("Vector values must be real numbers, excluding booleans.")
    try:
        array = np.asarray(vector, dtype=np.float64)
    except (TypeError, ValueError, OverflowError):
        raise ValueError("Vector values must be finite numbers.") from None
    if not np.isfinite(array).all():
        raise ValueError("Vector values must be finite numbers.")
    if not np.any(array):
        raise ValueError("Vector must have nonzero magnitude.")
    return array


# Used by search_service.py.
def cosine_similarity(vector1, vector2) -> float:
    """Finite cosine in [-1, 1]; this is similarity, not a probability.

    Scale before taking norms to avoid overflow/underflow on finite inputs.
    The input vectors are neither resized nor modified.
    """
    first, second = _numeric_vector(vector1), _numeric_vector(vector2)
    if first.size != second.size:
        raise ValueError("Vectors must have equal lengths.")
    first = first / np.max(np.abs(first))
    second = second / np.max(np.abs(second))
    first = first / np.linalg.norm(first)
    second = second / np.linalg.norm(second)
    return float(np.clip(np.dot(first, second), -1.0, 1.0))


# Reads Gemini's reply: {"embedding": {"values": [...]}}.
def parse_embedding_response(response: dict, model: str, source_text: str) -> EmbeddingResult:
    try:
        if not isinstance(response, dict):
            raise ValueError("Expected a JSON object")
        vector = _numeric_vector(response["embedding"]["values"])
        if vector.size != EXPECTED_DIMENSIONS:
            raise ValueError("Wrong embedding dimensions")
    except Exception:
        raise EmbeddingResponseError(
            "Invalid embedding response: expected one finite, nonzero 1536-value vector from the configured model."
        ) from None
    return EmbeddingResult(model, EXPECTED_DIMENSIONS, source_text, vector.tolist())


# ---------- service ----------

# Gemini gemini-embedding-001 for search by meaning. Used by the pipeline and search.
class EmbeddingService:
    """One request per explicit embedding operation; no OCR, vision, or storage.

    Frames are embedded as documents and questions as queries (Gemini's task types make matching better),
    both at the fixed 1536 dimensions the frames table stores. Construction does not contact Google.
    None from embed_frame means skipped empty metadata, never a fabricated zero vector.
    post(body) -> reply dict is injectable for tests.
    """

    # Keeps the key, model and limits.
    def __init__(self, post=None, model: str | None = None,
                 dimensions: int | None = None, timeout_seconds: float = 30.0):
        try:
            settings = dotenv_values(ENV_FILE, interpolate=False)
        except Exception:
            raise EmbeddingConfigurationError("Could not read embedding configuration from api/.env.") from None
        configured = os.environ.get("GEMINI_EMBEDDING_MODEL", settings.get("GEMINI_EMBEDDING_MODEL")) or DEFAULT_MODEL
        self.model = model if model is not None else configured
        if not isinstance(self.model, str) or not self.model.strip():
            raise EmbeddingConfigurationError("GEMINI_EMBEDDING_MODEL must be a nonempty model identifier.")
        self.model = self.model.strip()
        if dimensions is None:
            dimensions = EXPECTED_DIMENSIONS
        if isinstance(dimensions, bool) or not isinstance(dimensions, Integral) or dimensions != EXPECTED_DIMENSIONS:
            raise EmbeddingConfigurationError("Embedding dimensions must be 1536 for this project.")
        self.dimensions = EXPECTED_DIMENSIONS
        if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, Real):
            raise EmbeddingConfigurationError("timeout_seconds must be a number between 0.001 and 300.")
        try:
            self.timeout_seconds = float(timeout_seconds)
        except OverflowError:
            raise EmbeddingConfigurationError("timeout_seconds must be finite.") from None
        if not math.isfinite(self.timeout_seconds) or not 0.001 <= self.timeout_seconds <= 300:
            raise EmbeddingConfigurationError("timeout_seconds must be between 0.001 and 300.")
        self._api_key = os.environ.get("GEMINI_API_KEY", settings.get("GEMINI_API_KEY"))
        self._post = post

    # A saved frame's text -> vector.
    def embed_frame(self, ocr_text: str | None = None, objects: list[str] | None = None,
                    caption: str | None = None) -> EmbeddingResult | None:
        description = build_frame_description(ocr_text, objects, caption)
        if not description:
            return None
        return self._embed_text(description, "RETRIEVAL_DOCUMENT")

    # A search query -> vector.
    def embed_query(self, query: str) -> EmbeddingResult:
        return self._embed_text(query, "RETRIEVAL_QUERY")

    # Shared by both.
    def _embed_text(self, text: str, task: str) -> EmbeddingResult:
        text = validate_text(text)
        if self._post is None and (not self._api_key or not self._api_key.strip()):
            raise EmbeddingConfigurationError("GEMINI_API_KEY is missing; configure the environment or api/.env.")
        body = {"model": f"models/{self.model}", "content": {"parts": [{"text": text}]},
                "taskType": task, "outputDimensionality": self.dimensions}
        try:
            response = (self._post or self._http_post)(body)
        except urllib.error.HTTPError as error:
            raise _http_error(error) from None
        except (TimeoutError, socket.timeout):
            raise EmbeddingTimeoutError("Gemini embedding request timed out; no retry was attempted.") from None
        except urllib.error.URLError as error:
            if isinstance(error.reason, (TimeoutError, socket.timeout)):
                raise EmbeddingTimeoutError("Gemini embedding request timed out; no retry was attempted.") from None
            raise EmbeddingNetworkError("Cannot connect to Gemini embeddings; check the network connection.") from None
        except EmbeddingServiceError:
            raise
        except Exception:
            raise EmbeddingServiceError("Gemini embedding request failed; provider details were suppressed.") from None
        return parse_embedding_response(response, self.model, text)

    # One HTTP call.
    def _http_post(self, body: dict) -> dict:
        request = urllib.request.Request(API.format(model=self.model), data=json.dumps(body).encode(), method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "x-goog-api-key": self._api_key.strip()})
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.load(response)


# Gemini HTTP error -> our error type. Used by _embed_text.
def _http_error(error: urllib.error.HTTPError) -> EmbeddingServiceError:
    if error.code in (401, 403):
        return EmbeddingAuthenticationError("Gemini authentication/access failed; check GEMINI_API_KEY.")
    if error.code == 429:
        return EmbeddingRateLimitError("Gemini embedding quota or rate limit reached; no retry was attempted.")
    if error.code == 400:
        return EmbeddingServiceError("Gemini refused the embedding request (HTTP 400); check the key and model.")
    return EmbeddingServiceError(f"Gemini embedding request failed (HTTP {error.code}); check service availability.")

# Command line: embed a text.
def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--caption")
    parser.add_argument("--objects", help="Comma-separated object labels")
    parser.add_argument("--ocr-text")
    parser.add_argument("--query", help="Embed a query instead of frame metadata")
    args = parser.parse_args(argv)
    try:
        if args.query is not None and any(value is not None for value in (args.caption, args.objects, args.ocr_text)):
            raise ValueError("Use --query alone or frame metadata options, not both.")
        service = EmbeddingService()
        if args.query is not None:
            result = service.embed_query(args.query)
        else:
            result = service.embed_frame(args.ocr_text, args.objects.split(",") if args.objects is not None else None, args.caption)
        if result is None:
            print("Skipped: no usable frame metadata; no embedding request was made.")
            return 0
        print("Aether - Semantic Embedding Analysis\n")
        print(f"{'Query' if args.query is not None else 'Combined description'}:\n{result.source_text}\n")
        print(f"Model: {result.model}\nVector dimensions: {result.dimensions}")
        preview = ", ".join(f"{value:.6g}" for value in result.embedding[:5])
        print(f"Embedding preview: [{preview}, ...]")
        print("Query embedding generated successfully." if args.query is not None else "Embedding generated successfully.")
        return 0
    except (TypeError, ValueError, EmbeddingServiceError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
