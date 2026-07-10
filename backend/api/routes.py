"""All HTTP endpoints, under /api (contract: docs/ARCHITECTURE.md, Parte 2).

Errors are 4xx with {"detail": "mensagem em pt-BR"}. Every project slug in a
path is resolved against OUTPUT_DIR (no traversal); user-provided names
(projects, images, bones, parts, animations) are slugified server-side.
"""
from __future__ import annotations

import base64
import io
import json
import math
import random
import re
import shutil
import time
import unicodedata
from datetime import datetime

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from starlette.concurrency import run_in_threadpool

from backend import config
from backend.core import models_manager
from backend.jobs import CancelledError, jobs

router = APIRouter(prefix="/api")

VALID_SIZES = (256, 384, 512, 768)
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB
MAX_MASK_BYTES = 4 * 1024 * 1024  # 4 MB per mask (decoded)
MAX_MASKS_TOTAL_BYTES = 32 * 1024 * 1024  # 32 MB per request (decoded)
MAX_RIG_BODY_BYTES = 48 * 1024 * 1024  # raw JSON body cap for PUT rig
MAX_ANIM_BODY_BYTES = 512 * 1024  # 512 KB animation document
MAX_SMALL_BODY_BYTES = 256 * 1024  # cap for small JSON bodies (export, POST rig)
MAX_BONES = 128
MAX_PARTS = 256
MAX_KEYFRAMES = 512
VALID_EASINGS = ("linear", "in", "out", "in-out", "hold")  # contract 3.1
VALID_PIXELATE = (0, 32, 48, 64, 96, 128)  # contract 3.4 (0 = off)
LORA_MIN_IMAGES = 4
LORA_STEPS_RANGE = (400, 1500)
LORA_DEFAULT_STEPS = 800
VERSION = "3.0.0"

_SLUG_RE = re.compile(r"^[a-z0-9-]{1,64}$")


# --------------------------------------------------------------- small utils
def _slug(name: str) -> str:
    """Slugify to [a-z0-9-] (max 64 chars). Returns "" when nothing is left."""
    normalized = unicodedata.normalize("NFKD", str(name or ""))
    ascii_name = normalized.encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", "-", ascii_name).strip("-")[:64]


def _slug_name(name: str) -> str:
    """Slug for bone/part names. Underscores are preserved so v1-migrated
    rigs (upper_arm_r, shin_l, ...) round-trip through the studio."""
    normalized = unicodedata.normalize("NFKD", str(name or ""))
    ascii_name = normalized.encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9_-]+", "-", ascii_name).strip("-")[:64]


def _parse_int(raw: str | None, field_label: str) -> int | None:
    if raw is None or str(raw).strip() == "":
        return None
    try:
        return int(str(raw).strip())
    except (ValueError, OverflowError):
        raise HTTPException(
            status_code=400, detail=f"Valor inválido para {field_label}."
        ) from None


def _parse_float(raw: str | None, field_label: str) -> float | None:
    if raw is None or str(raw).strip() == "":
        return None
    try:
        value = float(str(raw).strip())
    except (ValueError, OverflowError):
        raise HTTPException(
            status_code=400, detail=f"Valor inválido para {field_label}."
        ) from None
    if not math.isfinite(value):
        raise HTTPException(
            status_code=400, detail=f"Valor inválido para {field_label}."
        )
    return value


def _parse_bool(raw: str | None, default: bool = True) -> bool:
    if raw is None or str(raw).strip() == "":
        return default
    return str(raw).strip().lower() not in ("false", "0", "nao", "não", "no")


def _jnum(value, label: str, lo: float, hi: float) -> float:
    """Validate a number coming from a JSON document (fase-2 pattern:
    everything wrapped against OverflowError / non-finite values)."""
    bad = HTTPException(status_code=400, detail=f"Valor inválido para {label}.")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise bad
    try:
        out = float(value)
    except (ValueError, OverflowError):
        raise bad from None
    if not math.isfinite(out):
        raise bad
    if not (lo <= out <= hi):
        raise HTTPException(
            status_code=400, detail=f"{label} deve estar entre {lo:g} e {hi:g}."
        )
    return out


def _jint(value, label: str, lo: int, hi: int) -> int:
    out = _jnum(value, label, lo, hi)
    if out != int(out):
        raise HTTPException(
            status_code=400, detail=f"{label} deve ser um número inteiro."
        )
    return int(out)


def _stop_check(should_stop) -> None:
    if should_stop is not None and should_stop():
        raise CancelledError("cancelado")


def _apply_flips(img, flip_x: bool, flip_y: bool):
    """Mirror the input image BEFORE any processing (contract: Flip)."""
    from PIL import Image

    if flip_x:
        img = img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if flip_y:
        img = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    return img


async def _read_image_upload(image: UploadFile):
    """Read an uploaded image with a hard size cap and decode it off-loop."""
    from PIL import Image

    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await image.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=413,
                detail="Imagem muito grande. O tamanho máximo é 25 MB.",
            )
        chunks.append(chunk)
    data = b"".join(chunks)

    def _decode(raw: bytes):
        img = Image.open(io.BytesIO(raw))
        img.load()
        return img

    try:
        return await run_in_threadpool(_decode, data)
    except Exception:
        raise HTTPException(
            status_code=400, detail="Arquivo de imagem inválido ou corrompido."
        ) from None


async def _read_json_body(
    request: Request, max_bytes: int, too_big: str, allow_empty: bool = False
) -> dict:
    """Read a JSON request body enforcing a byte cap (413 above it).
    ``allow_empty`` turns a bodyless request into {} (optional payloads)."""
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail=too_big)
        chunks.append(chunk)
    raw = b"".join(chunks)
    if allow_empty and not raw.strip():
        return {}
    try:
        payload = json.loads(raw.decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=400, detail="JSON inválido.") from None
    if allow_empty and payload is None:
        return {}
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="JSON inválido.")
    return payload


# ---------------------------------------------------------- pixel art (3.4)
def _coerce_int(raw, label: str) -> int | None:
    """Int from a form string OR a JSON number; None when absent/empty."""
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise HTTPException(status_code=400, detail=f"Valor inválido para {label}.")
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float):
        if not math.isfinite(raw) or raw != int(raw):
            raise HTTPException(
                status_code=400, detail=f"Valor inválido para {label}."
            )
        return int(raw)
    if isinstance(raw, str):
        return _parse_int(raw, label)
    raise HTTPException(status_code=400, detail=f"Valor inválido para {label}.")


def _coerce_bool(raw, default: bool = False) -> bool:
    if isinstance(raw, bool):
        return raw
    if raw is None:
        return default
    return _parse_bool(str(raw), default=default)


def _parse_pixel_options(pixelate, pixel_colors, pixel_dither) -> tuple[int, int, bool]:
    """Validate the pixel-art trio (generate form or export JSON body):
    -> (pixelate 0|32|48|64|96|128, pixel_colors 8-64, pixel_dither)."""
    pixelate_value = _coerce_int(pixelate, "pixelate")
    if pixelate_value is None:
        pixelate_value = 0
    if pixelate_value not in VALID_PIXELATE:
        raise HTTPException(
            status_code=400,
            detail="Valor inválido para pixelate. Use 0, 32, 48, 64, 96 ou 128.",
        )
    colors_value = _coerce_int(pixel_colors, "pixel_colors")
    if colors_value is None:
        colors_value = 24
    if not (8 <= colors_value <= 64):
        raise HTTPException(
            status_code=400,
            detail="O número de cores (pixel_colors) deve estar entre 8 e 64.",
        )
    return pixelate_value, colors_value, _coerce_bool(pixel_dither, default=False)


def _resolve_project_dir(project: str):
    """Resolve output/<project>, guarding against path traversal (404)."""
    not_found = HTTPException(status_code=404, detail="Projeto não encontrado.")
    if (
        not project
        or project in (".", "..")
        or project.startswith("_")
        or "/" in project
        or "\\" in project
        or ":" in project
    ):
        raise not_found
    out_root = config.OUTPUT_DIR.resolve()
    project_dir = (config.OUTPUT_DIR / project).resolve()
    if project_dir.parent != out_root or not (project_dir / "metadata.json").is_file():
        raise not_found
    return project_dir


def _load_metadata(project_dir) -> dict:
    try:
        return json.loads((project_dir / "metadata.json").read_text(encoding="utf-8"))
    except Exception:
        raise HTTPException(
            status_code=404, detail="Projeto não encontrado."
        ) from None


def _project_size(meta: dict) -> int:
    try:
        size = int(meta.get("size", 512))
    except (TypeError, ValueError, OverflowError):
        size = 512
    return size if size in VALID_SIZES else 512


def _strip_private(node):
    """Deep-copy JSON-ish data dropping keys that start with "_" (e.g. the
    PIL images rig modules carry in parts)."""
    if isinstance(node, dict):
        return {
            key: _strip_private(value)
            for key, value in node.items()
            if not (isinstance(key, str) and key.startswith("_"))
        }
    if isinstance(node, (list, tuple)):
        return [_strip_private(item) for item in node]
    return node


def _ensure_normalized_base(project_dir, size: int):
    """Load base.png ensuring it is the normalized (fase-2) canvas; raises
    409 for legacy raw uploads (rig edits would silently misalign)."""
    from PIL import Image

    base_path = project_dir / "base.png"
    if not base_path.is_file():
        raise HTTPException(
            status_code=404, detail="Imagem base do projeto não encontrada."
        )
    base = Image.open(base_path)
    base.load()
    base_rgba = base if base.mode == "RGBA" else base.convert("RGBA")

    transparent_px = base_rgba.getchannel("A").histogram()[0]
    if base_rgba.size != (size, size) or transparent_px <= (
        base_rgba.width * base_rgba.height
    ) // 100:
        raise HTTPException(
            status_code=409,
            detail=(
                "A imagem base deste projeto foi salva por uma versão antiga "
                "e não corresponde ao canvas do rig. Gere ou importe o "
                "projeto novamente para poder editar o rig."
            ),
        )
    return base_rgba


# ------------------------------------------------------------------- system
@router.get("/system")
def get_system() -> dict:
    return {
        "status": "ok",
        "device": config.get_device(),
        "mock_mode": config.mock_mode(),
        "torch_available": config.torch_available(),
        "models_ready": models_manager.models_ready(),
        "version": VERSION,
    }


@router.get("/animations")
def get_animations() -> list[dict]:
    from backend.core import poses  # lazy: keeps server importable standalone

    return [
        {
            "id": anim.id,
            "label": anim.label,
            "default_frames": anim.default_frames,
            "description": anim.description,
        }
        for anim in poses.ANIMATIONS.values()
    ]


# ----------------------------------------------------------------- generate
@router.post("/generate")
async def post_generate(
    image: UploadFile = File(...),
    animation: str = Form("idle"),
    frames: str | None = Form(None),
    size: str | None = Form(None),
    prompt: str = Form(""),
    seed: str | None = Form(None),
    remove_bg: str | None = Form("true"),
    make_rig: str | None = Form("true"),
    project_name: str | None = Form(None),
    fidelity: str | None = Form(None),
    variations: str | None = Form(None),
    flip_x: str | None = Form("false"),
    flip_y: str | None = Form("false"),
    pixelate: str | None = Form(None),
    pixel_colors: str | None = Form(None),
    pixel_dither: str | None = Form(None),
    lora_project: str | None = Form(None),
) -> dict:
    pil_image = await _read_image_upload(image)
    pil_image = _apply_flips(
        pil_image,
        _parse_bool(flip_x, default=False),
        _parse_bool(flip_y, default=False),
    )

    num_frames = _parse_int(frames, "quadros (frames)")
    if num_frames is None:
        num_frames = 1
    if not (1 <= num_frames <= 16):
        raise HTTPException(
            status_code=400, detail="O número de quadros deve estar entre 1 e 16."
        )

    out_size = _parse_int(size, "tamanho (size)")
    if out_size is None:
        out_size = 512
    if out_size not in VALID_SIZES:
        raise HTTPException(
            status_code=400, detail="Tamanho inválido. Use 256, 384, 512 ou 768."
        )

    seed_value = _parse_int(seed, "seed")
    if seed_value is None:
        seed_value = random.randint(0, 2**31 - 1)
    # torch.Generator.manual_seed only accepts [-2^63, 2^64-1]; normalize so
    # the value used (and saved in metadata.json) is always valid.
    seed_value %= 2**31

    fidelity_value = _parse_float(fidelity, "fidelidade (fidelity)")
    if fidelity_value is None:
        fidelity_value = 0.85
    if not (0.4 <= fidelity_value <= 1.0):
        raise HTTPException(
            status_code=400, detail="A fidelidade deve estar entre 0.4 e 1.0."
        )

    num_variations = _parse_int(variations, "variações (variations)")
    if num_variations is None:
        num_variations = 1
    if not (1 <= num_variations <= 8):
        raise HTTPException(
            status_code=400, detail="O número de variações deve estar entre 1 e 8."
        )

    try:
        from backend.core import poses
    except Exception:
        raise HTTPException(
            status_code=503, detail="Biblioteca de animações indisponível no servidor."
        ) from None

    animation = (animation or "idle").strip() or "idle"
    if animation not in poses.ANIMATIONS:
        raise HTTPException(
            status_code=400, detail=f"Animação desconhecida: {animation}."
        )

    do_remove_bg = _parse_bool(remove_bg, default=True)
    do_make_rig = _parse_bool(make_rig, default=True)
    user_prompt = (prompt or "").strip()
    name = (project_name or "").strip() or animation
    pixelate_px, pixel_colors_n, do_pixel_dither = _parse_pixel_options(
        pixelate, pixel_colors, pixel_dither
    )

    # Per-character LoRA identity (contract 3.6): optional project slug. The
    # generator validates the slug / trained-weights existence and raises a
    # pt-BR ValueError (surfaced as the job error) when it is wrong.
    lora_slug = (lora_project or "").strip() or None
    if lora_slug is not None and not _SLUG_RE.fullmatch(lora_slug):
        raise HTTPException(
            status_code=400, detail="Projeto de identidade (LoRA) inválido."
        )

    job_fn = _make_generation_job(
        pil_image=pil_image,
        animation=animation,
        num_frames=num_frames,
        size=out_size,
        prompt=user_prompt,
        seed=seed_value,
        do_remove_bg=do_remove_bg,
        do_make_rig=do_make_rig,
        name=name,
        fidelity=fidelity_value,
        variations=num_variations,
        pixelate=pixelate_px,
        pixel_colors=pixel_colors_n,
        pixel_dither=do_pixel_dither,
        lora_project=lora_slug,
    )
    return {"job_id": jobs.submit(job_fn)}


def _make_generation_job(
    pil_image,
    animation: str,
    num_frames: int,
    size: int,
    prompt: str,
    seed: int,
    do_remove_bg: bool,
    do_make_rig: bool,
    name: str,
    fidelity: float,
    variations: int,
    pixelate: int = 0,
    pixel_colors: int = 24,
    pixel_dither: bool = False,
    lora_project: str | None = None,
):
    def job_fn(report, should_stop) -> dict:
        from backend.core import rig as rig_module
        from backend.core import spritesheet
        from backend.core.generator import generator

        _stop_check(should_stop)

        # ------------------------------------------------ variations branch
        if variations > 1:
            rig_dict = None
            if config.mock_mode():
                # Cutout variations render the rig at rest N times.
                report(3, "Preparando imagem base...")
                base_rgba = spritesheet.fit_to_canvas(
                    spritesheet.remove_background(pil_image), size
                )
                keypoints = rig_module.fit_skeleton_to_image(base_rgba, size)
                rig_dict = rig_module.build_rig(base_rgba, keypoints, size)
            report(8, "Gerando variações...")

            def var_cb(done: int, total: int, message: str) -> None:
                report(8 + int(88 * done / max(total, 1)), message)

            entries = generator.generate_variations(
                pil_image,
                animation,
                variations,
                size,
                prompt=prompt,
                fidelity=fidelity,
                progress_cb=var_cb,
                rig=rig_dict,
                should_stop=should_stop,
                lora_project=lora_project,
            )
            report(100, "Variações prontas.")
            return {"variations": entries}

        # --------------------------------------------------- normal project
        # The rig is ALWAYS built from the clean base image (never from
        # generated frames). In cutout mode it drives the animation even
        # when make_rig is false (then it just isn't saved).
        report(5, "Preparando imagem base...")
        base_rgba = spritesheet.fit_to_canvas(
            spritesheet.remove_background(pil_image), size
        )
        _stop_check(should_stop)
        report(9, "Ajustando o esqueleto ao personagem...")
        keypoints = rig_module.fit_skeleton_to_image(base_rgba, size)
        rig_dict = rig_module.build_rig(base_rgba, keypoints, size)
        report(12, "Rig pronto. Gerando quadros...")

        def gen_cb(done: int, total: int, message: str) -> None:
            pct = 12 + int(63 * done / max(total, 1))
            report(min(pct, 75), message)

        frame_images = generator.generate_frames(
            pil_image,
            animation,
            num_frames,
            size,
            prompt=prompt,
            seed=seed,
            progress_cb=gen_cb,
            rig=rig_dict,
            fidelity=fidelity,
            should_stop=should_stop,
            lora_project=lora_project,
        )
        _stop_check(should_stop)
        report(75, "Quadros gerados.")

        is_cutout = config.mock_mode()
        if do_remove_bg and not is_cutout:
            # Cutout frames are already RGBA with transparent background.
            processed = []
            for index, frame in enumerate(frame_images):
                _stop_check(should_stop)
                processed.append(spritesheet.remove_background(frame))
                report(
                    75 + int(10 * (index + 1) / len(frame_images)),
                    f"Removendo fundo {index + 1}/{len(frame_images)}...",
                )
            frame_images = processed

        if pixelate:
            # Pixel art AFTER remove_bg (contract 3.4), frame by frame.
            from backend.core import pixelize as pixelize_module

            pixelized = []
            for index, frame in enumerate(frame_images):
                _stop_check(should_stop)
                pixelized.append(
                    pixelize_module.pixelize(
                        frame, pixelate, pixel_colors, pixel_dither
                    )
                )
                report(
                    85 + int(4 * (index + 1) / len(frame_images)),
                    f"Aplicando pixel art {index + 1}/{len(frame_images)}...",
                )
            frame_images = pixelized
        report(89, "Montando spritesheet...")

        metadata = {
            "name": name,
            "animation": animation,
            "frames": num_frames,
            "size": size,
            "seed": seed,
            "prompt": prompt,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "mock": is_cutout,
            "engine": "cutout" if is_cutout else "ai",
            "columns": len(frame_images),
            "has_rig": do_make_rig,
            "pixelate": pixelate,
            "pixel_colors": pixel_colors,
            "pixel_dither": pixel_dither,
        }
        _stop_check(should_stop)  # last check BEFORE creating the project
        report(90, "Salvando projeto...")
        project_dir = spritesheet.save_project(
            name,
            base_rgba,
            frame_images,
            metadata,
            rig_dict if do_make_rig else None,
        )
        slug = project_dir.name
        report(100, "Concluído.")

        return {
            "project": slug,
            "spritesheet_url": f"/output/{slug}/spritesheet.png",
            "base_url": f"/output/{slug}/base.png",
            "frame_urls": [
                f"/output/{slug}/frames/frame_{i:02d}.png"
                for i in range(len(frame_images))
            ],
            "rig_url": (
                f"/output/{slug}/rig/skeleton.json" if do_make_rig else None
            ),
            "metadata": metadata,
        }

    return job_fn


# ------------------------------------------------------------------- import
@router.post("/import")
async def post_import(
    image: UploadFile = File(...),
    project_name: str | None = Form(None),
    size: str | None = Form(None),
    remove_bg: str | None = Form("true"),
    flip_x: str | None = Form("false"),
    flip_y: str | None = Form("false"),
    base_rig: str | None = Form("humanoid"),
) -> dict:
    """Import a ready sprite as a 1-frame project (engine="imported")."""
    pil_image = await _read_image_upload(image)

    out_size = _parse_int(size, "tamanho (size)")
    if out_size is None:
        out_size = 512
    if out_size not in VALID_SIZES:
        raise HTTPException(
            status_code=400, detail="Tamanho inválido. Use 256, 384, 512 ou 768."
        )
    rig_kind = (base_rig or "humanoid").strip().lower() or "humanoid"
    if rig_kind not in ("humanoid", "empty"):
        raise HTTPException(
            status_code=400,
            detail='Valor inválido para base_rig. Use "humanoid" ou "empty".',
        )
    do_remove_bg = _parse_bool(remove_bg, default=True)
    do_flip_x = _parse_bool(flip_x, default=False)
    do_flip_y = _parse_bool(flip_y, default=False)
    name = (project_name or "").strip() or "importado"

    def _do_import() -> dict:
        from backend.core import rig2, spritesheet

        img = _apply_flips(pil_image, do_flip_x, do_flip_y)
        if do_remove_bg:
            img = spritesheet.remove_background(img)
        rgba = spritesheet.fit_to_canvas(img.convert("RGBA"), out_size)

        metadata = {
            "name": name,
            "animation": "idle",
            "frames": 1,
            "size": out_size,
            "seed": None,
            "prompt": "",
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "mock": False,
            "engine": "imported",
            "columns": 1,
            "has_rig": True,
        }
        project_dir = spritesheet.save_project(name, rgba, [rgba], metadata, None)

        if rig_kind == "humanoid":
            rig_v2 = rig2.default_humanoid_rig(rgba, out_size)
        else:
            rig_v2 = {
                "version": 2,
                "canvas": {"width": out_size, "height": out_size},
                "bones": [],
                "parts": [],
            }
        rig2.save_rig_v2(rig_v2, project_dir)

        slug = project_dir.name
        return {
            "project": slug,
            "spritesheet_url": f"/output/{slug}/spritesheet.png",
            "base_url": f"/output/{slug}/base.png",
            "frame_urls": [f"/output/{slug}/frames/frame_00.png"],
            "rig_url": f"/output/{slug}/rig/skeleton.json",
            "metadata": metadata,
        }

    return await run_in_threadpool(_do_import)


# ------------------------------------------------------------------- images
@router.post("/projects/{project}/images")
async def post_project_image(
    project: str,
    image: UploadFile = File(...),
    name: str | None = Form(None),
    remove_bg: str | None = Form("true"),
    flip_x: str | None = Form("false"),
    flip_y: str | None = Form("false"),
) -> dict:
    """Add an image to the project's collection (fit to the project size)."""
    project_dir = _resolve_project_dir(project)
    meta = _load_metadata(project_dir)
    size = _project_size(meta)
    pil_image = await _read_image_upload(image)
    do_remove_bg = _parse_bool(remove_bg, default=True)
    do_flip_x = _parse_bool(flip_x, default=False)
    do_flip_y = _parse_bool(flip_y, default=False)
    base_slug = _slug(name or "") or "imagem"

    def _do_add() -> dict:
        from backend.core import spritesheet

        img = _apply_flips(pil_image, do_flip_x, do_flip_y)
        if do_remove_bg:
            img = spritesheet.remove_background(img)
        rgba = spritesheet.fit_to_canvas(img.convert("RGBA"), size)

        images_dir = project_dir / "images"
        images_dir.mkdir(exist_ok=True)
        existing = {"base"} | {p.stem for p in images_dir.glob("*.png")}
        candidate = base_slug
        counter = 0
        while candidate in existing:
            counter += 1
            candidate = f"{base_slug}-{counter}"
        rgba.save(images_dir / f"{candidate}.png")
        return {
            "id": candidate,
            "url": f"/output/{project_dir.name}/images/{candidate}.png",
        }

    return await run_in_threadpool(_do_add)


@router.get("/projects/{project}/images")
def get_project_images(project: str) -> list[dict]:
    project_dir = _resolve_project_dir(project)
    slug = project_dir.name
    items: list[dict] = []
    if (project_dir / "base.png").is_file():
        items.append({"id": "base", "url": f"/output/{slug}/base.png"})
    images_dir = project_dir / "images"
    if images_dir.is_dir():
        for path in sorted(images_dir.glob("*.png")):
            items.append({"id": path.stem, "url": f"/output/{slug}/images/{path.name}"})
    return items


def _image_ids(project_dir) -> set[str]:
    ids = set()
    if (project_dir / "base.png").is_file():
        ids.add("base")
    images_dir = project_dir / "images"
    if images_dir.is_dir():
        ids |= {p.stem for p in images_dir.glob("*.png")}
    return ids


@router.delete("/projects/{project}/images/{image_id}")
def delete_project_image(project: str, image_id: str) -> dict:
    """Delete a collection image and every rig part painted from it
    (contract PARTE 7.2). ``base`` cannot be deleted (400). Bones left
    without any part remain (the user can repaint). Returns
    ``{"ok": true, "removed_parts": [names]}``."""
    project_dir = _resolve_project_dir(project)

    if image_id == "base":
        raise HTTPException(
            status_code=400, detail="A imagem base não pode ser excluída."
        )

    not_found = HTTPException(status_code=404, detail="Imagem não encontrada.")
    # Path-traversal guard: an image id is a plain slug; anything with a
    # separator, "..", ":" etc. fails here (never reaches the filesystem).
    if not _SLUG_RE.fullmatch(image_id or ""):
        raise not_found

    images_dir = (project_dir / "images").resolve()
    image_path = (project_dir / "images" / f"{image_id}.png").resolve()
    # Defense in depth: the resolved file must live directly inside images/.
    if image_path.parent != images_dir or not image_path.is_file():
        raise not_found

    # Sync path operation: FastAPI runs it in a threadpool, so the blocking
    # rig rewrite (PIL saves) never stalls the event loop.
    from backend.core import rig2

    # Rig cleanup first, so a failure leaves the image in place (consistent
    # state); only then remove the image file itself.
    try:
        removed_parts = rig2.remove_parts_by_source(project_dir, image_id)
    except Exception:
        raise HTTPException(
            status_code=500,
            detail="Falha ao atualizar o rig ao excluir a imagem.",
        ) from None

    try:
        image_path.unlink()
    except FileNotFoundError:
        pass  # already gone (race) — the rig is already cleaned up
    except OSError:
        raise HTTPException(
            status_code=500, detail="Não foi possível excluir a imagem."
        ) from None

    return {"ok": True, "removed_parts": removed_parts}


# ------------------------------------------------------------------- rig v2
@router.get("/projects/{project}/rig")
def get_project_rig_v2(project: str) -> dict:
    """skeleton.json v2 (v1 rigs are migrated in memory by rig2.load_rig)."""
    project_dir = _resolve_project_dir(project)
    if not (project_dir / "rig" / "skeleton.json").is_file():
        raise HTTPException(status_code=404, detail="Este projeto não possui rig.")
    from backend.core import rig2

    try:
        rig = rig2.load_rig(project_dir)
    except Exception:
        raise HTTPException(
            status_code=500, detail="Falha ao ler o rig do projeto."
        ) from None
    return _strip_private(rig)


def _decode_mask_payload(raw_masks, part_names: set[str], size: int) -> dict:
    """Validate + decode {"part": "<png base64>"} into PIL L masks (0/255)."""
    from PIL import Image

    if raw_masks is None:
        return {}
    if not isinstance(raw_masks, dict):
        raise HTTPException(status_code=400, detail="Campo masks inválido.")
    masks: dict = {}
    total_bytes = 0
    max_b64 = (MAX_MASK_BYTES * 4) // 3 + 16
    for key, value in raw_masks.items():
        part_name = _slug_name(str(key))
        if part_name not in part_names:
            raise HTTPException(
                status_code=400, detail=f"Máscara para part inexistente: {key}."
            )
        if not isinstance(value, str) or not value:
            raise HTTPException(
                status_code=400, detail=f"Máscara inválida para a part {part_name}."
            )
        payload = value
        if payload.startswith("data:"):
            _, _, payload = payload.partition(",")
        payload = payload.strip()
        if len(payload) > max_b64:
            raise HTTPException(
                status_code=413,
                detail=(
                    f"Máscara muito grande para a part {part_name}. "
                    "O limite é 4 MB por máscara."
                ),
            )
        try:
            data = base64.b64decode(payload, validate=True)
        except Exception:
            raise HTTPException(
                status_code=400,
                detail=f"Máscara inválida (base64) para a part {part_name}.",
            ) from None
        if len(data) > MAX_MASK_BYTES:
            raise HTTPException(
                status_code=413,
                detail=(
                    f"Máscara muito grande para a part {part_name}. "
                    "O limite é 4 MB por máscara."
                ),
            )
        total_bytes += len(data)
        if total_bytes > MAX_MASKS_TOTAL_BYTES:
            raise HTTPException(
                status_code=413,
                detail="Máscaras muito grandes: o total excede 32 MB por requisição.",
            )
        try:
            img = Image.open(io.BytesIO(data))
        except Exception:
            raise HTTPException(
                status_code=400,
                detail=f"Máscara inválida (PNG esperado) para a part {part_name}.",
            ) from None
        # Check the declared size BEFORE decoding pixels (img.load()):
        # rejects wrong-canvas masks without paying the decompression cost.
        if img.size != (size, size):
            raise HTTPException(
                status_code=400,
                detail=(
                    f"A máscara da part {part_name} deve ter o tamanho do "
                    f"canvas ({size}x{size})."
                ),
            )
        try:
            img.load()
        except Exception:
            raise HTTPException(
                status_code=400,
                detail=f"Máscara inválida (PNG esperado) para a part {part_name}.",
            ) from None
        mask_l = img.convert("L").point(lambda v: 255 if v >= 128 else 0)
        masks[part_name] = mask_l
    return masks


def _validate_rig_payload(payload: dict, project_dir, size: int) -> tuple:
    """Validate the PUT rig body -> (bones, parts, masks_pil, deleted_parts)."""
    raw_bones = payload.get("bones")
    raw_parts = payload.get("parts")
    if not isinstance(raw_bones, list) or not isinstance(raw_parts, list):
        raise HTTPException(
            status_code=400,
            detail='Corpo inválido: envie "bones" e "parts" como listas.',
        )
    if len(raw_bones) > MAX_BONES:
        raise HTTPException(
            status_code=400, detail=f"Número de bones acima do limite ({MAX_BONES})."
        )
    if len(raw_parts) > MAX_PARTS:
        raise HTTPException(
            status_code=400, detail=f"Número de parts acima do limite ({MAX_PARTS})."
        )

    limit = float(max(VALID_SIZES)) * 8  # generous but finite coordinate bound
    bones: list[dict] = []
    bone_names: set[str] = set()
    parents: dict[str, str | None] = {}
    for raw in raw_bones:
        if not isinstance(raw, dict):
            raise HTTPException(status_code=400, detail="Bone inválido no payload.")
        bone_name = _slug_name(str(raw.get("name", "")))
        if not bone_name:
            raise HTTPException(status_code=400, detail="Bone com nome inválido.")
        if bone_name in bone_names:
            raise HTTPException(
                status_code=400, detail=f"Nome de bone duplicado: {bone_name}."
            )
        parent_raw = raw.get("parent")
        parent = None if parent_raw in (None, "") else _slug_name(str(parent_raw))
        bones.append(
            {
                "name": bone_name,
                "parent": parent,
                "x": _jnum(raw.get("x"), f"x do bone {bone_name}", -limit, limit),
                "y": _jnum(raw.get("y"), f"y do bone {bone_name}", -limit, limit),
                "length": _jnum(
                    raw.get("length"), f"length do bone {bone_name}", 0.0, limit
                ),
                "angle": _jnum(
                    raw.get("angle"), f"angle do bone {bone_name}", -36000.0, 36000.0
                ),
            }
        )
        bone_names.add(bone_name)
        parents[bone_name] = parent

    for bone_name, parent in parents.items():
        if parent is not None and parent not in bone_names:
            raise HTTPException(
                status_code=400,
                detail=f"Parent inexistente para o bone {bone_name}: {parent}.",
            )
    # Cycle detection: walk up; more hops than bones = cycle.
    for bone_name in parents:
        current = parents[bone_name]
        hops = 0
        while current is not None:
            hops += 1
            if current == bone_name or hops > len(parents):
                raise HTTPException(
                    status_code=400,
                    detail=f"Hierarquia de bones inválida: ciclo envolvendo {bone_name}.",
                )
            current = parents.get(current)

    image_ids = _image_ids(project_dir)
    parts: list[dict] = []
    part_names: set[str] = set()
    defaults_per_bone: dict[str, int] = {}
    parts_per_bone: dict[str, int] = {}
    for raw in raw_parts:
        if not isinstance(raw, dict):
            raise HTTPException(status_code=400, detail="Part inválida no payload.")
        part_name = _slug_name(str(raw.get("name", "")))
        if not part_name:
            raise HTTPException(status_code=400, detail="Part com nome inválido.")
        if part_name in part_names:
            raise HTTPException(
                status_code=400, detail=f"Nome de part duplicado: {part_name}."
            )
        bone_ref = _slug_name(str(raw.get("bone", "")))
        if bone_ref not in bone_names:
            raise HTTPException(
                status_code=400,
                detail=f"Bone inexistente para a part {part_name}: {raw.get('bone')}.",
            )
        source = _slug(str(raw.get("source", "base") or "base"))
        if source not in image_ids:
            raise HTTPException(
                status_code=400,
                detail=f"Imagem de origem inexistente para a part {part_name}: {source}.",
            )
        z = _jint(raw.get("z", 0), f"z da part {part_name}", -1000, 1000)
        is_default = bool(raw.get("default", False))
        # PARTE 5.5: visibilidade da camada (ausente/false = visível). Só é
        # gravado quando true; render_pose/render_animation pulam a part.
        is_hidden = bool(raw.get("hidden", False))
        # NOTE: "image"/"mask" paths are server-controlled — set on recut
        # (new masks) or inherited from the current rig, never client-sent.
        part = {
            "name": part_name,
            "bone": bone_ref,
            "source": source,
            "z": z,
            "default": is_default,
        }
        if is_hidden:
            part["hidden"] = True
        # Derived fields are optional in the payload (recomputed on recut);
        # pass them through when provided so unchanged parts keep geometry.
        for field in ("width", "height", "offset_x", "offset_y", "pivot_x", "pivot_y"):
            if field in raw and raw[field] is not None:
                part[field] = _jnum(
                    raw[field], f"{field} da part {part_name}", -limit, limit
                )
        parts.append(part)
        part_names.add(part_name)
        parts_per_bone[bone_ref] = parts_per_bone.get(bone_ref, 0) + 1
        if is_default:
            defaults_per_bone[bone_ref] = defaults_per_bone.get(bone_ref, 0) + 1

    for bone_ref, count in parts_per_bone.items():
        if defaults_per_bone.get(bone_ref, 0) != 1:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"O bone {bone_ref} deve ter exatamente uma part com "
                    '"default": true.'
                ),
            )

    masks = _decode_mask_payload(payload.get("masks"), part_names, size)

    deleted_parts: list[str] = []
    for key in ("deleted_parts", "deleted_bones"):
        raw_list = payload.get(key, [])
        if raw_list is None:
            continue
        if not isinstance(raw_list, list) or any(
            not isinstance(item, str) for item in raw_list
        ):
            raise HTTPException(
                status_code=400, detail=f"Campo {key} inválido (lista de nomes)."
            )
        if key == "deleted_parts":
            deleted_parts = [
                _slug_name(item) for item in raw_list if _slug_name(item)
            ]

    return bones, parts, masks, deleted_parts


@router.put("/projects/{project}/rig")
async def put_project_rig_v2(project: str, request: Request) -> dict:
    """Save the studio rig: bones + parts + painted masks (recut parts)."""
    project_dir = _resolve_project_dir(project)
    payload = await _read_json_body(
        request,
        MAX_RIG_BODY_BYTES,
        "Requisição muito grande: o limite total de máscaras é 32 MB.",
    )

    def _do_save() -> dict:
        from backend.core import rig2

        meta = _load_metadata(project_dir)
        size = _project_size(meta)
        _ensure_normalized_base(project_dir, size)  # regra 409 da fase 2

        bones, parts, masks, deleted_parts = _validate_rig_payload(
            payload, project_dir, size
        )

        current: dict = {}
        if (project_dir / "rig" / "skeleton.json").is_file():
            try:
                current = rig2.load_rig(project_dir)
            except Exception:
                current = {}
        current_parts = {
            p.get("name"): p for p in current.get("parts", []) if isinstance(p, dict)
        }

        # Merge derived fields of unchanged parts; brand-new parts need a mask.
        merged_parts: list[dict] = []
        for part in parts:
            name = part["name"]
            existing = current_parts.get(name)
            if existing is not None:
                for field in (
                    "width",
                    "height",
                    "offset_x",
                    "offset_y",
                    "pivot_x",
                    "pivot_y",
                    "image",
                    "mask",
                    "_image",
                    "_mask",
                ):
                    if field not in part and field in existing:
                        part[field] = existing[field]
            elif name not in masks:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"A part {name} é nova e precisa de uma máscara "
                        "pintada (campo masks)."
                    ),
                )
            merged_parts.append(part)

        new_rig = {
            "version": 2,
            "canvas": {"width": size, "height": size},
            "bones": bones,
            "parts": merged_parts,
        }
        if current.get("keypoints"):
            new_rig["keypoints"] = current["keypoints"]

        result_rig = rig2.recut_parts(project_dir, new_rig, masks)

        # Contract 3.0.6: PUT rig ALWAYS recomputes each part's pivot from the
        # bone's CURRENT rest joint — even for parts kept without a new mask.
        # recut_parts only re-anchors the repainted parts; here we cover the
        # ones merged from the previous save, so moving a joint in the Rigging
        # area re-anchors that bone's part instead of dragging it along.
        bones_by_name = {b["name"]: b for b in bones}
        for part in result_rig.get("parts", []):
            bone = bones_by_name.get(part.get("bone"))
            if bone is None:
                continue
            width = max(1, int(round(float(part.get("width", 1)))))
            height = max(1, int(round(float(part.get("height", 1)))))
            offset_x = float(part.get("offset_x", 0.0))
            offset_y = float(part.get("offset_y", 0.0))
            pivot_x = min(max(float(bone["x"]) - offset_x, 0.0), float(width - 1))
            pivot_y = min(max(float(bone["y"]) - offset_y, 0.0), float(height - 1))
            part["pivot_x"] = round(pivot_x, 2)
            part["pivot_y"] = round(pivot_y, 2)

        rig2.save_rig_v2(result_rig, project_dir)

        # Remove files of parts that no longer exist (implicit + explicit).
        new_names = {p["name"] for p in merged_parts}
        removed = (set(current_parts) | set(deleted_parts)) - new_names
        for stale in removed:
            stale_slug = _slug_name(str(stale))
            if not stale_slug:
                continue
            for rel in (f"parts/{stale_slug}.png", f"masks/{stale_slug}.png"):
                path = project_dir / "rig" / rel
                if path.is_file():
                    try:
                        path.unlink()
                    except OSError:
                        pass

        meta["has_rig"] = True
        (project_dir / "metadata.json").write_text(
            json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        response = _strip_private(result_rig)
        response["version_tag"] = f"{int(time.time() * 1000):x}"
        return response

    return await run_in_threadpool(_do_save)


# --------------------------------------------------------------- animations
def _anim_id_or_404(anim: str) -> str:
    if not _SLUG_RE.fullmatch(anim or ""):
        raise HTTPException(status_code=404, detail="Animação não encontrada.")
    return anim


def _anim_doc_path(project_dir, anim_id: str):
    return project_dir / "animations" / f"{anim_id}.json"


def _rig_names(project_dir) -> tuple[set[str], dict[str, set[str]]]:
    """(bone names, parts by bone) from the project rig; empty when no rig."""
    if not (project_dir / "rig" / "skeleton.json").is_file():
        return set(), {}
    from backend.core import rig2

    try:
        rig = rig2.load_rig(project_dir)
    except Exception:
        return set(), {}
    bone_names = {
        b.get("name") for b in rig.get("bones", []) if isinstance(b, dict)
    } - {None}
    parts_by_bone: dict[str, set[str]] = {}
    for part in rig.get("parts", []):
        if isinstance(part, dict) and part.get("bone") and part.get("name"):
            parts_by_bone.setdefault(part["bone"], set()).add(part["name"])
    return bone_names, parts_by_bone


def _sorted_keyframes(entries: list, label: str) -> list:
    entries = sorted(entries, key=lambda e: e["f"])
    for previous, current in zip(entries, entries[1:]):
        if previous["f"] == current["f"]:
            raise HTTPException(
                status_code=400,
                detail=f"Keyframes duplicados no frame {current['f']} em {label}.",
            )
    return entries


def _validate_anim_doc(doc: dict, project_dir, anim_id: str) -> dict:
    if not isinstance(doc, dict):
        raise HTTPException(status_code=400, detail="Documento de animação inválido.")
    name = doc.get("name", anim_id)
    if not isinstance(name, str):
        raise HTTPException(status_code=400, detail="Nome da animação inválido.")
    name = name.strip() or anim_id
    if len(name) > 100:
        raise HTTPException(status_code=400, detail="Nome da animação muito longo.")

    fps = _jint(doc.get("fps", 8), "fps", 1, 30)
    length = _jint(doc.get("length", 1), "length (duração)", 1, 64)
    bone_names, parts_by_bone = _rig_names(project_dir)

    def _frame(value, label: str) -> int:
        frame = _jint(value, label, 0, 10**6)
        if frame >= length:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Keyframe inválido em {label}: f deve ser menor que "
                    f"length ({length})."
                ),
            )
        return frame

    def _ease(entry: dict, label: str) -> str | None:
        """Optional per-keyframe easing (contract 3.1); None when absent."""
        ease = entry.get("ease")
        if ease is None:
            return None
        if not isinstance(ease, str) or ease not in VALID_EASINGS:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Easing inválido em {label}: use \"linear\", \"in\", "
                    '"out", "in-out" ou "hold".'
                ),
            )
        return ease

    tracks_raw = doc.get("tracks", {})
    if not isinstance(tracks_raw, dict):
        raise HTTPException(status_code=400, detail="Campo tracks inválido.")
    tracks: dict[str, list] = {}
    for bone_raw, entries in tracks_raw.items():
        bone = str(bone_raw)  # literal reference: must match a rig bone name
        if bone not in bone_names:
            raise HTTPException(
                status_code=400, detail=f"Bone inexistente na animação: {bone_raw}."
            )
        if not isinstance(entries, list) or len(entries) > MAX_KEYFRAMES:
            raise HTTPException(
                status_code=400, detail=f"Keyframes inválidos para o bone {bone}."
            )
        normalized = []
        for entry in entries:
            if not isinstance(entry, dict):
                raise HTTPException(
                    status_code=400, detail=f"Keyframe inválido no bone {bone}."
                )
            key = {
                "f": _frame(entry.get("f"), f"tracks[{bone}]"),
                "rot": _jnum(
                    entry.get("rot", 0.0), f"rot do bone {bone}", -3600.0, 3600.0
                ),
                "scale": _jnum(
                    entry.get("scale", 1.0), f"scale do bone {bone}", 0.25, 4.0
                ),
            }
            ease = _ease(entry, f"tracks[{bone}]")
            if ease is not None:
                key["ease"] = ease
            normalized.append(key)
        tracks[bone] = _sorted_keyframes(normalized, f"tracks[{bone}]")

    root_raw = doc.get("root", [])
    if not isinstance(root_raw, list) or len(root_raw) > MAX_KEYFRAMES:
        raise HTTPException(status_code=400, detail="Campo root inválido.")
    root = []
    for entry in root_raw:
        if not isinstance(entry, dict):
            raise HTTPException(status_code=400, detail="Keyframe de root inválido.")
        key = {
            "f": _frame(entry.get("f"), "root"),
            "x": _jnum(entry.get("x", 0.0), "x do root", -8192.0, 8192.0),
            "y": _jnum(entry.get("y", 0.0), "y do root", -8192.0, 8192.0),
        }
        ease = _ease(entry, "root")
        if ease is not None:
            key["ease"] = ease
        root.append(key)
    root = _sorted_keyframes(root, "root")

    swaps_raw = doc.get("swaps", {})
    if not isinstance(swaps_raw, dict):
        raise HTTPException(status_code=400, detail="Campo swaps inválido.")
    swaps: dict[str, list] = {}
    for bone_raw, entries in swaps_raw.items():
        bone = str(bone_raw)  # literal reference: must match a rig bone name
        if bone not in bone_names:
            raise HTTPException(
                status_code=400, detail=f"Bone inexistente em swaps: {bone_raw}."
            )
        if not isinstance(entries, list) or len(entries) > MAX_KEYFRAMES:
            raise HTTPException(
                status_code=400, detail=f"Swaps inválidos para o bone {bone}."
            )
        normalized = []
        for entry in entries:
            if not isinstance(entry, dict):
                raise HTTPException(
                    status_code=400, detail=f"Swap inválido no bone {bone}."
                )
            part_raw = entry.get("part")
            part = None
            if part_raw is not None:
                part = str(part_raw)  # literal reference to a part variant
                if part not in parts_by_bone.get(bone, set()):
                    raise HTTPException(
                        status_code=400,
                        detail=f"Part inexistente para o bone {bone}: {part_raw}.",
                    )
            normalized.append(
                {"f": _frame(entry.get("f"), f"swaps[{bone}]"), "part": part}
            )
        swaps[bone] = _sorted_keyframes(normalized, f"swaps[{bone}]")

    return {
        "version": 1,
        "name": name,
        "fps": fps,
        "length": length,
        "tracks": tracks,
        "root": root,
        "swaps": swaps,
    }


@router.get("/projects/{project}/animations")
def get_project_animations(project: str) -> list[dict]:
    project_dir = _resolve_project_dir(project)
    anims_dir = project_dir / "animations"
    items: list[dict] = []
    if not anims_dir.is_dir():
        return items
    for path in sorted(anims_dir.glob("*.json")):
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            items.append(
                {
                    "id": path.stem,
                    "name": str(doc.get("name", path.stem)),
                    "fps": int(doc.get("fps", 8)),
                    "length": int(doc.get("length", 1)),
                    "exported": (anims_dir / path.stem / "spritesheet.png").is_file(),
                }
            )
        except Exception:
            continue  # skip broken documents
    return items


@router.get("/projects/{project}/animations/{anim}")
def get_project_animation(project: str, anim: str) -> dict:
    project_dir = _resolve_project_dir(project)
    anim_id = _anim_id_or_404(anim)
    path = _anim_doc_path(project_dir, anim_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Animação não encontrada.")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        raise HTTPException(
            status_code=500, detail="Falha ao ler o documento da animação."
        ) from None
    doc["id"] = anim_id
    return doc


@router.put("/projects/{project}/animations/{anim}")
async def put_project_animation(project: str, anim: str, request: Request) -> dict:
    project_dir = _resolve_project_dir(project)
    anim_id = _slug(anim)
    if not anim_id:
        raise HTTPException(status_code=400, detail="Nome de animação inválido.")
    payload = await _read_json_body(
        request,
        MAX_ANIM_BODY_BYTES,
        "Documento de animação muito grande (máximo 512 KB).",
    )

    def _do_save() -> dict:
        doc = _validate_anim_doc(payload, project_dir, anim_id)
        anims_dir = project_dir / "animations"
        anims_dir.mkdir(exist_ok=True)
        _anim_doc_path(project_dir, anim_id).write_text(
            json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        saved = dict(doc)
        saved["id"] = anim_id
        return saved

    return await run_in_threadpool(_do_save)


@router.delete("/projects/{project}/animations/{anim}")
def delete_project_animation(project: str, anim: str) -> dict:
    project_dir = _resolve_project_dir(project)
    anim_id = _anim_id_or_404(anim)
    path = _anim_doc_path(project_dir, anim_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Animação não encontrada.")
    try:
        path.unlink()
    except OSError:
        raise HTTPException(
            status_code=500, detail="Não foi possível excluir a animação."
        ) from None
    render_dir = project_dir / "animations" / anim_id
    if render_dir.is_dir():
        _rmtree(render_dir)
    return {"ok": True}


# ------------------------------------------------------------------- export
@router.post("/projects/{project}/animations/{anim}/export")
async def post_animation_export(project: str, anim: str, request: Request) -> dict:
    """Render the animation to frames/, spritesheet.png, spritesheet.json,
    preview.gif, godot.tres and export.zip under animations/<anim>/.
    Body (JSON, optional): columns, flip_x, flip_y, pixelate,
    pixel_colors, pixel_dither."""
    project_dir = _resolve_project_dir(project)
    anim_id = _anim_id_or_404(anim)
    doc_path = _anim_doc_path(project_dir, anim_id)
    if not doc_path.is_file():
        raise HTTPException(status_code=404, detail="Animação não encontrada.")
    if not (project_dir / "rig" / "skeleton.json").is_file():
        raise HTTPException(
            status_code=400, detail="O projeto não possui rig para renderizar."
        )
    payload = await _read_json_body(
        request,
        MAX_SMALL_BODY_BYTES,
        "Requisição de exportação muito grande (máximo 256 KB).",
        allow_empty=True,
    )
    columns_raw = payload.get("columns")
    columns = None
    if columns_raw is not None:
        columns = _jint(columns_raw, "columns (colunas)", 1, 64)

    do_flip_x = _coerce_bool(payload.get("flip_x"))
    do_flip_y = _coerce_bool(payload.get("flip_y"))
    pixelate_px, pixel_colors_n, do_pixel_dither = _parse_pixel_options(
        payload.get("pixelate"), payload.get("pixel_colors"), payload.get("pixel_dither")
    )

    try:
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
    except Exception:
        raise HTTPException(
            status_code=500, detail="Falha ao ler o documento da animação."
        ) from None

    def _do_export() -> dict:
        from backend.core import exporters, renderer, spritesheet

        try:
            frames = renderer.render_animation(project_dir, doc)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(
                status_code=500, detail="Falha ao renderizar a animação."
            ) from None
        if not frames:
            raise HTTPException(
                status_code=400, detail="A animação não produziu nenhum frame."
            )

        if pixelate_px:
            from backend.core import pixelize as pixelize_module

            frames = [
                pixelize_module.pixelize(
                    frame, pixelate_px, pixel_colors_n, do_pixel_dither
                )
                for frame in frames
            ]

        # Export flips are applied to EACH frame before composing sheet + GIF.
        frames = [_apply_flips(frame, do_flip_x, do_flip_y) for frame in frames]

        cols = columns if columns is not None else len(frames)
        try:
            fps = int(doc.get("fps", 8))
        except (TypeError, ValueError, OverflowError):
            fps = 8
        fps = min(30, max(1, fps))

        export_dir = project_dir / "animations" / anim_id
        if export_dir.is_dir():
            _rmtree(export_dir)
        frames_dir = export_dir / "frames"
        frames_dir.mkdir(parents=True)
        for index, frame in enumerate(frames):
            frame.convert("RGBA").save(frames_dir / f"frame_{index:02d}.png")

        sheet = spritesheet.compose_spritesheet(frames, cols)
        sheet.save(export_dir / "spritesheet.png")
        descriptor = {
            "frame_width": max(f.width for f in frames),
            "frame_height": max(f.height for f in frames),
            "frames": len(frames),
            "columns": cols,
            "rows": math.ceil(len(frames) / max(1, cols)),
            "fps": fps,
            "animation": anim_id,
            "pixelate": pixelate_px,
            "pixel_colors": pixel_colors_n,
            "pixel_dither": do_pixel_dither,
        }
        spritesheet.write_descriptor(export_dir / "spritesheet.json", descriptor)
        spritesheet.compose_gif(frames, fps, export_dir / "preview.gif")

        # Engine exports (contract 3.5): Godot 4 SpriteFrames + full ZIP.
        tres = exporters.godot_spriteframes(descriptor, "spritesheet.png")
        (export_dir / "godot.tres").write_text(tres, encoding="utf-8")
        exporters.export_zip(export_dir)

        slug = project_dir.name
        base_url = f"/output/{slug}/animations/{anim_id}"
        return {
            "spritesheet_url": f"{base_url}/spritesheet.png",
            "frame_urls": [
                f"{base_url}/frames/frame_{i:02d}.png" for i in range(len(frames))
            ],
            "gif_url": f"{base_url}/preview.gif",
            "descriptor_url": f"{base_url}/spritesheet.json",
            "godot_url": f"{base_url}/godot.tres",
            "zip_url": f"{base_url}/export.zip",
        }

    return await run_in_threadpool(_do_export)


# --------------------------------------------------------------------- jobs
@router.get("/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Tarefa não encontrada.")
    return job


@router.post("/jobs/{job_id}/cancel")
def post_job_cancel(job_id: str) -> dict:
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Tarefa não encontrada.")
    if not jobs.cancel(job_id):
        # Known job in a terminal state: nothing left to cancel (3.9 item 4).
        raise HTTPException(
            status_code=409,
            detail="A tarefa já foi finalizada e não pode ser cancelada.",
        )
    return {"ok": True}


# ----------------------------------------------------------------- projects
def _frame_urls(project_dir) -> list[str]:
    frames_dir = project_dir / "frames"
    if not frames_dir.is_dir():
        return []
    return [
        f"/output/{project_dir.name}/frames/{path.name}"
        for path in sorted(frames_dir.glob("frame_*.png"))
    ]


def _engine_of(meta: dict) -> str:
    engine = meta.get("engine")
    if engine in ("cutout", "ai", "imported"):
        return engine
    # Legacy projects (pre-engine metadata): mock ones used the old
    # placeholder, which the cutout engine replaced.
    return "cutout" if meta.get("mock") else "ai"


@router.get("/projects")
def get_projects() -> list[dict]:
    items: list[dict] = []
    for meta_path in config.OUTPUT_DIR.glob("*/metadata.json"):
        if meta_path.parent.name.startswith("_"):
            continue  # _variations and friends are invisible here
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            slug = meta_path.parent.name
            has_rig = bool(meta.get("has_rig")) and (
                meta_path.parent / "rig" / "skeleton.json"
            ).exists()
            anims_dir = meta_path.parent / "animations"
            anim_count = (
                len(list(anims_dir.glob("*.json"))) if anims_dir.is_dir() else 0
            )
            items.append(
                {
                    "name": str(meta.get("name", slug)),
                    "created_at": str(meta.get("created_at", "")),
                    "animation": str(meta.get("animation", "")),
                    "frames": int(meta.get("frames", 0)),
                    "size": int(meta.get("size", 512)),
                    "engine": _engine_of(meta),
                    "spritesheet_url": f"/output/{slug}/spritesheet.png",
                    "base_url": f"/output/{slug}/base.png",
                    "frame_urls": _frame_urls(meta_path.parent),
                    "has_rig": has_rig,
                    "rig_url": f"/output/{slug}/rig/skeleton.json" if has_rig else None,
                    "mock": bool(meta.get("mock", False)),
                    "animations": anim_count,
                }
            )
        except Exception:
            continue  # skip broken projects
    items.sort(key=lambda item: item["created_at"], reverse=True)
    return items


def _rmtree(path) -> None:
    """shutil.rmtree clearing the read-only bit (Windows) on failure."""
    import os
    import stat

    def _onerror(func, p, _exc):
        try:
            os.chmod(p, stat.S_IWRITE)
            func(p)
        except OSError:
            pass

    shutil.rmtree(path, onerror=_onerror)


@router.delete("/projects/{project}")
def delete_project(project: str) -> dict:
    project_dir = _resolve_project_dir(project)
    # Windows: transient locks (previews, antivirus) fail rmtree — retry.
    for attempt in range(3):
        _rmtree(project_dir)
        if not project_dir.exists():
            return {"ok": True}
        time.sleep(0.15 * (attempt + 1))
    raise HTTPException(
        status_code=500,
        detail="Não foi possível excluir o projeto (arquivos em uso).",
    )


# --------------------------------------------------------------- LoRA (3.6)
def _lora_dir(project_dir):
    return project_dir / "lora"


def _lora_weights_path(project_dir):
    return _lora_dir(project_dir) / "pytorch_lora_weights.safetensors"


@router.post("/projects/{project}/lora/train")
async def post_lora_train(project: str, request: Request) -> dict:
    """Train a per-character LoRA on the project's image collection.
    Body (JSON, optional): {"steps": 400-1500, default 800}. The training
    itself lives in backend.core.trainer (loaded lazily inside the job)."""
    project_dir = _resolve_project_dir(project)
    payload = await _read_json_body(
        request,
        MAX_SMALL_BODY_BYTES,
        "Requisição muito grande (máximo 256 KB).",
        allow_empty=True,
    )
    steps_raw = payload.get("steps")
    steps = LORA_DEFAULT_STEPS
    if steps_raw is not None:
        steps = _jint(steps_raw, "steps (passos de treino)", *LORA_STEPS_RANGE)

    if not config.torch_available():
        raise HTTPException(
            status_code=409,
            detail=(
                "PyTorch não está instalado. Execute install_ai.bat para "
                "instalar as dependências de IA antes de treinar o LoRA."
            ),
        )

    image_count = len(_image_ids(project_dir))
    if image_count < LORA_MIN_IMAGES:
        raise HTTPException(
            status_code=409,
            detail=(
                f"A coleção do projeto tem apenas {image_count} imagem(ns); "
                f"são necessárias pelo menos {LORA_MIN_IMAGES} para treinar o "
                'LoRA. Dica: use "Gerar 4 variações" e adicione as imagens à '
                "coleção do projeto."
            ),
        )

    slug = project_dir.name

    def job_fn(report, should_stop) -> dict:
        from backend.core import trainer  # built by PRO-LORA (contract 3.6)

        report(0, "Preparando treinamento do LoRA...")

        def progress_cb(done: int, total: int, message: str = "") -> None:
            _stop_check(should_stop)
            pct = int(100 * done / max(total, 1))
            report(
                min(pct, 99),
                str(message) or f"Treinando LoRA... passo {done}/{total}",
            )

        result = trainer.train_character_lora(
            project_dir,
            steps=steps,
            progress_cb=progress_cb,
            should_stop=should_stop,
        )
        report(100, "Treinamento concluído.")
        out = {
            "project": slug,
            "trained": True,
            "lora_url": f"/output/{slug}/lora/pytorch_lora_weights.safetensors",
        }
        if isinstance(result, dict):
            out.update(_strip_private(result))
        return out

    return {"job_id": jobs.submit(job_fn)}


@router.get("/projects/{project}/lora")
def get_lora_status(project: str) -> dict:
    """{"trained": bool, "train"?: <train.json>} for the project's LoRA."""
    project_dir = _resolve_project_dir(project)
    trained = _lora_weights_path(project_dir).is_file()
    out: dict = {"trained": trained}
    train_json = _lora_dir(project_dir) / "train.json"
    if trained and train_json.is_file():
        try:
            out["train"] = json.loads(train_json.read_text(encoding="utf-8"))
        except Exception:
            pass  # weights exist; a broken train.json is not fatal
    return out


@router.delete("/projects/{project}/lora")
def delete_lora(project: str) -> dict:
    project_dir = _resolve_project_dir(project)
    lora_dir = _lora_dir(project_dir)
    if not lora_dir.is_dir():
        raise HTTPException(
            status_code=404, detail="Este projeto não possui LoRA treinado."
        )
    _rmtree(lora_dir)
    if lora_dir.exists():
        raise HTTPException(
            status_code=500,
            detail="Não foi possível remover o LoRA (arquivos em uso).",
        )
    return {"ok": True}


# ------------------------------------------------- rig v1 (bone editor fit)
def _parse_rig_keypoints(payload: dict) -> list:
    bad = HTTPException(
        status_code=400,
        detail=(
            "Keypoints inválidos: envie \"keypoints\" com 18 entradas, cada uma "
            "null ou [x, y] com valores entre 0 e 1."
        ),
    )
    if not isinstance(payload, dict):
        raise bad
    raw = payload.get("keypoints")
    if not isinstance(raw, list) or len(raw) != 18:
        raise bad
    parsed: list = []
    for entry in raw:
        if entry is None:
            parsed.append(None)
            continue
        if not isinstance(entry, (list, tuple)) or len(entry) != 2:
            raise bad
        x, y = entry
        if isinstance(x, bool) or isinstance(y, bool):
            raise bad
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            raise bad
        try:
            fx, fy = float(x), float(y)
        except (ValueError, OverflowError):
            raise bad from None
        if not (0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0):
            raise bad
        parsed.append((fx, fy))
    if any(parsed[i] is None for i in range(14)):
        raise HTTPException(
            status_code=400,
            detail="Keypoints inválidos: os 14 pontos do corpo (índices 0 a 13) são obrigatórios.",
        )
    return parsed


@router.post("/projects/{project}/rig")
async def post_project_rig(project: str, request: Request) -> dict:
    """Humanoid fit shortcut (Parte 1): rebuild the rig from the submitted
    COCO-18 keypoints. When the project uses the cutout engine, frames and
    spritesheet are regenerated too. Synchronous — fast, no AI."""
    project_dir = _resolve_project_dir(project)
    payload = await _read_json_body(
        request,
        MAX_SMALL_BODY_BYTES,
        "Requisição muito grande (máximo 256 KB).",
    )
    keypoints = _parse_rig_keypoints(payload)

    def _do_fit() -> dict:
        from backend.core import poses, spritesheet
        from backend.core import rig as rig_module

        slug = project_dir.name
        meta = _load_metadata(project_dir)
        size = _project_size(meta)

        base_rgba = _ensure_normalized_base(project_dir, size)

        # remove_background is a no-op here (base.png already has
        # transparency) and fit_to_canvas is idempotent on the normalized
        # canvas — no outline erosion.
        base_rgba = spritesheet.fit_to_canvas(
            spritesheet.remove_background(base_rgba), size
        )
        rig_dict = rig_module.build_rig(base_rgba, keypoints, size)
        rig_dir = project_dir / "rig"
        if rig_dir.is_dir():
            _rmtree(rig_dir)  # drop stale custom parts/masks before v1 write
        rig_module.save_rig(rig_dict, rig_dir)

        engine = _engine_of(meta)
        regenerated = False
        animation = str(meta.get("animation", ""))
        if engine == "cutout" and animation in poses.ANIMATIONS:
            from backend.core import cutout

            num_frames = max(1, int(meta.get("frames", 1)))
            frames = cutout.generate_cutout_frames(
                rig_dict, animation, num_frames, size
            )

            frames_dir = project_dir / "frames"
            frames_dir.mkdir(exist_ok=True)
            for stale in frames_dir.glob("frame_*.png"):
                stale.unlink()
            for index, frame in enumerate(frames):
                frame.save(frames_dir / f"frame_{index:02d}.png")

            columns = int(meta.get("columns") or len(frames))
            sheet = spritesheet.compose_spritesheet(frames, columns)
            sheet.save(project_dir / "spritesheet.png")
            regenerated = True

        # Keep the metadata coherent with what is now on disk.
        meta["has_rig"] = True
        meta["engine"] = engine
        (project_dir / "metadata.json").write_text(
            json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        return {
            "rig_url": f"/output/{slug}/rig/skeleton.json",
            "spritesheet_url": f"/output/{slug}/spritesheet.png",
            "frame_urls": _frame_urls(project_dir),
            "regenerated": regenerated,
        }

    return await run_in_threadpool(_do_fit)


# ------------------------------------------------------------------- models
@router.post("/models/download")
def post_models_download() -> dict:
    if not config.torch_available():
        raise HTTPException(
            status_code=409,
            detail=(
                "PyTorch não está instalado. Execute install_ai.bat para "
                "instalar as dependências de IA antes de baixar os modelos."
            ),
        )

    def job_fn(report, should_stop) -> dict:
        report(0, "Iniciando download dos modelos...")

        def progress_cb(done: int, total: int, repo_id: str) -> None:
            _stop_check(should_stop)
            pct = int(100 * done / max(total, 1))
            message = f"Baixando {repo_id}..." if done < total else "Download concluído."
            report(pct, message)

        models_manager.download_models(progress_cb)
        return {"models": models_manager.REQUIRED_MODELS}

    return {"job_id": jobs.submit(job_fn)}
