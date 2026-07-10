"""Rig v2: named bones, painted-mask parts, v1 -> v2 migration.

skeleton.json v2 (docs/ARCHITECTURE.md — PARTE 2): bones with free slug
names and arbitrary hierarchy (parent null = root), and SEVERAL parts per
bone (variants; exactly one ``default`` per bone that has parts). Each part
references the collection image its mask was painted on (``source``), an
L-mode 0/255 mask at canvas resolution (``mask``) and the current cut
(``image``) with ``offset_x/y`` (crop top-left on the canvas, rest pose)
and ``pivot_x/y`` (the bone's start joint INSIDE the part image, px).

Angles are degrees, 0 = +x, positive = clockwise (screen coords, y down).
All positions/lengths in pixels. Heavy imports are lazy.
"""
from __future__ import annotations

import json
import math
from pathlib import Path

# Canonical humanoid bones for default_humanoid_rig (v2 slug names).
_CANON_BONES: list[tuple[str, str | None]] = [
    ("root", None),
    ("torso", "root"),
    ("head", "torso"),
    ("upper-arm-r", "torso"),
    ("forearm-r", "upper-arm-r"),
    ("upper-arm-l", "torso"),
    ("forearm-l", "upper-arm-l"),
    ("thigh-r", "root"),
    ("shin-r", "thigh-r"),
    ("thigh-l", "root"),
    ("shin-l", "thigh-l"),
]

# Facing right: far (left) limbs behind, near (right) limbs in front.
_CANON_Z = {
    "upper-arm-l": 0, "forearm-l": 0, "shin-l": 0,
    "torso": 1, "head": 1, "thigh-r": 1, "thigh-l": 1,
    "upper-arm-r": 2, "forearm-r": 2, "shin-r": 2,
}

# Part order within the same z (far to near) — matches rig.py v1.
_CANON_PART_ORDER = [
    "upper-arm-l", "forearm-l", "shin-l",
    "thigh-l", "torso", "thigh-r", "head",
    "upper-arm-r", "forearm-r", "shin-r",
]

_RADIUS_FACTOR = {"head": 0.5, "torso": 0.5}
_RADIUS_DEFAULT = 0.28


def _binary(mask) -> "PIL.Image.Image":
    """Force an L mask to strict 0/255."""
    return mask.convert("L").point(lambda v: 255 if v >= 128 else 0)


def migrate_rig(rig: dict) -> dict:
    """Migrate a skeleton dict v1 -> v2 IN MEMORY (v2 passes through).

    v1 parts gain: ``name`` = bone name, ``source`` = "base",
    ``default`` = True, ``mask`` = None (accepted until the first save
    materializes it) and ``offset_x/y`` derived from the bone start joint
    and the part pivot (offset = joint - pivot). ``"_image"`` (in-memory
    PIL image from ``rig.build_rig``) is preserved when present.
    """
    if int(rig.get("version", 1)) >= 2:
        return rig

    bones = {b["name"]: b for b in rig.get("bones", [])}
    parts = []
    for part in rig.get("parts", []):
        p = dict(part)
        p.setdefault("name", part["bone"])
        p.setdefault("source", "base")
        p.setdefault("default", True)
        p.setdefault("mask", None)
        bone = bones.get(part.get("bone"))
        if "offset_x" not in p or "offset_y" not in p:
            if bone is not None:
                p["offset_x"] = round(float(bone["x"]) - float(part.get("pivot_x", 0.0)), 2)
                p["offset_y"] = round(float(bone["y"]) - float(part.get("pivot_y", 0.0)), 2)
            else:
                p["offset_x"] = 0.0
                p["offset_y"] = 0.0
        parts.append(p)

    migrated = dict(rig)
    migrated["version"] = 2
    migrated["bones"] = [dict(b) for b in rig.get("bones", [])]
    migrated["parts"] = parts
    return migrated


def load_rig(project_dir) -> dict:
    """Read ``<project>/rig/skeleton.json`` (migrating v1 in memory)."""
    project_dir = Path(project_dir)
    skeleton_path = project_dir / "rig" / "skeleton.json"
    skeleton = json.loads(skeleton_path.read_text(encoding="utf-8"))
    return migrate_rig(skeleton)


def save_rig_v2(rig: dict, project_dir) -> None:
    """Write skeleton.json (v2) + rig/parts/*.png + rig/masks/*.png.

    Parts carrying ``"_image"``/``"_mask"`` (PIL images) are written to
    ``parts/<name>.png`` / ``masks/<name>.png`` and stripped from the JSON.
    Migrated v1 parts with ``mask`` = None are materialized here: the mask
    is generated from the part image alpha repositioned at ``offset_x/y``.
    """
    from PIL import Image

    project_dir = Path(project_dir)
    rig_dir = project_dir / "rig"
    (rig_dir / "parts").mkdir(parents=True, exist_ok=True)
    (rig_dir / "masks").mkdir(parents=True, exist_ok=True)

    canvas = rig.get("canvas", {})
    cw = int(canvas.get("width", 512))
    ch = int(canvas.get("height", cw))

    clean_parts = []
    for part in rig.get("parts", []):
        name = part["name"]
        image = part.get("_image")
        image_rel = f"parts/{name}.png"
        if image is not None:
            image.save(rig_dir / image_rel)
            part["image"] = image_rel

        mask = part.get("_mask")
        mask_rel = f"masks/{name}.png"
        if mask is not None:
            _binary(mask).save(rig_dir / mask_rel)
            part["mask"] = mask_rel
        elif not part.get("mask"):
            # First v2 save of a migrated v1 part: build the mask from the
            # cut's alpha placed back on the canvas at its offset.
            src = image
            if src is None and part.get("image"):
                src_path = rig_dir / part["image"]
                if src_path.exists():
                    src = Image.open(src_path).convert("RGBA")
            if src is not None:
                mat = Image.new("L", (cw, ch), 0)
                alpha = src.getchannel("A").point(lambda v: 255 if v >= 128 else 0)
                mat.paste(alpha, (int(round(float(part.get("offset_x", 0)))),
                                  int(round(float(part.get("offset_y", 0))))))
                mat.save(rig_dir / mask_rel)
                part["mask"] = mask_rel

        clean_parts.append({key: value for key, value in part.items()
                            if not key.startswith("_")})

    skeleton = {key: value for key, value in rig.items() if key != "parts"}
    skeleton["version"] = 2
    skeleton["parts"] = clean_parts
    (rig_dir / "skeleton.json").write_text(
        json.dumps(skeleton, ensure_ascii=False, indent=2), encoding="utf-8")


def default_humanoid_rig(image_rgba, size: int) -> dict:
    """Seed rig: fitted humanoid skeleton + capsule masks + cut parts.

    ``image_rgba``: bg-removed base image already normalized on the
    size x size canvas (``spritesheet.fit_to_canvas``). Uses
    ``rig.fit_skeleton_to_image`` for the keypoints, builds the canonical
    bones and rasterizes capsule masks (L, 0/255, canvas resolution) as the
    seed the user will repaint; parts are the image cut by those masks.
    """
    from PIL import ImageChops

    from backend.core import poses
    from backend.core import rig as rig_v1

    img = image_rgba if image_rgba.mode == "RGBA" else image_rgba.convert("RGBA")
    if img.size != (size, size):
        img = img.resize((size, size))

    keypoints = rig_v1.fit_skeleton_to_image(img, size)
    if any(keypoints[i] is None for i in range(14)):
        keypoints = poses.get_rest_keypoints()

    k = [(kp[0] * size, kp[1] * size) if kp is not None else None for kp in keypoints]
    mid_hips = ((k[8][0] + k[11][0]) / 2.0, (k[8][1] + k[11][1]) / 2.0)
    head_end = (k[1][0] + (k[0][0] - k[1][0]) * 1.3,
                k[1][1] + (k[0][1] - k[1][1]) * 1.3)

    segments: dict[str, tuple[tuple[float, float], tuple[float, float]]] = {
        "torso": (mid_hips, k[1]),
        "head": (k[1], head_end),
        "upper-arm-r": (k[2], k[3]), "forearm-r": (k[3], k[4]),
        "upper-arm-l": (k[5], k[6]), "forearm-l": (k[6], k[7]),
        "thigh-r": (k[8], k[9]), "shin-r": (k[9], k[10]),
        "thigh-l": (k[11], k[12]), "shin-l": (k[12], k[13]),
    }

    bones: list[dict] = []
    for name, parent in _CANON_BONES:
        if name == "root":
            bones.append({"name": "root", "parent": None,
                          "x": round(mid_hips[0], 2), "y": round(mid_hips[1], 2),
                          "length": 0.0, "angle": 0.0})
            continue
        start, end = segments[name]
        dx, dy = end[0] - start[0], end[1] - start[1]
        bones.append({
            "name": name, "parent": parent,
            "x": round(start[0], 2), "y": round(start[1], 2),
            "length": round(math.hypot(dx, dy), 2),
            "angle": round(math.degrees(math.atan2(dy, dx)), 2),
        })

    alpha = img.getchannel("A")
    parts: list[dict] = []
    for name in _CANON_PART_ORDER:
        start, end = segments[name]
        length = math.hypot(end[0] - start[0], end[1] - start[1])
        radius = max(length * _RADIUS_FACTOR.get(name, _RADIUS_DEFAULT),
                     size * 0.02, 4.0)

        mask = rig_v1._capsule_mask(size, start, end, radius)
        # Same neck clipping as rig.build_rig: keeps the head out of the
        # torso capsule (and vice-versa) through the joint end-circles.
        if name in ("torso", "head") and length > 1e-6:
            axis = ((end[0] - start[0]) / length, (end[1] - start[1]) / length)
            if name == "torso":
                mask = rig_v1._halfplane_clip(mask, end, (-axis[0], -axis[1]),
                                              0.08 * length)
            else:
                mask = rig_v1._halfplane_clip(mask, start, axis, 0.12 * length)

        part_alpha = ImageChops.darker(alpha, mask)
        part_img = img.copy()
        part_img.putalpha(part_alpha)

        bbox = part_alpha.getbbox() or mask.getbbox() or (0, 0, 1, 1)
        # Grow the bbox so the pivot (bone start joint) is always inside.
        left = max(0, min(bbox[0], int(start[0]) - 2))
        top = max(0, min(bbox[1], int(start[1]) - 2))
        right = min(size, max(bbox[2], int(start[0]) + 3))
        bottom = min(size, max(bbox[3], int(start[1]) + 3))
        cropped = part_img.crop((left, top, right, bottom))

        parts.append({
            "name": name,
            "bone": name,
            "source": "base",
            "image": f"parts/{name}.png",
            "mask": f"masks/{name}.png",
            "width": cropped.width,
            "height": cropped.height,
            "offset_x": float(left),
            "offset_y": float(top),
            "pivot_x": round(start[0] - left, 2),
            "pivot_y": round(start[1] - top, 2),
            "z": _CANON_Z[name],
            "default": True,
            "_image": cropped,
            "_mask": mask,
        })

    return {
        "version": 2,
        "canvas": {"width": size, "height": size},
        "keypoints": [
            [round(float(kp[0]), 4), round(float(kp[1]), 4)] if kp is not None else None
            for kp in keypoints
        ],
        "bones": bones,
        "parts": parts,
    }


def _load_source_image(project_dir: Path, source: str, cw: int, ch: int):
    """RGBA collection image ``images/<source>.png`` (``base`` falls back to
    base.png), resized to the canvas when needed. None when missing."""
    from PIL import Image

    candidate = project_dir / "images" / f"{source}.png"
    if not candidate.exists() and source == "base":
        candidate = project_dir / "base.png"
    if not candidate.exists():
        return None
    img = Image.open(candidate).convert("RGBA")
    if img.size != (cw, ch):
        img = img.resize((cw, ch), Image.LANCZOS)
    return img


def recut_parts(project_dir, rig: dict, masks: dict) -> dict:
    """Re-cut parts from freshly painted masks (only the changed ones).

    ``masks``: {part_name: PIL L image at canvas size}. For each changed
    part: image = collection image ``part["source"]`` cut by the mask
    (alpha = min(image alpha, mask)), cropped to the alpha bbox;
    width/height/offset_x/y recomputed; pivot = the bone's start joint
    clamped to the bbox. An empty mask makes the part vanish (1x1
    transparent cut) without crashing. Parts without a new mask keep their
    current cut. Mutates and returns ``rig`` (with "_image"/"_mask" set on
    changed parts — persist with ``save_rig_v2``).
    """
    from PIL import Image, ImageChops

    project_dir = Path(project_dir)
    canvas = rig.get("canvas", {})
    cw = int(canvas.get("width", 512))
    ch = int(canvas.get("height", cw))
    bones = {b["name"]: b for b in rig.get("bones", [])}

    sources: dict[str, object] = {}
    for part in rig.get("parts", []):
        name = part.get("name")
        if name not in masks:
            continue

        mask = masks[name]
        if mask.size != (cw, ch):
            mask = mask.resize((cw, ch), Image.NEAREST)
        mask = _binary(mask)

        source_id = part.get("source", "base")
        if source_id not in sources:
            sources[source_id] = _load_source_image(project_dir, source_id, cw, ch)
        src = sources[source_id]

        bone = bones.get(part.get("bone"))
        joint_x = float(bone["x"]) if bone else cw / 2.0
        joint_y = float(bone["y"]) if bone else ch / 2.0

        bbox = None
        if src is not None:
            part_alpha = ImageChops.darker(src.getchannel("A"), mask)
            bbox = part_alpha.getbbox()

        if bbox is None:
            # Empty mask (or missing source): the part vanishes, no crash.
            left = int(min(max(round(joint_x), 0), cw - 1))
            top = int(min(max(round(joint_y), 0), ch - 1))
            bbox = (left, top, left + 1, top + 1)
            cropped = Image.new("RGBA", (1, 1), (0, 0, 0, 0))
        else:
            cut = src.copy()
            cut.putalpha(part_alpha)
            cropped = cut.crop(bbox)

        left, top, right, bottom = bbox
        pivot_x = min(max(joint_x, float(left)), float(right - 1))
        pivot_y = min(max(joint_y, float(top)), float(bottom - 1))
        part.update({
            "image": f"parts/{name}.png",
            "mask": f"masks/{name}.png",
            "width": cropped.width,
            "height": cropped.height,
            "offset_x": float(left),
            "offset_y": float(top),
            "pivot_x": round(pivot_x - left, 2),
            "pivot_y": round(pivot_y - top, 2),
            "_image": cropped,
            "_mask": mask,
        })
    return rig


def load_part_images(project_dir, rig: dict) -> dict:
    """{part_name: RGBA PIL image} — in-memory ``_image`` when present,
    else read from ``rig/<part.image>``. Missing files are skipped."""
    from PIL import Image

    rig_dir = Path(project_dir) / "rig"
    images: dict[str, object] = {}
    for part in rig.get("parts", []):
        img = part.get("_image")
        if img is None and part.get("image"):
            path = rig_dir / part["image"]
            if path.exists():
                img = Image.open(path).convert("RGBA")
        if img is not None:
            images[part["name"]] = img
    return images


def _safe_part_name(name) -> str:
    """Reject part names that could escape rig/ (defense in depth: names on
    disk are written by save_rig_v2 from the same field, but the file may
    have been hand-edited). Returns "" when the name is unusable."""
    if not isinstance(name, str) or not name or name in (".", ".."):
        return ""
    if "/" in name or "\\" in name or ":" in name:
        return ""
    return name


def remove_parts_by_source(project_dir, source: str) -> list[str]:
    """Drop every part whose ``source`` == ``source`` and rewrite the rig.

    Used by DELETE image (contract PARTE 7.2): loads skeleton.json (migrating
    v1 in memory), removes the matching parts, deletes their cut/mask files
    (``rig/parts/<name>.png`` and ``rig/masks/<name>.png``) and rewrites
    skeleton.json preserving the remaining parts' geometry, ``z`` and
    ``hidden``. Bones left without any part PERMANENT (the user may repaint).
    Returns the removed part names (in file order). No-op returning ``[]``
    when the project has no rig or no part uses ``source``.
    """
    project_dir = Path(project_dir)
    skeleton_path = project_dir / "rig" / "skeleton.json"
    if not skeleton_path.is_file():
        return []

    rig = load_rig(project_dir)
    removed: list[str] = []
    kept: list[dict] = []
    for part in rig.get("parts", []):
        if isinstance(part, dict) and part.get("source") == source:
            name = _safe_part_name(part.get("name"))
            if name:
                removed.append(name)
        else:
            kept.append(part)

    if not removed:
        return []

    # Se um bone perdeu sua variante default mas ainda tem parts, promove a
    # primeira sobrevivente — mantém o invariante "exatamente uma default por
    # bone com parts" (PARTE 2) no arquivo gravado.
    bones_with_default = {
        p.get("bone") for p in kept if isinstance(p, dict) and p.get("default")
    }
    for part in kept:
        if not isinstance(part, dict):
            continue
        bone = part.get("bone")
        if bone not in bones_with_default:
            part["default"] = True
            bones_with_default.add(bone)

    rig["parts"] = kept
    save_rig_v2(rig, project_dir)  # rewrites skeleton.json; keeps kept files

    rig_dir = project_dir / "rig"
    for name in removed:
        for rel in (f"parts/{name}.png", f"masks/{name}.png"):
            path = rig_dir / rel
            if path.is_file():
                try:
                    path.unlink()
                except OSError:
                    pass  # best effort; the JSON no longer references it

    return removed
