"""Engine exporters (contract: docs/ARCHITECTURE.md — PARTE 3.5).

- ``godot_spriteframes``: Godot 4 ``SpriteFrames`` resource (.tres text
  format 3) with one ``AtlasTexture`` sub-resource per frame of the
  spritesheet and a single animation carrying the document fps.
- ``export_zip``: bundles an animation export directory
  (frames/, spritesheet.png, spritesheet.json, preview.gif, godot.tres)
  into ``export.zip`` inside that directory.

Import in Godot: drop the export folder inside the project and load the
.tres (the ext_resource path is relative, resolved against the .tres
location). Unity: slice the sheet using spritesheet.json.
"""
from __future__ import annotations

import zipfile
from pathlib import Path


def _tres_string(value: str) -> str:
    """Escape a value for a double-quoted .tres string literal."""
    return str(value).replace("\\", "\\\\").replace('"', '\\"')


def godot_spriteframes(descriptor: dict, sheet_rel: str) -> str:
    """Build the godot.tres content for a spritesheet descriptor.

    ``descriptor`` is the export descriptor (spritesheet.json shape:
    frame_width/frame_height/frames/columns/rows/fps/animation);
    ``sheet_rel`` is the spritesheet path relative to the .tres file
    (normally "spritesheet.png").
    """
    frame_w = max(1, int(descriptor.get("frame_width", 1)))
    frame_h = max(1, int(descriptor.get("frame_height", 1)))
    count = max(1, int(descriptor.get("frames", 1)))
    columns = max(1, int(descriptor.get("columns", count)))
    fps = float(descriptor.get("fps", 8) or 8)
    animation = str(descriptor.get("animation", "default") or "default")

    # load_steps = ext_resources + sub_resources + the main resource.
    lines = [
        f'[gd_resource type="SpriteFrames" load_steps={count + 2} format=3]',
        "",
        f'[ext_resource type="Texture2D" path="{_tres_string(sheet_rel)}" '
        'id="1_sheet"]',
        "",
    ]
    for index in range(count):
        x = (index % columns) * frame_w
        y = (index // columns) * frame_h
        lines += [
            f'[sub_resource type="AtlasTexture" id="AtlasTexture_f{index:03d}"]',
            'atlas = ExtResource("1_sheet")',
            f"region = Rect2({x}, {y}, {frame_w}, {frame_h})",
            "",
        ]

    lines += ["[resource]", "animations = [{", '"frames": [{']
    for index in range(count):
        lines += [
            '"duration": 1.0,',
            f'"texture": SubResource("AtlasTexture_f{index:03d}")',
            "}, {" if index < count - 1 else "}],",
        ]
    lines += [
        '"loop": true,',
        f'"name": &"{_tres_string(animation)}",',
        f'"speed": {fps:.1f}',
        "}]",
        "",
    ]
    return "\n".join(lines)


def export_zip(anim_dir) -> Path:
    """Write animations/<anim>/export.zip with every exported file
    (frames/, spritesheet.png, spritesheet.json, preview.gif, godot.tres).
    Returns the zip Path."""
    anim_dir = Path(anim_dir)
    zip_path = anim_dir / "export.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(anim_dir.rglob("*")):
            if path == zip_path or not path.is_file():
                continue
            archive.write(path, path.relative_to(anim_dir).as_posix())
    return zip_path
