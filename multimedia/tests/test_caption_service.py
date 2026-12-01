"""Caption access reads the one vision result Gemini returned and never calls twice."""

import json

import pytest

from processing.caption_service import get_caption
from processing.gemini_vision import DEFAULT_MODEL, parse_response
from processing.object_detector import VisionResult


def gemini_body(payload):
    return {"candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]}


def test_objects_and_caption_come_from_one_reply():
    analysis = parse_response(gemini_body({"objects": ["Chair", "table"], "caption": "A chair is beside a table.",
                                           "uncertain": False}), DEFAULT_MODEL)
    assert analysis.objects == ["chair", "table"]
    assert get_caption(analysis) == "A chair is beside a table." == analysis.caption


def test_caption_trims_edges_only_and_preserves_unicode():
    caption = "A café sign reads الغرفة ٢٠٥.\nA chair is beside the door."
    result = parse_response(gemini_body({"objects": ["sign"], "caption": f"  {caption}\n ", "uncertain": False}),
                            DEFAULT_MODEL)
    assert get_caption(result) == caption


def test_empty_caption_and_uncertainty_are_not_failure():
    result = parse_response(gemini_body({"objects": [], "caption": "", "uncertain": True}), DEFAULT_MODEL)
    assert get_caption(result) == "" and result.uncertain is True


@pytest.mark.parametrize("bad", [None, "caption", {"caption": "A room."}])
def test_caption_requires_shared_analysis_result(bad):
    with pytest.raises(TypeError, match="VisionResult"):
        get_caption(bad)


def test_caption_access_preserves_the_result():
    result = VisionResult(["door", "sign"], "A sign is beside a door.", DEFAULT_MODEL, False)
    original = (result.objects.copy(), result.caption, result.model, result.uncertain)
    get_caption(result)
    assert original == (result.objects, result.caption, result.model, result.uncertain)
