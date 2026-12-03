"""Search vectors with Gemini gemini-embedding-001 (offline: Google's replies are faked, no network)."""

import io
import json
import socket
import subprocess
import urllib.error
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from dotenv import dotenv_values

from processing import embedding_service
from processing.embedding_service import (
    DEFAULT_MODEL, EXPECTED_DIMENSIONS, MAX_INPUT_BYTES, EmbeddingAuthenticationError,
    EmbeddingConfigurationError, EmbeddingNetworkError, EmbeddingRateLimitError,
    EmbeddingResponseError, EmbeddingService, EmbeddingServiceError, EmbeddingTimeoutError,
    build_frame_description, cosine_similarity, main, parse_embedding_response,
)


@pytest.fixture(autouse=True)
def offline_environment(monkeypatch, tmp_path):
    for name in ("GEMINI_API_KEY", "GEMINI_EMBEDDING_MODEL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(embedding_service, "ENV_FILE", tmp_path / "absent.env")

    def forbid_network(*args, **kwargs):
        raise AssertionError("Embedding tests must not use the network")

    monkeypatch.setattr(embedding_service.urllib.request, "urlopen", forbid_network)


def reply(vector=None):
    return {"embedding": {"values": list(vector if vector is not None else np.linspace(-1, 1, 1536))}}


class Recorder:
    """A fake Gemini: records each request body and answers with the next reply."""

    def __init__(self, *replies):
        self.bodies, self.replies = [], list(replies) or [reply()]

    def __call__(self, body):
        self.bodies.append(body)
        answer = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(answer, BaseException):
            raise answer
        return answer


def http_error(code):
    return urllib.error.HTTPError("u", code, "x", {}, io.BytesIO(b"{}"))


def test_full_description_exact_order_and_preservation():
    objects = [" Door ", "sign", "door", "Wall", ""]
    original = objects.copy()
    description = build_frame_description("  ROOM 205\nSECOND FLOOR  ", objects,
                                          "  A wooden door in a corridor.  ")
    assert description == ("Scene: A wooden door in a corridor.\nObjects: door, sign, wall\n"
                           "Visible text: ROOM 205\nSECOND FLOOR")
    assert objects == original
    assert description == build_frame_description("  ROOM 205\nSECOND FLOOR  ", objects,
                                                   "  A wooden door in a corridor.  ")


@pytest.mark.parametrize("arguments, expected", [
    ({"ocr_text": " EXIT "}, "Visible text: EXIT"),
    ({"objects": [" Chair", "table", "chair"]}, "Objects: chair, table"),
    ({"caption": "A desk."}, "Scene: A desk."),
    ({"ocr_text": "الغرفة ٢٠٥\nمختبر الحاسوب"}, "Visible text: الغرفة ٢٠٥\nمختبر الحاسوب"),
    ({}, ""), ({"ocr_text": " \n", "objects": ["", " "], "caption": None}, ""),
])
def test_partial_metadata(arguments, expected):
    assert build_frame_description(**arguments) == expected


@pytest.mark.parametrize("arguments", [
    {"ocr_text": 123}, {"caption": []}, {"objects": "chair"}, {"objects": [1]},
])
def test_invalid_metadata(arguments):
    with pytest.raises(TypeError):
        build_frame_description(**arguments)



def test_empty_metadata_skips_without_a_request():
    post = Recorder()
    assert EmbeddingService(post=post).embed_frame(ocr_text=" ", objects=[], caption=None) is None
    assert post.bodies == []


def test_frame_is_a_document_and_query_is_a_query_at_1536_dimensions():
    post = Recorder()
    service = EmbeddingService(post=post)
    frame = service.embed_frame("ROOM 205", ["door"], "A door.")
    query = service.embed_query("  where is room 205?  ")
    assert [body["taskType"] for body in post.bodies] == ["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY"]
    assert all(body["outputDimensionality"] == 1536 and body["model"] == f"models/{DEFAULT_MODEL}" for body in post.bodies)
    assert post.bodies[0]["content"]["parts"][0]["text"] == "Scene: A door.\nObjects: door\nVisible text: ROOM 205"
    assert frame.model == query.model == DEFAULT_MODEL and frame.dimensions == query.dimensions == EXPECTED_DIMENSIONS
    assert query.source_text == "where is room 205?" and len(query.embedding) == 1536


def test_the_real_request_goes_to_gemini_with_the_key_in_a_header(monkeypatch):
    sent = []

    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.close()

    def urlopen(request, timeout):
        sent.append((request.full_url, dict(request.header_items()), timeout))
        return Response(json.dumps(reply()).encode())

    monkeypatch.setattr(embedding_service.urllib.request, "urlopen", urlopen)
    monkeypatch.setenv("GEMINI_API_KEY", " secret ")
    EmbeddingService(timeout_seconds=7).embed_query("door")
    url, headers, timeout = sent[0]
    assert url.endswith(f"/models/{DEFAULT_MODEL}:embedContent") and "secret" not in url
    assert headers["X-goog-api-key"] == "secret" and timeout == 7


def test_missing_key_fails_before_any_request():
    with pytest.raises(EmbeddingConfigurationError, match="GEMINI_API_KEY"):
        EmbeddingService().embed_query("door")


@pytest.mark.parametrize("bad, exception", [(None, TypeError), (123, TypeError), ("", ValueError), (" \n", ValueError)])
def test_invalid_queries_never_call_gemini(bad, exception):
    post = Recorder()
    with pytest.raises(exception):
        EmbeddingService(post=post).embed_query(bad)
    assert post.bodies == []


def test_byte_limit_is_not_truncated():
    post = Recorder()
    with pytest.raises(ValueError, match="not truncated"):
        EmbeddingService(post=post).embed_query("x" * (MAX_INPUT_BYTES + 1))
    assert post.bodies == []


@pytest.mark.parametrize("bad", [{}, {"embedding": {}}, {"embedding": {"values": [1.0] * 10}},
                                 {"embedding": {"values": [0.0] * 1536}}, {"embedding": {"values": [float("nan")] * 1536}},
                                 {"embedding": {"values": [True] * 1536}}, "text", None])
def test_invalid_replies_are_rejected(bad):
    with pytest.raises(EmbeddingResponseError):
        EmbeddingService(post=Recorder(bad)).embed_query("door")


@pytest.mark.parametrize("code, expected", [(401, EmbeddingAuthenticationError), (403, EmbeddingAuthenticationError),
                                            (429, EmbeddingRateLimitError), (400, EmbeddingServiceError),
                                            (500, EmbeddingServiceError)])
def test_http_errors_are_sanitized_and_not_retried(code, expected):
    post = Recorder(http_error(code))
    with pytest.raises(expected):
        EmbeddingService(post=post).embed_query("door")
    assert len(post.bodies) == 1


@pytest.mark.parametrize("error, expected", [(urllib.error.URLError("down"), EmbeddingNetworkError),
                                             (urllib.error.URLError(socket.timeout()), EmbeddingTimeoutError),
                                             (TimeoutError(), EmbeddingTimeoutError)])
def test_network_and_timeout_errors(error, expected):
    with pytest.raises(expected):
        EmbeddingService(post=Recorder(error)).embed_query("door")


def test_model_comes_from_settings_and_dimensions_stay_1536(monkeypatch):
    monkeypatch.setenv("GEMINI_EMBEDDING_MODEL", "gemini-embedding-test")
    assert EmbeddingService(post=Recorder()).model == "gemini-embedding-test"
    for bad in (0, 512, 1536.0, True, 3072):
        with pytest.raises(EmbeddingConfigurationError):
            EmbeddingService(post=Recorder(), dimensions=bad)
    for bad in ("", " "):
        with pytest.raises(EmbeddingConfigurationError):
            EmbeddingService(post=Recorder(), model=bad)
    for bad in (0, -1, 301, float("nan"), True, "30"):
        with pytest.raises(EmbeddingConfigurationError):
            EmbeddingService(post=Recorder(), timeout_seconds=bad)


def test_parse_reply_keeps_the_numbers():
    result = parse_embedding_response(reply([1.0] + [0.5] * 1535), DEFAULT_MODEL, "door")
    assert result.embedding[0] == 1.0 and result.source_text == "door" and result.dimensions == 1536


def test_construction_makes_no_request():
    post = Recorder()
    EmbeddingService(post=post)
    assert post.bodies == []


def test_cli_prints_model_and_size(monkeypatch, capsys):
    real = EmbeddingService
    monkeypatch.setattr(embedding_service, "EmbeddingService", lambda: real(post=Recorder()))
    assert main(["--query", "door"]) == 0
    out = capsys.readouterr().out
    assert DEFAULT_MODEL in out and "Vector dimensions: 1536" in out


def test_similarity_demo_makes_three_requests(capsys):
    from scripts import demo_embedding_similarity
    door = [1.0] + [0.0] * 1535
    laptop = [0.0, 1.0] + [0.0] * 1534
    query = [0.7, 0.3] + [0.0] * 1534
    post = Recorder(reply(door), reply(laptop), reply(query))
    with patch.object(demo_embedding_similarity, "EmbeddingService", return_value=EmbeddingService(post=post)):
        assert demo_embedding_similarity.main() == 0
    assert len(post.bodies) == 3 and "Door ranks higher: True" in capsys.readouterr().out


@pytest.mark.parametrize("first, second, expected", [
    ([1, 2, 3], [1, 2, 3], 1), ([1, 0], [0, 1], 0), ([1, 2], [-1, -2], -1),
    ([1e308, -1e308], [1e308, -1e308], 1), ([1e-308, 0], [1, 0], 1),
])
def test_cosine_known_vectors_and_numeric_stability(first, second, expected):
    original = first.copy(), second.copy()
    assert cosine_similarity(first, second) == pytest.approx(expected)
    assert (first, second) == original


@pytest.mark.parametrize("first, second, exception", [
    ([1, 0], [1], ValueError), ([0, 0], [1, 0], ValueError),
    ([], [], ValueError), ([[1, 2]], [1, 2], ValueError),
    ([np.nan], [1], ValueError), ([np.inf], [1], ValueError),
    (["1"], [1], TypeError), ([True], [1], TypeError),
    ([1 + 2j], [1], TypeError), (None, [1], TypeError),
])
def test_invalid_cosine_inputs(first, second, exception):
    with pytest.raises(exception):
        cosine_similarity(first, second)


def test_numpy_vectors_preserved():
    first, second = np.array([1., 2., 3.]), np.array([2., 3., 4.])
    before = first.copy(), second.copy()
    assert np.isfinite(cosine_similarity(first, second))
    np.testing.assert_array_equal(first, before[0])
    np.testing.assert_array_equal(second, before[1])




def test_private_env_ignored_and_template_has_no_credentials():
    root = Path(__file__).resolve().parents[3]
    command = ["git", "-c", f"safe.directory={root.as_posix()}"]
    ignored = subprocess.run([*command, "check-ignore", "services/media-pipeline/api/.env"], cwd=root,
                             capture_output=True, text=True)
    tracked = subprocess.run([*command, "ls-files", "--", "services/media-pipeline/api/.env"], cwd=root,
                             capture_output=True, text=True)
    assert ignored.returncode == 0 and tracked.returncode == 0 and not tracked.stdout.strip()
    config = dotenv_values(root / "services" / "media-pipeline" / "api" / ".env.example")
    if config.get("GEMINI_API_KEY"):
        pytest.fail("Keep credentials out of .env.example; use only the ignored private .env.")

