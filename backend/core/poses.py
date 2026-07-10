"""Animation library: procedural OpenPose COCO-18 keypoints + renderer.

All animations are side view, character facing right (platformer style).
Poses are lists of 18 keypoints, coordinates normalized to [0, 1]
(x right, y down, full canvas). ``None`` means the keypoint is not visible
(left eye/ear are occluded in a right-facing profile).

Poses are generated from a small parametric skeleton (joint angles in
degrees) driven either by sine cycles (idle/walk/run) or by interpolated
keyframes (attacks/jump/hurt/death).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

# ---------------------------------------------------------------------------
# Contract data: COCO-18 limb pairs and colors (see docs/ARCHITECTURE.md)
# ---------------------------------------------------------------------------

KEYPOINT_NAMES = [
    "nose", "neck", "r_shoulder", "r_elbow", "r_wrist",
    "l_shoulder", "l_elbow", "l_wrist", "r_hip", "r_knee", "r_ankle",
    "l_hip", "l_knee", "l_ankle", "r_eye", "l_eye", "r_ear", "l_ear",
]

LIMBS = [
    (1, 2), (1, 5), (2, 3), (3, 4), (5, 6), (6, 7), (1, 8), (8, 9), (9, 10),
    (1, 11), (11, 12), (12, 13), (1, 0), (0, 14), (14, 15), (0, 16), (16, 17),
]

COLORS = [
    (255, 0, 0), (255, 85, 0), (255, 170, 0), (255, 255, 0), (170, 255, 0),
    (85, 255, 0), (0, 255, 0), (0, 255, 85), (0, 255, 170), (0, 255, 255),
    (0, 170, 255), (0, 85, 255), (0, 0, 255), (85, 0, 255), (170, 0, 255),
    (255, 0, 255), (255, 0, 170), (255, 0, 85),
]


@dataclass
class AnimationDef:
    id: str
    label: str
    default_frames: int
    description: str


ANIMATIONS: dict[str, AnimationDef] = {
    a.id: a
    for a in [
        AnimationDef("idle", "Parado (idle)", 6, "Respiração sutil em pé, pronto para agir."),
        AnimationDef("walk", "Andando", 8, "Ciclo de caminhada lateral com braços e pernas alternados."),
        AnimationDef("run", "Correndo", 8, "Corrida inclinada com passada larga e fase aérea."),
        AnimationDef("attack_melee", "Ataque corpo a corpo", 6, "Golpe com o braço direito: preparação, ataque e recuperação."),
        AnimationDef("attack_ranged", "Ataque à distância / magia", 6, "Conjuração e disparo com o braço estendido para frente."),
        AnimationDef("jump", "Pulando", 8, "Pulo completo: agachamento, impulso, ar e aterrissagem."),
        AnimationDef("hurt", "Tomando dano", 4, "Recuo do tronco para trás ao receber um golpe."),
        AnimationDef("death", "Morrendo", 8, "Queda para trás até ficar deitado no chão."),
    ]
}

# ---------------------------------------------------------------------------
# Parametric skeleton (proportions in normalized canvas units)
# Character height ~0.80 of the canvas, feet near y=0.92, head ~1/7 of height.
# ---------------------------------------------------------------------------

_HIP_Y = 0.545        # mid-hip rest height (straight legs, ankle ~0.895)
_TORSO_LEN = 0.265    # mid-hips -> neck
_NECK_LEN = 0.105     # neck -> nose
_HEAD_FWD = 25.0      # base head tilt: nose sits forward of the neck (deg)
_UPPER_ARM = 0.145
_FOREARM = 0.135
_THIGH = 0.175
_SHIN = 0.175
_SHOULDER_DROP = 0.022  # shoulders sit slightly below the neck, along the torso
_SIDE_DX = 0.012        # near/far depth hint for shoulders and hips

# Angle conventions (degrees):
#   limbs: 0 = straight down, positive = forward (+x, facing direction)
#   lean:  torso tilt from vertical, positive = leaning forward
#   knee bend: positive flexes the shin backwards; elbow bend: forward.


def _dir(deg: float) -> tuple[float, float]:
    a = math.radians(deg)
    return (math.sin(a), math.cos(a))


def _base_params(**overrides: float) -> dict[str, float]:
    p = dict(
        hip_x=0.5, hip_y=_HIP_Y, lift=0.0, torso_scale=1.0,
        lean=4.0, head_pitch=0.0,
        shoulder_r=8.0, elbow_r=14.0, shoulder_l=-6.0, elbow_l=12.0,
        thigh_r=4.0, knee_r=6.0, thigh_l=-4.0, knee_l=8.0,
    )
    p.update(overrides)
    return p


def _fk(p: dict[str, float]) -> list[tuple[float, float] | None]:
    """Forward kinematics: joint-angle parameters -> COCO-18 keypoints."""
    hip_x, hip_y = p["hip_x"], p["hip_y"]
    lean = p["lean"]
    lean_r = math.radians(lean)
    up = (math.sin(lean_r), -math.cos(lean_r))
    down = (-up[0], -up[1])

    tlen = _TORSO_LEN * p["torso_scale"]
    neck = (hip_x + up[0] * tlen, hip_y + up[1] * tlen)

    # Head: nose forward/up of neck; eye and ear placed in the head frame.
    ha = lean + _HEAD_FWD + p["head_pitch"]
    ha_r = math.radians(ha)
    hu = (math.sin(ha_r), -math.cos(ha_r))          # head "up"
    hf = (math.cos(ha_r), math.sin(ha_r))           # head "forward" (facing)
    nlen = _NECK_LEN * p["torso_scale"]
    nose = (neck[0] + hu[0] * nlen, neck[1] + hu[1] * nlen)
    r_eye = (nose[0] + 0.032 * hu[0] - 0.012 * hf[0],
             nose[1] + 0.032 * hu[1] - 0.012 * hf[1])
    r_ear = (nose[0] + 0.012 * hu[0] - 0.055 * hf[0],
             nose[1] + 0.012 * hu[1] - 0.055 * hf[1])

    sh_base = (neck[0] + down[0] * _SHOULDER_DROP, neck[1] + down[1] * _SHOULDER_DROP)
    r_sh = (sh_base[0] + _SIDE_DX, sh_base[1])
    l_sh = (sh_base[0] - _SIDE_DX, sh_base[1])

    def arm(sh: tuple[float, float], shoulder: float, elbow: float):
        ua = lean + shoulder                 # arms are carried by the torso
        d1 = _dir(ua)
        el = (sh[0] + d1[0] * _UPPER_ARM, sh[1] + d1[1] * _UPPER_ARM)
        d2 = _dir(ua + elbow)                # elbow flexes forward
        wr = (el[0] + d2[0] * _FOREARM, el[1] + d2[1] * _FOREARM)
        return el, wr

    r_el, r_wr = arm(r_sh, p["shoulder_r"], p["elbow_r"])
    l_el, l_wr = arm(l_sh, p["shoulder_l"], p["elbow_l"])

    r_hip = (hip_x + _SIDE_DX, hip_y)
    l_hip = (hip_x - _SIDE_DX, hip_y)

    def leg(hp: tuple[float, float], thigh: float, knee: float):
        d1 = _dir(thigh)                     # legs in world (ground) frame
        kn = (hp[0] + d1[0] * _THIGH, hp[1] + d1[1] * _THIGH)
        d2 = _dir(thigh - knee)              # knee flexes backwards
        an = (kn[0] + d2[0] * _SHIN, kn[1] + d2[1] * _SHIN)
        return kn, an

    # Optional IK targets (ankle_?_x/ankle_?_y) keep feet grounded while the
    # hips travel (used by the death fall); they override thigh/knee angles.
    if "ankle_r_x" in p:
        r_kn, r_an = _ik_leg(r_hip, (p["ankle_r_x"], p["ankle_r_y"]))
        l_kn, l_an = _ik_leg(l_hip, (p["ankle_l_x"], p["ankle_l_y"]))
    else:
        r_kn, r_an = leg(r_hip, p["thigh_r"], p["knee_r"])
        l_kn, l_an = leg(l_hip, p["thigh_l"], p["knee_l"])

    pts: list[tuple[float, float] | None] = [
        nose, neck, r_sh, r_el, r_wr, l_sh, l_el, l_wr,
        r_hip, r_kn, r_an, l_hip, l_kn, l_an,
        r_eye, None, r_ear, None,   # left eye/ear occluded (profile view)
    ]

    lift = p["lift"]
    out: list[tuple[float, float] | None] = []
    for pt in pts:
        if pt is None:
            out.append(None)
        else:
            x = min(max(pt[0], 0.005), 0.995)
            y = min(max(pt[1] - lift, 0.005), 0.995)
            out.append((x, y))
    return out


def _ik_leg(hip: tuple[float, float], target: tuple[float, float]):
    """Two-bone IK: knee/ankle so the ankle reaches the target (knee forward)."""
    dx, dy = target[0] - hip[0], target[1] - hip[1]
    d = math.hypot(dx, dy)
    d = min(max(d, abs(_THIGH - _SHIN) + 1e-4), _THIGH + _SHIN - 1e-4)
    base = math.atan2(dx, dy)                # 0 = down, positive = forward
    cos_a = (_THIGH * _THIGH + d * d - _SHIN * _SHIN) / (2.0 * _THIGH * d)
    a = math.acos(min(max(cos_a, -1.0), 1.0))
    thigh = base + a                         # knee in front of the hip-ankle line
    kn = (hip[0] + math.sin(thigh) * _THIGH, hip[1] + math.cos(thigh) * _THIGH)
    scale = d / math.hypot(dx, dy) if math.hypot(dx, dy) > 1e-9 else 1.0
    an = (hip[0] + dx * scale, hip[1] + dy * scale)
    return kn, an


# ---------------------------------------------------------------------------
# Keyframe interpolation (one-shot animations)
# ---------------------------------------------------------------------------

def _smoothstep(u: float) -> float:
    return u * u * (3.0 - 2.0 * u)


def _interp_keys(keys: list[tuple[float, dict[str, float]]], t: float) -> dict[str, float]:
    t = min(max(t, keys[0][0]), keys[-1][0])
    for i in range(len(keys) - 1):
        t0, p0 = keys[i]
        t1, p1 = keys[i + 1]
        if t <= t1:
            u = 0.0 if t1 <= t0 else _smoothstep((t - t0) / (t1 - t0))
            return {k: p0[k] + (p1[k] - p0[k]) * u for k in p0}
    return dict(keys[-1][1])


# ---------------------------------------------------------------------------
# Per-animation parameter curves (t in [0,1); cyclic anims wrap around)
# ---------------------------------------------------------------------------

def _params_idle(t: float) -> dict[str, float]:
    s = math.sin(2.0 * math.pi * t)
    return _base_params(
        torso_scale=1.0 + 0.020 * s,          # breathing: chest/head rise
        lift=0.002 * (0.5 - 0.5 * math.cos(2.0 * math.pi * t)),
        lean=4.0 + 1.5 * s,
        head_pitch=2.5 * s,
        shoulder_r=8.0 + 3.0 * s,
        shoulder_l=-6.0 - 2.5 * s,
        elbow_r=15.0 + 4.0 * s,
        elbow_l=13.0 + 4.0 * s,
    )


def _params_walk(t: float) -> dict[str, float]:
    ph = 2.0 * math.pi * t
    s, c = math.sin(ph), math.cos(ph)
    return _base_params(
        lean=7.0,
        head_pitch=1.5 * math.sin(2.0 * ph),
        hip_y=_HIP_Y + 0.004 + 0.007 * (0.5 - 0.5 * math.cos(2.0 * ph)),
        thigh_r=28.0 * s,
        thigh_l=-28.0 * s,
        knee_r=7.0 + 42.0 * max(0.0, c),
        knee_l=7.0 + 42.0 * max(0.0, -c),
        shoulder_r=-30.0 * s,
        shoulder_l=30.0 * s,
        elbow_r=16.0 + 22.0 * max(0.0, -s),
        elbow_l=16.0 + 22.0 * max(0.0, s),
    )


def _params_run(t: float) -> dict[str, float]:
    ph = 2.0 * math.pi * t
    s, c = math.sin(ph), math.cos(ph)
    return _base_params(
        lean=16.0,
        head_pitch=5.0,
        hip_y=_HIP_Y + 0.006 + 0.006 * (0.5 - 0.5 * math.cos(2.0 * ph)),
        lift=0.022 * (0.5 + 0.5 * math.cos(2.0 * ph)),   # airborne when legs cross
        thigh_r=10.0 + 46.0 * s,
        thigh_l=10.0 - 46.0 * s,
        knee_r=20.0 + 60.0 * max(0.0, c) + 40.0 * max(0.0, -s),
        knee_l=20.0 + 60.0 * max(0.0, -c) + 40.0 * max(0.0, s),
        shoulder_r=-8.0 - 38.0 * s,
        shoulder_l=-8.0 + 38.0 * s,
        elbow_r=78.0 + 18.0 * max(0.0, -s),
        elbow_l=78.0 + 18.0 * max(0.0, s),
    )


def _params_attack_melee(t: float) -> dict[str, float]:
    # Overhead slash: guard -> windup behind the head -> strike forward -> recover.
    # shoulder_r values are continuous (not wrapped) so the arm arcs over the top.
    stance = dict(hip_y=0.555, thigh_r=17.0, knee_r=12.0, thigh_l=-19.0, knee_l=20.0,
                  shoulder_l=18.0, elbow_l=55.0)

    def kf(**over: float) -> dict[str, float]:
        return _base_params(**{**stance, **over})

    keys = [
        (0.00, kf(lean=6.0, shoulder_r=30.0, elbow_r=95.0)),
        (0.22, kf(lean=-8.0, head_pitch=-5.0, hip_x=0.485, hip_y=0.565,
                  shoulder_r=-127.0, elbow_r=45.0, shoulder_l=40.0, elbow_l=45.0,
                  knee_l=28.0)),
        (0.45, kf(lean=24.0, head_pitch=6.0, hip_x=0.53, hip_y=0.57,
                  shoulder_r=-309.0, elbow_r=8.0, shoulder_l=-25.0, elbow_l=70.0,
                  thigh_r=26.0, knee_r=16.0, thigh_l=-28.0, knee_l=32.0)),
        (0.62, kf(lean=18.0, head_pitch=3.0, hip_x=0.52, hip_y=0.565,
                  shoulder_r=-318.0, elbow_r=22.0, shoulder_l=-10.0, elbow_l=60.0,
                  thigh_r=22.0, knee_r=14.0, thigh_l=-24.0, knee_l=26.0)),
        (1.00, kf(lean=6.0, shoulder_r=-330.0, elbow_r=95.0)),
    ]
    return _interp_keys(keys, t)


def _params_attack_ranged(t: float) -> dict[str, float]:
    # Conjure near the chest -> arm fully extended forward -> recoil -> settle.
    stance = dict(hip_y=0.552, thigh_r=-16.0, knee_r=14.0, thigh_l=15.0, knee_l=10.0,
                  shoulder_l=22.0, elbow_l=90.0)

    def kf(**over: float) -> dict[str, float]:
        return _base_params(**{**stance, **over})

    keys = [
        (0.00, kf(lean=3.0, shoulder_r=15.0, elbow_r=40.0)),
        (0.25, kf(lean=-3.0, head_pitch=-3.0, shoulder_r=50.0, elbow_r=105.0,
                  shoulder_l=30.0, elbow_l=95.0)),
        (0.42, kf(lean=11.0, head_pitch=2.0, shoulder_r=80.0, elbow_r=3.0,
                  shoulder_l=15.0, elbow_l=100.0)),
        (0.62, kf(lean=1.0, head_pitch=-2.0, hip_x=0.488, shoulder_r=95.0,
                  elbow_r=28.0)),
        (1.00, kf(lean=8.0, shoulder_r=83.0, elbow_r=10.0)),
    ]
    return _interp_keys(keys, t)


def _params_jump(t: float) -> dict[str, float]:
    # Crouch -> takeoff -> airborne tuck -> extend -> landing absorb.
    def kf(**over: float) -> dict[str, float]:
        return _base_params(**over)

    keys = [
        (0.00, kf(hip_y=0.55, lean=6.0, thigh_r=6.0, knee_r=10.0, thigh_l=-6.0,
                  knee_l=10.0, shoulder_r=10.0, elbow_r=15.0, shoulder_l=-8.0,
                  elbow_l=12.0)),
        (0.16, kf(hip_y=0.655, lean=26.0, head_pitch=6.0,
                  thigh_r=55.0, knee_r=85.0, thigh_l=48.0, knee_l=80.0,
                  shoulder_r=-55.0, elbow_r=25.0, shoulder_l=-60.0, elbow_l=20.0)),
        (0.32, kf(hip_y=0.545, lift=0.030, lean=8.0, head_pitch=-6.0,
                  thigh_r=-8.0, knee_r=6.0, thigh_l=-14.0, knee_l=12.0,
                  shoulder_r=118.0, elbow_r=12.0, shoulder_l=104.0, elbow_l=15.0)),
        (0.52, kf(hip_y=0.545, lift=0.095, lean=10.0,
                  thigh_r=58.0, knee_r=112.0, thigh_l=50.0, knee_l=118.0,
                  shoulder_r=100.0, elbow_r=35.0, shoulder_l=86.0, elbow_l=40.0)),
        (0.66, kf(hip_y=0.545, lift=0.105, lean=10.0,
                  thigh_r=55.0, knee_r=110.0, thigh_l=48.0, knee_l=115.0,
                  shoulder_r=96.0, elbow_r=40.0, shoulder_l=82.0, elbow_l=45.0)),
        (0.84, kf(hip_y=0.55, lift=0.045, lean=12.0,
                  thigh_r=28.0, knee_r=45.0, thigh_l=20.0, knee_l=50.0,
                  shoulder_r=70.0, elbow_r=25.0, shoulder_l=55.0, elbow_l=25.0)),
        (1.00, kf(hip_y=0.635, lift=0.0, lean=22.0, head_pitch=4.0,
                  thigh_r=48.0, knee_r=78.0, thigh_l=42.0, knee_l=72.0,
                  shoulder_r=35.0, elbow_r=30.0, shoulder_l=25.0, elbow_l=25.0)),
    ]
    return _interp_keys(keys, t)


def _params_hurt(t: float) -> dict[str, float]:
    # Torso snaps backwards, arms fling forward, then partial recovery.
    def kf(**over: float) -> dict[str, float]:
        return _base_params(**over)

    keys = [
        (0.00, kf(lean=-4.0, head_pitch=-4.0, hip_y=0.55,
                  thigh_r=8.0, knee_r=8.0, thigh_l=-8.0, knee_l=12.0,
                  shoulder_r=18.0, elbow_r=35.0, shoulder_l=10.0, elbow_l=30.0)),
        (0.33, kf(lean=-26.0, head_pitch=-16.0, hip_x=0.468, hip_y=0.575,
                  thigh_r=30.0, knee_r=12.0, thigh_l=-28.0, knee_l=42.0,
                  shoulder_r=80.0, elbow_r=30.0, shoulder_l=68.0, elbow_l=25.0)),
        (0.66, kf(lean=-14.0, head_pitch=-8.0, hip_x=0.482, hip_y=0.56,
                  thigh_r=18.0, knee_r=10.0, thigh_l=-18.0, knee_l=26.0,
                  shoulder_r=45.0, elbow_r=30.0, shoulder_l=35.0, elbow_l=28.0)),
        (1.00, kf(lean=-6.0, head_pitch=-4.0, hip_y=0.55,
                  thigh_r=10.0, knee_r=8.0, thigh_l=-10.0, knee_l=14.0,
                  shoulder_r=22.0, elbow_r=32.0, shoulder_l=14.0, elbow_l=28.0)),
    ]
    return _interp_keys(keys, t)


def _params_death(t: float) -> dict[str, float]:
    # Stagger backwards, collapse and end lying flat on the ground.
    def kf(**over: float) -> dict[str, float]:
        return _base_params(**over)

    keys = [
        (0.00, kf(lean=-6.0, head_pitch=-6.0, hip_y=0.55,
                  thigh_r=6.0, knee_r=8.0, thigh_l=-8.0, knee_l=14.0,
                  shoulder_r=25.0, elbow_r=40.0, shoulder_l=15.0, elbow_l=35.0)),
        (0.22, kf(lean=-28.0, head_pitch=-16.0, hip_x=0.472, hip_y=0.585,
                  thigh_r=24.0, knee_r=18.0, thigh_l=-22.0, knee_l=48.0,
                  shoulder_r=85.0, elbow_r=25.0, shoulder_l=70.0, elbow_l=25.0)),
        # From here on the ankles are IK targets so the feet slide along the
        # ground while the body collapses. The 0.48 targets match the angle
        # pose exactly (thigh 50/knee 85, thigh_l 35/knee_l 95): no popping.
        (0.48, kf(lean=-56.0, head_pitch=-18.0, hip_x=0.448, hip_y=0.66,
                  thigh_r=50.0, knee_r=85.0, thigh_l=35.0, knee_l=95.0,
                  shoulder_r=115.0, elbow_r=20.0, shoulder_l=95.0, elbow_l=25.0,
                  ankle_r_x=0.494, ankle_r_y=0.915, ankle_l_x=0.384, ankle_l_y=0.891)),
        (0.75, kf(lean=-80.0, head_pitch=-12.0, hip_x=0.435, hip_y=0.815,
                  shoulder_r=140.0, elbow_r=12.0, shoulder_l=150.0, elbow_l=14.0,
                  ankle_r_x=0.70, ankle_r_y=0.91, ankle_l_x=0.60, ankle_l_y=0.90)),
        (1.00, kf(lean=-90.0, head_pitch=-6.0, hip_x=0.455, hip_y=0.862,
                  shoulder_r=172.0, elbow_r=6.0, shoulder_l=178.0, elbow_l=12.0,
                  ankle_r_x=0.79, ankle_r_y=0.918, ankle_l_x=0.755, ankle_l_y=0.90)),
    ]
    return _interp_keys(keys, t)


# animation id -> (parameter function, is_cyclic)
_PARAM_FUNCS = {
    "idle": (_params_idle, True),
    "walk": (_params_walk, True),
    "run": (_params_run, True),
    "attack_melee": (_params_attack_melee, False),
    "attack_ranged": (_params_attack_ranged, False),
    "jump": (_params_jump, False),
    "hurt": (_params_hurt, False),
    "death": (_params_death, False),
}


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_rest_keypoints() -> list:
    """Canonical relaxed standing rest pose (side view, facing right).

    This is the neutral base every animation deviates from: ``cutout.py``
    uses it as the retarget reference (world-angle deltas are measured
    against it) and ``rig.fit_skeleton_to_image`` returns it when the
    silhouette is empty.
    """
    return _fk(_base_params())


def get_pose_keypoints(animation: str, frame_index: int, total_frames: int) -> list:
    """Return one COCO-18 pose (normalized [0,1] coords, None = hidden)."""
    if animation not in ANIMATIONS:
        raise ValueError(f"Unknown animation: {animation!r}")
    if total_frames < 1:
        raise ValueError("total_frames must be >= 1")
    fn, cyclic = _PARAM_FUNCS[animation]
    if cyclic:
        t = (frame_index % total_frames) / total_frames
    elif total_frames == 1:
        t = 0.0
    else:
        t = min(max(frame_index, 0), total_frames - 1) / (total_frames - 1)
    return _fk(fn(t))


def render_openpose_image(keypoints, width: int, height: int) -> "PIL.Image.Image":
    """Render a pose as a ControlNet-openpose style image (black bg, RGB)."""
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (width, height), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    thickness = max(4, width // 128)
    radius = max(4, width // 128)

    # Limbs first: thick capsules in the limb color scaled by 0.6.
    for j, (a, b) in enumerate(LIMBS):
        ka, kb = keypoints[a], keypoints[b]
        if ka is None or kb is None:
            continue
        color = tuple(int(c * 0.6) for c in COLORS[j])
        x1, y1 = ka[0] * width, ka[1] * height
        x2, y2 = kb[0] * width, kb[1] * height
        draw.line([(x1, y1), (x2, y2)], fill=color, width=thickness)
        cap = thickness / 2.0
        for x, y in ((x1, y1), (x2, y2)):
            draw.ellipse([x - cap, y - cap, x + cap, y + cap], fill=color)

    # Joints on top: filled circles in full color.
    for i, kp in enumerate(keypoints[:18]):
        if kp is None:
            continue
        x, y = kp[0] * width, kp[1] * height
        draw.ellipse([x - radius, y - radius, x + radius, y + radius], fill=COLORS[i])
    return img


def get_pose_images(animation: str, total_frames: int, width: int, height: int) -> list:
    """Render every frame of an animation as a list of PIL images."""
    return [
        render_openpose_image(get_pose_keypoints(animation, i, total_frames), width, height)
        for i in range(total_frames)
    ]
