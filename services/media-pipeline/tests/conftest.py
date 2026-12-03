"""Shared test fixtures."""

import cv2
import numpy as np
import pytest


@pytest.fixture
def vision_image():
    image = np.full((128, 160, 3), 30, dtype=np.uint8)
    cv2.rectangle(image, (10, 10), (80, 110), (210, 210, 210), -1)
    cv2.putText(image, "A", (95, 80), cv2.FONT_HERSHEY_SIMPLEX,
                1.5, (130, 130, 130), 3)
    return image
