# syntax=docker/dockerfile:1
# OctaP eKYC service. Build from this folder: docker build -t octap-ekyc ekyc

# --- 1. Models: download (checksums in models.lock) and export MiniFASNet to ONNX. PyTorch stays here.
FROM python:3.12-slim-bookworm AS models
WORKDIR /build
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.9.1 \
 && pip install --no-cache-dir onnx==1.19.1
COPY models.lock ./
COPY scripts/fetch_models.py scripts/export_minifasnet.py ./scripts/
RUN python scripts/fetch_models.py models.lock downloads \
 && python scripts/export_minifasnet.py downloads models \
 && cp downloads/face_detection_yunet_2023mar.onnx downloads/face_recognition_sface_2021dec.onnx \
       downloads/face_landmarker.task models/

# --- 2. The service.
FROM python:3.12-slim-bookworm AS runtime
# Tesseract with Vietnamese for the card's text; GL, EGL and GLib for OpenCV and MediaPipe.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-vie libgl1 libegl1 libgles2 libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin ekyc
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=models /build/models /app/models
COPY app /app/app
# OMP_THREAD_LIMIT=1: Tesseract's OpenMP threads fight over the task's one vCPU and run about twice as
# slow; a card that can't be read took 40 s on staging, near Core's wait.
ENV EKYC_MODELS_DIR=/app/models \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=2 \
    OMP_THREAD_LIMIT=1 \
    MPLCONFIGDIR=/tmp/matplotlib \
    OPENCV_IO_MAX_IMAGE_PIXELS=40000000
USER ekyc
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if b'ok' in urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4).read() else 1)"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1", "--no-access-log"]

# --- 3. Tests: docker build --target test ekyc  (the build fails if a test does)
FROM runtime AS test
USER root
COPY requirements-test.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY tests /app/tests
COPY scripts /app/scripts
COPY ruff.toml /app/
RUN ruff check app tests scripts && ruff format --check app tests scripts
RUN EKYC_SERVICE_KEY=test-key python -m pytest -q -p no:cacheprovider /app/tests
USER ekyc
