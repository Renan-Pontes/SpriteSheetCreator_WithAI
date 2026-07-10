"""Pixel-art post-processing (contract: docs/ARCHITECTURE.md — PARTE 3.4).

``pixelize`` turns a rendered frame into chunky pixel art:
downscale NEAREST to ``target_px`` on the larger side, quantize the RGB
palette (PIL ``quantize`` with MAXCOVERAGE, optional Floyd–Steinberg
dithering), then upscale NEAREST back to the original size (fat pixels).
Alpha is preserved: only RGB is quantized and the alpha channel is
binarized at 128 (crisp pixel-art edges, no soft fringes).

Heavy imports (PIL, numpy) are lazy, matching the project convention.
"""
from __future__ import annotations

#: Valid values for the "pixelate" API field (0 = disabled).
PIXELATE_SIZES = (32, 48, 64, 96, 128)
MIN_COLORS = 8
MAX_COLORS = 64


def pixelize(img, target_px: int, colors: int, dither: bool) -> "PIL.Image.Image":
    """Return an RGBA pixel-art version of ``img`` at its ORIGINAL size.

    ``target_px``: virtual resolution of the larger side (32..128 typical).
    ``colors``: palette size, clamped to 8-64. ``dither``: apply
    Floyd–Steinberg dithering when remapping to the reduced palette.
    """
    from PIL import Image

    rgba = img if img.mode == "RGBA" else img.convert("RGBA")
    width, height = rgba.size
    target_px = max(2, int(target_px))
    colors = max(MIN_COLORS, min(MAX_COLORS, int(colors)))

    # 1) Downscale NEAREST so each low-res pixel samples one source pixel.
    scale = target_px / float(max(width, height))
    if scale < 1.0:
        small_w = max(1, int(round(width * scale)))
        small_h = max(1, int(round(height * scale)))
        small = rgba.resize((small_w, small_h), Image.NEAREST)
    else:
        small = rgba  # already at/below the target resolution

    # 2) Binarize alpha (128 threshold): pixel-art edges are hard.
    alpha = small.getchannel("A").point(lambda a: 255 if a >= 128 else 0)

    # 3) Quantize RGB only. Transparent pixels would pollute the palette
    #    with the (usually black) RGB stored under alpha 0, so they are
    #    replaced by the mean opaque color before picking the palette.
    rgb = small.convert("RGB")
    fill = _mean_opaque_color(small)
    if fill is not None:
        background = Image.new("RGB", small.size, fill)
        rgb = Image.composite(rgb, background, alpha)

    try:
        palette_img = rgb.quantize(colors=colors, method=Image.Quantize.MAXCOVERAGE)
    except Exception:  # MAXCOVERAGE can reject degenerate images
        palette_img = rgb.quantize(colors=colors, method=Image.Quantize.MEDIANCUT)
    # quantize() only applies dithering when remapping to a GIVEN palette,
    # so the reduction runs in two steps: pick palette, then remap.
    dither_mode = Image.Dither.FLOYDSTEINBERG if dither else Image.Dither.NONE
    quantized = rgb.quantize(palette=palette_img, dither=dither_mode)

    out_small = quantized.convert("RGB").convert("RGBA")
    out_small.putalpha(alpha)

    # 4) Upscale NEAREST back to the original size: fat pixels.
    if out_small.size != (width, height):
        return out_small.resize((width, height), Image.NEAREST)
    return out_small


def _mean_opaque_color(rgba) -> tuple | None:
    """Mean RGB of pixels with alpha >= 128; None when fully transparent."""
    import numpy as np

    arr = np.asarray(rgba, dtype=np.uint8)
    mask = arr[:, :, 3] >= 128
    if not mask.any():
        return None
    mean = arr[:, :, :3][mask].mean(axis=0)
    return tuple(int(round(c)) for c in mean)
