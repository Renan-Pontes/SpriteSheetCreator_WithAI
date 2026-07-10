"""Studio renderer: animation sampling + FK cutout posing (rig v2).

Semantics (docs/ARCHITECTURE.md — PARTE 2, mirrored by
frontend/js/studio/renderer.js):

- ``sample_animation``: interpolation between keyframes (per-keyframe
  easing, PARTE 3.1), hold before the first / after the last; swaps are
  a step function. A keyframe's optional ``"ease"`` field governs the
  segment DEPARTING from it: "linear" (default) | "in" | "out" |
  "in-out" | "hold". Docs without ease behave exactly as before (linear).
- ``render_pose``: FK with world-space deltas (same algorithm as the
  Parte 1 cutout). Children inherit the parent's rotation AND axis scale:
  a child's rest offset from the parent start is stretched along the
  parent's bone axis by the parent's scale, then rotated by the parent's
  accumulated world delta. A bone's scale stretches its part along the
  bone AXIS only (width unchanged).

Angle conventions: degrees, 0 = +x, positive = CLOCKWISE on screen
(y down). All the math here works directly in pixel coordinates (y down),
so no PIL rotate() sign juggling is needed — parts are drawn with a single
affine ``Image.transform`` composing rotation + axis scale + translation.
"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Callable

ProgressCb = Callable[[int, int, str], None]

# ---------------------------------------------------------------------------
# Animation sampling
# ---------------------------------------------------------------------------

#: Valid values for a keyframe's optional "ease" field (contract 3.1).
EASINGS = ("linear", "in", "out", "in-out", "hold")


def apply_ease(t: float, ease: str) -> float:
    """Easing functions from the contract (3.1), IDENTICAL to
    frontend/js/studio/renderer.js. ``t`` is normalized [0, 1] inside the
    segment; the ease comes from the keyframe the segment DEPARTS from and
    applies to ALL interpolated channels of that segment.

    - linear: t
    - in:     t^3
    - out:    1 - (1 - t)^3
    - in-out: t < 0.5 ? 4t^3 : 1 - ((-2t + 2)^3) / 2
    - hold:   step (initial keyframe's value until the next keyframe)
    """
    if ease == "in":
        return t * t * t
    if ease == "out":
        return 1.0 - (1.0 - t) ** 3
    if ease == "in-out":
        if t < 0.5:
            return 4.0 * t * t * t
        return 1.0 - ((-2.0 * t + 2.0) ** 3) / 2.0
    if ease == "hold":
        return 0.0
    return t  # "linear" and any unknown value (compat: missing ease = linear)


def _interp(keys: list, frame: float, field: str, default: float) -> float:
    """Eased interpolation of ``field`` over keyframes sorted by ``f``;
    hold (clamp) before the first and after the last keyframe. The segment
    between two keyframes uses the STARTING keyframe's ``ease``."""
    prev = None
    nxt = None
    for key in keys:
        kf = float(key.get("f", 0))
        if kf <= frame:
            prev = key
        if kf >= frame and nxt is None:
            nxt = key
    if prev is None and nxt is None:
        return default
    if prev is None:
        return float(nxt.get(field, default))
    if nxt is None or prev is nxt:
        return float(prev.get(field, default))
    f0, f1 = float(prev.get("f", 0)), float(nxt.get("f", 0))
    v0 = float(prev.get(field, default))
    v1 = float(nxt.get(field, default))
    if f1 <= f0:
        return v1
    t = (frame - f0) / (f1 - f0)
    t = apply_ease(t, str(prev.get("ease") or "linear"))
    return v0 + (v1 - v0) * t


def sample_animation(anim: dict, frame: int) -> tuple:
    """-> (pose {bone: {"rot": deg, "scale": f}}, root_offset (dx, dy),
    visible {bone: part_name|None}).

    ``pose.rot`` is the bone's LOCAL delta over the rest pose (children
    inherit it via FK); ``scale`` stretches along the bone axis. ``visible``
    only contains bones whose swap track has an active key at ``frame``
    (value None = the bone's parts are hidden); bones absent from it show
    their default variant.
    """
    f = float(frame)

    pose: dict[str, dict] = {}
    for bone, keys in (anim.get("tracks") or {}).items():
        ks = sorted(keys or [], key=lambda k: float(k.get("f", 0)))
        if not ks:
            continue
        pose[bone] = {
            "rot": _interp(ks, f, "rot", 0.0),
            "scale": _interp(ks, f, "scale", 1.0),
        }

    root_keys = sorted(anim.get("root") or [], key=lambda k: float(k.get("f", 0)))
    root_offset = (
        _interp(root_keys, f, "x", 0.0) if root_keys else 0.0,
        _interp(root_keys, f, "y", 0.0) if root_keys else 0.0,
    )

    visible: dict[str, object] = {}
    for bone, keys in (anim.get("swaps") or {}).items():
        active = None
        for key in sorted(keys or [], key=lambda k: float(k.get("f", 0))):
            if float(key.get("f", 0)) <= f:
                active = key  # step function: latest key at or before frame
            else:
                break
        if active is not None:
            visible[bone] = active.get("part")
    return pose, root_offset, visible


# ---------------------------------------------------------------------------
# FK (compute_fk mirrors frontend computeFK)
# ---------------------------------------------------------------------------


def _rotate(v: tuple[float, float], deg: float) -> tuple[float, float]:
    """Rotate a vector by ``deg`` clockwise on screen (y down)."""
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    return (v[0] * c - v[1] * s, v[0] * s + v[1] * c)


def _stretch(v: tuple[float, float], axis_deg: float, k: float) -> tuple[float, float]:
    """Scale ``v`` by ``k`` along the direction ``axis_deg``; the
    perpendicular component is unchanged."""
    rad = math.radians(axis_deg)
    ux, uy = math.cos(rad), math.sin(rad)
    axial = v[0] * ux + v[1] * uy
    return (v[0] + (k - 1.0) * axial * ux, v[1] + (k - 1.0) * axial * uy)


def _topo_order(bones: dict) -> list[str]:
    """Bone names parents-first, tolerating any input order. Bones caught
    in a parent cycle are left out (their parts are simply not drawn)."""
    names = list(bones)
    placed: set[str] = set()
    order: list[str] = []
    progress = True
    while progress:
        progress = False
        for name in names:
            if name in placed:
                continue
            parent = bones[name].get("parent")
            if parent is None or parent not in bones or parent in placed:
                order.append(name)
                placed.add(name)
                progress = True
    return order


def compute_fk(rig: dict, pose: dict, root_offset=(0.0, 0.0)) -> dict:
    """{bone: {"x", "y", "rot", "scale"}} in world (rig canvas) coords.

    ``rot`` is the accumulated world delta (parent chain + own local rot);
    ``x/y`` is the animated position of the bone's start joint. Children
    are repositioned along the parent's stretched axis.
    """
    bones = {b["name"]: b for b in rig.get("bones", [])}
    world: dict[str, dict] = {}
    for name in _topo_order(bones):
        bone = bones[name]
        sampled = pose.get(name) or {}
        rot = float(sampled.get("rot", 0.0))
        scale = float(sampled.get("scale", 1.0))
        parent = bone.get("parent")
        if parent is None or parent not in world:
            world[name] = {
                "x": float(bone["x"]) + float(root_offset[0]),
                "y": float(bone["y"]) + float(root_offset[1]),
                "rot": rot, "scale": scale,
            }
            continue
        pw = world[parent]
        pb = bones[parent]
        offset = (float(bone["x"]) - float(pb["x"]),
                  float(bone["y"]) - float(pb["y"]))
        offset = _stretch(offset, float(pb.get("angle", 0.0)), pw["scale"])
        offset = _rotate(offset, pw["rot"])
        world[name] = {
            "x": pw["x"] + offset[0],
            "y": pw["y"] + offset[1],
            "rot": pw["rot"] + rot,
            "scale": scale,
        }
    return world


# ---------------------------------------------------------------------------
# Drawing
# ---------------------------------------------------------------------------


def _draw_affine(canvas, img, a: tuple, t: tuple) -> None:
    """Composite ``img`` onto ``canvas`` with world = A @ p + t (p = pixel
    coords inside ``img``). Uses one Image.transform with the inverse map."""
    from PIL import Image

    w, h = img.size
    a00, a01, a10, a11 = a
    xs, ys = [], []
    for cx, cy in ((0.0, 0.0), (w, 0.0), (0.0, h), (w, h)):
        xs.append(a00 * cx + a01 * cy + t[0])
        ys.append(a10 * cx + a11 * cy + t[1])
    x0 = max(0, int(math.floor(min(xs))) - 1)
    y0 = max(0, int(math.floor(min(ys))) - 1)
    x1 = min(canvas.width, int(math.ceil(max(xs))) + 1)
    y1 = min(canvas.height, int(math.ceil(max(ys))) + 1)
    if x1 <= x0 or y1 <= y0:
        return

    det = a00 * a11 - a01 * a10
    if abs(det) < 1e-9:
        return
    i00, i01 = a11 / det, -a01 / det
    i10, i11 = -a10 / det, a00 / det
    # input = A^-1 @ (out - t); tile pixel (x, y) is global (x0 + x, y0 + y).
    cx, cy = x0 - t[0], y0 - t[1]
    coeffs = (i00, i01, i00 * cx + i01 * cy,
              i10, i11, i10 * cx + i11 * cy)
    tile = img.transform((x1 - x0, y1 - y0), Image.AFFINE, coeffs,
                         resample=Image.BICUBIC)
    canvas.alpha_composite(tile, (x0, y0))


def render_pose(rig: dict, parts_images: dict, pose: dict, root_offset,
                visible: dict, size: int) -> "PIL.Image.Image":
    """Render one posed frame (RGBA size x size).

    ``parts_images``: {part_name: RGBA PIL image} (see
    ``rig2.load_part_images``). ``visible``: {bone: part_name|None} from
    ``sample_animation`` — bones absent show their default variant; None
    hides the bone's parts (not its descendants'). Bones without parts and
    parts with empty/missing images are handled gracefully.
    """
    from PIL import Image

    size = int(size)
    canvas_w = int(rig.get("canvas", {}).get("width", size)) or size
    geo = size / float(canvas_w)
    root_offset = (float(root_offset[0]), float(root_offset[1])) if root_offset else (0.0, 0.0)

    bones = {b["name"]: b for b in rig.get("bones", [])}
    fk = compute_fk(rig, pose or {}, root_offset)
    visible = visible or {}

    # Default variant per bone: the part flagged default, else the first.
    defaults: dict[str, str] = {}
    for part in rig.get("parts", []):
        if part.get("default") and part.get("bone") not in defaults:
            defaults[part["bone"]] = part["name"]
    for part in rig.get("parts", []):
        defaults.setdefault(part.get("bone"), part["name"])

    drawn = []
    for part in rig.get("parts", []):
        # PARTE 5.5: a camada oculta (rig editor) nunca é desenhada — vale no
        # canvas do estúdio e no export. NÃO confundir com os swaps da animação
        # (que ocultam por keyframe); ``hidden`` é estado do rig, aplicado sempre.
        if part.get("hidden"):
            continue
        bone = part.get("bone")
        if bone not in fk:
            continue  # unknown bone or cycle: skip the part, don't crash
        selected = visible.get(bone, defaults.get(bone)) if bone in visible \
            else defaults.get(bone)
        if selected != part.get("name"):
            continue  # hidden (None) or another variant active
        drawn.append(part)
    drawn.sort(key=lambda p: p.get("z", 0))  # stable: keeps rig order per z

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    for part in drawn:
        img = parts_images.get(part["name"])
        if img is None or img.getchannel("A").getbbox() is None:
            continue  # empty mask / missing file: the part just vanishes
        state = fk[part["bone"]]
        axis = float(bones[part["bone"]].get("angle", 0.0))
        k = state["scale"]

        # M = R(world rot) @ S_axis(rest axis, k), then scale to output px.
        rad = math.radians(axis)
        ux, uy = math.cos(rad), math.sin(rad)
        # S_axis = I + (k-1) * u u^T
        s00 = 1.0 + (k - 1.0) * ux * ux
        s01 = (k - 1.0) * ux * uy
        s10 = s01
        s11 = 1.0 + (k - 1.0) * uy * uy
        rrad = math.radians(state["rot"])
        rc, rs = math.cos(rrad), math.sin(rrad)
        # R (clockwise, y down) = [[c, -s], [s, c]]
        m00 = (rc * s00 - rs * s10) * geo
        m01 = (rc * s01 - rs * s11) * geo
        m10 = (rs * s00 + rc * s10) * geo
        m11 = (rs * s01 + rc * s11) * geo

        pivot = (float(part.get("pivot_x", 0.0)), float(part.get("pivot_y", 0.0)))
        t = (state["x"] * geo - (m00 * pivot[0] + m01 * pivot[1]),
             state["y"] * geo - (m10 * pivot[0] + m11 * pivot[1]))
        _draw_affine(canvas, img, (m00, m01, m10, m11), t)
    return canvas


def render_animation(project_dir, anim: dict, progress_cb: ProgressCb | None = None) -> list:
    """Render every frame of an animation document for a project.

    Loads the project's rig (migrating v1 in memory) and part images, then
    samples + renders ``anim["length"]`` frames at the rig canvas size.
    Returns a list of RGBA PIL images.
    """
    from backend.core import rig2

    project_dir = Path(project_dir)
    rig = rig2.load_rig(project_dir)
    size = int(rig.get("canvas", {}).get("width", 512)) or 512
    images = rig2.load_part_images(project_dir, rig)

    length = max(1, int(anim.get("length", 1)))
    frames = []
    for i in range(length):
        pose, root_offset, visible = sample_animation(anim, i)
        frames.append(render_pose(rig, images, pose, root_offset, visible, size))
        if progress_cb is not None:
            progress_cb(i + 1, length, f"Quadro {i + 1}/{length}")
    return frames
