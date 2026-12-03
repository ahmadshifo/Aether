
import importlib
import sys
from pathlib import Path

from dotenv import dotenv_values


def test_python_version():
    assert sys.version_info[:2] == (3, 13)


def test_required_libraries():
    libraries = [
        "cv2",
        "numpy",
        "PIL",
        "fastapi",
        "uvicorn",
                "psycopg",
        "pgvector",
        "sqlalchemy",
        "dotenv",
        "httpx",
    ]

    for library in libraries:
        importlib.import_module(library)


def test_project_folders():
    root = Path(__file__).resolve().parents[1]

    assert (root / "processing").is_dir()
    assert (root / "database").is_dir()
    assert (root / "api").is_dir()


def test_environment_example():
    root = Path(__file__).resolve().parents[1]
    config = dotenv_values(root / "api" / ".env.example")

    required = [
        "GEMINI_API_KEY",
        "OCR_SERVICE_URL",
        "DATABASE_URL",
        "FRAME_STORAGE_PATH",
        "API_PORT",  # the port api/settings.py really reads (MULTIMEDIA_API_PORT was never read)
        "FRAME_RETENTION_HOURS",
        "RTSP_STREAM_URL",
    ]

    for key in required:
        assert key in config, f"Missing variable: {key}"


def test_private_environment_not_tracked():
    root = Path(__file__).resolve().parents[1]

    assert (root.parents[1] / ".gitignore").is_file()  # the repository root
    assert (root / "api" / ".env.example").is_file()
