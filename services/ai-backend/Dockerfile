# Member 2: runs the web AI backend on internal port 8002 and keeps API credentials outside the image.
# Build with the shared face blurrer available: docker build -f services/ai-backend/Dockerfile .
FROM python:3.12-slim
WORKDIR /aether/services/ai-backend
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
COPY services/ai-backend/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY services/ai-backend/app/ ./app/
COPY services/media-pipeline/processing/__init__.py services/media-pipeline/processing/face_blur.py services/media-pipeline/processing/image_utils.py /aether/services/media-pipeline/processing/
COPY services/media-pipeline/processing/models/face_detection_yunet_2023mar.onnx /aether/services/media-pipeline/processing/models/
EXPOSE 8002
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8002"]
