"""Exports Minivision's two MiniFASNet checkpoints to ONNX, so the service runs them with onnxruntime
and the image carries no PyTorch. Runs in the Dockerfile's first stage.

    python scripts/export_minifasnet.py <downloads folder> <output folder>

<downloads folder> holds the files from models.lock, including MiniFASNet.py (the model code).
"""

from __future__ import annotations

import sys
from collections import OrderedDict
from pathlib import Path

import torch

EXPORTS = (
    ("2.7_80x80_MiniFASNetV2.pth", "MiniFASNetV2", "minifasnet_v2_2.7.onnx"),
    ("4_0_0_80x80_MiniFASNetV1SE.pth", "MiniFASNetV1SE", "minifasnet_v1se_4.0.onnx"),
)
SIZE = 80


def main(downloads: Path, out: Path) -> None:
    sys.path.insert(0, str(downloads))
    import MiniFASNet  # noqa: PLC0415  (fetched with the weights)

    out.mkdir(parents=True, exist_ok=True)
    kernel = ((SIZE + 15) // 16, (SIZE + 15) // 16)
    for checkpoint, factory, target in EXPORTS:
        model = getattr(MiniFASNet, factory)(conv6_kernel=kernel)
        state = torch.load(downloads / checkpoint, map_location="cpu", weights_only=True)
        # Trained with DataParallel: keys start with "module.".
        state = OrderedDict((k[7:] if k.startswith("module.") else k, v) for k, v in state.items())
        model.load_state_dict(state)
        model.eval()
        torch.onnx.export(
            model,
            torch.zeros(1, 3, SIZE, SIZE),
            str(out / target),
            input_names=["input"],
            output_names=["logits"],
            opset_version=13,
            dynamo=False,
        )
        print(f"{target}: exported")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
