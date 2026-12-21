"""OctaP eKYC: the HTTP API. Only Core calls it, inside the VPC, with EKYC_SERVICE_KEY.

    GET  /health                    no key; 200 once the models are loaded
    POST /v1/liveness/challenges    a signed list of actions for the person to do
    POST /v1/selfie/check           quality and passive liveness of one selfie (multipart `image`)
    POST /v1/id-cards/read          read a CCCD (multipart `front`, `back`)
    POST /v1/certificates/read      read a business registration certificate (multipart `file`, PDF or photo);
                                    kept for later: Core no longer calls it (a System Admin checks certificates)
    POST /v1/verifications          the whole check (multipart `token`, `frames`..., `front`, `back`)

Images are processed in memory and dropped with the response. Logs carry no image, number or name.
"""

from __future__ import annotations

import hmac
import json
import logging
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, File, Form, Header, Request, UploadFile
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app import certificate as certificates
from app import challenge as challenges
from app import pipeline
from app.antispoof import AntiSpoof
from app.body_limit import BodyLimit
from app.config import load_settings
from app.errors import ApiError
from app.faces import FaceEngine
from app.images import decode_image, read_upload
from app.landmarks import LandmarkEngine

MAX_FRAMES = 6
# A business registration certificate, PDF or photo: Core's own limit.
MAX_CERTIFICATE_BYTES = 10 * 1024 * 1024


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {"level": record.levelname, "message": record.getMessage(), **getattr(record, "fields", {})}
        return json.dumps(entry, separators=(",", ":"))


handler = logging.StreamHandler(sys.stdout)
handler.setFormatter(JsonFormatter())
log = logging.getLogger("ekyc")
log.addHandler(handler)
log.setLevel(logging.INFO)
log.propagate = False

settings = load_settings()
state: dict = {}


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not settings.service_key:
        log.warning("EKYC_SERVICE_KEY is not set: every request but /health is refused")
    started = time.monotonic()
    state["engines"] = pipeline.Engines(
        faces=FaceEngine(settings.models_dir),
        landmarks=LandmarkEngine(settings.models_dir),
        antispoof=AntiSpoof(settings.models_dir),
        lock=threading.Lock(),
    )
    log.info("models loaded", extra={"fields": {"seconds": round(time.monotonic() - started, 2)}})
    yield
    state.clear()


app = FastAPI(title="OctaP eKYC", version="0.1.0", lifespan=lifespan, docs_url=None, redoc_url=None)

# The largest request: a verification's frames plus the card's two sides, with room for the form fields.
# Added before the access log so that a refused request is still logged.
MAX_BODY_BYTES = (MAX_FRAMES + 2) * settings.max_image_bytes + 1024 * 1024
app.add_middleware(BodyLimit, max_bytes=MAX_BODY_BYTES)


@app.exception_handler(ApiError)
async def api_error(_: Request, exc: ApiError) -> JSONResponse:
    return JSONResponse({"error": exc.code, "message": exc.message}, status_code=exc.status)


@app.middleware("http")
async def access_log(request: Request, call_next):
    request_id = request.headers.get("x-request-id") or uuid.uuid4().hex
    started = time.monotonic()
    response = await call_next(request)
    if request.url.path != "/health":
        log.info(
            "request",
            extra={
                "fields": {
                    "requestId": request_id,
                    "method": request.method,
                    "path": request.url.path,
                    "status": response.status_code,
                    "ms": round((time.monotonic() - started) * 1000),
                }
            },
        )
    response.headers["x-request-id"] = request_id
    return response


def require_key(authorization: str | None = Header(default=None)) -> None:
    if not settings.service_key:
        raise ApiError(503, "not_configured", "EKYC_SERVICE_KEY is not set on this service.")
    scheme, _, presented = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not hmac.compare_digest(presented.encode(), settings.service_key.encode()):
        raise ApiError(401, "unauthorized", "Send `Authorization: Bearer <EKYC_SERVICE_KEY>`.")


def engines() -> pipeline.Engines:
    if "engines" not in state:
        raise ApiError(503, "starting", "The models are still loading.")
    return state["engines"]


async def read_image(upload: UploadFile, field: str, mirrored: bool = False):
    data = await read_upload(upload, field, settings.max_image_bytes)
    image = decode_image(data, field, settings.max_image_bytes, settings.max_image_side)
    return pipeline.mirror(image) if mirrored else image


@app.get("/health")
def health() -> dict:
    return {"status": "ok" if "engines" in state else "starting"}


@app.post("/v1/liveness/challenges", dependencies=[Depends(require_key)])
def create_challenge() -> dict:
    return challenges.issue(settings.service_key, settings.challenge_ttl_seconds, settings.challenge_actions)


@app.post("/v1/selfie/check", dependencies=[Depends(require_key)])
async def selfie_check(image: UploadFile = File(...), mirrored: bool = Form(False)) -> dict:
    picture = await read_image(image, "image", mirrored)
    return await run_in_threadpool(pipeline.check_selfie, engines(), picture, settings)


@app.post("/v1/id-cards/read", dependencies=[Depends(require_key)])
async def id_card_read(front: UploadFile = File(...), back: UploadFile = File(...)) -> dict:
    front_image = await read_image(front, "front")
    back_image = await read_image(back, "back")
    return await run_in_threadpool(pipeline.read_card, engines(), front_image, back_image)


# Kept for later, deliberately: since 2026-12-21 Core sends every certificate to a System Admin and
# reads nothing in it (no OCR), so nothing calls this. Remove it with `certificate.py` if it stays unused.
@app.post("/v1/certificates/read", dependencies=[Depends(require_key)])
async def certificate_read(file: UploadFile = File(...)) -> dict:
    data = await read_upload(file, "file", MAX_CERTIFICATE_BYTES)
    if not data:
        raise ApiError(400, "document_missing", "`file` is empty.")
    reading = await run_in_threadpool(certificates.read_certificate, data, MAX_CERTIFICATE_BYTES)
    log.info(
        "certificate",
        extra={
            "fields": {
                "isCertificate": reading.is_certificate,
                "source": reading.source,
                "representatives": len(reading.representatives),
            }
        },
    )
    return reading.as_json()


@app.post("/v1/verifications", dependencies=[Depends(require_key)])
async def verification(
    token: str = Form(...),
    frames: list[UploadFile] = File(...),
    front: UploadFile = File(...),
    back: UploadFile = File(...),
    mirrored: bool = Form(False),
    expected_national_id: str | None = Form(None, alias="expectedNationalId"),
    expected_full_name: str | None = Form(None, alias="expectedFullName"),
) -> dict:
    if len(frames) > MAX_FRAMES:
        raise ApiError(400, "too_many_frames", f"Send at most {MAX_FRAMES} frames, one per action.")
    frame_images = [await read_image(f, f"frames[{i}]", mirrored) for i, f in enumerate(frames)]
    front_image = await read_image(front, "front")
    back_image = await read_image(back, "back")
    result = await run_in_threadpool(
        pipeline.verify,
        engines(),
        settings,
        token,
        frame_images,
        front_image,
        back_image,
        expected_national_id,
        expected_full_name,
    )
    log.info("verification", extra={"fields": {"status": result["status"], "reasons": result["reasons"]}})
    return result
