"""Draws the app icons (a green "yes" tile and a red "no" tile on dark).

Needs Pillow:  pip install pillow
Run from anywhere:  python tools/make_icons.py
"""
import os
import sys

# Pillow lives in the per-user site-packages on the machine this was built on.
_extra = os.environ.get("TB_SITE_PACKAGES")
if _extra:
    sys.path.append(_extra)

from PIL import Image, ImageDraw  # noqa: E402

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
BG = (18, 18, 18, 255)
YES = (29, 185, 84, 255)
YES_INK = (6, 33, 15, 255)
NO = (179, 38, 30, 255)
WHITE = (255, 255, 255, 255)


def draw(size, pad_ratio):
    scale = 4  # draw big, shrink for smooth edges
    s = size * scale
    img = Image.new("RGBA", (s, s), BG)
    d = ImageDraw.Draw(img)
    pad = int(s * pad_ratio)
    gap = int(s * 0.05)
    tile_w = (s - 2 * pad - gap) // 2
    top = pad + int((s - 2 * pad) * 0.14)
    bottom = s - pad - int((s - 2 * pad) * 0.14)
    radius = int(tile_w * 0.26)
    left = (pad, top, pad + tile_w, bottom)
    right = (pad + tile_w + gap, top, pad + 2 * tile_w + gap, bottom)
    d.rounded_rectangle(left, radius=radius, fill=YES)
    d.rounded_rectangle(right, radius=radius, fill=NO)

    stroke = max(4, int(tile_w * 0.14))
    # check mark
    cx, cy = (left[0] + left[2]) / 2, (left[1] + left[3]) / 2
    u = tile_w * 0.26
    pts = [(cx - u, cy), (cx - u * 0.3, cy + u * 0.7), (cx + u, cy - u * 0.7)]
    d.line(pts, fill=YES_INK, width=stroke, joint="curve")
    for p in pts:
        d.ellipse((p[0] - stroke / 2, p[1] - stroke / 2, p[0] + stroke / 2, p[1] + stroke / 2), fill=YES_INK)
    # cross
    cx, cy = (right[0] + right[2]) / 2, (right[1] + right[3]) / 2
    u = tile_w * 0.22
    for a, b in (((cx - u, cy - u), (cx + u, cy + u)), ((cx + u, cy - u), (cx - u, cy + u))):
        d.line([a, b], fill=WHITE, width=stroke)
        for p in (a, b):
            d.ellipse((p[0] - stroke / 2, p[1] - stroke / 2, p[0] + stroke / 2, p[1] + stroke / 2), fill=WHITE)
    return img.resize((size, size), Image.LANCZOS).convert("RGB")


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, size, pad in (
        ("icon-180.png", 180, 0.12),
        ("icon-192.png", 192, 0.12),
        ("icon-512.png", 512, 0.12),
        ("icon-512-maskable.png", 512, 0.20),  # extra margin: launchers crop maskable icons
    ):
        draw(size, pad).save(os.path.join(OUT, name), optimize=True)
        print("wrote", name)


if __name__ == "__main__":
    main()
