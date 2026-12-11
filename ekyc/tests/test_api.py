"""The HTTP API with the real models loaded (runs in the image: docker build --target test)."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_limits import png_header

from app.body_limit import BodyLimit
from app.main import MAX_BODY_BYTES, app

KEY = {"Authorization": "Bearer test-key"}
NATIONAL_ID = "001099012345"


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def png(image: np.ndarray) -> bytes:
    return cv2.imencode(".png", image)[1].tobytes()


def blank(width: int = 640, height: int = 480) -> np.ndarray:
    image = np.full((height, width, 3), 200, dtype=np.uint8)
    cv2.putText(image, "no face here", (40, 240), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (40, 40, 40), 2)
    return image


def card_front_with_qr() -> np.ndarray:
    text = f"{NATIONAL_ID}|123456789|Nguyễn Văn An|02011999|Nam|Hà Nội|15062021"
    qr = cv2.QRCodeEncoder.create().encode(text)
    qr = cv2.resize(qr, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST)
    front = np.full((540, 860, 3), 235, dtype=np.uint8)
    front[40 : 40 + qr.shape[0], 860 - 40 - qr.shape[1] : 860 - 40] = cv2.cvtColor(qr, cv2.COLOR_GRAY2BGR)
    return front


def test_health_needs_no_key(client):
    assert client.get("/health").json() == {"status": "ok"}


def test_requests_without_the_key_are_refused(client):
    response = client.post("/v1/liveness/challenges")
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"
    assert client.post("/v1/liveness/challenges", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_challenge(client):
    body = client.post("/v1/liveness/challenges", headers=KEY).json()
    assert body["actions"][0] == "neutral" and len(body["actions"]) == 4
    assert body["token"].count(".") == 1


def test_selfie_without_a_face(client):
    response = client.post("/v1/selfie/check", headers=KEY, files={"image": ("s.png", png(blank()), "image/png")})
    assert response.status_code == 200
    assert response.json()["ok"] is False and response.json()["issues"] == ["no_face"]


def test_unreadable_and_tiny_images(client):
    response = client.post("/v1/selfie/check", headers=KEY, files={"image": ("s.png", b"not an image", "image/png")})
    assert response.status_code == 400 and response.json()["error"] == "image_unreadable"
    tiny = png(np.zeros((50, 50, 3), dtype=np.uint8))
    response = client.post("/v1/selfie/check", headers=KEY, files={"image": ("s.png", tiny, "image/png")})
    assert response.json()["error"] == "image_too_small"


def test_an_image_bomb_is_refused(client):
    bomb = png_header(30_000, 30_000)
    response = client.post("/v1/selfie/check", headers=KEY, files={"image": ("s.png", bomb, "image/png")})
    assert response.status_code == 413 and response.json()["error"] == "image_too_large"


def test_the_request_body_is_capped():
    limits = [m.kwargs["max_bytes"] for m in app.user_middleware if m.cls is BodyLimit]
    assert limits == [MAX_BODY_BYTES]


def test_id_card_read_from_the_qr_code(client):
    response = client.post(
        "/v1/id-cards/read",
        headers=KEY,
        files={
            "front": ("f.png", png(card_front_with_qr()), "image/png"),
            "back": ("b.png", png(blank()), "image/png"),
        },
    )
    body = response.json()
    assert body["idCard"]["nationalId"] == NATIONAL_ID
    assert body["idCard"]["fullName"] == "Nguyễn Văn An"
    assert "qr" in body["idCard"]["sources"]
    assert body["portraitFound"] is False


def test_verification_with_a_bad_token_fails_without_reading_images(client):
    image = ("x.png", png(blank()), "image/png")
    response = client.post(
        "/v1/verifications",
        headers=KEY,
        data={"token": "forged.token"},
        files=[("frames", image), ("front", image), ("back", image)],
    )
    assert response.json()["status"] == "failed"
    assert response.json()["reasons"] == ["challenge_invalid"]


def test_verification_with_no_face_fails(client):
    token = client.post("/v1/liveness/challenges", headers=KEY).json()
    image = ("x.png", png(blank()), "image/png")
    frames = [("frames", image) for _ in token["actions"]]
    front = ("front", ("f.png", png(card_front_with_qr()), "image/png"))
    response = client.post(
        "/v1/verifications",
        headers=KEY,
        data={"token": token["token"], "expectedNationalId": NATIONAL_ID},
        files=[*frames, front, ("back", image)],
    )
    body = response.json()
    assert body["status"] == "failed"
    assert "no_face" in body["reasons"] and "portrait_not_found" in body["reasons"]
    assert body["idCard"]["nationalId"] == NATIONAL_ID
