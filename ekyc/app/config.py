"""Settings, read once from the environment at start. Every variable is listed in ekyc/README.md."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return float(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be a number, got {raw!r}") from exc


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be an integer, got {raw!r}") from exc


@dataclass(frozen=True)
class Settings:
    # The shared secret Core sends as `Authorization: Bearer <key>`. Required: without it the
    # service refuses every request but /health.
    service_key: str
    models_dir: Path
    # Faces: SFace cosine similarity. 0.363 is OpenCV's published threshold for SFace (same person
    # at or above it). Between review and match the result is "review", not "failed".
    face_match_threshold: float
    face_review_threshold: float
    # Liveness frames must all show the person in the neutral frame, at this similarity or more.
    # Lower than the match threshold because a turned head scores lower against a frontal one.
    same_person_threshold: float
    # Passive anti-spoofing: the averaged probability of "real" from the two MiniFASNet models.
    live_threshold: float
    # Active liveness: how far the nose must move from the middle of the eyes, as a share of the
    # distance between the eyes, to count as a turn; and what still counts as facing the camera.
    turn_threshold: float
    neutral_threshold: float
    # MediaPipe blendshape scores (0..1).
    eyes_closed_threshold: float
    smile_threshold: float
    challenge_ttl_seconds: int
    challenge_actions: int
    max_image_bytes: int
    max_image_side: int


def load_settings() -> Settings:
    return Settings(
        service_key=os.environ.get("EKYC_SERVICE_KEY", ""),
        models_dir=Path(os.environ.get("EKYC_MODELS_DIR", Path(__file__).resolve().parent.parent / "models")),
        face_match_threshold=_float("EKYC_FACE_MATCH_THRESHOLD", 0.363),
        face_review_threshold=_float("EKYC_FACE_REVIEW_THRESHOLD", 0.30),
        same_person_threshold=_float("EKYC_SAME_PERSON_THRESHOLD", 0.30),
        live_threshold=_float("EKYC_LIVE_THRESHOLD", 0.60),
        turn_threshold=_float("EKYC_TURN_THRESHOLD", 0.25),
        neutral_threshold=_float("EKYC_NEUTRAL_THRESHOLD", 0.12),
        eyes_closed_threshold=_float("EKYC_EYES_CLOSED_THRESHOLD", 0.50),
        smile_threshold=_float("EKYC_SMILE_THRESHOLD", 0.50),
        challenge_ttl_seconds=_int("EKYC_CHALLENGE_TTL_SECONDS", 300),
        challenge_actions=_int("EKYC_CHALLENGE_ACTIONS", 3),
        max_image_bytes=_int("EKYC_MAX_IMAGE_BYTES", 8 * 1024 * 1024),
        max_image_side=_int("EKYC_MAX_IMAGE_SIDE", 1600),
    )
