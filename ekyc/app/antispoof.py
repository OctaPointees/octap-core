"""Passive anti-spoofing: Minivision's two MiniFASNet models (Silent-Face-Anti-Spoofing, Apache-2.0),
exported to ONNX when the image is built (scripts/export_minifasnet.py).

Each model sees the face with a different amount of background around it (2.7 and 4 times the
face box), taken from the full photo, as the original project does. A tight face crop would
starve them of the context they look at (screen edges, paper borders). Their "real" probabilities
are averaged.
"""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

MODELS = (("minifasnet_v2_2.7.onnx", 2.7), ("minifasnet_v1se_4.0.onnx", 4.0))
INPUT_SIZE = 80
REAL_CLASS = 1


def scaled_box(
    src_w: int, src_h: int, box: tuple[float, float, float, float], scale: float
) -> tuple[int, int, int, int]:
    """The face box grown `scale` times around its centre, kept inside the image (Minivision's CropImage)."""
    x, y, box_w, box_h = box
    scale = min((src_h - 1) / box_h, (src_w - 1) / box_w, scale)
    new_w, new_h = box_w * scale, box_h * scale
    cx, cy = x + box_w / 2, y + box_h / 2
    x1, y1, x2, y2 = cx - new_w / 2, cy - new_h / 2, cx + new_w / 2, cy + new_h / 2
    if x1 < 0:
        x2 -= x1
        x1 = 0
    if y1 < 0:
        y2 -= y1
        y1 = 0
    if x2 > src_w - 1:
        x1 -= x2 - src_w + 1
        x2 = src_w - 1
    if y2 > src_h - 1:
        y1 -= y2 - src_h + 1
        y2 = src_h - 1
    return int(x1), int(y1), int(x2), int(y2)


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - logits.max(axis=1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=1, keepdims=True)


class AntiSpoof:
    def __init__(self, models_dir: Path) -> None:
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        self._sessions = [
            (ort.InferenceSession(str(models_dir / name), options, providers=["CPUExecutionProvider"]), scale)
            for name, scale in MODELS
        ]

    def real_score(self, image: np.ndarray, box: tuple[float, float, float, float]) -> float:
        """Probability (0..1) that the face in `box` is a live person, not a photo, screen or mask."""
        height, width = image.shape[:2]
        total = np.zeros(3, dtype=np.float64)
        for session, scale in self._sessions:
            x1, y1, x2, y2 = scaled_box(width, height, box, scale)
            patch = cv2.resize(image[y1 : y2 + 1, x1 : x2 + 1], (INPUT_SIZE, INPUT_SIZE))
            # BGR, 0..255, channels first: what the models were trained on (no /255).
            tensor = patch.transpose(2, 0, 1)[np.newaxis].astype(np.float32)
            input_name = session.get_inputs()[0].name
            logits = session.run(None, {input_name: tensor})[0]
            total += _softmax(logits)[0]
        return float(total[REAL_CLASS] / len(self._sessions))
