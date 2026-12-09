"""Head pose and expressions from MediaPipe's Face Landmarker, for the active liveness actions.

The turn is measured from the image itself, not a 3D matrix: in a photo as the camera took it
(not mirrored), a person facing the camera has their right side on the image's left. When they
turn to their right, their nose moves toward the image's left. `yaw` is the nose's offset from
the middle of the outer eye corners, as a share of the distance between them: negative when the
person turned to their right, positive to their left, about 0 when facing the camera.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision

NOSE_TIP = 1
EYE_OUTER_A = 33
EYE_OUTER_B = 263


@dataclass(frozen=True)
class FaceShape:
    yaw: float
    eyes_closed: float
    smile: float


class LandmarkEngine:
    def __init__(self, models_dir: Path) -> None:
        options = vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(models_dir / "face_landmarker.task")),
            running_mode=vision.RunningMode.IMAGE,
            num_faces=2,
            output_face_blendshapes=True,
        )
        self._landmarker = vision.FaceLandmarker.create_from_options(options)

    def analyse(self, image_bgr: np.ndarray) -> list[FaceShape]:
        rgb = np.ascontiguousarray(image_bgr[:, :, ::-1])
        result = self._landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
        shapes: list[FaceShape] = []
        for index, landmarks in enumerate(result.face_landmarks):
            a, b, nose = landmarks[EYE_OUTER_A], landmarks[EYE_OUTER_B], landmarks[NOSE_TIP]
            width = abs(b.x - a.x)
            yaw = (nose.x - (a.x + b.x) / 2) / width if width > 0 else 0.0
            scores = {c.category_name: c.score for c in result.face_blendshapes[index]}
            shapes.append(
                FaceShape(
                    yaw=float(yaw),
                    eyes_closed=float(min(scores.get("eyeBlinkLeft", 0.0), scores.get("eyeBlinkRight", 0.0))),
                    smile=float((scores.get("mouthSmileLeft", 0.0) + scores.get("mouthSmileRight", 0.0)) / 2),
                )
            )
        return shapes
