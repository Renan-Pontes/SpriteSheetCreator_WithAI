"""SpriteGenerator: real AI pipeline (diffusers) + cutout (paper-doll) mode.

In cutout mode (no torch / SPRITEAI_MOCK=1) generation delegates to
``cutout.generate_cutout_frames``: clean, usable RGBA sprites animated from
the fitted rig — no text badges, no skeleton overlays, no ghosting.

v3 studio additions:
- ``fidelity`` -> ``pipe.set_ip_adapter_scale`` (mutates shared pipeline
  state, so it happens INSIDE the generation lock);
- anchor frame: frame 0 uses the base image as ip_adapter_image, frames 1+
  use the GENERATED frame 0 (flattened over white) — identity anchoring;
- ``generate_variations``: N single rest-pose images with distinct random
  seeds saved under output/_variations/<uuid>/ (no project);
- cooperative cancellation via ``should_stop`` (raises CancelledError).

PRO round (Parte 3.6) — per-character LoRA:
- ``lora_project``: slug of a project with a trained identity LoRA
  (output/<slug>/lora/pytorch_lora_weights.safetensors). When set, the
  adapter "character" is loaded/unloaded INSIDE the pipeline lock
  (set_adapters(["lcm", "character"], [1.0, 0.9])), the prompt gains the
  "sks game character" token and the IP-Adapter fidelity is capped at 0.5
  (the LoRA owns the identity). The pipeline state is ALWAYS restored at
  the end of the job (try/finally), even on exceptions/cancellation.
"""
from __future__ import annotations

import random
import re
import shutil
import threading
import time
import uuid
from contextlib import contextmanager
from typing import TYPE_CHECKING, Callable

from backend import config
from backend.jobs import CancelledError

if TYPE_CHECKING:  # pragma: no cover
    from PIL.Image import Image as PILImage

ProgressCb = Callable[[int, int, str], None]
ShouldStop = Callable[[], bool]

BASE_PROMPT = "full body game character sprite, side view, plain white background"
NEGATIVE_PROMPT = "blurry, deformed, multiple characters, text, watermark"

DEFAULT_FIDELITY = 0.85
_VARIATIONS_DIRNAME = "_variations"
_VARIATIONS_MAX_AGE_S = 24 * 3600

# Per-character LoRA (Parte 3.6)
LORA_WEIGHTS_NAME = "pytorch_lora_weights.safetensors"
LORA_TOKEN = "sks game character"
LORA_CHARACTER_SCALE = 0.9  # set_adapters(["lcm", "character"], [1.0, 0.9])
LORA_MAX_FIDELITY = 0.5  # IP-Adapter cap while the LoRA owns the identity
_SLUG_RE = re.compile(r"^[a-z0-9-]{1,64}$")


def _check_stop(should_stop: ShouldStop | None) -> None:
    if should_stop is not None and should_stop():
        raise CancelledError("geração cancelada")


def _flatten_white(img: "PILImage") -> "PILImage":
    """Flatten any transparency over white and return an RGB image."""
    from PIL import Image

    rgba = img if img.mode == "RGBA" else img.convert("RGBA")
    flat = Image.new("RGB", rgba.size, (255, 255, 255))
    flat.paste(rgba, mask=rgba.getchannel("A"))
    return flat


def _cleanup_variations(root) -> None:
    """Remove _variations subfolders older than 24h (best effort)."""
    try:
        entries = list(root.iterdir())
    except OSError:
        return
    now = time.time()
    for entry in entries:
        try:
            if entry.is_dir() and now - entry.stat().st_mtime > _VARIATIONS_MAX_AGE_S:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            continue


def _render_rig_rest(rig: dict, size: int) -> "PILImage":
    """Composite the rig parts at their rest positions (no rotation)."""
    from PIL import Image

    bones = {b.get("name"): b for b in rig.get("bones", [])}
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    parts = sorted(rig.get("parts", []), key=lambda p: p.get("z", 0))
    for part in parts:
        img = part.get("_image")
        bone = bones.get(part.get("bone"))
        if img is None or bone is None:
            continue
        img = img if img.mode == "RGBA" else img.convert("RGBA")
        x = int(round(float(bone["x"]) - float(part["pivot_x"])))
        y = int(round(float(bone["y"]) - float(part["pivot_y"])))
        layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        layer.paste(img, (x, y), img)  # paste handles negative offsets
        canvas = Image.alpha_composite(canvas, layer)
    return canvas


class SpriteGenerator:
    def __init__(self) -> None:
        # No model loading here — everything is lazy.
        self._pipe = None
        # Reentrant lock: serializes pipeline loading AND real generation.
        # The shared diffusers pipeline (LCMScheduler + IP-Adapter scale
        # state) is not thread-safe, and jobs.py runs each job in its own
        # thread — any mutation (set_ip_adapter_scale) happens inside it.
        self._lock = threading.RLock()

    def pipeline_lock(self):
        """The RLock serializing every use of the shared diffusers pipeline.

        Exposed so other GPU workloads (LoRA training in trainer.py) can
        serialize against generation instead of racing it for VRAM. Usage:
        ``with generator.pipeline_lock(): ...``.
        """
        return self._lock

    def is_ready(self) -> bool:
        if config.mock_mode():
            return True
        if self._pipe is not None:
            return True
        from backend.core import models_manager

        return models_manager.models_ready()

    def generate_frames(
        self,
        base_image: "PILImage",
        animation: str,
        num_frames: int,
        size: int,
        prompt: str = "",
        seed: int | None = None,
        progress_cb: ProgressCb | None = None,
        rig: dict | None = None,
        fidelity: float = DEFAULT_FIDELITY,
        should_stop: ShouldStop | None = None,
        lora_project: str | None = None,
    ) -> list:
        """Generate ``num_frames`` sprite frames (size x size PIL images).

        ``rig``: fitted rig from ``rig.build_rig`` — REQUIRED in cutout mode
        (it drives the paper-doll animation), ignored in real mode.
        ``fidelity``: IP-Adapter scale (0.4-1.0) — ignored in cutout mode.
        ``should_stop``: checked between frames; raises CancelledError.
        ``lora_project``: slug of a project with a trained identity LoRA;
        raises ValueError (pt-BR) when it has none. Ignored in cutout mode.
        Real mode returns RGB frames; cutout mode returns RGBA (transparent).
        """
        if seed is None:
            seed = random.randint(0, 2**31 - 1)
        _check_stop(should_stop)
        if config.mock_mode():
            if rig is None:
                raise ValueError("cutout mode requires a fitted rig (rig=None)")
            from backend.core import cutout

            # fidelity has no meaning without the AI pipeline: ignored.
            def cutout_cb(done: int, total: int, message: str) -> None:
                _check_stop(should_stop)
                if progress_cb is not None:
                    progress_cb(done, total, message)

            return cutout.generate_cutout_frames(
                rig, animation, num_frames, size, cutout_cb
            )
        return self._generate_real(
            base_image,
            animation,
            num_frames,
            size,
            prompt,
            seed,
            progress_cb,
            fidelity,
            should_stop,
            lora_project,
        )

    # ------------------------------------------------------------ variations
    def generate_variations(
        self,
        base_image: "PILImage",
        animation: str,
        count: int,
        size: int,
        prompt: str = "",
        fidelity: float = DEFAULT_FIDELITY,
        progress_cb: ProgressCb | None = None,
        rig: dict | None = None,
        should_stop: ShouldStop | None = None,
        lora_project: str | None = None,
    ) -> list[dict]:
        """Generate ``count`` rest-pose images with DISTINCT random seeds.

        No project is created: images go to output/_variations/<uuid>/ and
        the returned list is ``[{"seed": int, "url": "/output/..."}]``.
        Entries older than 24h are cleaned up on each call. In cutout mode
        the rig is rendered at rest ``count`` times (rig required).
        ``lora_project``: same semantics as in ``generate_frames``.
        """
        _check_stop(should_stop)
        count = max(1, int(count))
        seeds = random.sample(range(2**31), count)

        root = config.OUTPUT_DIR / _VARIATIONS_DIRNAME
        root.mkdir(parents=True, exist_ok=True)
        _cleanup_variations(root)
        batch_id = uuid.uuid4().hex
        batch_dir = root / batch_id
        batch_dir.mkdir(parents=True)

        results: list[dict] = []
        if config.mock_mode():
            if rig is None:
                raise ValueError("cutout mode requires a fitted rig (rig=None)")
            rest = _render_rig_rest(rig, size)
            for index, seed in enumerate(seeds):
                _check_stop(should_stop)
                rest.save(batch_dir / f"var_{index}.png")
                results.append(self._variation_entry(batch_id, index, seed))
                if progress_cb is not None:
                    progress_cb(index + 1, count, f"Variação {index + 1}/{count}")
            return results

        from backend.core import poses

        if progress_cb is not None:
            progress_cb(0, count, "Carregando modelos de IA...")
        pose_img = poses.render_openpose_image(
            poses.get_rest_keypoints(), size, size
        )
        base_rgb = _flatten_white(base_image)
        lora_dir = self._resolve_lora_dir(lora_project)
        full_prompt = self._full_prompt(prompt, lora_active=lora_dir is not None)

        with self._lock:
            pipe = self._load_pipeline()
            with self._character_adapter(pipe, lora_dir):
                self._apply_fidelity(
                    pipe, fidelity, lora_active=lora_dir is not None
                )
                device = config.get_device()
                for index, seed in enumerate(seeds):
                    _check_stop(should_stop)
                    image = self._run_pipe(
                        pipe, device, full_prompt, pose_img, base_rgb, size, seed
                    )
                    image.save(batch_dir / f"var_{index}.png")
                    results.append(self._variation_entry(batch_id, index, seed))
                    if progress_cb is not None:
                        progress_cb(
                            index + 1, count, f"Variação {index + 1}/{count}"
                        )
        return results

    @staticmethod
    def _variation_entry(batch_id: str, index: int, seed: int) -> dict:
        return {
            "seed": int(seed),
            "url": f"/output/{_VARIATIONS_DIRNAME}/{batch_id}/var_{index}.png",
        }

    # ------------------------------------------------------------- real mode
    def _load_pipeline(self):
        if self._pipe is not None:
            return self._pipe

        with self._lock:  # double-checked locking: load the pipeline only once
            if self._pipe is not None:
                return self._pipe

            import torch
            from diffusers import (
                ControlNetModel,
                LCMScheduler,
                StableDiffusionControlNetPipeline,
            )

            device = config.get_device()
            dtype = torch.float16 if device == "cuda" else torch.float32

            controlnet = ControlNetModel.from_pretrained(
                "lllyasviel/control_v11p_sd15_openpose", torch_dtype=dtype
            )
            pipe = StableDiffusionControlNetPipeline.from_pretrained(
                "stable-diffusion-v1-5/stable-diffusion-v1-5",
                controlnet=controlnet,
                safety_checker=None,
                requires_safety_checker=False,
                torch_dtype=dtype,
            )
            pipe.load_ip_adapter(
                "h94/IP-Adapter", subfolder="models", weight_name="ip-adapter_sd15.bin"
            )
            pipe.set_ip_adapter_scale(DEFAULT_FIDELITY)
            # Named adapter so per-character LoRAs can be combined with it
            # via set_adapters(["lcm", "character"], ...) — Parte 3.6.
            pipe.load_lora_weights(
                "latent-consistency/lcm-lora-sdv1-5", adapter_name="lcm"
            )
            pipe.scheduler = LCMScheduler.from_config(pipe.scheduler.config)
            if device == "cuda":
                pipe = pipe.to("cuda")

            self._pipe = pipe
            return pipe

    @staticmethod
    def _full_prompt(prompt: str, lora_active: bool = False) -> str:
        base = f"{LORA_TOKEN}, {BASE_PROMPT}" if lora_active else BASE_PROMPT
        if prompt.strip():
            return f"{base}, {prompt.strip()}"
        return base

    @staticmethod
    def _apply_fidelity(pipe, fidelity: float, lora_active: bool = False) -> None:
        """Set the IP-Adapter scale. Mutates SHARED pipeline state — the
        caller MUST hold self._lock. With an active character LoRA the
        effective fidelity is capped at LORA_MAX_FIDELITY (the LoRA owns
        the identity; a strong IP-Adapter would fight it)."""
        try:
            value = float(fidelity)
        except (TypeError, ValueError, OverflowError):
            value = DEFAULT_FIDELITY
        value = min(1.0, max(0.4, value))
        if lora_active:
            value = min(value, LORA_MAX_FIDELITY)
        pipe.set_ip_adapter_scale(value)

    @staticmethod
    def _resolve_lora_dir(lora_project: str | None):
        """Validate the slug and return the project's lora/ dir (or None).

        Raises ValueError (pt-BR — surfaces as the job error/toast) when the
        slug is malformed or the trained weights file does not exist.
        """
        if not lora_project:
            return None
        slug = str(lora_project).strip()
        if not _SLUG_RE.fullmatch(slug) or slug.startswith("_"):
            raise ValueError(f"Projeto de identidade LoRA inválido: {lora_project}.")
        out_root = config.OUTPUT_DIR.resolve()
        lora_dir = (config.OUTPUT_DIR / slug / "lora").resolve()
        if lora_dir.parent.parent != out_root:
            raise ValueError(f"Projeto de identidade LoRA inválido: {lora_project}.")
        if not (lora_dir / LORA_WEIGHTS_NAME).is_file():
            raise ValueError(
                f"O projeto {slug} não possui uma identidade LoRA treinada."
            )
        return lora_dir

    @contextmanager
    def _character_adapter(self, pipe, lora_dir):
        """Load the per-character LoRA as adapter "character" and ALWAYS
        restore the pipeline to LCM-only afterwards (even on exception or
        cancellation). Mutates shared state: caller MUST hold self._lock.
        """
        if lora_dir is None:
            yield False
            return
        try:  # defensive: drop a stale adapter left by a crashed load
            pipe.delete_adapters("character")
        except Exception:
            pass
        # load_lora_weights is INSIDE the try guarded by the restoring finally:
        # a partial/failed load that leaves the "character" adapter active must
        # still be torn down, or a later non-LoRA generation would silently run
        # with the stale adapter (contract 3.6: state ALWAYS restored).
        try:
            pipe.load_lora_weights(
                str(lora_dir), weight_name=LORA_WEIGHTS_NAME, adapter_name="character"
            )
            pipe.set_adapters(
                ["lcm", "character"],
                adapter_weights=[1.0, LORA_CHARACTER_SCALE],
            )
            yield True
        finally:
            try:
                pipe.delete_adapters("character")
            except Exception:
                pass
            try:
                pipe.set_adapters(["lcm"], adapter_weights=[1.0])
            except Exception:
                pass

    @staticmethod
    def _run_pipe(pipe, device, full_prompt, pose_img, ip_image, size, seed):
        """One pipeline run -> RGB PIL image. Caller MUST hold self._lock."""
        import torch

        generator_t = torch.Generator(device=device).manual_seed(seed)
        result = pipe(
            prompt=full_prompt,
            negative_prompt=NEGATIVE_PROMPT,
            image=pose_img,
            ip_adapter_image=ip_image,
            num_inference_steps=8,
            guidance_scale=1.5,
            width=size,
            height=size,
            generator=generator_t,
        )
        return result.images[0].convert("RGB")

    def _generate_real(
        self,
        base_image: "PILImage",
        animation: str,
        num_frames: int,
        size: int,
        prompt: str,
        seed: int,
        progress_cb: ProgressCb | None,
        fidelity: float,
        should_stop: ShouldStop | None,
        lora_project: str | None = None,
    ) -> list:
        from backend.core import poses

        if progress_cb is not None:
            progress_cb(0, num_frames, "Carregando modelos de IA...")

        pose_images = poses.get_pose_images(animation, num_frames, size, size)

        # Flatten transparency over WHITE before RGB conversion: a plain
        # convert("RGB") composites the alpha over black, which darkens the
        # IP-Adapter conditioning and fights the white-background prompt.
        base_rgb = _flatten_white(base_image)
        lora_dir = self._resolve_lora_dir(lora_project)
        full_prompt = self._full_prompt(prompt, lora_active=lora_dir is not None)

        # Serialize real generation: the pipeline/scheduler holds mutable
        # per-run state (incl. the IP-Adapter scale and LoRA adapters set
        # below) and must not be executed by two threads at once.
        with self._lock:
            pipe = self._load_pipeline()
            with self._character_adapter(pipe, lora_dir):
                self._apply_fidelity(
                    pipe, fidelity, lora_active=lora_dir is not None
                )
                device = config.get_device()

                frames: list = []
                anchor_rgb = None  # generated frame 0, flattened over white
                for index, pose_img in enumerate(pose_images):
                    _check_stop(should_stop)
                    # Anchor frame: frame 0 conditions on the base image;
                    # frames 1+ condition on the GENERATED frame 0 — anchors
                    # identity to the generated look and reduces drift.
                    ip_image = base_rgb if anchor_rgb is None else anchor_rgb
                    # Fresh generator, SAME seed every frame => consistency.
                    frame = self._run_pipe(
                        pipe, device, full_prompt, pose_img, ip_image, size, seed
                    )
                    if index == 0 and num_frames > 1:
                        anchor_rgb = _flatten_white(frame)
                    frames.append(frame)
                    if progress_cb is not None:
                        progress_cb(
                            index + 1,
                            num_frames,
                            f"Frame {index + 1}/{num_frames}",
                        )
        return frames


generator = SpriteGenerator()
