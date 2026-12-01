"""Shared caption pieces (labels and the safety instructions); captions themselves are tested in test_gemini_vision."""

import pytest

from processing.object_detector import VISUAL_INSTRUCTIONS, VisionError, VisionRateLimitError, normalize_objects


def test_normalization_is_lightweight_and_ordered():
    assert normalize_objects(["Chair", " table ", "chair", "Laptop", "", " ", "water bottle"]
                             ) == ["chair", "table", "laptop", "water bottle"]


@pytest.mark.parametrize("labels", [None, "chair", [1], ["chair", None]])
def test_invalid_normalization_inputs(labels):
    with pytest.raises(TypeError, match="list of strings"):
        normalize_objects(labels)


def test_instructions_keep_the_safety_rules():
    text = VISUAL_INSTRUCTIONS.lower()
    assert "face recognition" in text and "never claim" in text and "safe" in text
    assert issubclass(VisionRateLimitError, VisionError)
