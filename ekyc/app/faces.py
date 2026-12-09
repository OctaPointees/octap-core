"""Face detection (YuNet) and face embeddings (SFace), both from OpenCV's model zoo."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np


@dataclass(frozen=True)
class DetectedFace:
    # YuNet's row: x, y, w, h, 5 landmarks (x, y), score. Kept whole for SFace's alignment.
    row: np.ndarray

    @property
    def box(self) -> tuple[float, float, float, float]:
        x, y, w, h = (float(v) for v in self.row[:4])
        return x, y, w, h

    @property
    def score(self) -> float:
        return float(self.row[14])

    @property
    def area(self) -> float:
        return float(self.row[2] * self.row[3])


class FaceEngine:
    def __init__(self, models_dir: Path) -> None:
        self._detector = cv2.FaceDetectorYN.create(
            str(models_dir / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.7, 0.3, 50
        )
        self._recognizer = cv2.FaceRecognizerSF.create(str(models_dir / "face_recognition_sface_2021dec.onnx"), "")

    def detect(self, image: np.ndarray, min_score: float = 0.7) -> list[DetectedFace]:
        """Faces in the image, largest first."""
        height, width = image.shape[:2]
        self._detector.setInputSize((width, height))
        self._detector.setScoreThreshold(min_score)
        _, rows = self._detector.detect(image)
        if rows is None:
            return []
        faces = [DetectedFace(row.copy()) for row in rows]
        return sorted(faces, key=lambda f: f.area, reverse=True)

    def embed(self, image: np.ndarray, face: DetectedFace) -> np.ndarray:
        """An L2-normalised 128-value embedding of the aligned face."""
        aligned = self._recognizer.alignCrop(image, face.row)
        feature = self._recognizer.feature(aligned).flatten().astype(np.float32)
        norm = float(np.linalg.norm(feature))
        return feature / norm if norm > 0 else feature


def similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine similarity of two normalised embeddings, -1..1."""
    return float(np.dot(a, b))
