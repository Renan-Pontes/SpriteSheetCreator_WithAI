"""Background removal, spritesheet composition and project saving."""
from __future__ import annotations

import json
import math
import re
import unicodedata
from pathlib import Path
from typing import TYPE_CHECKING

from backend import config

if TYPE_CHECKING:  # pragma: no cover
    from PIL.Image import Image as PILImage


def remove_background(img: "PILImage") -> "PILImage":
    """Remove the image background. Uses rembg when importable, otherwise a
    flood-fill-like removal of the dominant corner color. Always returns RGBA.

    Idempotent: images that already carry significant transparency (>1% fully
    transparent pixels, same guard as the rembg branch below) are returned
    as-is — their background was already removed, and re-running rembg or the
    flood fill would erode the character outline (e.g. when rebuilding a rig
    from a saved base.png)."""
    rgba = img if img.mode == "RGBA" else img.convert("RGBA")
    if rgba.getchannel("A").histogram()[0] > (rgba.width * rgba.height) // 100:
        return rgba

    try:
        from rembg import remove  # lazy heavy import
    except Exception:
        return _remove_background_fallback(img)

    import numpy as np
    from PIL import Image

    result = remove(img).convert("RGBA")
    arr = np.array(result)

    # rembg leaves semi-opaque residue in enclosed background pockets (e.g.
    # between the legs of flat-color characters). When the source is opaque,
    # also clear border-connected background-colored pixels (the fallback
    # mask) so those pockets come out fully transparent.
    source_alpha = np.array(img.convert("RGBA").getchannel("A"))
    if (source_alpha == 0).sum() <= source_alpha.size // 100:
        try:
            fb_alpha = np.array(_remove_background_fallback(img).getchannel("A"))
            arr[:, :, 3] = np.minimum(arr[:, :, 3], fb_alpha)
        except Exception:
            pass

    # Harden confident alpha: the sprite body must be opaque (soft edges of
    # low-alpha pixels are kept as-is for antialiasing).
    alpha = arr[:, :, 3]
    arr[:, :, 3] = np.where(alpha >= 200, 255, alpha).astype(np.uint8)
    return Image.fromarray(arr, "RGBA")


def _remove_background_fallback(img: "PILImage") -> "PILImage":
    import numpy as np

    rgba = img.convert("RGBA")
    arr = np.array(rgba)
    rgb = arr[:, :, :3].astype(np.int16)
    h, w = rgb.shape[:2]

    tolerance = 30
    corners = [rgb[0, 0], rgb[0, w - 1], rgb[h - 1, 0], rgb[h - 1, w - 1]]
    # Dominant corner color: the one most similar to the other corners.
    scores = [
        sum(1 for other in corners if (np.abs(c - other) <= tolerance).all())
        for c in corners
    ]
    dominant = corners[int(np.argmax(scores))]

    candidate = (np.abs(rgb - dominant) <= tolerance).all(axis=2)

    # Flood-fill-like: keep only candidate pixels connected to the borders.
    filled = np.zeros_like(candidate)
    filled[0, :] = candidate[0, :]
    filled[-1, :] = candidate[-1, :]
    filled[:, 0] = candidate[:, 0]
    filled[:, -1] = candidate[:, -1]
    while True:
        grow = filled.copy()
        grow[1:, :] |= filled[:-1, :]
        grow[:-1, :] |= filled[1:, :]
        grow[:, 1:] |= filled[:, :-1]
        grow[:, :-1] |= filled[:, 1:]
        grow &= candidate
        if (grow == filled).all():
            break
        filled = grow

    arr[:, :, 3] = np.where(filled, 0, arr[:, :, 3])
    from PIL import Image

    return Image.fromarray(arr, "RGBA")


def fit_to_canvas(img: "PILImage", size: int) -> "PILImage":
    """Place a character image on a normalized size x size transparent canvas.

    Crops to the alpha bbox, scales preserving aspect ("contain") and pastes
    the result centered horizontally with its bottom at ~92% of the canvas
    height (the feet zone used by the canonical poses). The height is capped
    at 80% of the canvas so animations that translate the body (jump, death)
    keep the whole character inside the canvas.

    Used to normalize the base image before fitting/cutting the rig.
    """
    from PIL import Image

    rgba = img if img.mode == "RGBA" else img.convert("RGBA")
    bbox = rgba.getchannel("A").getbbox()
    if bbox is not None:
        rgba = rgba.crop(bbox)

    bottom_y = int(round(size * 0.92))
    scale = min(size / rgba.width, (size * 0.80) / rgba.height)
    new_w = max(1, int(round(rgba.width * scale)))
    new_h = max(1, int(round(rgba.height * scale)))
    scaled = rgba.resize((new_w, new_h), Image.LANCZOS)

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(scaled, ((size - new_w) // 2, max(0, bottom_y - new_h)))
    return canvas


def compose_spritesheet(frames: list, columns: int | None = None) -> "PILImage":
    """Place frames left-to-right, top-to-bottom on a transparent RGBA canvas.
    columns=None puts every frame in a single row."""
    from PIL import Image

    if not frames:
        raise ValueError("no frames to compose")

    cols = len(frames) if columns is None else max(1, int(columns))
    rows = math.ceil(len(frames) / cols)
    cell_w = max(frame.width for frame in frames)
    cell_h = max(frame.height for frame in frames)

    sheet = Image.new("RGBA", (cols * cell_w, rows * cell_h), (0, 0, 0, 0))
    for index, frame in enumerate(frames):
        frame_rgba = frame.convert("RGBA")
        x = (index % cols) * cell_w
        y = (index // cols) * cell_h
        sheet.alpha_composite(frame_rgba, (x, y))
    return sheet


def compose_gif(frames: list, fps: int, path: "Path | None" = None):
    """Encode RGBA frames as an animated GIF with a transparent background.

    ``duration`` = 1000/fps ms per frame, ``loop=0`` (forever) and
    ``disposal=2`` (restore to background) so transparent regions never
    accumulate between frames. When ``path`` is given the GIF is written
    there and the Path is returned; otherwise the GIF bytes are returned.
    """
    import io

    from PIL import Image

    if not frames:
        raise ValueError("no frames to encode")
    fps = max(1, min(int(fps or 8), 60))
    duration = max(20, int(round(1000.0 / fps)))

    palettized = []
    for frame in frames:
        rgba = frame.convert("RGBA")
        # 255 where the pixel is (mostly) transparent — becomes index 255.
        transparent = rgba.getchannel("A").point(lambda a: 255 if a < 128 else 0)
        pal = rgba.convert("RGB").quantize(colors=255, method=Image.MEDIANCUT)
        pal.paste(255, transparent)
        pal.info["transparency"] = 255
        palettized.append(pal)

    kwargs = dict(
        format="GIF", save_all=True, append_images=palettized[1:],
        duration=duration, loop=0, disposal=2, transparency=255,
    )
    if path is not None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        palettized[0].save(path, **kwargs)
        return path
    buffer = io.BytesIO()
    palettized[0].save(buffer, **kwargs)
    return buffer.getvalue()


def write_descriptor(path, descriptor: dict) -> Path:
    """Write a spritesheet descriptor JSON (UTF-8, indent=2). Returns the
    written Path. Shape (export contract): {"frame_width", "frame_height",
    "frames", "columns", "rows", "fps", "animation"}."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(descriptor, ensure_ascii=False, indent=2),
                    encoding="utf-8")
    return path


def _slugify(name: str) -> str:
    """[a-z0-9-] only, max 64 chars (consistent with routes._slug) —
    never trust raw user input in filesystem paths."""
    normalized = unicodedata.normalize("NFKD", name or "")
    ascii_name = normalized.encode("ascii", "ignore").decode("ascii").lower()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_name).strip("-")[:64].strip("-")
    return slug or "projeto"


def save_project(
    name: str,
    base_image: "PILImage",
    frames: list,
    metadata: dict,
    rig: dict | None,
) -> Path:
    """Write output/<slug>/ with base.png, spritesheet.png, frames/, metadata.json
    and optionally rig/. Returns the project directory."""
    slug = _slugify(name)
    # mkdir is the atomic reservation: two concurrent jobs with the same slug
    # can't both claim the same directory (no exists()/mkdir race window).
    candidate = slug
    counter = 0
    while True:
        project_dir = config.OUTPUT_DIR / candidate
        try:
            project_dir.mkdir(parents=True)
            break
        except FileExistsError:
            counter += 1
            candidate = f"{slug}-{counter}"

    base_image.convert("RGBA").save(project_dir / "base.png")

    frames_dir = project_dir / "frames"
    frames_dir.mkdir()
    for index, frame in enumerate(frames):
        frame.convert("RGBA").save(frames_dir / f"frame_{index:02d}.png")

    columns = metadata.get("columns") or len(frames)
    sheet = compose_spritesheet(frames, columns)
    sheet.save(project_dir / "spritesheet.png")

    if rig is not None:
        from backend.core import rig as rig_module  # built by another module

        rig_module.save_rig(rig, project_dir / "rig")

    metadata["name"] = candidate
    metadata["columns"] = int(columns)
    (project_dir / "metadata.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return project_dir
