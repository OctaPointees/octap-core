"""Decoding uploaded images. Images stay in memory: nothing is written to disk or logged."""

from __future__ import annotations

import cv2
import numpy as np

from app.errors import ApiError


def decode_image(data: bytes, field: str, max_bytes: int, max_side: int) -> np.ndarray:
    """Returns a BGR image, its longer side at most `max_side`. EXIF orientation is applied."""
    if not data:
        raise ApiError(400, "image_missing", f"`{field}` is empty.")
    if len(data) > max_bytes:
        raise ApiError(413, "image_too_large", f"`{field}` is larger than {max_bytes} bytes.")
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ApiError(400, "image_unreadable", f"`{field}` is not a JPEG, PNG or WebP image.")
    height, width = image.shape[:2]
    if min(height, width) < 160:
        raise ApiError(400, "image_too_small", f"`{field}` must be at least 160 pixels on each side.")
    longest = max(height, width)
    if longest > max_side:
        scale = max_side / longest
        image = cv2.resize(image, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA)
    return image


def sharpness(image: np.ndarray) -> float:
    """Variance of the Laplacian: low means blurry."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def brightness(image: np.ndarray) -> float:
    return float(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).mean())
