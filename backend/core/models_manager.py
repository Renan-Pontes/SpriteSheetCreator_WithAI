"""HF model download / readiness checks."""
from __future__ import annotations

from pathlib import Path
from typing import Callable

from backend import config  # noqa: F401 - ensures HF_HOME is set before any hf import

REQUIRED_MODELS: list[str] = [
    "lllyasviel/control_v11p_sd15_openpose",
    "stable-diffusion-v1-5/stable-diffusion-v1-5",
    "h94/IP-Adapter",
    "latent-consistency/lcm-lora-sdv1-5",
]

# Only the files the generation pipeline actually loads. The full repos carry
# multi-GB duplicates the app never touches (.ckpt singles, .bin/.safetensors
# twins, SDXL variants) — downloading everything would waste 25+ GB.
MODEL_FILE_PATTERNS: dict[str, list[str]] = {
    "lllyasviel/control_v11p_sd15_openpose": [
        "config.json",
        "diffusion_pytorch_model.safetensors",
    ],
    "stable-diffusion-v1-5/stable-diffusion-v1-5": [
        "model_index.json",
        "scheduler/*",
        "tokenizer/*",
        "feature_extractor/*",
        "text_encoder/config.json",
        "text_encoder/model.safetensors",
        "unet/config.json",
        "unet/diffusion_pytorch_model.safetensors",
        "vae/config.json",
        "vae/diffusion_pytorch_model.safetensors",
    ],
    # load_ip_adapter(subfolder="models", weight_name="ip-adapter_sd15.bin")
    # + the CLIP image encoder it pulls from the same repo (safetensors only —
    # a wildcard here would also require the 2.35 GB pytorch_model.bin twin).
    "h94/IP-Adapter": [
        "models/ip-adapter_sd15.bin",
        "models/image_encoder/config.json",
        "models/image_encoder/model.safetensors",
    ],
    "latent-consistency/lcm-lora-sdv1-5": [
        "pytorch_lora_weights.safetensors",
    ],
}


def models_ready() -> bool:
    """True when every file the pipeline needs is present in the local HF cache.

    Resolves each snapshot from the cache only (local_files_only raises when a
    needed file is missing or still partial), using the same allow_patterns as
    the downloader so unused repo files never affect readiness.
    """
    try:
        from huggingface_hub import snapshot_download  # lazy heavy import

        for repo_id in REQUIRED_MODELS:
            snapshot_download(
                repo_id,
                local_files_only=True,
                allow_patterns=MODEL_FILE_PATTERNS[repo_id],
            )
        return True
    except Exception:
        return False


def download_models(progress_cb: Callable[[int, int, str], None] | None = None) -> None:
    """Download every required repo (needed files only).
    progress_cb(done_repos, total_repos, repo_id)."""
    from huggingface_hub import snapshot_download  # lazy heavy import

    total = len(REQUIRED_MODELS)
    for done, repo_id in enumerate(REQUIRED_MODELS):
        if progress_cb is not None:
            progress_cb(done, total, repo_id)
        snapshot_path = Path(
            snapshot_download(repo_id, allow_patterns=MODEL_FILE_PATTERNS[repo_id])
        )
        # Leftover *.incomplete blobs (e.g. from an aborted full download) are
        # dead weight once the needed files resolved — drop them.
        blobs_dir = snapshot_path.parent.parent / "blobs"
        for partial in blobs_dir.glob("*.incomplete"):
            try:
                partial.unlink()
            except OSError:
                pass
    if progress_cb is not None:
        progress_cb(total, total, REQUIRED_MODELS[-1])
