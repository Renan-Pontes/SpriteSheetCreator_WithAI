# Architecture & Internal Contract

This document is the **binding contract** between modules. Anyone (human or agent) implementing a module MUST follow the signatures, JSON shapes and conventions here exactly. If something is ambiguous, this file wins over personal preference.

Project: local-first web app that turns one base character image into animated spritesheets using free, locally-run AI models, plus an optional "rig" export (skeleton JSON + cut-out body parts).

## File tree & ownership

```
backend/
├── __init__.py
├── config.py            # paths, env, device detection
├── main.py              # FastAPI app + static mounts + uvicorn entry
├── jobs.py              # background job manager (threads)
├── api/
│   ├── __init__.py
│   └── routes.py        # all HTTP endpoints
└── core/
    ├── __init__.py
    ├── generator.py     # SpriteGenerator (real AI + mock mode)
    ├── models_manager.py# HF model download / readiness checks
    ├── spritesheet.py   # bg removal, sheet composition, project saving
    ├── poses.py         # animation library: OpenPose keypoints + renderer
    ├── rig.py           # rig building: silhouette fit + part cutting + export
    └── cutout.py        # cutout (paper-doll) animation: rig -> frames, no AI
frontend/
├── index.html
├── css/style.css
└── js/
    ├── app.js           # main logic: form, jobs polling, results, gallery
    ├── preview.js       # canvas frame-by-frame animation player
    └── rig-viewer.js    # canvas FK rig viewer with per-bone sliders
docs/ARCHITECTURE.md     # this file
output/                  # generated projects (gitignored)
models/                  # HF cache (gitignored), HF_HOME points here
```

General conventions:
- Python 3.10+, Windows-first (use `pathlib`, never hardcoded `/` or `\` paths).
- Heavy imports (`torch`, `diffusers`, `rembg`, `onnxruntime`, `huggingface_hub`) MUST be lazy (inside functions), so the server runs without them (mock mode).
- All user-facing strings in the frontend are **pt-BR**. Backend log/error messages may be English.
- No external CDNs/fonts/scripts in the frontend — the app must work fully offline.
- Files are UTF-8. JSON responses use `snake_case` keys.

## backend/config.py

```python
BASE_DIR: Path      # repo root (parents[1] of this file)
OUTPUT_DIR: Path    # BASE_DIR / "output"   (mkdir on import)
MODELS_DIR: Path    # BASE_DIR / "models"   (mkdir on import)
FRONTEND_DIR: Path  # BASE_DIR / "frontend"
PORT: int           # env SPRITEAI_PORT, default 8420

# MUST be set at import time, BEFORE any huggingface import anywhere:
os.environ.setdefault("HF_HOME", str(MODELS_DIR))

def torch_available() -> bool   # importlib.util.find_spec("torch") is not None
def mock_mode() -> bool         # env SPRITEAI_MOCK == "1" or not torch_available()
def get_device() -> str        # "cuda" | "cpu"  ("cpu" when torch missing)
```

## backend/core/poses.py

Keypoint format: **OpenPose COCO-18**, 0-based indices:
`0 nose, 1 neck, 2 r_shoulder, 3 r_elbow, 4 r_wrist, 5 l_shoulder, 6 l_elbow, 7 l_wrist, 8 r_hip, 9 r_knee, 10 r_ankle, 11 l_hip, 12 l_knee, 13 l_ankle, 14 r_eye, 15 l_eye, 16 r_ear, 17 l_ear`.

A pose is `list[tuple[float, float] | None]` of length 18, coordinates normalized to `[0, 1]` (x right, y down, full canvas). `None` = keypoint not visible. All animations are **side view, character facing right** (platformer style). Poses are procedural (sine-based cycles etc.), not hand-pixel-perfect, but must read clearly as the intended motion.

```python
@dataclass
class AnimationDef:
    id: str            # e.g. "walk"
    label: str         # pt-BR, e.g. "Andando"
    default_frames: int
    description: str   # pt-BR, short

ANIMATIONS: dict[str, AnimationDef]
# required ids -> (label, default_frames):
# idle "Parado (idle)" 6 | walk "Andando" 8 | run "Correndo" 8
# attack_melee "Ataque corpo a corpo" 6 | attack_ranged "Ataque à distância / magia" 6
# jump "Pulando" 8 | hurt "Tomando dano" 4 | death "Morrendo" 8

def get_pose_keypoints(animation: str, frame_index: int, total_frames: int) -> list  # one pose
def get_rest_keypoints() -> list  # canonical relaxed standing pose (side view) — the retarget
                                  # reference for cutout animation and the fit fallback
def render_openpose_image(keypoints, width: int, height: int) -> "PIL.Image.Image"
def get_pose_images(animation: str, total_frames: int, width: int, height: int) -> list  # list of PIL Images
```

`render_openpose_image` spec (matches what ControlNet openpose expects): black background, RGB. Draw limbs first as thick lines/capsules (width `max(4, width // 128)`) using the limb color **scaled by 0.6**, then joints as filled circles (radius `max(4, width // 128)`) in full color. Limb pairs (0-based) and per-limb colors, in order:

```python
LIMBS = [(1,2),(1,5),(2,3),(3,4),(5,6),(6,7),(1,8),(8,9),(9,10),(1,11),(11,12),(12,13),(1,0),(0,14),(14,15),(0,16),(16,17)]
COLORS = [(255,0,0),(255,85,0),(255,170,0),(255,255,0),(170,255,0),(85,255,0),(0,255,0),(0,255,85),(0,255,170),
          (0,255,255),(0,170,255),(0,85,255),(0,0,255),(85,0,255),(170,0,255),(255,0,255),(255,0,170),(255,0,85)]
# joint i drawn with COLORS[i]; limb j drawn with COLORS[j]
```

Skip limbs/joints where any endpoint is `None`.

## backend/core/generator.py

```python
class SpriteGenerator:
    def __init__(self): ...            # NO model loading here (lazy)
    def is_ready(self) -> bool         # mock mode: True; real: models loaded or downloadable locally
    def generate_frames(
        self,
        base_image,                    # PIL.Image (RGB/RGBA, any size)
        animation: str,                # key of ANIMATIONS
        num_frames: int,
        size: int,                     # output square px (256|384|512|768)
        prompt: str = "",             # extra user prompt (appended)
        seed: int | None = None,       # None -> random; SAME seed reused for every frame
        progress_cb=None,              # callable(frame_done: int, total: int, message: str)
        rig: dict | None = None,       # fitted rig (see rig.py); REQUIRED in cutout mode, ignored in real mode
    ) -> list:                         # list[PIL.Image] length num_frames, size x size
                                       # real mode: RGB; cutout mode: RGBA (transparent bg)
```

**Cutout mode** (`config.mock_mode()`, i.e. torch missing or SPRITEAI_MOCK=1): no torch needed. Delegates to `cutout.generate_cutout_frames(rig, ...)`. Output frames are CLEAN, usable sprites: no text badges, no skeleton overlays, no ghosting. (This replaced the old "mock placeholder" — never reintroduce it.)

**Real mode** pipeline (diffusers):
- `ControlNetModel.from_pretrained("lllyasviel/control_v11p_sd15_openpose")`
- `StableDiffusionControlNetPipeline.from_pretrained("stable-diffusion-v1-5/stable-diffusion-v1-5", controlnet=..., safety_checker=None, requires_safety_checker=False)`
- `pipe.load_ip_adapter("h94/IP-Adapter", subfolder="models", weight_name="ip-adapter_sd15.bin")`; `pipe.set_ip_adapter_scale(0.7)`
- `pipe.load_lora_weights("latent-consistency/lcm-lora-sdv1-5")`; `pipe.scheduler = LCMScheduler.from_config(pipe.scheduler.config)`
- cuda -> fp16 + `.to("cuda")`; cpu -> fp32.
- Per frame: `num_inference_steps=8`, `guidance_scale=1.5`, `image=pose_image`, `ip_adapter_image=base_image_rgb`, fresh `torch.Generator` re-seeded with the SAME seed each frame (consistency).
- Base prompt: `"full body game character sprite, side view, plain white background, {user prompt}"`; negative: `"blurry, deformed, multiple characters, text, watermark"`.
- Pipeline is loaded once and cached on the instance; `from_pretrained` uses default HF cache (HF_HOME already points to models/).

Module-level singleton: `generator = SpriteGenerator()`.

## backend/core/models_manager.py

```python
REQUIRED_MODELS: list[str]  # the 4 HF repo ids above
def models_ready() -> bool          # all repos present in local HF cache (huggingface_hub.scan_cache_dir; False on any error/missing lib)
def download_models(progress_cb=None) -> None   # snapshot_download each repo; progress_cb(done_repos, total_repos, "repo_id")
```

## backend/core/spritesheet.py

```python
def remove_background(img) -> "PIL.Image.Image"
# rembg if importable; else fallback: flood-fill-like removal of the dominant corner color
# (tolerance ~30 per channel). Always returns RGBA.

def compose_spritesheet(frames: list, columns: int | None = None) -> "PIL.Image.Image"
# columns None -> all frames in one row. RGBA canvas, frames placed left-to-right, top-to-bottom.

def fit_to_canvas(img, size: int) -> "PIL.Image.Image"
# Scales img (RGBA, preserving aspect) to fit within size x size ("contain"), centered
# horizontally, aligned to ~92% height at the bottom (feet zone), on a transparent canvas.
# Used to normalize the base image before fitting/cutting the rig.

def save_project(name: str, base_image, frames: list, metadata: dict, rig: dict | None) -> "Path"
# Slugify name ([a-z0-9-] only — SECURITY: never trust raw user input in paths).
# Append -1, -2… if dir exists. Creates output/<slug>/ with:
#   base.png, spritesheet.png, frames/frame_00.png…, metadata.json (utf-8, indent=2),
#   and if rig: rig/skeleton.json + rig/parts/*.png (via rig.save_rig).
# Returns the project dir Path.
```

`metadata.json`: `{"name", "animation", "frames" (int), "size", "seed", "prompt", "created_at" (ISO), "mock" (bool), "columns" (int), "has_rig" (bool)}`.

## backend/core/rig.py

Bones (name, parent, start_kp -> end_kp; kp = COCO-18 index; "root" is virtual at mid-hips = average of kp 8 and 11):

```
root      (parent: null)  at mid-hips
torso     root   mid-hips -> neck(1)
head      torso  neck(1)  -> extend past nose(0) by 30%
upper_arm_r torso 2->3   |  forearm_r upper_arm_r 3->4
upper_arm_l torso 5->6   |  forearm_l upper_arm_l 6->7
thigh_r   root  8->9     |  shin_r   thigh_r  9->10
thigh_l   root 11->12    |  shin_l   thigh_l 12->13
```

Character faces right => left-side limbs (`*_l`) are the FAR side: z 0 (behind); torso/head/thighs z 1; right-side limbs z 2 (front).

```python
def fit_skeleton_to_image(image_rgba, size: int) -> list
# Fits the canonical rest skeleton to the ACTUAL character silhouette. image_rgba is the
# bg-removed base image already placed on the size x size canvas (spritesheet.fit_to_canvas).
# Returns 18 normalized keypoints (rest pose matched to the character). Guideline:
#   alpha mask (A >= 40) -> bbox + per-row width profile & centroids;
#   head = centroid of top ~2-20% of char height (nose there; eyes near it; ears None);
#   neck y = narrowest row between head and shoulders (fallback top + 0.25h), x = row centroid;
#   shoulders slightly below neck, x = cx ± ~0.16 * char width (use silhouette extents when wider);
#   hips ≈ top + 0.52h (or waist minimum in the 0.40-0.60h band), x = cx ± ~0.10 * char width;
#   knees between hips and ankles; ankles y = bbox bottom - 0.03h;
#   elbows/wrists along the sides (x = cx ± 0.30/0.33 * char width, wrists near hip height).
# All keypoints clamped inside the bbox. Empty mask -> poses.get_rest_keypoints() fallback.
# MUST be validated visually (skeleton overlaid on real character images) during development.

def build_rig(reference_frame, keypoints, size: int) -> dict
# reference_frame: RGBA PIL image (bg already removed), keypoints: FITTED rest keypoints
# (from fit_skeleton_to_image or user-edited). NEVER cut parts from generated/animated frames —
# always from the clean base image.
# Cut each bone's part from the image with a capsule (stadium) mask around the bone segment;
# radius proportional to bone length (head & torso wider, ~0.5*len; limbs ~0.28*len). Crop to bbox.
def save_rig(rig: dict, rig_dir) -> None   # writes skeleton.json + parts/*.png
```

`skeleton.json` schema (all pixel units, canvas = size x size; angles in **degrees**, 0° = +x axis, positive = clockwise, screen y down):

```json
{
  "version": 1,
  "canvas": {"width": 512, "height": 512},
  "keypoints": [[0.5, 0.2], null],
  "bones": [
    {"name": "torso", "parent": "root", "x": 256.0, "y": 300.0, "length": 90.0, "angle": -90.0}
  ],
  "parts": [
    {"bone": "torso", "image": "parts/torso.png", "width": 80, "height": 100,
     "pivot_x": 40.0, "pivot_y": 88.0, "z": 1}
  ]
}
```

`keypoints` = the 18 fitted rest keypoints (normalized, `null` allowed) the rig was built from —
the source of truth the frontend bone editor loads and re-submits.

- `bones[].x/y` = start joint position (rest pose). `root` has `length` 0, `angle` 0.
- `parts[].pivot_x/pivot_y` = position of the bone's start joint **inside the part image** (px).
- FK semantics for viewers: rotating a bone by delta rotates its part and all descendant bones/parts around that bone's start joint. Rest pose = angles as stored.

The rig dict returned by `build_rig` mirrors this schema, with `"parts"` additionally holding `"_image"`: the PIL image (stripped by `save_rig` when writing JSON).

## backend/core/cutout.py

Cutout (paper-doll) animation: turns a fitted rig into clean animation frames WITHOUT AI, by
retargeting the canonical pose cycles onto the character's rig. This powers the no-torch mode
and must produce genuinely usable spritesheets.

```python
def generate_cutout_frames(rig: dict, animation: str, num_frames: int, size: int,
                           progress_cb=None) -> list
# rig: dict from rig.build_rig (parts still carrying "_image"). Returns num_frames RGBA images.
```

Retargeting algorithm (world-angle deltas, y-down screen coords, degrees):
1. `rest = poses.get_rest_keypoints()`; for each bone, canonical rest world angle = angle of
   `end_kp - start_kp` (root uses angle 0; head end = extended past nose as in build_rig).
2. Per frame `kps = poses.get_pose_keypoints(animation, i, num_frames)`:
   `delta(b) = frame_world_angle(b) - canonical_rest_world_angle(b)` (normalize to [-180, 180];
   if a needed keypoint is None in the frame, reuse the previous frame's delta, else 0).
3. Root translation: `(mid_hips_frame - mid_hips_rest)` in normalized units, scaled by
   `fitted_char_height_px / canonical_char_height_norm` — so jumps/deaths move the whole body.
4. Positions by FK using the FITTED skeleton geometry (from `rig["bones"]`):
   `world_start(root) = fitted root rest pos + root translation`;
   `world_start(b) = world_start(parent) + R(delta(parent)) @ (rest_start(b) - rest_start(parent))`.
5. Draw parts sorted by z (ascending): each part rotated by `delta(bone)` around its pivot
   (`pivot_x/pivot_y`), pasted so the pivot lands on `world_start(bone)`. Use PIL
   `rotate(..., resample=BICUBIC, expand=True)` and alpha_composite. Mind the sign convention:
   PIL rotates counter-clockwise for positive angles while our angles are clockwise (y down).
6. No badges, no overlays, no ghosting — frames contain only the character.

Performance: precompute rest angles once; target well under 1s per frame at 512px.
Visual quality is a hard requirement: joints must stay attached (no gaps/floating limbs) and
walk/run/attack must read clearly. Validate by rendering real characters and LOOKING at results.

## backend/jobs.py

```python
class JobManager:
    def submit(self, fn) -> str
    # fn signature: fn(report) -> dict; report(progress: int 0-100, message: str) -> None
    # Runs fn in a daemon thread. Returns job id (uuid4 hex).
    def get(self, job_id: str) -> dict | None
    # {"id", "status": "queued"|"running"|"done"|"error", "progress": int,
    #  "message": str, "result": dict|None, "error": str|None}

jobs = JobManager()  # module singleton, thread-safe (lock around state)
```

## HTTP API (backend/api/routes.py)

All under `/api`. Errors: appropriate 4xx with `{"detail": "mensagem em pt-BR"}`.

| Method & path | Request | Response 200 |
|---|---|---|
| GET `/api/system` | – | `{"status":"ok","device":"cuda"\|"cpu","mock_mode":bool,"torch_available":bool,"models_ready":bool,"version":"1.0.0"}` |
| GET `/api/animations` | – | `[{"id","label","default_frames","description"}]` |
| POST `/api/generate` | multipart/form-data: `image` (file, required); fields: `animation` (required, must be in ANIMATIONS), `frames` (int 2–16, default per animation), `size` (int in 256/384/512/768, default 512), `prompt` (str, default ""), `seed` (int, optional), `remove_bg` ("true"/"false", default true), `make_rig` ("true"/"false", default true), `project_name` (str, optional) | `{"job_id": "..."}` |
| GET `/api/jobs/{job_id}` | – | JobManager.get dict; 404 if unknown |
| GET `/api/projects` | – | `[{"name","created_at","animation","frames","size","engine","spritesheet_url","base_url","frame_urls":[...],"has_rig","rig_url":str\|null,"mock":bool}]` newest first (scan output/*/metadata.json, skip broken) |
| POST `/api/models/download` | – | `{"job_id": "..."}` (409 `{"detail":...}` if torch missing) |
| POST `/api/projects/{project}/rig` | JSON `{"keypoints": [[x,y]\|null × 18]}` (normalized 0-1) | `{"rig_url","spritesheet_url","frame_urls":[...],"regenerated":bool}` — see below |

Generate job flow (inside the job fn):
1. (5→12) `rgba = spritesheet.fit_to_canvas(remove_background(base), size)`;
   `kps = rig.fit_skeleton_to_image(rgba, size)`; `rig_dict = rig.build_rig(rgba, kps, size)`.
   The rig is ALWAYS built from the clean base image (never from generated frames). In cutout
   mode it is needed for animation even when `make_rig` is false (then it just isn't saved).
2. (12→75) `frames = generator.generate_frames(base, animation, n, size, prompt, seed, cb, rig=rig_dict)`.
3. (75→85) real mode + `remove_bg`: `remove_background` per frame. Cutout frames are already RGBA — skip.
4. (85→100) `compose_spritesheet` → `save_project` (rig saved only when `make_rig`).

`metadata.json` gains `"engine": "cutout"|"ai"`. Job `result`:

```json
{"project": "<slug>", "spritesheet_url": "/output/<slug>/spritesheet.png",
 "base_url": "/output/<slug>/base.png",
 "frame_urls": ["/output/<slug>/frames/frame_00.png"],
 "rig_url": "/output/<slug>/rig/skeleton.json" | null,
 "metadata": { ...same as metadata.json... }}
```

**POST `/api/projects/{project}/rig`** — the bone editor endpoint. Validates `{project}` against
the actual dirs in `output/` (resolved path must stay inside OUTPUT_DIR; 404 otherwise) and the
body (18 entries, each `null` or `[x, y]` with 0 ≤ x,y ≤ 1; else 400 pt-BR). Then:
rebuild the rig from `base.png` (`remove_background` → `fit_to_canvas(metadata.size)` →
`build_rig` with the SUBMITTED keypoints) and overwrite `rig/`. If `metadata.engine == "cutout"`,
also regenerate `frames/*.png` and `spritesheet.png` with the new rig (same frames/columns) —
`"regenerated": true`. Runs synchronously (fast, no AI). Frontend adds a `?v=<timestamp>`
cache-buster when reloading the returned URLs.

## backend/main.py

- `app = FastAPI(title="SpriteSheet Creator com IA")`.
- Include the API router; `app.mount("/output", StaticFiles(directory=OUTPUT_DIR))`; `app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True))` (mount `/` LAST).
- `if __name__ == "__main__": uvicorn.run(app, host="127.0.0.1", port=PORT)` — must work as `python -m backend.main`.

## Frontend

Single dark-themed page (game-dev aesthetic, accent color violet `#8b5cf6`), pt-BR, responsive, no external resources. `index.html` loads `js/app.js` as ES module; `preview.js` and `rig-viewer.js` export classes used by `app.js`.

Sections:
1. **Header**: title + status badge from `/api/system` (`GPU (cuda)` / `CPU` / `Modo recorte (sem IA)` when `mock_mode`) + "Baixar modelos de IA" button when `torch_available && !models_ready` (POST models/download, then poll job). In cutout mode, a short hint explains that AI generation is enabled by running `install_ai.bat`.
2. **Personagem base**: drag-and-drop / click upload with image preview.
3. **Animação**: cards or select from `/api/animations`; inputs: frames, tamanho, descrição extra (prompt), seed (blank = aleatória); checkboxes "Remover fundo" and "Gerar rig" (both checked).
4. **Gerar**: submit → poll `/api/jobs/{id}` every 700ms → progress bar + message. On error show the `detail`.
5. **Resultado**: canvas animation player (preview.js: frames drawn at adjustable FPS 2–24, default 8, play/pause), the spritesheet `<img>`, download links (spritesheet, cada frame, skeleton.json), and the rig viewer when `rig_url` exists.
6. **Rig viewer** (rig-viewer.js): fetch skeleton.json + part images from the same dir; render parts by z-order with FK (each bone: rotation slider −90°..+90° relative to rest; pivot at bone start; descendants follow). "Resetar pose" button and checkbox to overlay the skeleton lines.
7. **Bone editor** (rig section, "Editar bones" toggle): edit mode shows the project's `base_url`
   image on a canvas at rig canvas size with DRAGGABLE joints initialized from
   `skeleton.json.keypoints` (expose the 14 body joints, indices 0–13; eyes/ears pass through
   unchanged). Joints drawn as handles with the bone lines between them (LIMBS pairs); pt-BR
   joint name shown on hover/drag; pointer events (mouse + touch), hit radius ≥ 12px, positions
   clamped to the canvas. "Salvar bones" → POST `/api/projects/{project}/rig`; on success reload
   rig viewer, spritesheet and player frames with a `?v=` cache-buster + toast "Rig atualizado".
   "Cancelar" restores the loaded keypoints. This is the user's recourse whenever the automatic
   fit misses — make the interaction forgiving and smooth.
8. **Projetos**: gallery grid from `/api/projects` (thumbnail = spritesheet, name, animation label, date). Clicking loads it into the result section (including base_url/rig for the editor).

Security note: NEVER inject server strings via `innerHTML` — use `textContent`/DOM APIs (project names may contain user input).

## Testing / mock mode

`SPRITEAI_MOCK=1` env forces mock mode even with torch installed. The venv at `.venv/` has the core deps (fastapi, uvicorn, python-multipart, pillow, numpy). Run server: `.venv/Scripts/python.exe -m backend.main` from repo root.


---

# PARTE 2 — Estúdio de Rig & Animação (v3)

Esta parte SUPERSEDE, onde conflitar, as seções da Parte 1 sobre: formato do rig
(skeleton.json v1 -> v2), o fluxo/campos do POST /api/generate, a UI de geração com cards de
animação (removidos) e a seção Frontend itens 6-7. Todo o restante da Parte 1 permanece válido.
Convenções gerais (pt-BR na UI, imports lazy, pathlib, segurança de slug/path) continuam valendo.

## Visão

O app é um estúdio de cutout: personagem (gerado por IA ou importado) + rig customizado
(bones nomeados, partes = máscaras PINTADAS pelo usuário) + animações próprias nomeadas em
timeline com keyframes interpolados + múltiplas imagens por projeto (variantes de partes com
troca em keyframe — profundidade "fake 3D"). Animações pré-prontas saem da UI (o código de
retarget/cutout permanece para o modo de geração sem torch, sem exposição de presets).

## Estrutura de um projeto (output/<slug>/)

```
base.png                 # primeira imagem (compat; = images/base conceitualmente)
images/<id>.png          # coleção de imagens (RGBA, fit_to_canvas; id = slug do nome)
frames/, spritesheet.png # última geração "principal" (compat)
metadata.json
rig/skeleton.json        # v2 (abaixo)
rig/parts/<part>.png     # recortes atuais
rig/masks/<part>.png     # máscaras pintadas (modo L, 0/255, na resolução do canvas)
animations/<anim>.json   # documentos de animação nomeados (anim = slug do nome)
animations/<anim>/       # exportação renderizada: frames/, spritesheet.png,
                         # spritesheet.json (descritor) e preview.gif
```

## skeleton.json v2

```json
{
  "version": 2,
  "canvas": {"width": 512, "height": 512},
  "keypoints": [[0.5, 0.2], null],
  "bones": [
    {"name": "torso", "parent": null, "x": 256.0, "y": 300.0, "length": 90.0, "angle": -90.0}
  ],
  "parts": [
    {"name": "cabeca-frente", "bone": "head", "source": "base",
     "image": "parts/cabeca-frente.png", "mask": "masks/cabeca-frente.png",
     "width": 80, "height": 100, "offset_x": 216.0, "offset_y": 60.0,
     "pivot_x": 40.0, "pivot_y": 88.0, "z": 1, "default": true}
  ]
}
```

- bones: nomes livres (slug [a-z0-9-]), hierarquia arbitrária (parent null = raiz; ciclos
  proibidos — validar). x/y = junta inicial na pose de descanso (px); angle graus
  (0° = +x, horário, y para baixo); length px.
- parts: nome livre (slug); VÁRIAS parts por bone = variantes (exatamente uma com
  "default": true por bone que tenha parts). source = id da imagem da coleção onde a máscara
  foi pintada. offset_x/y = canto superior esquerdo do recorte no canvas (descanso).
  pivot_x/y = junta inicial do bone DENTRO da part (px). mask sempre presente em v2
  (pintada pelo usuário OU gerada por cápsula como semente).
- keypoints: opcional — só em rigs humanoides ajustados (fit); o atalho "Ajustar esqueleto
  humanoide" da Parte 1 continua funcionando para esses rigs.
- Migração v1 -> v2 na LEITURA (em memória): part name = nome do bone, source = "base",
  default = true, mask = null aceito; a primeira GRAVAÇÃO materializa v2 gerando as masks a
  partir do alpha das parts existentes (reposicionadas via offset).

## animations/<anim>.json

```json
{
  "version": 1, "name": "soco forte", "fps": 8, "length": 12,
  "tracks": {
    "braco-soco": [{"f": 0, "rot": 0.0, "scale": 1.0}, {"f": 6, "rot": -70.0, "scale": 1.15}]
  },
  "root": [{"f": 0, "x": 0.0, "y": 0.0}, {"f": 6, "x": 18.0, "y": -4.0}],
  "swaps": {
    "head": [{"f": 0, "part": "cabeca-frente"}, {"f": 4, "part": "cabeca-lado"}]
  }
}
```

- tracks: por bone, keyframes ordenados por f (0 <= f < length). rot = DELTA em graus sobre a
  pose de descanso; scale = esticamento ao longo do eixo do bone (0.25–4.0). Interpolação
  LINEAR entre keyframes; antes do primeiro / depois do último: hold (clamp).
- root: deslocamento do corpo inteiro em px (interpolado linear).
- swaps: por bone, função DEGRAU — a partir do frame f, a variante visível é "part";
  "part": null oculta as parts do bone (não as dos descendentes). Bone sem swap = variante
  default visível sempre.
- Validação na gravação: bones/parts existentes, 0 <= f < length, length 1–64, fps 1–30,
  rot -3600..3600, scale 0.25..4.

## backend/core/rig2.py (NOVO; rig.py v1 permanece para o fit humanoide)

```python
def load_rig(project_dir) -> dict            # lê skeleton.json (migra v1 em memória)
def save_rig_v2(rig: dict, project_dir) -> None   # skeleton.json + parts/*.png + masks/*.png
def default_humanoid_rig(image_rgba, size: int) -> dict
# semente: rig.fit_skeleton_to_image + bones canônicos + masks capsulares (rasterizadas como
# máscaras L no canvas) + parts recortadas
def recut_parts(project_dir, rig: dict, masks: dict) -> dict
# masks: {part_name: PIL L canvas-size} (apenas as alteradas). part.image = imagem da coleção
# part["source"] recortada pela mask (aplicar bbox; recalcular width/height/offset_x/y;
# pivô = junta inicial do bone clampada ao bbox). Parts sem mask nova mantêm o recorte atual.
```

## backend/core/renderer.py (NOVO; vira o miolo do cutout)

```python
def sample_animation(anim: dict, frame: int) -> tuple
# -> (pose {bone: {"rot": deg, "scale": f}}, root_offset (dx, dy), visible {bone: part|None})
def render_pose(rig: dict, parts_images: dict, pose: dict, root_offset, visible: dict,
                size: int) -> "PIL.Image"
# FK com deltas em coordenadas de mundo (mesmo algoritmo do cutout da Parte 1):
# filhos herdam rotação do pai; scale estica o EIXO do bone (reposiciona filhos ao longo do
# eixo esticado e escala a part na direção do eixo; largura inalterada).
def render_animation(project_dir, anim: dict, progress_cb=None) -> list
```

cutout.py passa a delegar a render_pose (retarget de presets continua existindo apenas como
motor interno do modo de geração sem torch).

## Geração por IA (mudanças em generator.py)

1. `fidelity` (float 0.4–1.0, default **0.85**) -> `pipe.set_ip_adapter_scale(fidelity)`.
2. **Frame âncora** (sempre ativo, num_frames > 1): frame 0 é gerado com
   ip_adapter_image = imagem base; frames 1+ usam ip_adapter_image = FRAME 0 GERADO
   (achatado sobre branco). Ancora a identidade na aparência gerada e reduz drift.
3. `variations` (int 1–8, default 1): quando > 1, gera N imagens de UM frame (pose de
   descanso da animação pedida) com seeds aleatórias distintas, SEM criar projeto; salva em
   output/_variations/<uuid>/var_<i>.png e devolve no result:
   `{"variations": [{"seed": int, "url": str}]}`. A pasta _variations é ignorada por
   /api/projects (limpar entradas com mais de 24h ao gerar novas).
4. Cancelamento: generate_frames ganha `should_stop=None` (callable -> bool) checado entre
   frames; ao disparar, levanta CancelledError (jobs marca "cancelled").

## Endpoints novos/alterados

| Método & path | Corpo | 200 |
|---|---|---|
| POST `/api/import` | multipart: image, project_name?, size?, remove_bg? ("true"), flip_x?/flip_y? ("false"), base_rig? ("humanoid"\|"empty", default "humanoid") | result no formato do generate (1 frame = a própria imagem, engine="imported", rig conforme base_rig) |
| POST `/api/projects/{slug}/images` | multipart: image, name?, remove_bg?, flip_x?, flip_y? | `{"id","url"}` (fit_to_canvas no size do projeto) |
| GET `/api/projects/{slug}/images` | – | `[{"id","url"}]` (inclui "base") |
| GET `/api/projects/{slug}/rig` | – | skeleton.json v2 (migrado se v1) |
| PUT `/api/projects/{slug}/rig` | JSON: `{"bones": [...], "parts": [métados sem campos derivados], "masks": {"<part>": "<png base64>"} (só alteradas), "deleted_parts": [], "deleted_bones": []}` | skeleton.json v2 salvo (parts recortadas) + `{"version_tag": str}` p/ cache-bust |
| GET `/api/projects/{slug}/animations` | – | `[{"id","name","fps","length","exported": bool}]` |
| GET/PUT/DELETE `/api/projects/{slug}/animations/{anim}` | doc JSON no PUT (valida) | doc / `{"ok": true}` |
| POST `/api/projects/{slug}/animations/{anim}/export` | JSON `{"columns"?, "flip_x"?, "flip_y"?}` | `{"spritesheet_url","frame_urls":[...],"gif_url","descriptor_url"}` |
| POST `/api/jobs/{job_id}/cancel` | – | `{"ok": true}`; job passa a "cancelled" na próxima checagem |
| DELETE `/api/projects/{slug}` | – | `{"ok": true}` |
| POST `/api/generate` | + `fidelity` (0.4–1.0, default 0.85), + `variations` (1–8, default 1); `animation` continua na API (default "idle"), `frames` default 1 | idem Parte 1 (+ `variations` no result quando > 1) |

jobs.py: fn passa a `fn(report, should_stop)` (should_stop() -> bool); JobManager ganha
`cancel(job_id)`; status novo "cancelled". Compat: adaptar os jobs existentes.

Export: além do spritesheet.png, gravar `spritesheet.json`
`{"frame_width","frame_height","frames","columns","rows","fps","animation"}` e `preview.gif`
(PIL, duration=1000/fps, loop=0, disposal=2, fundo transparente).

Flip: flip_x/flip_y de entrada aplicados na imagem ANTES de qualquer processamento
(generate/import/images). Flip de exportação aplicado a CADA frame antes de compor o sheet
(e ao GIF).

Segurança: slug sempre validado (resolved path dentro de OUTPUT_DIR); masks base64 máx 4 MB
cada / 32 MB total; nomes (bone/part/animação/imagem) slugificados server-side; animação JSON
máx 512 KB; validar tudo com 400 pt-BR.

## Frontend — Estúdio

Arquivos NOVOS (donos fixos — ver divisão de agentes):

```
frontend/js/studio/state.js      (A) store compartilhado + undo/redo (API abaixo)
frontend/js/studio/studio.js     (A) shell, toolbar de modos, painéis bones/imagens/parts,
                                     canvas controller (input de Pose/Pintar/Bones)
frontend/js/studio/painter.js    (A) lógica do pincel/borracha/overlay de máscaras
frontend/js/studio/renderer.js   (B) funções puras de render (espelham o backend)
frontend/js/studio/timeline.js   (B) timeline, keyframes, playback, onion skin
frontend/js/studio/anim-io.js    (B) CRUD de animações, modal de export, exibição GIF
frontend/css/studio.css          (A)   frontend/css/timeline.css  (B)
index.html e app.js              (A; cria os containers do contrato)
```

Containers fixados pelo contrato (A cria; B usa): `#studio-section`, `#studio-topbar`,
`#studio-bones`, `#studio-canvas-wrap` > `canvas#studio-canvas`, `#studio-right`,
`#studio-timeline`, `#studio-export-modal`.

### state.js — API do store (contrato entre A e B)

```js
export const studio = {
  project, rig, images, animations, currentAnim,      // dados carregados
  selection: {bone: null, part: null},
  mode: "pose" | "paint" | "bones",
  frame: 0, playing: false,
  dirty: {rig: false, anim: false},
  async open(projectSlug),        // GET rig/images/animations; emite "open"
  select(bone, part), setMode(m), setFrame(f), setPlaying(b),
  currentPose(),                  // {pose, root, visible} do frame atual (via renderer.sampleAnimation)
  applyAction(action),            // TODA mutação passa aqui (empilha undo, max 50, emite "change")
  undo(), redo(),
  async saveRig(), async saveAnim(),   // PUTs; masks alteradas como base64; cache-bust ?v=
  on(event, fn)                   // "open" | "change" | "frame" | "selection" | "mode" | "playing"
}
```

Actions documentadas (shape fixo): `paint-stroke` {part, maskBefore, maskAfter (ImageData)},
`keyframe-set`/`keyframe-del`/`keyframe-move` {bone, f, ...}, `root-key` {f, x, y},
`swap-set`/`swap-del` {bone, f, part}, `bone-add`/`bone-del`/`bone-rename`/`bone-move` {...},
`part-add`/`part-del`/`part-default` {...}, `anim-props` {fps?, length?}. Cada action tem
inverso para undo (armazenar estado anterior no próprio objeto da action).

### renderer.js — exports (B; usados também pelo canvas de A)

```js
export function sampleAnimation(anim, frame)          // {pose, root, visible} (interp linear + hold)
export function computeFK(rig, pose, root)            // {bone: {x, y, rotDelta, scale}} mundo
export function drawPose(ctx, rig, imageEls, fk, visible, opts = {alpha: 1, flipX: false})
```

Semântica IDÊNTICA ao backend/core/renderer.py (mesmos deltas, mesma herança de rotação e
escala) — a prévia do estúdio e o export do servidor devem produzir o mesmo movimento.

### Interações

Modos do canvas: **Pose** (arrastar longe do pivô gira o bone selecionado; Shift+arrastar
estica scale; arrastar dentro do corpo com nada selecionado move root; clicar numa part
pintada seleciona ela/o bone; alterações gravam keyframe no frame atual via applyAction);
**Pintar** (pincel/borracha sobre a imagem `source` da part selecionada; tamanho com slider e
atalhos [ ]; overlay translúcido colorido por part; zoom com roda, pan com botão do meio);
**Bones** (arrastar junta reposiciona; "novo bone" cria filho do selecionado com clique no
canvas; renomear/excluir/reparent no painel esquerdo; "Rig base humanoide" quando rig vazio).

Timeline (B): colunas = frames, linhas = bones com keyframes + linha root + linha swaps por
bone com variantes; losango = keyframe (clique seleciona, arrastar move, Delete remove);
clique na régua = ir ao frame; play/pause (espaço), fps e length editáveis; onion skin
(checkbox: frame anterior 30% e próximo 15% via drawPose com alpha); botão "keyframe" grava a
pose atual do bone selecionado (ou todos os bones alterados). Prévia client-side com
renderer.js.

Undo/redo: botões na topbar + Ctrl+Z/Ctrl+Y (via studio.applyAction/undo/redo de A; B só
despacha actions).

Salvar: topbar mostra dirty; "Salvar" chama saveRig/saveAnim conforme dirty. Export: modal de
B com columns/flip; mostra GIF + sheet + links (inclui spritesheet.json).

### UI de geração (ajustes)

- Cards de animação REMOVIDOS; seção vira "Gerar personagem" (a API mantém animation/frames;
  UI usa animation="idle", frames=1 fixo; opção avançada oculta não é necessária).
- Slider "Fidelidade ao personagem" (0.4–1.0, default 0.85) + dica: citar cores no prompt.
- Botão "Gerar 4 variações": POST generate com variations=4; grade com as 4; "Usar esta"
  refaz o generate normal com a seed escolhida (cria o projeto).
- Upload: botões espelhar X/Y (preview client-side espelhado; flip_x/flip_y no POST).
- Barra de progresso ganha "Cancelar" (POST /api/jobs/{id}/cancel; status "cancelled" ->
  toast "Geração cancelada").
- Galeria: botões "Abrir no Estúdio" e excluir (confirmação) em cada card; card também mostra
  contagem de animações do projeto quando houver.
- "Importar sprite": botão ao lado do upload de geração — POST /api/import e abre direto no
  Estúdio.

### Compat

Projetos v1/legados abrem no estúdio via migração do GET rig. Projetos com base.png NÃO
normalizado (pré-fase-2): o GET rig continua funcionando; edições de rig nesses projetos
seguem a regra 409 da fase 2 (mensagem pede regenerar/reimportar o projeto).

---

# PARTE 3 — Editor de Animação PRO + IA nível 2

Supersede pontos específicos da Parte 2 onde indicado. Foco declarado do usuário: editor de
animação EXCELENTE (fluidez de fluxo de trabalho estilo Spine/Aseprite) e RIGS CONECTADOS
em hierarquia real.

## 3.0 Rig conectado & hierarquia (exigência explícita do usuário)

Ossos devem CONECTAR ponta-a-base formando cadeias, como em Spine/DragonBones. O formato
skeleton.json v2 não muda (parent + x/y livres continuam válidos no disco), mas o EDITOR
impõe e favorece conexão:

1. **Criação em cadeia (modo Bones)**: com um bone selecionado, clicar no canvas cria um
   bone FILHO começando exatamente na PONTA do selecionado e terminando no clique; o novo
   bone vira o selecionado — cliques sucessivos desenham a cadeia inteira (braço em 3
   cliques). Esc encerra a cadeia. Sem seleção, o clique inicia um bone raiz (dois cliques:
   base e ponta). Nome auto ("bone-1", "bone-2"...) editável no painel.
2. **Juntas compartilhadas**: quando child.start == parent.tip (tolerância 1.5px), os dois
   formam UMA junta visual. Arrastar essa junta ajusta a ponta do pai (length/angle) E
   translada TODA a sub-árvore do filho junto (conexão preservada). Arrastar a ponta de um
   bone com filhos conectados carrega os filhos (translação da sub-árvore). Arrastar a BASE
   de um bone conectado com Alt pressionado DESCONECTA (vira offset livre); soltar a base
   sobre a ponta de outro bone (snap 8px, highlight) CONECTA e REPARENTA a ele.
3. **Reparent com conexão**: reparent via dropdown do painel pergunta "conectar à ponta do
   novo pai?" (move a sub-árvore) ou "manter posição" (offset livre). Ciclos bloqueados nos
   dois caminhos.
4. **Render do esqueleto**: bones desenhados estilo Spine — triângulo alongado da base à
   ponta (largura ~14% do comprimento), junta = círculo; cadeia selecionada em destaque,
   filhos com tint; hierarquia legível de relance. O painel esquerdo mostra a árvore com
   indentação e permite arrastar para reordenar/reparentar.
5. **default_humanoid_rig DEVE produzir bones conectados** (child.start == parent.tip por
   construção: forearm começa no fim do upper_arm etc.) — validar no teste.
6. **Pivôs coerentes**: PUT rig SEMPRE recalcula pivot_x/y de cada part a partir da junta
   atual do bone (mesmo sem mask nova) — mover juntas no modo Bones corrige os pivôs no save.
7. **FK de edição**: mover juntas no modo Bones NÃO é animação (muda a pose de DESCANSO);
   deixar isso visualmente claro (banner "editando esqueleto — pose de descanso").

## 3.1 Easing por keyframe (formato + renderers)

Keyframes de `tracks` e `root` ganham campo opcional `"ease"`:
`"linear"` (default) | `"in"` | `"out"` | `"in-out"` | `"hold"`.

Semântica: o easing de um keyframe governa o SEGMENTO que PARTE dele (até o próximo keyframe).
Funções (t normalizado 0-1 no segmento; aplicar a TODOS os canais interpolados do segmento):
- linear: t
- in: t*t*t
- out: 1-(1-t)^3
- in-out: t<0.5 ? 4*t^3 : 1-((-2*t+2)^3)/2
- hold: valor do keyframe inicial até o próximo (degrau)

IMPLEMENTAÇÃO IDÊNTICA em backend/core/renderer.py (sample_animation) e
frontend/js/studio/renderer.js (sampleAnimation). Validação no PUT de animação: ease no
conjunto permitido (400 pt-BR caso contrário). Compat: docs sem ease = linear.

## 3.2 IK de 2 ossos (ferramenta de edição, frontend-only)

No modo Pose, cadeias com >= 2 bones exibem um HANDLE DE IK (círculo distinto, ex. quadrado
rotacionado 45°) na PONTA do último bone. Arrastar o handle resolve IK de 2 ossos para os
DOIS últimos bones da cadeia (lei dos cossenos):
- alvo = posição do mouse em coords do canvas (limitada ao alcance: |L1-L2| <= d <= L1+L2, com
  clamp suave);
- preservar a direção de dobra atual (sinal do produto vetorial atual entre os dois bones);
- escrever o resultado como rotações FK normais via applyAction keyframe-set (auto-key) — o
  FORMATO da animação NÃO muda; IK é só ferramenta de pose.
Esc durante o arrasto cancela (restaura pose anterior). Ossos com scale != 1 usam o
comprimento escalado. Cadeia = caminho do bone selecionado até sua ponta; se o usuário
arrasta o handle de uma ponta qualquer, a cadeia são os 2 últimos bones daquele ramo.

## 3.3 Fluxo de keyframes PRO (timeline.js/state.js/studio.js)

- **Auto-key** (toggle na topbar, default ON): OFF => mudanças de pose são preview efêmero;
  botão "Gravar pose" grava os bones alterados. Trocar de frame com pose não gravada e
  auto-key OFF => descartar com aviso sutil (toast curto).
- **Seleção múltipla**: clique seleciona keyframe; Ctrl+clique adiciona; arrastar em área
  vazia = box select; arrastar seleção move em bloco (UMA action, UM undo); Delete remove
  todos; Ctrl+D duplica a seleção colada a partir do playhead; botão "Reverter" inverte a
  ordem temporal da seleção (espelha os f dentro do intervalo selecionado).
- **Copiar/colar pose**: Ctrl+C com bone(s)... simplificar: botões na topbar — "Copiar pose"
  (rot/scale de TODOS os bones + root do frame atual), "Colar pose" (grava keyframes no frame
  atual), "Colar espelhada": troca pares de bones com sufixos equivalentes
  (-l/-r, _l/_r, -esq/-dir, -esquerda/-direita, -esquerdo/-direito), nega rot de todos e nega
  root.x. Bones sem par: só negam rot.
- **Fechar loop**: botão copia os keyframes do frame 0 (todas as tracks + root + swaps) para
  o frame length-1, criando loop perfeito.
- **Loop region**: dois marcadores arrastáveis na régua (in/out); play repete só a região;
  export IGNORA a região (sempre completo). Shift+clique na régua posiciona o marcador mais
  próximo.
- **Velocidade de prévia**: seletor 0.25x/0.5x/1x (só prévia).
- **Atalhos**: espaço play/pause; , e . frame anterior/próximo; Home/End primeiro/último;
  Ctrl+Z/Y undo/redo; Ctrl+D duplicar; Delete apagar seleção; [ ] tamanho do pincel (modo
  pintar). Atalhos ignorados quando o foco está em input/textarea.
- **Zoom da timeline**: Ctrl+roda sobre a timeline (célula 8–48px) + scroll horizontal;
  playhead sempre visível (auto-scroll no play).
- **Swap picker com miniaturas**: na linha de swaps do bone, clicar abre popover com
  MINIATURAS das variantes (desenhadas das imagens das parts, ~48px) + opção "ocultar";
  escolher grava swap keyframe no frame atual.
- **Scrub**: arrastar na régua move o playhead continuamente com render ao vivo.

## 3.4 Pixel art (backend/core/pixelize.py NOVO)

```python
def pixelize(img, target_px: int, colors: int, dither: bool) -> "PIL.Image"
# downscale NEAREST p/ target_px (lado maior), quantização de paleta (PIL quantize,
# method=MAXCOVERAGE, colors 8-64, dither FLOYDSTEINBERG opcional), upscale NEAREST de volta
# ao tamanho original (pixels gordos). Alpha preservado (quantizar só RGB; alpha binarizado
# em 128).
```
Exposição: (a) POST /api/generate ganha `pixelate` ("0" off default | "32"|"48"|"64"|"96"|"128")
+ `pixel_colors` (8-64, default 24) + `pixel_dither` (bool, default false) — aplicado a cada
frame após remove_bg; (b) export de animações ganha os mesmos campos no body; metadata/descritor
registram. UI: seção "Pixel art" (colapsável) no formulário de geração e no modal de export,
com prévia client-side aproximada (canvas nearest + posterize simples é suficiente como preview).

## 3.5 Export para engines (backend/core/exporters.py NOVO)

```python
def godot_spriteframes(descriptor: dict, sheet_rel: str) -> str   # conteúdo .tres (SpriteFrames
# com atlas do spritesheet, uma animation com fps; Godot 4)
def export_zip(anim_dir) -> Path  # animations/<anim>/export.zip com frames/, spritesheet.png,
# spritesheet.json, preview.gif, godot.tres
```
O POST export passa a gravar também `godot.tres` e `export.zip`; resposta ganha
`"godot_url"` e `"zip_url"`. Modal de export mostra os links. README documenta importação
(Godot: ResourceLoader; Unity: slicing pelo descritor).

## 3.6 LoRA por personagem (backend/core/trainer.py NOVO)

Objetivo: identidade consistente de verdade. Fluxo:
1. POST `/api/projects/{slug}/lora/train` (JSON `{"steps"?: 400-1500 default 800}`) -> job.
   Dataset = TODAS as imagens da coleção do projeto (mín. 4; 409 pt-BR se menos — sugerir
   "Gerar 4 variações" e adicionar à coleção). Imagens achatadas sobre branco 512x512.
2. Treino: diffusers train_dreambooth_lora equivalente INLINE (não chamar script externo):
   SD15 base do cache, LoRA rank 16 no UNet, lr 1e-4, batch 1, fp16, prompt de instância
   "a photo of sks game character" (token "sks"), SEM prior preservation (personagem único,
   dataset pequeno). ~10-20 min na 3060; progress_cb por step; should_stop respeitado
   (cancelável). Salvar em output/<slug>/lora/pytorch_lora_weights.safetensors + train.json
   (steps, duração, imagens usadas).
3. Geração: POST /api/generate ganha `lora_project` (slug opcional). Quando presente e o
   arquivo existe: pipe.load_lora_weights(dir) com adapter_name="character",
   set_adapters(["lcm","character"], [1.0, 0.9]); prompt inclui "sks game character";
   fidelity (IP-Adapter) reduzido para min(fidelity, 0.5) — o LoRA assume a identidade.
   Descarregar o adapter após o job (unload_lora... manter "lcm"). ATENÇÃO thread-safety:
   troca de adapters DENTRO do lock do pipeline.
4. GET /api/projects/{slug}/lora -> {"trained": bool, "train"?: train.json}. DELETE remove.
5. UI (frontend/js/lora.js NOVO + container #lora-panel no painel direito do estúdio e card
   do projeto): botão "Treinar identidade (LoRA)" com aviso de duração, barra de progresso
   (job), cancelar; quando treinado, o formulário de geração mostra select "Identidade:
   nenhuma | <projetos com LoRA>".

VALIDAÇÃO: treinar no cavaleiro (gerar 6 variações antes p/ dataset) e comparar geração
com/sem LoRA visualmente (identidade de capacete/cores).

## 3.7 Donos de arquivos (rodada PRO)

- Agente PRO-EDITOR: frontend/js/studio/timeline.js, studio.js, state.js, anim-io.js,
  renderer.js (easing), css do estúdio/timeline, index.html (containers novos: #lora-panel,
  marcadores/toolbar da timeline conforme necessário), app.js (seção pixel art do formulário).
- Agente PRO-BACKEND: backend/core/renderer.py (easing), pixelize.py, exporters.py,
  routes.py (ease validation, pixelate no generate/export, godot/zip no export, endpoints
  lora train/get/delete plumbing chamando trainer), spritesheet.py se precisar.
- Agente PRO-LORA: backend/core/trainer.py, generator.py (lora_project + adapters sob lock),
  frontend/js/lora.js.
(routes.py: PRO-BACKEND é o dono; PRO-LORA entrega trainer/generator e especifica; os
endpoints lora ficam no PRO-BACKEND para evitar conflito de arquivo.)


## 3.8 Actions novas do store (state.js — shapes fixos)

- `keyframe-ease` {bone, f, ease} (bone "root" endereça a track root)
- `keyframe-bulk-move` {items: [{bone, from, to}]} — atômica (valida colisões antes; UMA entrada de undo)
- `keyframe-bulk-del` {items: [{bone, f}]} — atômica
- `keyframe-bulk-dup` {items: [{bone, from}], offset} — cola a partir do playhead; atômica
- `keyframe-reverse` {items: [{bone, f}]} — espelha os f dentro do intervalo [min, max] da seleção
- `pose-paste` {frame, pose: {bone: {rot, scale}}, root: {x, y}|null, mirrored: bool} — atômica
- `chain-add` {bones: [{name, parent, x, y, length, angle}]} — criação em cadeia (uma entrada de undo por clique/bone é aceitável; documentar a escolha)
- `bone-attach` {bone, parent, connect: bool} / `bone-detach` {bone}
- `anim-loop-close` {} — copia keys do frame 0 para length-1

Todas passam por applyAction (undo/redo com inversos). PRO-TIMELINE e demais módulos SÓ
mutam via essas actions.

## 3.9 Correções obrigatórias herdadas da revisão do Estúdio (baixa severidade)

Backend (dono: PRO-BACKEND):
1. spritesheet._slugify: truncar slug em 64 chars (consistente com routes._slug).
2. routes: export de animação e POST rig usarem _read_json_body com cap (não Body(...) sem teto).
3. routes._decode_mask_payload: checar img.size ANTES de img.load().
4. jobs.py: podar jobs terminais (TTL ou cap) + remover Events; cancel() de job terminal não retorna ok.

Frontend (donos: PRO-RIG-POSE para state.js/studio.js; PRO-TIMELINE para timeline.js):
5. state.js: _loadPartAssets pós-saveRig com token de corrida (mesmo padrão dos outros loads).
6. studio.js: trocar de animação com dirty.anim => confirmação antes de descartar (também no rename do anim-io).
7. timeline.js bindRowCreate: atribuir T.sel ANTES do dispatch (rebuildGrid roda síncrono no change).

## 3.10 Donos de arquivos (rodada PRO) — SUPERSEDE 3.7

- PRO-RIG-POSE: frontend/js/studio/state.js, studio.js, painter.js, frontend/css/studio.css,
  frontend/index.html (containers novos: #lora-panel etc.), frontend/js/app.js (seção pixel art
  no formulário, select de identidade LoRA).
- PRO-TIMELINE: frontend/js/studio/timeline.js, renderer.js (easing), anim-io.js (modal export
  com pixel art/godot/zip + fix do rename), frontend/css/timeline.css.
- PRO-BACKEND: backend/core/renderer.py (easing), pixelize.py (NOVO), exporters.py (NOVO),
  spritesheet.py, jobs.py, backend/api/routes.py (ease validation, pixelate, godot/zip,
  endpoints lora, correções 3.9).
- PRO-LORA: backend/core/trainer.py (NOVO), backend/core/generator.py (lora_project sob lock),
  frontend/js/lora.js (NOVO; usa o container #lora-panel criado por PRO-RIG-POSE).

---

# PARTE 4 — Três áreas separadas (Modelagem / Rigging / Animação) + finalização PRO

Contexto: a rodada PRO (PARTE 3) foi interrompida por limite de sessão. Backend PRO ficou
ESCRITO (renderer easing, pixelize.py, exporters.py, trainer.py, generator lora, routes 3.0.0,
jobs) mas NÃO verificado ponta a ponta; frontend PRO ficou PARCIAL: state.js/studio.js/
painter.js/timeline.js/renderer.js/anim-io.js/lora.js foram escritos, mas index.html, app.js,
css/studio.css e css/timeline.css NÃO foram reconciliados (ainda sem #lora-panel, sem seção
pixel art no formulário, sem estilo do easing). Esta parte FINALIZA a PRO e reorganiza o
Estúdio em três áreas, conforme pedido do usuário.

## 4.1 Três áreas (workspaces) do Estúdio — pedido explícito do usuário

O usuário quer separar claramente o que hoje são "modos" numa mesma tela. O Estúdio passa a
ter um seletor de ÁREA no topo (abas: **Modelagem** · **Rigging** · **Animação**), e cada área
mostra SOMENTE seus painéis/ferramentas. Trocar de área preserva o projeto/rig/animação
carregados (só muda a UI visível). A área ativa é lembrada por sessão (não persistir em disco).

Mental model do usuário (verbatim): "animação vc move o rig, na criação vc posiciona,
modelagem tbm deveria ser separado".

**Modelagem** — definir as PARTES do personagem.
- Mostra: coleção de imagens (adicionar/flip/remover fundo), painel de partes (criar/nomear/
  excluir/variantes/default), ferramenta de PINTAR (pincel/borracha, tamanho, overlay por part).
- Canvas: imagem `source` da part selecionada; pintar máscaras.
- OCULTA: timeline, rotação/escala de bones, criação de bones.
- Objetivo: recortar o personagem em partes ("as pinturas são as partes").

**Rigging** — posicionar o ESQUELETO na pose de descanso.
- Mostra: árvore de bones (criar em cadeia, conectar/reparentar, renomear, excluir), arrastar
  juntas (rest pose), banner "Editando o esqueleto — pose de descanso".
- Canvas: personagem (composição das parts default) + esqueleto estilo Spine editável.
- OCULTA: timeline, pintura, keyframes.
- Objetivo: montar o esqueleto conectado e ancorá-lo ao personagem.

**Animação** — MOVER o rig no tempo.
- Mostra: timeline (keyframes, easing, onion skin, loop region, playback, velocidade),
  seletor/CRUD de animações, ferramentas de POSE (rotacionar/esticar bones -> keyframes; IK;
  copiar/colar pose; swap de variante) e exportação.
- Canvas: personagem posado no frame atual.
- ESTRUTURA DO RIG É SOMENTE-LEITURA aqui: não reposiciona juntas de descanso nem pinta;
  tentar arrastar uma junta rotaciona o bone (pose), não move o rest. Um aviso curto orienta
  "para mudar o esqueleto, use a área Rigging".
- Objetivo: animar.

Implementação: um controlador de área em studio.js aplica classes/hidden aos containers.
NÃO duplicar canvas — o mesmo #studio-canvas serve as três áreas, trocando o handler de
input e as camadas desenhadas conforme a área. state.mode continua existindo internamente
(paint/bones/pose) e é derivado da área ativa (Modelagem->paint, Rigging->bones,
Animação->pose); a toolbar de modos antiga é REMOVIDA (a área define o modo).

## 4.2 Containers fixados (dono: FRONTEND-SHELL cria em index.html; outros só selecionam)

- `#studio-workspace-tabs` (as 3 abas) no topbar.
- `#ws-modelagem`, `#ws-rigging`, `#ws-animacao`: wrappers que agrupam os painéis de cada área
  (podem conter/mover os painéis existentes — imagens/parts em Modelagem; bones em Rigging;
  timeline/anim/pose em Animação). Trocar de área alterna `hidden`/classe `.active`.
- `#lora-panel`: painel de treino de identidade (LoRA) — vive na área Animação (ou num rodapé
  do painel de projeto); lora.js monta seu conteúdo aqui.
- Formulário de geração (fora do estúdio, em app.js): `#pixelart-section` (colapsável com
  `#pixelate-size`, `#pixel-colors`, `#pixel-dither`) e `#lora-identity-select`.

## 4.3 Finalização PRO (o que faltou reconciliar)

- index.html: criar os containers de 4.2; remover a toolbar de modos Pose/Pintar/Bones
  (substituída pelas abas de área); manter #studio-canvas e os painéis, redistribuídos.
- app.js: seção Pixel art (pixelate/pixel_colors/pixel_dither -> POST generate e export) e
  select de identidade LoRA (alimentado por /api/projects filtrando os que têm LoRA via GET
  lora); enviar `lora_project` no generate quando escolhido.
- studio.css/timeline.css: estilo das abas de área, do #lora-panel, do seletor de easing na
  timeline (formas/cores do losango por easing) e da seção pixel art.
- Garantir que lora.js, o easing UI (timeline.js) e o swap picker realmente aparecem/funcionam
  agora que os containers existem.

## 4.4 Auto-bones não-humanoides (backend/core/rig.py — melhoria)

`fit_skeleton_to_image` hoje assume humanoide simples e sai DESCONEXO em personagens
estilizados (ex.: anime com capa longa, silhueta larga). Melhorar SEM regredir o humanoide já
bom:
- Garantir CADEIA CONECTADA: cada junta filha coincide com a ponta do pai (pós-processo que
  "gruda" filhos desconectados à ponta do pai; a saída sempre forma um esqueleto conectado).
- Robustez a silhueta larga/capa: usar o perfil de largura para achar cintura/ombros mesmo com
  capa (procurar mínimos locais; se ausentes, usar frações fixas com clamp na silhueta real).
- Pernas ocultas por capa/vestido longo: se a metade inferior é um bloco sólido sem
  estreitamento central, colocar quadris/joelhos/tornozelos numa cadeia vertical única central
  (evita duas pernas "flutuando" fora do corpo).
- Continuar clampando todas as juntas dentro do bbox alfa.
- default_humanoid_rig e o editor consomem o resultado; validar VISUALMENTE em pelo menos 2
  personagens diferentes do cavaleiro (um "largo/capa" sintético serve) além do humanoide.

## 4.5 Donos de arquivos (rodada 4)

- FRONTEND-SHELL: frontend/index.html, frontend/js/studio/studio.js, frontend/css/studio.css.
  (áreas + layout + remover toolbar de modos + criar todos os containers de 4.2.)
- FRONTEND-WIRING: frontend/js/app.js, frontend/js/lora.js, frontend/css/timeline.css.
  (NÃO tocar index.html/studio.js — usar os containers por id. Seção pixel art + select LoRA +
  painel LoRA + estilo easing/timeline.) Se precisar de um container inexistente, ESPECIFICAR
  no retorno para o integrador — não criar em arquivo de outro dono.
- BACKEND: backend/core/rig.py (4.4). Pode ajustar rig2.default_humanoid_rig se necessário
  para consumir a cadeia conectada, mas sem quebrar o contrato.

state.js, painter.js, timeline.js, renderer.js, anim-io.js já escritos permanecem (só ajustes
pontuais se um dono precisar — declare). O backend PRO (pixelize/exporters/trainer/generator/
routes/jobs) NÃO é reescrito; o integrador o VERIFICA ponta a ponta.

---

# PARTE 5 — Camadas com Z-index (multi-imagem no mesmo canvas)

Problema (relatado pelo usuário): não dá para trabalhar com múltiplas imagens no mesmo canvas.
Hoje o canvas mostra UMA imagem por vez em Modelagem (fonte da part ativa) e em Rigging
(uma imagem a 0.85). As parts já têm `z` (ordem de desenho) e `renderer.js`/`renderer.py` já
ORDENAM por z, mas o z não é editável e os modos de edição não compõem as várias imagens.

Solução (escolha do usuário): "Z-index para todas as camadas e bones; um índice para as
camadas selecionadas também." Ou seja: tratar cada part como uma CAMADA com z editável, compor
todas as imagens no canvas e permitir reordenar a camada selecionada.

## 5.1 Composição multi-imagem no canvas (todos os modos mostram o personagem montado)

- Animação (pose): já compõe todas as parts via `drawPose` (ordenado por z). Manter.
- Rigging (bones): em vez de desenhar uma única imagem a 0.85, desenhar o PERSONAGEM MONTADO
  (todas as parts em pose de descanso, via `drawPose` com FK de descanso) a ~0.9 de alpha e
  então o esqueleto por cima.
- Modelagem (paint): desenhar o personagem montado (todas as parts, descanso) ESMAECIDO (~0.35)
  como contexto; por cima, a imagem-fonte da part ativa em opacidade cheia (para pintar); por
  cima, o overlay da máscara e o cursor. Assim vê-se todas as imagens juntas, mas pinta-se na
  imagem ativa.
- FK de descanso = pose vazia (todos os bones rotDelta 0, scale 1, root (0,0)) via `computeFK`.
  Se a composição falhar (sem parts), cair no comportamento antigo (imagem única) sem quebrar.

## 5.2 Z-index editável (ação + undo)

- Nova action em `state.js` `applyAction`: `part-z` `{name, z}` — define o z inteiro da part;
  `_revertImpl` restaura o z anterior (guardar em `action.prev`). Marca `dirty.rig`.
- Reordenar = trocar z com o vizinho: helper que, ao mover uma part para frente/trás, NORMALIZA
  todos os z das parts para inteiros densos 0..N-1 (ordem estável atual) e então troca a part
  com a vizinha na direção pedida. Evita empates/buracos. Implementar como uma única action
  atômica `part-z` na part movida (ou `parts-reorder` `{order: [names...]}` que grava os z de
  todas — escolher a forma com undo mais simples; documentar no código).
- PUT rig já persiste `z` (parte do metadado da part em skeleton.json v2). Garantir que o
  merge no backend NÃO descarta z. `render_pose`/export já respeitam z.

## 5.3 Painel "Camadas" (área Modelagem)

- Novo painel na área Modelagem (#ws-modelagem), abaixo de "Parts do bone" ou no lugar dela:
  lista TODAS as parts do rig ordenadas por z DECRESCENTE (frente no topo). Cada linha:
  chip de cor (`partColor` pelo índice), nome da part, bone, imagem-fonte, valor de z, olho de
  visibilidade (5.5) e seleção (clicar seleciona part+bone e ativa o pincel).
- **REORDENAÇÃO POR ARRASTO (obrigatório — é a interação principal):** cada linha é ARRASTÁVEL;
  arrastar uma camada e soltar sobre/entre outras muda a ordem de desenho (z), igual ao arrasto
  da árvore de bones já existente (draggable + dragstart/dragover/drop, com realce da posição
  onde vai cair e cursor grab/grabbing). Soltar reescreve os z conforme a nova ordem numa única
  action atômica (ver 5.2) e é desfazível. Com muitas camadas, ▲/▼ sozinho seria inviável —
  manter ▲/▼ só como atalho acessível OPCIONAL; o ARRASTO é o caminho principal e precisa ficar
  fluido.
- Linha selecionada destacada; camada oculta esmaecida. Atualiza em open/change/selection.
  Container criado em studio.js dentro de #ws-modelagem (ou id fixo no index.html).

## 5.4 Donos

Frontend: studio.js (composição + painel Camadas), state.js (action part-z/parts-reorder +
undo), studio.css (estilos), index.html só se precisar de container fixo. Backend: só
verificação de que PUT rig preserva z (ajustar routes.py/rig2.py se necessário). Sem mudança
de formato de arquivo.

## 5.5 Visibilidade por camada (toggle) — adicionado

Cada part ganha um flag de visibilidade editável (esconder/mostrar a camada):
- Formato: campo opcional `"hidden": true` na part do skeleton.json v2 (ausente/false = visível).
  Persistido no PUT rig; render (drawPose no frontend e render_pose/render_animation no backend)
  PULA parts com `hidden` true — vale também no export. Não confundir com `swaps` da animação
  (que oculta por keyframe); `hidden` é estado do rig (editor), aplicado sempre.
- Action `part-visibility` `{name, hidden}` em state.js applyAction + undo (guarda o valor
  anterior); marca dirty.rig.
- UI: no painel "Camadas" (5.3), cada linha ganha um botão de olho (👁 / visível vs riscado /
  oculto) que alterna a visibilidade daquela camada. Camadas ocultas aparecem esmaecidas na
  lista. O toggle vale no canvas (todas as áreas) e no export.

---

# PARTE 6 — Assets (rodada futura; princípio de arquitetura registrado)

Definição do usuário: cada imagem adicionada é um ASSET independente (espada, item, chapéu…).
Cada asset é uma CAMADA com bones e partes PRÓPRIOS (pintados da imagem dele), vive no MESMO
canvas dos outros e todos COMPARTILHAM o mesmo `root`.

Princípio: o modelo de dados atual já suporta — o rig é uma árvore de bones única sob `root`,
e cada part referencia uma imagem-fonte. Um asset é simplesmente uma SUBÁRVORE de bones
(parentada ao `root`, ou a um bone como a mão para acompanhar o braço) com suas parts vindas
da imagem do asset. NÃO introduzir um formato separado de "asset" — é convenção + conveniência
de importação sobre o esqueleto único existente. As camadas/z-index/visibilidade (PARTE 5) já
valem por part, portanto funcionam entre assets sem mudança.

A implementar (tarefa da sessão): arrastar uma imagem da coleção para o canvas CRIA o asset —
bone(s) + parte(s) da imagem, parentados ao `root` (ou a um bone escolhido), posicionável e
escalável no canvas; opcionalmente agrupar por asset no painel de bones/camadas (ex.: prefixo
ou grupo colapsável). Compartilhar o root garante que mover/animar o conjunto mantém os assets
juntos.

---

# PARTE 7 — Arrastar imagem para o canvas (criar asset) + excluir imagem

## 7.1 Arrastar imagem da coleção para o canvas = criar asset

Na área Modelagem, cada card da lista de Imagens fica ARRASTÁVEL. Arrastar um card e soltar
no #studio-canvas CRIA um asset (conforme PARTE 6): uma subárvore mínima sob o `root`.
- Cria um bone novo (nome derivado do id da imagem, único; slug) parentado ao `root`, com a
  junta inicial no PONTO DO DROP (coords de mundo do canvas via a transform de view existente),
  comprimento default (~40px) e ângulo -90 (para cima).
- Cria uma part nova ligada a esse bone, `source` = id da imagem, cuja MÁSCARA é o ALFA da
  imagem inteira (a imagem visível toda vira a part). Gerar a máscara no cliente a partir do
  elemento de imagem (canvas offscreen, alpha>=128) e persistir pelo fluxo normal de saveRig
  (máscara base64). `z` = maior z atual + 1 (fica na frente). Recorte/offset resultam da
  máscara (a part cai onde a imagem está no canvas; o bone é o handle para mover/reparentar).
- Selecionar o novo asset (bone+part), ativar Modelagem/pintura. O asset aparece no painel de
  Camadas e na árvore de bones. Movê-lo depois = arrastar a junta do bone em Rigging;
  reparentar = arrastar na árvore (ex.: prender a espada na mão). Ação(ões) desfazível(is).
- Também aceitar soltar um ARQUIVO de imagem direto no canvas: faz upload (uploadImage) e então
  cria o asset — atalho para "trazer imagem já posicionando".
- Feedback visual durante o arrasto (realce do canvas como drop target).

Escala/rotação livre da imagem no canvas com alças fica para depois (o bone já permite mover/
girar; scale de descanso é melhoria futura). Documentar isso.

## 7.2 Excluir imagem da coleção

- Botão × em cada card da lista de Imagens (menos na `base`, que é a imagem primária e não pode
  ser excluída — desabilitar/ocultar o × nela).
- Endpoint: DELETE `/api/projects/{slug}/images/{id}` — valida slug/id (path traversal),
  proíbe `base` (400 pt-BR). Remove `images/<id>.png`. Remove TODAS as parts com `source==id`
  (e suas máscaras/recortes em rig/); bones que ficarem sem parts PERMANECEM (o usuário pode
  repintar). Reescreve skeleton.json. Retorna `{ "ok": true, "removed_parts": [nomes] }`.
- Frontend: confirmar antes ("Excluir a imagem \"<id>\" e as N partes que a usam?"); após
  sucesso, recarregar imagens + rig (cache-buster) e re-render dos painéis; se a imagem
  excluída era a `pickedImage`, voltar para `base`. Toast de erro com o detail.

## 7.3 Donos

Frontend: studio.js (arrasto de card->canvas, criação do asset, botão excluir imagem), state.js
(helper de criação de asset se precisar; garantir undo), studio.css. Backend: routes.py (DELETE
image + limpeza de parts), rig2.py se precisar de helper de remoção de parts por source.
Sem mudança de formato de arquivo.
