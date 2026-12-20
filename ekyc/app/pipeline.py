"""The checks behind each endpoint, and the final decision.

`Engines` holds the loaded models. They are not safe to call from two threads at once (MediaPipe
in particular), so every public function here runs under one lock: requests are served one at a
time per task, and ECS adds tasks for more.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import date
from typing import Callable

import cv2
import numpy as np

from app import challenge as challenges
from app.antispoof import AntiSpoof
from app.config import Settings
from app.faces import DetectedFace, FaceEngine, similarity
from app.idcard import IdCardResult, mrz_name_agrees, read_id_card
from app.images import brightness, glare_share, sharpness
from app.landmarks import FaceShape, LandmarkEngine
from app.names import normalise_name

MIN_SHARPNESS = 40.0
MIN_BRIGHTNESS, MAX_BRIGHTNESS = 40.0, 225.0
MIN_FACE_SHARE, MAX_FACE_SHARE = 0.03, 0.65
# Card photos, for the hints of a card check that can't read the card: sharper than this, and no patch
# blown out to white by a reflection larger than this share of the photo (0.2%: about 57 x 57 px at
# 1600 x 1000). Set on few photos; hints only, never a reason.
MIN_CARD_SHARPNESS = 50.0
MAX_CARD_GLARE = 0.002
TURNS = {"turn_left": "turn_right", "turn_right": "turn_left"}

# Reasons that make a verification fail outright. Any other reason leads to "review": a System
# Admin looks at it (the manual review in the onboarding flow).
HARD_REASONS = {
    "challenge_invalid",
    "challenge_expired",
    "frames_mismatch",
    "no_face",
    "multiple_faces",
    "spoof_suspected",
    "action_not_performed",
    "different_person_in_frames",
    "face_mismatch",
    "national_id_mismatch",
}


@dataclass
class Engines:
    faces: FaceEngine
    landmarks: LandmarkEngine
    antispoof: AntiSpoof
    lock: threading.Lock


def _locked(fn: Callable) -> Callable:
    def wrapper(engines: Engines, *args, **kwargs):
        with engines.lock:
            return fn(engines, *args, **kwargs)

    wrapper.__name__ = fn.__name__
    wrapper.__doc__ = fn.__doc__
    return wrapper


def mirror(image: np.ndarray) -> np.ndarray:
    return cv2.flip(image, 1)


# --- One selfie ------------------------------------------------------------------------------


@dataclass
class SelfieAnalysis:
    issues: list[str]
    face: DetectedFace | None
    shape: FaceShape | None
    embedding: np.ndarray | None
    live_score: float | None

    def as_json(self) -> dict:
        return {
            "faceFound": self.face is not None,
            "issues": self.issues,
            "liveScore": None if self.live_score is None else round(self.live_score, 4),
            "pose": None
            if self.shape is None
            else {
                "yaw": round(self.shape.yaw, 4),
                "eyesClosed": round(self.shape.eyes_closed, 4),
                "smile": round(self.shape.smile, 4),
            },
        }


def _analyse_selfie(engines: Engines, image: np.ndarray, settings: Settings, passive: bool) -> SelfieAnalysis:
    issues: list[str] = []
    faces = engines.faces.detect(image)
    shapes = engines.landmarks.analyse(image)
    if not faces or not shapes:
        return SelfieAnalysis(["no_face"], None, None, None, None)
    if len(faces) > 1 or len(shapes) > 1:
        issues.append("multiple_faces")
    face, shape = faces[0], shapes[0]
    height, width = image.shape[:2]
    share = face.area / (width * height)
    if share < MIN_FACE_SHARE:
        issues.append("face_too_small")
    elif share > MAX_FACE_SHARE:
        issues.append("face_too_close")
    if sharpness(image) < MIN_SHARPNESS:
        issues.append("blurry")
    light = brightness(image)
    if light < MIN_BRIGHTNESS:
        issues.append("too_dark")
    elif light > MAX_BRIGHTNESS:
        issues.append("too_bright")
    live = engines.antispoof.real_score(image, face.box) if passive else None
    if live is not None and live < settings.live_threshold:
        issues.append("spoof_suspected")
    return SelfieAnalysis(issues, face, shape, engines.faces.embed(image, face), live)


def action_performed(action: str, shape: FaceShape, settings: Settings) -> bool:
    """Whether a frame shows the action. Turns are the person's own left/right (see landmarks.py)."""
    if action == challenges.NEUTRAL:
        return abs(shape.yaw) <= settings.neutral_threshold and shape.eyes_closed < settings.eyes_closed_threshold
    if action == "turn_left":
        return shape.yaw >= settings.turn_threshold
    if action == "turn_right":
        return shape.yaw <= -settings.turn_threshold
    if action == "eyes_closed":
        return shape.eyes_closed >= settings.eyes_closed_threshold
    if action == "smile":
        return shape.smile >= settings.smile_threshold and abs(shape.yaw) <= settings.turn_threshold
    return False


def mirrored_camera(actions: list[str], shapes: list[FaceShape | None], settings: Settings) -> bool:
    """Whether the photos come from a camera that flips its picture like a mirror (some webcam drivers
    and virtual cameras do, whatever the app asks): every turn shows the other way and every other
    action is done. Only with turns both ways in the challenge, so a turn's direction still counts: a
    photo set turning one way only, or turning the same way twice, never passes as mirrored."""
    turns = [(action, shape) for action, shape in zip(actions, shapes, strict=True) if action in TURNS]
    if {action for action, _ in turns} != set(TURNS):
        return False
    for action, shape in zip(actions, shapes, strict=True):
        if shape is None:
            return False
        expected = TURNS.get(action, action)
        if not action_performed(expected, shape, settings):
            return False
    return any(not action_performed(action, shape, settings) for action, shape in turns)


@_locked
def check_selfie(engines: Engines, image: np.ndarray, settings: Settings) -> dict:
    """Quality and passive liveness of one selfie, for feedback before the real capture."""
    analysis = _analyse_selfie(engines, image, settings, passive=True)
    if analysis.shape is not None and not action_performed(challenges.NEUTRAL, analysis.shape, settings):
        analysis.issues.append("not_facing_camera")
    return {"ok": not analysis.issues, **analysis.as_json()}


# --- Liveness --------------------------------------------------------------------------------


@dataclass
class LivenessResult:
    reasons: list[str]
    frames: list[dict]
    live_score: float | None
    embedding: np.ndarray | None  # the neutral frame's, used for the match with the card

    def as_json(self) -> dict:
        return {
            "passed": not self.reasons,
            "reasons": self.reasons,
            "liveScore": None if self.live_score is None else round(self.live_score, 4),
            "frames": self.frames,
        }


def _liveness(engines: Engines, frames: list[np.ndarray], actions: list[str], settings: Settings) -> LivenessResult:
    reasons: list[str] = []
    if len(frames) != len(actions):
        return LivenessResult(["frames_mismatch"], [], None, None)
    results: list[dict] = []
    reference: np.ndarray | None = None
    live_scores: list[float] = []
    shapes: list[FaceShape | None] = []
    for index, (frame, action) in enumerate(zip(frames, actions, strict=True)):
        # Passive anti-spoofing on the frames that face the camera; turned faces fool it.
        passive = action in (challenges.NEUTRAL, "eyes_closed", "smile")
        analysis = _analyse_selfie(engines, frame, settings, passive=passive)
        entry: dict = {"action": action, "performed": False, "issues": analysis.issues}
        shapes.append(analysis.shape)
        if analysis.shape is None or analysis.embedding is None:
            reasons.append("no_face")
            results.append(entry)
            continue
        if "multiple_faces" in analysis.issues:
            reasons.append("multiple_faces")
        if analysis.live_score is not None:
            live_scores.append(analysis.live_score)
        entry["performed"] = action_performed(action, analysis.shape, settings)
        if index == 0:
            reference = analysis.embedding
        elif reference is not None:
            score = similarity(reference, analysis.embedding)
            entry["samePersonScore"] = round(score, 4)
            if score < settings.same_person_threshold:
                reasons.append("different_person_in_frames")
        results.append(entry)
    if mirrored_camera(actions, shapes, settings):
        for entry in results:
            if entry["action"] in TURNS:
                entry.update(performed=True, mirrored=True)
    if any(shape is not None and not entry["performed"] for entry, shape in zip(results, shapes, strict=True)):
        reasons.append("action_not_performed")
    live = min(live_scores) if live_scores else None
    if live is None or live < settings.live_threshold:
        reasons.append("spoof_suspected")
    return LivenessResult(sorted(set(reasons)), results, live, reference)


# --- The card --------------------------------------------------------------------------------


def _card_portrait(engines: Engines, front: np.ndarray) -> np.ndarray | None:
    # The printed portrait is small and flat: a lower detection score, and no anti-spoofing.
    faces = engines.faces.detect(front, min_score=0.6)
    return engines.faces.embed(front, faces[0]) if faces else None


def card_photo_hints(front: np.ndarray, back: np.ndarray) -> list[str]:
    """Why photos of a card that couldn't be read may have failed, for the person to fix: blurred,
    a reflection, or taken sideways (`rotated`, a portrait photo). Hints only, never a reason."""
    hints: list[str] = []
    if min(sharpness(front), sharpness(back)) < MIN_CARD_SHARPNESS:
        hints.append("blurry")
    if max(glare_share(front), glare_share(back)) > MAX_CARD_GLARE:
        hints.append("glare")
    if any(image.shape[0] > image.shape[1] for image in (front, back)):
        hints.append("rotated")
    return hints


@_locked
def read_card(engines: Engines, front: np.ndarray, back: np.ndarray) -> dict:
    """Reads the card alone, before any liveness check, so a photo that would send the verification to
    review is taken again first. `readable` is whether the card gives no reason of its own (unreadable,
    sources disagreeing, expired, no portrait); `issues` are those reasons, then hints why."""
    card = read_id_card(front, back)
    portrait = _card_portrait(engines, front)
    issues = card_reasons(card, None, None)
    if portrait is None:
        issues.append("portrait_not_found")
    if issues and "id_expired" not in issues:
        issues += card_photo_hints(front, back)
    return {
        "idCard": card.as_json(),
        "portraitFound": portrait is not None,
        "readable": not issues,
        "issues": issues,
    }


# --- Everything together ---------------------------------------------------------------------


def card_reasons(card: IdCardResult, expected_id: str | None, expected_name: str | None) -> list[str]:
    reasons: list[str] = []
    data = card.data
    if not data.national_id:
        reasons.append("id_unreadable")
    elif card.sources == ["ocr"]:
        reasons.append("id_read_by_ocr_only")
    if card.conflicts:
        reasons.append("id_sources_disagree")
    if data.expiry_date and data.expiry_date < date.today().isoformat():
        reasons.append("id_expired")
    if expected_id and data.national_id and expected_id.strip() != data.national_id:
        reasons.append("national_id_mismatch")
    if expected_name:
        if not data.full_name:
            reasons.append("name_unreadable")
        elif card.name_source == "mrz":
            # Read from the MRZ alone: no check digit, cut to fit its line.
            if not mrz_name_agrees(expected_name, data.full_name):
                reasons.append("name_mismatch")
        elif normalise_name(expected_name) != normalise_name(data.full_name):
            reasons.append("name_mismatch")
    return reasons


def decide(reasons: list[str]) -> str:
    if not reasons:
        return "passed"
    if any(r in HARD_REASONS for r in reasons):
        return "failed"
    return "review"


@_locked
def verify(
    engines: Engines,
    settings: Settings,
    token: str,
    frames: list[np.ndarray],
    front: np.ndarray,
    back: np.ndarray,
    expected_id: str | None,
    expected_name: str | None,
) -> dict:
    try:
        payload = challenges.verify(settings.service_key, token)
    except challenges.ChallengeError as exc:
        return {
            "status": "failed",
            "reasons": [exc.code],
            "challengeId": None,
            "liveness": None,
            "faceMatch": None,
            "idCard": None,
        }

    liveness = _liveness(engines, frames, payload["actions"], settings)
    card = read_id_card(front, back)
    reasons = list(liveness.reasons) + card_reasons(card, expected_id, expected_name)

    portrait = _card_portrait(engines, front)
    face_match: dict = {"score": None, "threshold": settings.face_match_threshold, "matched": False}
    if portrait is None:
        reasons.append("portrait_not_found")
    elif liveness.embedding is not None:
        score = similarity(liveness.embedding, portrait)
        face_match.update(score=round(score, 4), matched=score >= settings.face_match_threshold)
        if score < settings.face_review_threshold:
            reasons.append("face_mismatch")
        elif score < settings.face_match_threshold:
            reasons.append("face_match_uncertain")

    reasons = sorted(set(reasons))
    return {
        "status": decide(reasons),
        "reasons": reasons,
        "challengeId": payload["id"],
        "liveness": liveness.as_json(),
        "faceMatch": face_match,
        "idCard": card.as_json(),
    }
