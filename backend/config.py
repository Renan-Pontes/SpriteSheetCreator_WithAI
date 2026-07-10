"""Paths, environment and device detection.

IMPORTANT: this module sets HF_HOME at import time, so it must be imported
before any huggingface library anywhere in the project.
"""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path

BASE_DIR: Path = Path(__file__).resolve().parents[1]
OUTPUT_DIR: Path = BASE_DIR / "output"
MODELS_DIR: Path = BASE_DIR / "models"
FRONTEND_DIR: Path = BASE_DIR / "frontend"

OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
MODELS_DIR.mkdir(parents=True, exist_ok=True)

# Must happen before any huggingface import anywhere.
os.environ.setdefault("HF_HOME", str(MODELS_DIR))

PORT: int = int(os.environ.get("SPRITEAI_PORT", "8420"))


def torch_available() -> bool:
    return importlib.util.find_spec("torch") is not None


def mock_mode() -> bool:
    return os.environ.get("SPRITEAI_MOCK") == "1" or not torch_available()


def get_device() -> str:
    if not torch_available():
        return "cpu"
    import torch  # lazy heavy import

    return "cuda" if torch.cuda.is_available() else "cpu"
