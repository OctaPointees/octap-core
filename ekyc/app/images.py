"""Decoding uploaded images. Images stay in memory: nothing is written to disk or logged."""

from __future__ import annotations

import io
from typing import Protocol

import cv2
import numpy as np
from PIL import Image, UnidentifiedImageError

from app.errors import ApiError

FORMATS = ("JPEG", "PNG", "WEBP")

# The most pixels an upload may decode to: a 40 MP phone photo, about 120 MB as BGR. Checked from the
# file's header before decoding, so a small file that claims a huge size (a decompression bomb) never
# reaches the decoder. The Dockerfile sets OpenCV's own cap to the same number as a second guard.
MAX_PIXELS = 40_000_000


class Readable(Protocol):
    async def read(self, size: int = -1) -> bytes: ...


async def read_upload(upload: Readable, field: str, max_bytes: int) -> bytes:
    """Reads at most one byte past the limit, so an oversized part is never held whole in memory."""
    data = await upload.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ApiError(413, "image_too_large", f"`{field}` is larger than {max_bytes} bytes.")
    return data


def _header_size(data: bytes, field: str) -> tuple[int, int]:
    try:
        with Image.open(io.BytesIO(data), formats=FORMATS) as header:
            return header.size
    except Image.DecompressionBombError:
        # Pillow's own bomb guard fires on far larger sizes than MAX_PIXELS; the answer is the same.
        raise ApiError(413, "image_too_large", f"`{field}` has more than {MAX_PIXELS} pixels.") from None
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise ApiError(400, "image_unreadable", f"`{field}` is not a JPEG, PNG or WebP image.") from None


def decode_image(data: bytes, field: str, max_bytes: int, max_side: int) -> np.ndarray:
    """Returns a BGR image, its longer side at most `max_side`. EXIF orientation is applied."""
    if not data:
        raise ApiError(400, "image_missing", f"`{field}` is empty.")
    if len(data) > max_bytes:
        raise ApiError(413, "image_too_large", f"`{field}` is larger than {max_bytes} bytes.")
    width, height = _header_size(data, field)
    if width * height > MAX_PIXELS:
        raise ApiError(413, "image_too_large", f"`{field}` has more than {MAX_PIXELS} pixels.")
    try:
        image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    except cv2.error:
        image = None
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


# A pixel blown out to white by a reflection: every channel at least this (clipped).
GLARE_LEVEL = 250


def glare_share(image: np.ndarray) -> float:
    """The share of the image its largest patch blown out to white takes: every channel clipped
    (`GLARE_LEVEL`), in one piece, as a reflection on the card's laminate makes. A card's light
    background in a bright photo is neither clipped nor one patch (it measured 9-11% "bright and
    colourless", under 0.1% clipped, in no patch). What a glare covers is lost; the person has to
    take the photo again at another angle."""
    clipped = (image.min(axis=2) >= GLARE_LEVEL).astype(np.uint8)
    count, _, stats, _ = cv2.connectedComponentsWithStats(clipped, connectivity=8)
    if count <= 1:
        return 0.0
    return float(stats[1:, cv2.CC_STAT_AREA].max() / clipped.size)
