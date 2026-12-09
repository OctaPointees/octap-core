"""Upload limits: what one request may cost the task before any model runs."""

from __future__ import annotations

import asyncio
import struct
import zlib

import cv2
import numpy as np
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app import images
from app.body_limit import BodyLimit
from app.errors import ApiError
from app.images import MAX_PIXELS, decode_image, read_upload

MAX_BYTES = 8 * 1024 * 1024


def encoded(ext: str, width: int = 320, height: int = 240) -> bytes:
    return cv2.imencode(ext, np.full((height, width, 3), 128, dtype=np.uint8))[1].tobytes()


def png_header(width: int, height: int) -> bytes:
    """A PNG that claims this size but holds no pixels: all a header reader looks at."""

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", b"") + chunk(b"IEND", b"")


@pytest.mark.parametrize("ext", [".jpg", ".png", ".webp"])
def test_the_three_formats_decode(ext):
    assert decode_image(encoded(ext), "image", MAX_BYTES, 1600).shape == (240, 320, 3)


@pytest.mark.parametrize("ext", [".bmp", ".tiff"])
def test_other_formats_are_refused_before_decoding(ext, monkeypatch):
    monkeypatch.setattr(images.cv2, "imdecode", lambda *_: pytest.fail("decoded an unsupported format"))
    with pytest.raises(ApiError) as error:
        decode_image(encoded(ext), "image", MAX_BYTES, 1600)
    assert error.value.status == 400 and error.value.code == "image_unreadable"


def test_a_huge_image_is_refused_from_its_header_without_decoding(monkeypatch):
    # 30,000 x 30,000 would decode to about 2.7 GB, more than the task's memory.
    monkeypatch.setattr(images.cv2, "imdecode", lambda *_: pytest.fail("decoded a bomb"))
    with pytest.raises(ApiError) as error:
        decode_image(png_header(30_000, 30_000), "front", MAX_BYTES, 1600)
    assert error.value.status == 413 and error.value.code == "image_too_large"
    assert "front" in error.value.message


def test_the_pixel_limit_allows_a_phone_photo():
    assert 8_000 * 5_000 <= MAX_PIXELS < 30_000 * 30_000
    with pytest.raises(ApiError) as error:
        decode_image(png_header(8_000, 5_001), "image", MAX_BYTES, 1600)
    assert error.value.code == "image_too_large"


def test_a_large_image_is_scaled_down():
    image = decode_image(encoded(".jpg", 3200, 2400), "image", MAX_BYTES, 1600)
    assert image.shape == (1200, 1600, 3)


class Upload:
    """Stands in for UploadFile: records how much the service asked to read."""

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.asked: list[int] = []

    async def read(self, size: int = -1) -> bytes:
        self.asked.append(size)
        return self.data if size < 0 else self.data[:size]


def test_an_upload_is_read_only_up_to_the_limit():
    upload = Upload(b"x" * 1000)
    with pytest.raises(ApiError) as error:
        asyncio.run(read_upload(upload, "image", 100))
    assert error.value.status == 413 and error.value.code == "image_too_large"
    assert upload.asked == [101]


def test_an_upload_within_the_limit_is_read_whole():
    upload = Upload(b"x" * 100)
    assert asyncio.run(read_upload(upload, "image", 100)) == b"x" * 100


# --- The request body -----------------------------------------------------------------------------


@pytest.fixture(scope="module")
def limited():
    inner = FastAPI()

    @inner.post("/echo")
    async def echo(request: Request) -> dict:
        return {"bytes": len(await request.body())}

    with TestClient(BodyLimit(inner, max_bytes=1000)) as client:
        yield client


def test_a_body_within_the_limit_passes(limited):
    assert limited.post("/echo", content=b"x" * 1000).json() == {"bytes": 1000}


def test_a_declared_length_over_the_limit_is_refused_before_reading(limited):
    response = limited.post("/echo", content=b"x" * 1001)
    assert response.status_code == 413
    assert response.json()["error"] == "request_too_large"


def test_a_chunked_body_over_the_limit_is_refused(limited):
    def chunks():
        for _ in range(20):
            yield b"x" * 100

    response = limited.post("/echo", content=chunks())
    assert response.status_code == 413
    assert response.json()["error"] == "request_too_large"


def test_requests_without_a_body_pass(limited):
    # Lifespan events and GET requests carry no body; the wrapper lets them through untouched.
    assert limited.get("/missing").status_code == 404
