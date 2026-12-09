# Third-party models

The image downloads these when it is built (`models.lock`). None is stored in this repository.

| Model | Used for | Source | Licence |
| --- | --- | --- | --- |
| YuNet (`face_detection_yunet_2023mar.onnx`) | Finding faces | [opencv/opencv_zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet), Shiqi Yu | MIT |
| SFace (`face_recognition_sface_2021dec.onnx`) | Face embeddings, matching | [opencv/opencv_zoo](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) | Apache-2.0 |
| MediaPipe Face Landmarker (`face_landmarker.task`) | Head turn, closed eyes, smile | [Google AI Edge](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) | Apache-2.0 |
| MiniFASNetV2 / MiniFASNetV1SE and their model code | Passive anti-spoofing | [minivision-ai/Silent-Face-Anti-Spoofing](https://github.com/minivision-ai/Silent-Face-Anti-Spoofing) | Apache-2.0 |
| Tesseract with `eng` and `vie` data (Debian packages) | MRZ and front text | [tesseract-ocr](https://github.com/tesseract-ocr/tesseract) | Apache-2.0 |

The MiniFASNet checkpoints are converted to ONNX during the build (`scripts/export_minifasnet.py`);
the converted files are derivatives under the same licence.
