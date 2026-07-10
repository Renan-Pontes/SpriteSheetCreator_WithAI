"""DreamBooth-LoRA INLINE training for per-character identity (Parte 3.6).

Trains a rank-16 LoRA on the SD15 UNet (peft) from the project's image
collection so generation keeps the character's identity ("sks game
character" token). No external script is spawned: the training loop lives
here, equivalent to diffusers' train_dreambooth_lora.py with:
  - base model: stable-diffusion-v1-5 (local HF cache, HF_HOME=models/)
  - LoRA rank 16 on the UNet attention projections (to_q/to_k/to_v/to_out.0)
  - lr 1e-4, batch 1, fp16 (autocast + GradScaler), NO prior preservation
  - instance prompt "a photo of sks game character"
  - gradient checkpointing (VRAM target <= 10 GB; SDPA native, no xformers)

Dataset = every image of the project collection (base.png + images/*.png),
flattened over white and resized to 512x512. Latents and the (single) text
embedding are precomputed once, so each step only runs the UNet.

Plumbing spec for routes.py (owner: PRO-BACKEND):
  POST /api/projects/{slug}/lora/train  body {"steps"?: int 400-1500 def 800}
      -> 409 pt-BR if len(collect_dataset(dir)) < MIN_DATASET_IMAGES
         (suggest "Gerar 4 variações" + add to collection);
      -> jobs.submit(lambda report, should_stop:
             train_character_lora(project_dir, steps,
                                  progress_cb=..., should_stop=should_stop))
  GET    /api/projects/{slug}/lora   -> lora_status(project_dir)
  DELETE /api/projects/{slug}/lora   -> delete_lora(project_dir)

The GPU-heavy phase runs holding generator.pipeline_lock() so training never
races the shared diffusers pipeline for VRAM.
"""
from __future__ import annotations

import gc
import json
import random
import time
from datetime import datetime
from pathlib import Path
from typing import Callable

from backend import config
from backend.jobs import CancelledError

ProgressCb = Callable[[int, int, str], None]
ShouldStop = Callable[[], bool]

MODEL_ID = "stable-diffusion-v1-5/stable-diffusion-v1-5"
INSTANCE_PROMPT = "a photo of sks game character"
LORA_RANK = 16
LEARNING_RATE = 1e-4
WEIGHT_DECAY = 1e-2
MAX_GRAD_NORM = 1.0
RESOLUTION = 512
DEFAULT_STEPS = 800
MIN_STEPS = 50  # the endpoint validates 400-1500; short runs are for tests
MAX_STEPS = 4000
MIN_DATASET_IMAGES = 4
WEIGHTS_NAME = "pytorch_lora_weights.safetensors"
TRAIN_JSON = "train.json"


# ----------------------------------------------------------------- helpers
def lora_dir(project_dir) -> Path:
    return Path(project_dir) / "lora"


def weights_path(project_dir) -> Path:
    return lora_dir(project_dir) / WEIGHTS_NAME


def lora_status(project_dir) -> dict:
    """Shape of GET /api/projects/{slug}/lora: {"trained": bool, "train"?}."""
    if not weights_path(project_dir).is_file():
        return {"trained": False}
    status: dict = {"trained": True}
    train_path = lora_dir(project_dir) / TRAIN_JSON
    if train_path.is_file():
        try:
            status["train"] = json.loads(train_path.read_text(encoding="utf-8"))
        except Exception:
            pass  # weights exist; metadata is best-effort
    return status


def delete_lora(project_dir) -> bool:
    """Remove the trained LoRA. Returns True when something was deleted."""
    directory = lora_dir(project_dir)
    if not directory.is_dir():
        return False
    removed = False
    for name in (WEIGHTS_NAME, TRAIN_JSON):
        path = directory / name
        if path.is_file():
            try:
                path.unlink()
                removed = True
            except OSError:
                pass
    try:  # drop the dir when empty (best effort)
        directory.rmdir()
    except OSError:
        pass
    return removed


def collect_dataset(project_dir) -> list[tuple[str, Path]]:
    """(image_id, path) for every image of the project collection."""
    project_dir = Path(project_dir)
    items: list[tuple[str, Path]] = []
    base = project_dir / "base.png"
    if base.is_file():
        items.append(("base", base))
    images_dir = project_dir / "images"
    if images_dir.is_dir():
        for path in sorted(images_dir.glob("*.png")):
            items.append((path.stem, path))
    return items


def _check_stop(should_stop: ShouldStop | None) -> None:
    if should_stop is not None and should_stop():
        raise CancelledError("treino de LoRA cancelado")


def _flatten_white_square(path: Path, resolution: int):
    """Load an image, flatten transparency over WHITE and resize to a
    resolution x resolution RGB square (the training resolution)."""
    from PIL import Image

    img = Image.open(path)
    img.load()
    rgba = img if img.mode == "RGBA" else img.convert("RGBA")
    flat = Image.new("RGB", rgba.size, (255, 255, 255))
    flat.paste(rgba, mask=rgba.getchannel("A"))
    if flat.size != (resolution, resolution):
        flat = flat.resize((resolution, resolution), Image.LANCZOS)
    return flat


# ------------------------------------------------------------------- train
def train_character_lora(
    project_dir,
    steps: int = DEFAULT_STEPS,
    progress_cb: ProgressCb | None = None,
    should_stop: ShouldStop | None = None,
    resolution: int = RESOLUTION,
) -> dict:
    """Train the character LoRA and save it under <project>/lora/.

    Writes ``pytorch_lora_weights.safetensors`` (diffusers format, loadable
    with ``pipe.load_lora_weights``) plus ``train.json`` and returns the
    train.json dict. Raises ValueError (pt-BR) when the dataset is too
    small, RuntimeError when AI deps are unavailable and CancelledError
    when ``should_stop()`` turns true between steps (nothing is saved).
    """
    project_dir = Path(project_dir)
    if not config.torch_available():
        raise RuntimeError(
            "O treino de LoRA requer as dependências de IA (PyTorch). "
            "Execute install_ai.bat para instalá-las."
        )
    if config.mock_mode():
        raise RuntimeError(
            "O treino de LoRA não está disponível no modo recorte (sem IA)."
        )
    try:
        steps = int(steps)
    except (TypeError, ValueError, OverflowError):
        steps = DEFAULT_STEPS
    steps = max(MIN_STEPS, min(MAX_STEPS, steps))

    dataset = collect_dataset(project_dir)
    if len(dataset) < MIN_DATASET_IMAGES:
        raise ValueError(
            f"A coleção do projeto tem só {len(dataset)} imagem(ns); o treino "
            f"de identidade precisa de pelo menos {MIN_DATASET_IMAGES}. Use "
            '"Gerar 4 variações" e adicione as imagens à coleção do projeto.'
        )

    if progress_cb is not None:
        progress_cb(0, steps, "Preparando o treino (carregando modelos)...")
    _check_stop(should_stop)

    # Serialize against the shared generation pipeline: two CUDA workloads
    # at once (training + ControlNet generation) can OOM a 12 GB card.
    from backend.core.generator import generator as sprite_generator

    with sprite_generator.pipeline_lock():
        # The lock only prevents concurrent EXECUTION; a previously loaded
        # generation pipeline stays resident on the GPU (~4 GB on SD15 +
        # ControlNet + IP-Adapter). Free it here (under the lock) so training
        # gets the full VRAM budget; generation rebuilds it lazily afterwards.
        _offload_generation_pipeline(sprite_generator)
        return _train_locked(
            project_dir, dataset, steps, resolution, progress_cb, should_stop
        )


def _offload_generation_pipeline(sprite_generator) -> None:
    """Reclaim the cached generation pipeline's VRAM before a training run.

    Drops the shared diffusers pipeline (moving it off the GPU and clearing
    the CUDA cache) while holding ``generator.pipeline_lock()``. The next
    generation lazily reloads it via ``_load_pipeline``. Best effort: any
    failure here must not abort the training the caller is about to start.
    """
    pipe = getattr(sprite_generator, "_pipe", None)
    if pipe is None:
        return
    try:
        pipe.to("cpu")
    except Exception:
        pass
    sprite_generator._pipe = None
    del pipe
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _train_locked(
    project_dir: Path,
    dataset: list[tuple[str, Path]],
    steps: int,
    resolution: int,
    progress_cb: ProgressCb | None,
    should_stop: ShouldStop | None,
) -> dict:
    import numpy as np
    import torch
    import torch.nn.functional as F
    from diffusers import (
        AutoencoderKL,
        DDPMScheduler,
        StableDiffusionPipeline,
        UNet2DConditionModel,
    )
    from diffusers.training_utils import cast_training_params
    from diffusers.utils import convert_state_dict_to_diffusers
    from peft import LoraConfig
    from peft.utils import get_peft_model_state_dict
    from transformers import CLIPTextModel, CLIPTokenizer

    device = "cuda" if torch.cuda.is_available() else "cpu"
    on_cuda = device == "cuda"
    weight_dtype = torch.float16 if on_cuda else torch.float32
    if on_cuda:
        torch.cuda.reset_peak_memory_stats()

    started = time.time()
    unet = None
    optimizer = None
    posteriors: list = []
    try:
        # ---------------- text embedding (computed once, encoder freed)
        tokenizer = CLIPTokenizer.from_pretrained(MODEL_ID, subfolder="tokenizer")
        text_encoder = CLIPTextModel.from_pretrained(
            MODEL_ID, subfolder="text_encoder", torch_dtype=weight_dtype
        ).to(device)
        text_encoder.requires_grad_(False)
        tokens = tokenizer(
            INSTANCE_PROMPT,
            padding="max_length",
            max_length=tokenizer.model_max_length,
            truncation=True,
            return_tensors="pt",
        )
        with torch.no_grad():
            prompt_embeds = text_encoder(tokens.input_ids.to(device))[0]
        prompt_embeds = prompt_embeds.to(device=device, dtype=weight_dtype)
        del text_encoder, tokenizer
        _check_stop(should_stop)

        # ---------------- VAE latents (fp32 encode for stability, then freed)
        if progress_cb is not None:
            progress_cb(0, steps, "Preparando o dataset (latentes)...")
        vae = AutoencoderKL.from_pretrained(
            MODEL_ID, subfolder="vae", torch_dtype=torch.float32
        ).to(device)
        vae.requires_grad_(False)
        vae_scaling = float(vae.config.scaling_factor)
        for _image_id, path in dataset:
            pil = _flatten_white_square(path, resolution)
            pixels = np.asarray(pil, dtype=np.float32) / 127.5 - 1.0  # [-1, 1]
            tensor = (
                torch.from_numpy(pixels).permute(2, 0, 1).unsqueeze(0).to(device)
            )
            with torch.no_grad():
                # latent_dist survives the VAE: it only holds a small tensor;
                # .sample() per step re-adds encoder noise (cheap augmentation)
                posteriors.append(vae.encode(tensor).latent_dist)
        del vae
        gc.collect()
        if on_cuda:
            torch.cuda.empty_cache()
        _check_stop(should_stop)

        # ---------------- UNet + LoRA (rank 16, gaussian init, peft)
        if progress_cb is not None:
            progress_cb(0, steps, "Carregando o UNet e aplicando o LoRA...")
        noise_scheduler = DDPMScheduler.from_pretrained(
            MODEL_ID, subfolder="scheduler"
        )
        unet = UNet2DConditionModel.from_pretrained(
            MODEL_ID, subfolder="unet", torch_dtype=weight_dtype
        ).to(device)
        unet.requires_grad_(False)
        unet.add_adapter(
            LoraConfig(
                r=LORA_RANK,
                lora_alpha=LORA_RANK,
                init_lora_weights="gaussian",
                target_modules=["to_k", "to_q", "to_v", "to_out.0"],
            )
        )
        if on_cuda:
            # fp16 base + fp32 trainable LoRA params (GradScaler needs fp32)
            cast_training_params(unet, dtype=torch.float32)
        unet.enable_gradient_checkpointing()
        unet.train()

        lora_params = [p for p in unet.parameters() if p.requires_grad]
        optimizer = torch.optim.AdamW(
            lora_params,
            lr=LEARNING_RATE,
            betas=(0.9, 0.999),
            weight_decay=WEIGHT_DECAY,
            eps=1e-8,
        )
        scaler = torch.amp.GradScaler(device, enabled=on_cuda)
        num_train_timesteps = int(noise_scheduler.config.num_train_timesteps)
        prediction_type = str(
            getattr(noise_scheduler.config, "prediction_type", "epsilon")
        )
        _check_stop(should_stop)

        # ---------------- loop (batch 1; epoch-shuffled dataset order)
        order = list(range(len(posteriors)))
        random.shuffle(order)
        last_loss = 0.0
        for step in range(1, steps + 1):
            _check_stop(should_stop)
            cursor = (step - 1) % len(order)
            if cursor == 0 and step > 1:
                random.shuffle(order)

            latents = posteriors[order[cursor]].sample() * vae_scaling
            noise = torch.randn_like(latents)
            timestep = torch.randint(
                0, num_train_timesteps, (1,), device=device
            ).long()
            noisy = noise_scheduler.add_noise(latents, noise, timestep)
            noisy = noisy.to(weight_dtype)

            with torch.autocast(device, dtype=torch.float16, enabled=on_cuda):
                pred = unet(
                    noisy, timestep, encoder_hidden_states=prompt_embeds
                ).sample
            if prediction_type == "v_prediction":
                target = noise_scheduler.get_velocity(latents, noise, timestep)
            else:  # SD15 = epsilon
                target = noise
            loss = F.mse_loss(pred.float(), target.float())

            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(lora_params, MAX_GRAD_NORM)
            scaler.step(optimizer)
            scaler.update()
            optimizer.zero_grad(set_to_none=True)

            last_loss = float(loss.detach())
            if progress_cb is not None:
                progress_cb(
                    step, steps, f"Passo {step}/{steps} (loss {last_loss:.3f})"
                )

        # ---------------- save (diffusers layout: load_lora_weights-ready)
        _check_stop(should_stop)
        unet.eval()
        lora_state = convert_state_dict_to_diffusers(
            get_peft_model_state_dict(unet)
        )
        out_dir = lora_dir(project_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        StableDiffusionPipeline.save_lora_weights(
            save_directory=str(out_dir),
            unet_lora_layers=lora_state,
            safe_serialization=True,
        )

        duration = time.time() - started
        peak_vram_gb = (
            round(torch.cuda.max_memory_allocated() / 2**30, 2) if on_cuda else 0.0
        )
        info = {
            "version": 1,
            "steps": steps,
            "learning_rate": LEARNING_RATE,
            "rank": LORA_RANK,
            "resolution": resolution,
            "instance_prompt": INSTANCE_PROMPT,
            "base_model": MODEL_ID,
            "images": [image_id for image_id, _ in dataset],
            "num_images": len(dataset),
            "duration_s": round(duration, 1),
            "seconds_per_step": round(duration / max(steps, 1), 3),
            "peak_vram_gb": peak_vram_gb,
            "device": device,
            "last_loss": round(last_loss, 4),
            "finished_at": datetime.now().isoformat(timespec="seconds"),
        }
        (out_dir / TRAIN_JSON).write_text(
            json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        if progress_cb is not None:
            progress_cb(steps, steps, "Treino concluído.")
        return info
    finally:
        del unet, optimizer, posteriors
        gc.collect()
        if on_cuda:
            import torch as _torch

            _torch.cuda.empty_cache()


# Backward-compatible alias: early plumbing referenced ``train_lora``.
train_lora = train_character_lora
