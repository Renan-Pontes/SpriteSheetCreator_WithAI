"""Cutout (paper-doll) animation: fitted rig -> clean frames, no AI.

Retargets the canonical pose cycles (``poses.get_pose_keypoints``) onto the
character's fitted rig by world-angle deltas: for each bone the difference
between the frame's world angle and the canonical rest world angle is
computed, converted to LOCAL deltas (children inherit the parent rotation
in the FK) and rendered by ``renderer.render_pose`` — the same engine that
powers the studio timeline, so preset retargeting and user animations move
identically.

This module is the internal engine of the no-torch generation mode; the
preset animations are no longer exposed in the studio UI.
"""
from __future__ import annotations

import math
from typing import Callable

ProgressCb = Callable[[int, int, str], None]

# bone -> (start_kp, end_kp) in COCO-18 indices. torso/head/root are special:
# torso starts at mid-hips (avg kp 8/11); head ends 30% past the nose.
_SEGMENTS: dict[str, tuple[int, int]] = {
    "upper_arm_r": (2, 3), "forearm_r": (3, 4),
    "upper_arm_l": (5, 6), "forearm_l": (6, 7),
    "thigh_r": (8, 9), "shin_r": (9, 10),
    "thigh_l": (11, 12), "shin_l": (12, 13),
}


def _norm180(angle: float) -> float:
    """Normalize an angle to [-180, 180)."""
    return (angle + 180.0) % 360.0 - 180.0


def _mid_hips(kps: list) -> tuple[float, float] | None:
    if kps[8] is None or kps[11] is None:
        return None
    return ((kps[8][0] + kps[11][0]) / 2.0, (kps[8][1] + kps[11][1]) / 2.0)


def _head_end(kps: list) -> tuple[float, float] | None:
    """Head bone end: extended past the nose by 30% (same as build_rig)."""
    if kps[0] is None or kps[1] is None:
        return None
    return (kps[1][0] + (kps[0][0] - kps[1][0]) * 1.3,
            kps[1][1] + (kps[0][1] - kps[1][1]) * 1.3)


def _angle(start: tuple[float, float], end: tuple[float, float]) -> float:
    return math.degrees(math.atan2(end[1] - start[1], end[0] - start[0]))


def _world_angles(kps: list) -> dict[str, float | None]:
    """World angle (deg) of every bone segment in a pose; None if a needed
    keypoint is missing. The virtual root always has angle 0."""
    angles: dict[str, float | None] = {"root": 0.0}

    mid = _mid_hips(kps)
    angles["torso"] = None if (mid is None or kps[1] is None) else _angle(mid, kps[1])

    head_end = _head_end(kps)
    angles["head"] = None if (head_end is None or kps[1] is None) else _angle(kps[1], head_end)

    for bone, (a, b) in _SEGMENTS.items():
        if kps[a] is None or kps[b] is None:
            angles[bone] = None
        else:
            angles[bone] = _angle(kps[a], kps[b])
    return angles


def _bone_end(bone: dict) -> tuple[float, float]:
    rad = math.radians(bone["angle"])
    return (bone["x"] + bone["length"] * math.cos(rad),
            bone["y"] + bone["length"] * math.sin(rad))


def generate_cutout_frames(rig: dict, animation: str, num_frames: int, size: int,
                           progress_cb: ProgressCb | None = None) -> list:
    """Render ``num_frames`` RGBA cutout frames of ``animation`` from a rig.

    ``rig``: dict from ``rig.build_rig`` (parts still carrying ``"_image"``)
    or an equivalent v2 rig with the canonical humanoid bone names.
    Frames contain only the character: no badges, overlays or ghosting.
    """
    from backend.core import poses, renderer, rig2

    rig_v2 = rig2.migrate_rig(rig)
    bones = {b["name"]: b for b in rig_v2["bones"]}
    parts_images = {p["name"]: p["_image"] for p in rig_v2["parts"]
                    if p.get("_image") is not None}

    # ---- canonical rest reference (precomputed once) ------------------------
    rest = poses.get_rest_keypoints()
    rest_angles = _world_angles(rest)
    rest_mid = _mid_hips(rest) or (0.5, 0.545)
    rest_head_end = _head_end(rest)
    rest_bottom = max(pt[1] for pt in (rest[10], rest[13]) if pt is not None)
    canonical_height = max(rest_bottom - (rest_head_end[1] if rest_head_end else 0.0), 1e-6)

    # ---- fitted geometry (rig-canvas px; render_pose rescales to `size`) ----
    fitted_bottom = max(_bone_end(bones["shin_r"])[1], _bone_end(bones["shin_l"])[1])
    fitted_height = max(fitted_bottom - _bone_end(bones["head"])[1], 1.0)
    trans_scale = fitted_height / canonical_height

    prev_deltas: dict[str, float] = {}
    prev_translation = (0.0, 0.0)
    frames: list = []
    for i in range(num_frames):
        kps = poses.get_pose_keypoints(animation, i, num_frames)
        frame_angles = _world_angles(kps)

        # World-angle deltas vs the canonical rest; missing keypoints reuse
        # the previous frame's delta (or 0 on the first frame).
        deltas: dict[str, float] = {}
        for name in bones:
            fa, ra = frame_angles.get(name), rest_angles.get(name)
            if fa is None or ra is None:
                deltas[name] = prev_deltas.get(name, 0.0)
            else:
                deltas[name] = _norm180(fa - ra)
        prev_deltas = deltas

        # Root translation: mid-hips displacement scaled to character size.
        mid = _mid_hips(kps)
        if mid is None:
            translation = prev_translation
        else:
            translation = ((mid[0] - rest_mid[0]) * trans_scale,
                           (mid[1] - rest_mid[1]) * trans_scale)
        prev_translation = translation

        # The retarget deltas are WORLD angles per bone, but render_pose FK
        # accumulates the parent chain — feed it LOCAL deltas so the
        # accumulated world rotation matches the retargeted one exactly.
        pose: dict[str, dict] = {}
        for name, bone in bones.items():
            parent = bone.get("parent")
            local = deltas[name] - deltas.get(parent, 0.0) if parent else deltas[name]
            pose[name] = {"rot": local, "scale": 1.0}

        frames.append(renderer.render_pose(rig_v2, parts_images, pose,
                                           translation, {}, size))
        if progress_cb is not None:
            progress_cb(i + 1, num_frames, f"Quadro {i + 1}/{num_frames} (recorte)")
    return frames
