"""Rig building: bones from COCO-18 keypoints + capsule part cutting + export.

The skeleton follows docs/ARCHITECTURE.md: a virtual ``root`` at mid-hips,
``torso``/``head`` up the spine and two-segment arms/legs. Each bone's body
part is cut from the reference frame with a capsule (stadium) mask around
the bone segment. Angles are in degrees, 0 = +x axis, positive = clockwise
(screen coordinates, y down). All positions/lengths are in pixels.
"""
from __future__ import annotations

import json
from pathlib import Path

# (name, parent) in hierarchy order (parents always come first).
_BONE_DEFS: list[tuple[str, str | None]] = [
    ("root", None),
    ("torso", "root"),
    ("head", "torso"),
    ("upper_arm_r", "torso"),
    ("forearm_r", "upper_arm_r"),
    ("upper_arm_l", "torso"),
    ("forearm_l", "upper_arm_l"),
    ("thigh_r", "root"),
    ("shin_r", "thigh_r"),
    ("thigh_l", "root"),
    ("shin_l", "thigh_l"),
]

# Facing right: far (left) arm/shin behind, near (right) arm/shin in front,
# torso/head/thighs in the middle layer.
_Z_ORDER = {
    "upper_arm_l": 0, "forearm_l": 0, "shin_l": 0,
    "torso": 1, "head": 1, "thigh_r": 1, "thigh_l": 1,
    "upper_arm_r": 2, "forearm_r": 2, "shin_r": 2,
}

# Capsule radius as a fraction of the bone length.
_RADIUS_FACTOR = {"head": 0.5, "torso": 0.5}
_RADIUS_DEFAULT = 0.28

# Draw order for parts of the same z (far to near): keeps the far thigh
# behind the torso and the near thigh in front under a stable z-sort.
_PART_ORDER = [
    "upper_arm_l", "forearm_l", "shin_l",
    "thigh_l", "torso", "thigh_r", "head",
    "upper_arm_r", "forearm_r", "shin_r",
]


def _row_span_center(row, ref_x: float) -> float | None:
    """Center of the connected True-run in ``row`` nearest to ``ref_x``.

    Silhouette rows can contain several spans (torso + weapon + far arm);
    picking the span nearest a reference keeps e.g. the neck centered on the
    head instead of being dragged towards a sword held at the side.
    """
    import numpy as np

    idx = np.flatnonzero(row)
    if idx.size == 0:
        return None
    breaks = np.flatnonzero(np.diff(idx) > 1)
    starts = np.concatenate(([0], breaks + 1))
    ends = np.concatenate((breaks, [idx.size - 1]))
    best, best_d = None, None
    for s, e in zip(starts, ends):
        x0, x1 = float(idx[s]), float(idx[e])
        center = (x0 + x1) / 2.0
        dist = 0.0 if x0 <= ref_x <= x1 else min(abs(x0 - ref_x), abs(x1 - ref_x))
        # Prefer the nearest span; on ties, the widest one.
        key = (dist, -(x1 - x0))
        if best_d is None or key < best_d:
            best, best_d = center, key
    return best


def _nearest_opaque(mask, x: float, y: float, max_r: int) -> tuple[float, float]:
    """Nearest opaque (``True``) pixel to ``(x, y)`` within ``max_r`` px.

    Used to pull a joint that landed on a transparent gap back onto the
    character silhouette so nothing floats outside the body. Returns the
    input unchanged when it is already opaque or when no opaque pixel is
    found in range.
    """
    import numpy as np

    hgt, wid = mask.shape
    xi, yi = int(round(x)), int(round(y))
    if 0 <= yi < hgt and 0 <= xi < wid and mask[yi, xi]:
        return (x, y)
    x0, x1 = max(0, xi - max_r), min(wid, xi + max_r + 1)
    y0, y1 = max(0, yi - max_r), min(hgt, yi + max_r + 1)
    sub = mask[y0:y1, x0:x1]
    ys, xs = np.nonzero(sub)
    if xs.size == 0:
        return (x, y)
    dx = (xs + x0) - x
    dy = (ys + y0) - y
    j = int(np.argmin(dx * dx + dy * dy))
    return (float(xs[j] + x0), float(ys[j] + y0))


def fit_skeleton_to_image(image_rgba, size: int) -> list:
    """Fit the canonical rest skeleton to the ACTUAL character silhouette.

    ``image_rgba`` is the bg-removed base image already placed on the
    size x size canvas (see ``spritesheet.fit_to_canvas``). Returns 18
    normalized COCO-18 keypoints: the canonical rest pose matched to the
    character (these are the keypoints stored in ``skeleton.json`` and fed
    to ``build_rig``). Falls back to ``poses.get_rest_keypoints()`` when the
    alpha mask is empty.

    Method: alpha mask (A >= 40) -> bbox, per-row width profile, extents and
    centroids; joints are then placed from silhouette landmarks (head blob
    centroid, narrowest neck row, waist minimum, feet clusters, side extents
    for arms) and clamped inside the bbox.

    Handles stylized / non-humanoid silhouettes (wide capes, hidden legs):
    when the lower body is a solid block with no central leg split, hips /
    knees / ankles collapse onto a single central vertical chain instead of
    splaying to floating feet clusters. A final pass snaps every joint onto
    the silhouette and glues each child joint to its parent so the returned
    skeleton is ALWAYS a connected chain.
    """
    import numpy as np

    from backend.core import poses

    img = image_rgba if image_rgba.mode == "RGBA" else image_rgba.convert("RGBA")
    if img.size != (size, size):
        img = img.resize((size, size))

    mask = np.asarray(img.getchannel("A"), dtype=np.uint8) >= 40
    if not mask.any():
        return poses.get_rest_keypoints()

    row_idx = np.flatnonzero(mask.any(axis=1))
    col_idx = np.flatnonzero(mask.any(axis=0))
    top, bottom = int(row_idx[0]), int(row_idx[-1])
    left, right = int(col_idx[0]), int(col_idx[-1])
    h = float(bottom - top + 1)
    w = float(right - left + 1)

    xs = np.arange(mask.shape[1], dtype=np.float64)
    counts = mask.sum(axis=1).astype(np.float64)          # width profile
    sums = mask.astype(np.float64) @ xs                   # per-row x sums
    valid = counts > 0
    first = np.where(valid, np.argmax(mask, axis=1), left).astype(np.float64)
    last = np.where(
        valid, mask.shape[1] - 1 - np.argmax(mask[:, ::-1], axis=1), right
    ).astype(np.float64)
    cx = float(sums.sum() / counts.sum())                 # overall centroid x

    def band(y0f: float, y1f: float) -> tuple[int, int]:
        y0 = max(top, min(int(round(top + y0f * h)), bottom))
        y1 = max(y0 + 1, min(int(round(top + y1f * h)), bottom + 1))
        return y0, y1

    def band_centroid(y0f: float, y1f: float) -> tuple[float, float]:
        y0, y1 = band(y0f, y1f)
        sub = mask[y0:y1]
        n = float(sub.sum())
        if n == 0:
            return cx, top + (y0f + y1f) / 2.0 * h
        bx = float((sub.astype(np.float64) @ xs).sum() / n)
        by = float((sub.sum(axis=1) * np.arange(y0, y1, dtype=np.float64)).sum() / n)
        return bx, by

    def span_center_at(y: float, ref_x: float) -> float:
        yi = max(top, min(int(round(y)), bottom))
        center = _row_span_center(mask[yi], ref_x)
        if center is None or abs(center - ref_x) > 0.12 * w:
            return ref_x  # nearest span is another object (weapon, prop...)
        return center

    # --- head: centroid of the top ~2-20% of the character -> nose ---------
    nose_x, nose_y = band_centroid(0.02, 0.20)

    # --- neck: narrowest row between head and shoulders ---------------------
    ny0, ny1 = band(0.16, 0.34)
    seg = counts[ny0:ny1]
    if (seg > 0).any():
        neck_y = float(ny0 + int(np.argmin(np.where(seg > 0, seg, np.inf))))
    else:
        neck_y = top + 0.25 * h
    neck_y = min(max(neck_y, nose_y + 0.06 * h), top + 0.36 * h)
    neck_x = span_center_at(neck_y, nose_x)

    # --- hips ---------------------------------------------------------------
    # Preferred: the crotch, i.e. the first sustained drop of the width
    # profile below the torso width (where the silhouette splits into legs).
    ty0, ty1 = band(0.30, 0.44)
    tseg = counts[ty0:ty1]
    torso_ref = float(np.median(tseg[tseg > 0])) if (tseg > 0).any() else 0.0
    crotch_y = None
    if torso_ref > 0:
        cy0, cy1 = band(0.44, 0.72)
        need = max(2, int(0.015 * h))
        run = 0
        for yy in range(cy0, cy1):
            if counts[yy] > 0 and counts[yy] <= 0.62 * torso_ref:
                run += 1
                if run >= need:
                    crotch_y = float(yy - run + 1)
                    break
            else:
                run = 0
    if crotch_y is not None:
        hip_y = crotch_y - 0.04 * h  # pelvis sits just above the leg split
    else:
        # Fallback: waist minimum in the 0.40-0.60 band, else top + 0.52h.
        hy0, hy1 = band(0.40, 0.60)
        wseg = counts[hy0:hy1]
        hip_y = top + 0.52 * h
        if (wseg > 0).any():
            w_valid = np.where(wseg > 0, wseg, np.inf)
            wmin = float(w_valid.min())
            wmed = float(np.median(wseg[wseg > 0]))
            if wmin < 0.90 * wmed:  # a real waist, not a flat torso profile
                hip_y = float(hy0 + int(np.argmin(w_valid)))
    hip_y = min(max(hip_y, top + 0.44 * h), top + 0.62 * h)
    hip_cx = span_center_at(hip_y, cx)

    ankle_y = bottom - 0.03 * h
    knee_y = (hip_y + ankle_y) / 2.0

    # --- legs occluded? (long cape / dress) ---------------------------------
    # Scan the lower body: a row "splits" when there is a transparent notch
    # near the center flanked by silhouette on both sides (the gap between two
    # legs). If almost no row splits, the lower half is a SOLID block hiding
    # the legs -> place hips/knees/ankles on one central vertical chain so the
    # legs stay inside the body instead of splaying to floating feet clusters.
    lb0, lb1 = band(0.58, 0.97)
    split_rows = 0
    solid_rows = 0
    for yy in range(lb0, lb1):
        row = mask[yy]
        idx = np.flatnonzero(row)
        if idx.size == 0:
            continue
        solid_rows += 1
        lo, hi = int(idx[0]), int(idx[-1])
        interior_gap = np.flatnonzero(~row[lo:hi + 1])
        if interior_gap.size:
            gap_cols = interior_gap + lo
            if np.any(np.abs(gap_cols - hip_cx) <= 0.18 * w):
                split_rows += 1
    legs_occluded = solid_rows > 0 and (split_rows / solid_rows) < 0.15

    if legs_occluded:
        # Single central vertical chain (tiny left/right separation so the two
        # thigh/shin bones don't perfectly overlap). One robust center for all
        # three levels -> a clean vertical spine of legs that never splays to
        # the feet clusters (which fragment the row where the block ends).
        sep = max(0.025 * w, 3.0)
        col_counts = mask[lb0:lb1].sum(axis=0).astype(np.float64)
        leg_cx = (float((xs * col_counts).sum() / col_counts.sum())
                  if col_counts.sum() > 0 else hip_cx)
        hip_r_x, hip_l_x = leg_cx + sep, leg_cx - sep
        knee_r_x, knee_l_x = leg_cx + sep, leg_cx - sep
        ankle_r_x, ankle_l_x = leg_cx + sep, leg_cx - sep
    else:
        # --- ankles: feet clusters near the bbox bottom ----------------------
        fy0, fy1 = band(0.90, 1.0)
        feet = mask[fy0:fy1]
        fx = np.flatnonzero(feet.any(axis=0)).astype(np.float64)

        def cluster_x(side: str) -> float | None:
            pick = fx[fx < hip_cx] if side == "l" else fx[fx >= hip_cx]
            return float(pick.mean()) if pick.size else None

        ankle_l_x = cluster_x("l")
        ankle_r_x = cluster_x("r")
        if ankle_l_x is None and ankle_r_x is None:
            ankle_l_x, ankle_r_x = hip_cx - 0.05 * w, hip_cx + 0.05 * w
        elif ankle_l_x is None:
            ankle_l_x = ankle_r_x - 0.10 * w
        elif ankle_r_x is None:
            ankle_r_x = ankle_l_x + 0.10 * w

        # --- knees: leg clusters halfway between hips and ankles -------------
        ky0, ky1 = band((knee_y - top - 0.04 * h) / h, (knee_y - top + 0.04 * h) / h)
        legs = mask[ky0:ky1]
        kx = np.flatnonzero(legs.any(axis=0)).astype(np.float64)
        kl = kx[kx < hip_cx]
        kr = kx[kx >= hip_cx]
        knee_l_x = float(kl.mean()) if kl.size else (hip_cx + ankle_l_x) / 2.0
        knee_r_x = float(kr.mean()) if kr.size else (hip_cx + ankle_r_x) / 2.0

        # Hips slightly inside the leg lines (crotch is narrower than knees).
        hip_r_x = 0.55 * (hip_cx + 0.10 * w) + 0.45 * knee_r_x
        hip_l_x = 0.55 * (hip_cx - 0.10 * w) + 0.45 * knee_l_x

    # --- arms: shoulders/elbows/wrists from side extents ---------------------
    def side_pair(y: float, default_half: float) -> tuple[float, float]:
        """(x_right, x_left) at row y: cx +- default_half*w, pushed out to the
        silhouette extents when the row is wider (arms carried at the sides)."""
        y0 = max(top, int(round(y - 0.02 * h)))
        y1 = min(bottom + 1, int(round(y + 0.02 * h)) + 1)
        v = valid[y0:y1]
        if not v.any():
            return cx + default_half * w, cx - default_half * w

        ext_r = float(last[y0:y1][v].max()) - cx
        ext_l = cx - float(first[y0:y1][v].min())

        def half(extent: float) -> float:
            dh = default_half * w
            if extent > dh:
                # Cap the reach so a wide cape/robe can't fling the joint out
                # to the silhouette edge (keeps shoulders on the body).
                cap = min(max(default_half + 0.06, 0.34), 0.42) * w
                return min(min(max(dh, 0.80 * extent), max(extent - 0.015 * w, dh)), cap)
            return max(extent * 0.85, 2.0)

        return cx + half(ext_r), cx - half(ext_l)

    # Slightly below the arm's top edge so the part rotates around a point
    # inside the limb (a pivot on the very corner makes the top edge swing).
    shoulder_y = neck_y + 0.05 * h
    shoulder_r_x, shoulder_l_x = side_pair(shoulder_y, 0.16)
    wrist_y = hip_y + 0.05 * h
    wrist_r_x, wrist_l_x = side_pair(wrist_y, 0.33)
    elbow_y = shoulder_y + 0.55 * (wrist_y - shoulder_y)
    elbow_r_x, elbow_l_x = side_pair(elbow_y, 0.30)

    # --- assemble (pixel coords, body joints 0..13) --------------------------
    pts: list[list[float] | None] = [
        [nose_x, nose_y],                                   # 0 nose
        [neck_x, neck_y],                                   # 1 neck
        [shoulder_r_x, shoulder_y],                         # 2 r_shoulder
        [elbow_r_x, elbow_y],                               # 3 r_elbow
        [wrist_r_x, wrist_y],                               # 4 r_wrist
        [shoulder_l_x, shoulder_y],                         # 5 l_shoulder
        [elbow_l_x, elbow_y],                               # 6 l_elbow
        [wrist_l_x, wrist_y],                               # 7 l_wrist
        [hip_r_x, hip_y],                                   # 8 r_hip
        [knee_r_x, knee_y],                                 # 9 r_knee
        [ankle_r_x, ankle_y],                               # 10 r_ankle
        [hip_l_x, hip_y],                                   # 11 l_hip
        [knee_l_x, knee_y],                                 # 12 l_knee
        [ankle_l_x, ankle_y],                               # 13 l_ankle
    ]

    # --- snap every body joint onto the silhouette (nothing floats outside) --
    # Keep the joint where it is when the silhouette is genuinely absent (a
    # far-out shoulder past the arm) but pull points that landed on a
    # transparent gap back onto the character.
    snap_r = int(round(0.06 * size))
    for i, p in enumerate(pts):
        # feet/ankles are allowed to sit at the very bottom edge; snapping
        # them up would lift them off the ground line.
        if i in (10, 13):
            continue
        pts[i] = list(_nearest_opaque(mask, p[0], p[1], snap_r))

    # --- guarantee a CONNECTED chain -----------------------------------------
    # The COCO chains already SHARE their inner joints (elbow, knee, neck) as a
    # single keypoint, so within every limb the child bone start coincides with
    # the parent tip by construction. This pass keeps the two BRANCH joints
    # (shoulders off the neck, hips off mid-hips) tidy and attached so nothing
    # reads as detached: level the shoulder pair and the hip pair on one row,
    # and clamp each so its collar / pelvis link back to the parent stays short
    # (a joint can never drift far enough to float away from the body).
    import math

    sh_y = 0.5 * (pts[2][1] + pts[5][1])          # one shoulder line
    pts[2][1] = pts[5][1] = sh_y
    hp_y = 0.5 * (pts[8][1] + pts[11][1])         # one pelvis line
    pts[8][1] = pts[11][1] = hp_y
    mid_hips_x = 0.5 * (pts[8][0] + pts[11][0])

    for hip_i in (8, 11):                          # hips link to mid-hips
        if abs(pts[hip_i][0] - mid_hips_x) > 0.16 * w:
            pts[hip_i][0] = mid_hips_x + math.copysign(0.16 * w, pts[hip_i][0] - mid_hips_x)
    for sh_i in (2, 5):                            # shoulders link to the neck
        if abs(pts[sh_i][0] - neck_x) > 0.42 * w:
            pts[sh_i][0] = neck_x + math.copysign(0.42 * w, pts[sh_i][0] - neck_x)

    # --- eyes from the (snapped) nose, clamp inside bbox, normalize ----------
    nose_x, nose_y = pts[0]
    keypoints: list[list[float] | None] = list(pts) + [
        [nose_x + 0.035 * w, nose_y - 0.02 * h],            # 14 r_eye
        [nose_x - 0.035 * w, nose_y - 0.02 * h],            # 15 l_eye
        None,                                               # 16 r_ear
        None,                                               # 17 l_ear
    ]

    def clamp(pt):
        if pt is None:
            return None
        x = min(max(pt[0], left + 1.0), right - 1.0)
        y = min(max(pt[1], top + 1.0), bottom - 1.0)
        return (x / size, y / size)

    return [clamp(pt) for pt in keypoints]


def _capsule_mask(size: int, start: tuple[float, float], end: tuple[float, float],
                  radius: float) -> "PIL.Image.Image":
    from PIL import Image, ImageDraw

    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.line([start, end], fill=255, width=max(1, int(round(radius * 2))))
    for x, y in (start, end):
        draw.ellipse([x - radius, y - radius, x + radius, y + radius], fill=255)
    return mask


def _halfplane_clip(mask, origin: tuple[float, float], axis: tuple[float, float],
                    margin: float) -> "PIL.Image.Image":
    """Zero mask pixels with ``dot(p - origin, axis) < -margin``.

    Cuts a capsule flat at a joint: keeps the side ``axis`` points to (plus a
    small ``margin`` of overlap past the joint). Used so the torso does not
    swallow the head (and vice-versa) through the joint end-circle.
    """
    import numpy as np
    from PIL import Image

    arr = np.array(mask, dtype=np.uint8)
    hgt, wid = arr.shape
    yy, xx = np.mgrid[0:hgt, 0:wid]
    dist = (xx - origin[0]) * axis[0] + (yy - origin[1]) * axis[1]
    arr[dist < -margin] = 0
    return Image.fromarray(arr, "L")


def build_rig(reference_frame, keypoints, size: int) -> dict:
    """Build a rig dict (skeleton.json schema + in-memory part images).

    ``reference_frame``: RGBA PIL image with background already removed —
    ALWAYS the clean base image (never a generated/animated frame).
    ``keypoints``: the FITTED rest keypoints (normalized [0,1] coords) from
    ``fit_skeleton_to_image`` or edited by the user in the bone editor —
    they are echoed into the rig dict as ``"keypoints"`` (the source of
    truth the frontend bone editor loads and re-submits).
    """
    import math

    from PIL import ImageChops

    if any(keypoints[i] is None for i in range(14)):
        raise ValueError("keypoints 0..13 are required to build a rig")

    img = reference_frame if reference_frame.mode == "RGBA" else reference_frame.convert("RGBA")
    if img.size != (size, size):
        img = img.resize((size, size))

    k = [(kp[0] * size, kp[1] * size) if kp is not None else None for kp in keypoints]
    mid_hips = ((k[8][0] + k[11][0]) / 2.0, (k[8][1] + k[11][1]) / 2.0)
    head_end = (k[1][0] + (k[0][0] - k[1][0]) * 1.3,
                k[1][1] + (k[0][1] - k[1][1]) * 1.3)

    segments: dict[str, tuple[tuple[float, float], tuple[float, float]]] = {
        "torso": (mid_hips, k[1]),
        "head": (k[1], head_end),
        "upper_arm_r": (k[2], k[3]), "forearm_r": (k[3], k[4]),
        "upper_arm_l": (k[5], k[6]), "forearm_l": (k[6], k[7]),
        "thigh_r": (k[8], k[9]), "shin_r": (k[9], k[10]),
        "thigh_l": (k[11], k[12]), "shin_l": (k[12], k[13]),
    }

    bones: list[dict] = []
    for name, parent in _BONE_DEFS:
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
    for name in _PART_ORDER:
        start, end = segments[name]
        length = math.hypot(end[0] - start[0], end[1] - start[1])
        radius = max(length * _RADIUS_FACTOR.get(name, _RADIUS_DEFAULT), size * 0.02, 4.0)

        mask = _capsule_mask(size, start, end, radius)
        # The wide torso/head capsules overlap through the neck end-circles,
        # which would bake a ghost copy of the head into the torso part (and
        # a chest chunk into the head). Clip both flat at the neck joint,
        # keeping a small overlap so the joint stays visually attached.
        if name in ("torso", "head") and length > 1e-6:
            axis = ((end[0] - start[0]) / length, (end[1] - start[1]) / length)
            if name == "torso":
                # keep the hip side: axis points neck -> hips
                mask = _halfplane_clip(mask, end, (-axis[0], -axis[1]),
                                       0.08 * length)
            else:
                # keep the skull side: axis points neck -> skull
                mask = _halfplane_clip(mask, start, axis, 0.12 * length)
        part_alpha = ImageChops.darker(alpha, mask)
        part = img.copy()
        part.putalpha(part_alpha)

        bbox = part_alpha.getbbox() or mask.getbbox()
        # Grow the bbox so the pivot (bone start joint) is always inside.
        left = max(0, min(bbox[0], int(start[0]) - 2))
        top = max(0, min(bbox[1], int(start[1]) - 2))
        right = min(size, max(bbox[2], int(start[0]) + 3))
        bottom = min(size, max(bbox[3], int(start[1]) + 3))
        cropped = part.crop((left, top, right, bottom))

        parts.append({
            "bone": name,
            "image": f"parts/{name}.png",
            "width": cropped.width,
            "height": cropped.height,
            "pivot_x": round(start[0] - left, 2),
            "pivot_y": round(start[1] - top, 2),
            "z": _Z_ORDER[name],
            "_image": cropped,
        })

    return {
        "version": 1,
        "canvas": {"width": size, "height": size},
        "keypoints": [
            [round(float(kp[0]), 4), round(float(kp[1]), 4)] if kp is not None else None
            for kp in keypoints
        ],
        "bones": bones,
        "parts": parts,
    }


def save_rig(rig: dict, rig_dir) -> None:
    """Write skeleton.json + parts/*.png (strips in-memory images)."""
    rig_dir = Path(rig_dir)
    (rig_dir / "parts").mkdir(parents=True, exist_ok=True)

    clean_parts = []
    for part in rig["parts"]:
        image = part.get("_image")
        if image is not None:
            image.save(rig_dir / part["image"])
        clean_parts.append({key: value for key, value in part.items()
                            if not key.startswith("_")})

    skeleton = {key: value for key, value in rig.items() if key != "parts"}
    skeleton["parts"] = clean_parts
    (rig_dir / "skeleton.json").write_text(
        json.dumps(skeleton, indent=2), encoding="utf-8")
