"""The HTTP API with the real models loaded (runs in the image: docker build --target test)."""

from __future__ import annotations

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from test_limits import png_header
from test_units import td1_lines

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
    # No portrait: a verification with these photos would go to review, so they are not "readable".
    assert body["readable"] is False
    assert body["issues"][0] == "portrait_not_found"


def card_back_with_mrz() -> np.ndarray:
    back = np.full((540, 860, 3), 235, dtype=np.uint8)
    for index, line in enumerate(td1_lines(NATIONAL_ID)):
        cv2.putText(back, line, (30, 400 + index * 45), cv2.FONT_HERSHEY_DUPLEX, 1.05, (20, 20, 20), 2, cv2.LINE_AA)
    return back


@pytest.mark.parametrize("turn", [None, cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_90_COUNTERCLOCKWISE, cv2.ROTATE_180])
def test_id_card_read_from_the_mrz_however_the_back_was_turned(client, turn):
    back = card_back_with_mrz() if turn is None else cv2.rotate(card_back_with_mrz(), turn)
    response = client.post(
        "/v1/id-cards/read",
        headers=KEY,
        files={
            "front": ("f.png", png(card_front_with_qr()), "image/png"),
            "back": ("b.png", png(back), "image/png"),
        },
    )
    card = response.json()["idCard"]
    assert card["sources"] == ["qr", "mrz"]
    assert card["conflicts"] == []
    assert card["expiryDate"] == "2039-01-02"


def test_id_card_read_says_why_a_card_cannot_be_read(client):
    response = client.post(
        "/v1/id-cards/read",
        headers=KEY,
        files={
            "front": ("f.png", png(blank()), "image/png"),
            "back": ("b.png", png(blank(480, 640)), "image/png"),
        },
    )
    body = response.json()
    assert body["readable"] is False
    assert body["issues"][:2] == ["id_unreadable", "portrait_not_found"]
    assert "rotated" in body["issues"]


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


def text_pdf(lines: list[str]) -> bytes:
    """A one-page PDF whose text layer holds `lines` (ASCII, Helvetica), as a portal-issued PDF has one."""
    stream = "BT /F1 11 Tf 50 800 Td 14 TL " + " ".join(f"({line}) '" for line in lines) + " ET"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R"
        " /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode()
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += "".join(f"{offset:010d} 00000 n \n" for offset in offsets).encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return out


def test_certificate_read_from_a_pdf_text_layer(client):
    lines = [
        "GIAY CHUNG NHAN DANG KY DOANH NGHIEP",
        "CONG TY TRACH NHIEM HUU HAN MOT THANH VIEN",
        "Ma so doanh nghiep: 0100109106",
        "Ten cong ty viet bang tieng Viet: CONG TY TNHH AN",
        "Dia chi tru so chinh: 1 Le Loi, Phuong Hoan Kiem, Thanh pho Ha Noi, Viet Nam",
        "Nguoi dai dien theo phap luat cua cong ty",
        "Ho va ten: NGUYEN VAN AN Gioi tinh: Nam",
        "Chuc danh: Giam doc. Dan toc: Kinh. Quoc tich: Viet Nam",
        "Loai giay to phap ly cua ca nhan: Can cuoc cong dan",
        "So giay to phap ly cua ca nhan: 079200001234",
    ]
    response = client.post(
        "/v1/certificates/read", headers=KEY, files={"file": ("c.pdf", text_pdf(lines), "application/pdf")}
    )
    assert response.status_code == 200
    assert response.json() == {
        "isCertificate": True,
        "taxId": "0100109106",
        "companyName": "CONG TY TNHH AN",
        "representatives": [{"fullName": "NGUYEN VAN AN", "nationalId": "079200001234"}],
        "source": "pdf-text",
    }


def test_certificate_that_is_not_one(client):
    response = client.post(
        "/v1/certificates/read", headers=KEY, files={"file": ("c.pdf", b"%PDF-1.7 broken", "application/pdf")}
    )
    assert response.status_code == 400 and response.json()["error"] == "document_unreadable"
    response = client.post("/v1/certificates/read", headers=KEY, files={"file": ("c.png", png(blank()), "image/png")})
    assert response.status_code == 200
    assert response.json()["isCertificate"] is False and response.json()["representatives"] == []
    assert client.post("/v1/certificates/read", files={"file": ("c.png", b"x", "image/png")}).status_code == 401
