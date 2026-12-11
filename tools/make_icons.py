"""Nerdy Prince project icon generator.  (one shared design, one hue each)

This file is dropped into every project; run it in place and it regenerates
THAT project's icons at the canonical sizes. The project is detected from the
directory it sits in. Deterministic, offline, Pillow only (no external
rasteriser).

Run:  python3 <this-file>
"""
import os, sys, math
from PIL import Image, ImageDraw, ImageFilter

# ---------------------------------------------------------------- palette
SPECS = {
    "aegis":     ("Aegis",                "#6E76F5", "#0C0C24", "shield"),
    "sentinel":  ("Sentinel",             "#FB5B77", "#250A10", "eye"),
    "asg":       ("AntiSanction Guard",   "#2BD9EA", "#04212B", "tunnel"),
    "np2fa":     ("NP 2FA",               "#2FD06B", "#07230F", "lock"),
    "magpie":    ("Magpie",               "#B07CFF", "#1B0A2A", "bird"),
    "gifbridge": ("GIF Bridge",           "#FB8A3C", "#2A1408", "plane"),
    "agy":       ("agy-gateway-profiles",  "#F5B301", "#231A03", "layers"),
    "9router":   ("9Router",              "#F55BA6", "#280A1A", "router"),
}

# Which directory name belongs to which key, and where that project nests its
# PNGs. Detected from the file location so each copy regenerates its own set.
LAYOUT = {
    "ad-blocker":              ("sentinel",  "icons", [16, 48, 128]),
    "anti-sanction-guard-v3":  ("asg",       "icons", [16, 48, 128]),
    "nerdy-prince-2fa":        ("np2fa",     "icons", [16, 32, 48, 128, 256]),
    "nerdy-prince-magpie":     ("magpie",    "icons", [16, 32, 48, 128]),
    "nerdy-gif-bridge":        ("gifbridge", "assets/icons", [16, 32, 48, 128]),
    "antigravity-9router":     ("9router",   "assets/icons", [16, 32, 48, 128, 256, 512]),
    "agy-gateway-profiles":    ("agy",       "assets/icons", [16, 32, 48, 128, 256, 512]),
}


def hx(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3))


def tile(S, accent, dark):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(round(S * 0.235)), fill=hx(dark))
    A = hx(accent)
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    cx, cy = int(S * 0.36), int(S * 0.30)
    for i in range(48, 0, -1):
        rad = int(S * 0.62 * i / 48)
        a = int(30 * (i / 48) ** 2)
        gd.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=(A[0], A[1], A[2], a))
    glow = glow.filter(ImageFilter.GaussianBlur(max(1, S * 0.045)))
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img)
    pad = max(1, int(S * 0.035))
    d.arc([pad, pad, S - 1 - pad, S - 1 - pad], 190, 350,
          fill=(255, 255, 255, 26), width=max(1, int(S * 0.012)))
    return img


def glyph(d, S, kind, A, DK):
    f = S
    def P(x, y): return (f * x, f * y)
    def poly(pts, fill): d.polygon([P(x, y) for x, y in pts], fill=fill)
    def line(pts, fill, w): d.line([P(x, y) for x, y in pts], fill=fill,
                                   width=max(1, int(round(w * f))), joint="curve")
    def ell(cx, cy, rx, ry, fill):
        d.ellipse([P(cx - rx, cy - ry), P(cx + rx, cy + ry)], fill=fill)
    def arc(box, a0, a1, fill, w):
        d.arc([P(box[0], box[1]), P(box[2], box[3])], a0, a1, fill=fill,
              width=max(1, int(round(w * f))))

    if kind == "shield":
        poly([(0.50, 0.135), (0.815, 0.240), (0.815, 0.545),
              (0.50, 0.875), (0.185, 0.545), (0.185, 0.240)], A)
        line([(0.350, 0.495), (0.455, 0.610), (0.665, 0.390)], DK, 0.082)
    elif kind == "eye":
        d.chord([P(0.115, 0.290), P(0.885, 0.745)], 180, 360, fill=A)
        d.chord([P(0.115, 0.270), P(0.885, 0.725)], 0, 180, fill=A)
        ell(0.5, 0.50, 0.150, 0.150, DK)
        ell(0.5, 0.50, 0.080, 0.080, A)
    elif kind == "tunnel":
        arc((0.160, 0.150, 0.840, 0.860), 180, 360, A, 0.10)
        line([(0.160, 0.510), (0.160, 0.860)], A, 0.10)
        line([(0.840, 0.510), (0.840, 0.860)], A, 0.10)
        arc((0.350, 0.345, 0.650, 0.775), 180, 360, DK, 0.09)
        line([(0.350, 0.560), (0.350, 0.860)], DK, 0.09)
        line([(0.650, 0.560), (0.650, 0.860)], DK, 0.09)
        poly([(0.50, 0.515), (0.635, 0.660), (0.555, 0.660),
              (0.555, 0.860), (0.445, 0.860), (0.445, 0.660),
              (0.365, 0.660)], A)
    elif kind == "lock":
        arc((0.315, 0.155, 0.685, 0.575), 180, 360, A, 0.088)
        line([(0.315, 0.365), (0.315, 0.470)], A, 0.088)
        line([(0.685, 0.365), (0.685, 0.470)], A, 0.088)
        d.rounded_rectangle([P(0.205, 0.435), P(0.795, 0.860)],
                            radius=int(round(0.10 * f)), fill=A)
        ell(0.5, 0.630, 0.068, 0.068, DK)
        poly([(0.5, 0.648), (0.454, 0.790), (0.546, 0.790)], DK)
    elif kind == "bird":
        d.chord([P(0.200, 0.315), P(0.745, 0.860)], 0, 360, fill=A)
        d.chord([P(0.500, 0.205), P(0.790, 0.495)], 0, 360, fill=A)
        poly([(0.740, 0.325), (0.900, 0.380), (0.740, 0.435)], A)
        poly([(0.205, 0.470), (0.075, 0.360), (0.120, 0.560), (0.245, 0.610)], A)
        poly([(0.400, 0.460), (0.620, 0.570), (0.400, 0.680)], DK)
    elif kind == "plane":
        poly([(0.855, 0.170), (0.135, 0.480), (0.415, 0.555), (0.490, 0.840)], A)
        poly([(0.415, 0.555), (0.545, 0.445), (0.590, 0.495), (0.490, 0.615)], DK)
        poly([(0.135, 0.480), (0.415, 0.555), (0.360, 0.600)], DK)
    elif kind == "layers":
        ys = [0.305, 0.500, 0.695]
        for y in ys:
            poly([(0.50, y - 0.115), (0.815, y), (0.50, y + 0.115), (0.185, y)], A)
        for y in ys[:2]:
            line([(0.185, y + 0.115), (0.50, y + 0.230), (0.815, y + 0.115)],
                 mix(A, DK, 0.30), 0.020)
    elif kind == "router":
        for a in (45, 135, 225, 315):
            x = 0.5 + 0.290 * math.cos(math.radians(a))
            y = 0.5 + 0.290 * math.sin(math.radians(a))
            line([(0.5, 0.5), (x, y)], A, 0.055)
            ell(x, y, 0.088, 0.088, A)
        ell(0.5, 0.5, 0.135, 0.135, A)
        ell(0.5, 0.5, 0.060, 0.060, DK)


def render(key, size):
    name, accent, dark, kind = SPECS[key]
    img = tile(size, accent, dark)
    d = ImageDraw.Draw(img)
    glyph(d, size, kind, hx(accent), hx(dark))
    return img


def detect_project(start):
    p = os.path.abspath(start)
    while True:
        name = os.path.basename(p)
        if name in LAYOUT:
            return name
        parent = os.path.dirname(p)
        if parent == p:
            return None
        p = parent


if __name__ == "__main__":
    proj = detect_project(os.path.dirname(os.path.abspath(__file__)))
    if not proj:
        print("Could not detect a known project from this file's location.")
        print("Known projects: " + ", ".join(LAYOUT))
        sys.exit(1)
    key, rel, sizes = LAYOUT[proj]
    root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    out = os.path.join(root, rel)
    os.makedirs(out, exist_ok=True)
    for s in sizes:
        render(key, s).save(os.path.join(out, f"icon{s}.png"))
    print(f"{SPECS[key][0]}: wrote {len(sizes)} icons -> {rel}/ ({', '.join(str(x) for x in sizes)})")


# ---------------------------------------------------------------- palette
# Each entry: key -> (display name, accent, tile-dark, glyph)
SPECS = {
    "aegis":     ("Aegis",                "#6E76F5", "#0C0C24", "shield"),
    "sentinel":  ("Sentinel",             "#FB5B77", "#250A10", "eye"),
    "asg":       ("AntiSanction Guard",   "#2BD9EA", "#04212B", "tunnel"),
    "np2fa":     ("NP 2FA",               "#2FD06B", "#07230F", "lock"),
    "magpie":    ("Magpie",               "#B07CFF", "#1B0A2A", "bird"),
    "gifbridge": ("GIF Bridge",           "#FB8A3C", "#2A1408", "plane"),
    "agy":       ("agy-gateway-profiles",  "#F5B301", "#231A03", "layers"),
    "9router":   ("9Router",              "#F55BA6", "#280A1A", "router"),
}


def hx(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3))


def tile(S, accent, dark):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(round(S * 0.235)), fill=hx(dark))
    A = hx(accent)
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    cx, cy = int(S * 0.36), int(S * 0.30)
    for i in range(48, 0, -1):
        rad = int(S * 0.62 * i / 48)
        a = int(30 * (i / 48) ** 2)
        gd.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=(A[0], A[1], A[2], a))
    glow = glow.filter(ImageFilter.GaussianBlur(max(1, S * 0.045)))
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img)
    pad = max(1, int(S * 0.035))
    d.arc([pad, pad, S - 1 - pad, S - 1 - pad], 190, 350,
          fill=(255, 255, 255, 26), width=max(1, int(S * 0.012)))
    return img


def glyph(d, S, kind, A, DK):
    f = S
    def P(x, y): return (f * x, f * y)
    def poly(pts, fill): d.polygon([P(x, y) for x, y in pts], fill=fill)
    def line(pts, fill, w): d.line([P(x, y) for x, y in pts], fill=fill,
                                   width=max(1, int(round(w * f))), joint="curve")
    def ell(cx, cy, rx, ry, fill):
        d.ellipse([P(cx - rx, cy - ry), P(cx + rx, cy + ry)], fill=fill)
    def arc(box, a0, a1, fill, w):
        d.arc([P(box[0], box[1]), P(box[2], box[3])], a0, a1, fill=fill,
              width=max(1, int(round(w * f))))

    if kind == "shield":
        poly([(0.50, 0.135), (0.815, 0.240), (0.815, 0.545),
              (0.50, 0.875), (0.185, 0.545), (0.185, 0.240)], A)
        line([(0.350, 0.495), (0.455, 0.610), (0.665, 0.390)], DK, 0.082)
    elif kind == "eye":
        d.chord([P(0.115, 0.290), P(0.885, 0.745)], 180, 360, fill=A)
        d.chord([P(0.115, 0.270), P(0.885, 0.725)], 0, 180, fill=A)
        ell(0.5, 0.50, 0.150, 0.150, DK)
        ell(0.5, 0.50, 0.080, 0.080, A)
    elif kind == "tunnel":
        arc((0.160, 0.150, 0.840, 0.860), 180, 360, A, 0.10)
        line([(0.160, 0.510), (0.160, 0.860)], A, 0.10)
        line([(0.840, 0.510), (0.840, 0.860)], A, 0.10)
        arc((0.350, 0.345, 0.650, 0.775), 180, 360, DK, 0.09)
        line([(0.350, 0.560), (0.350, 0.860)], DK, 0.09)
        line([(0.650, 0.560), (0.650, 0.860)], DK, 0.09)
        poly([(0.50, 0.515), (0.635, 0.660), (0.555, 0.660),
              (0.555, 0.860), (0.445, 0.860), (0.445, 0.660),
              (0.365, 0.660)], A)
    elif kind == "lock":
        arc((0.315, 0.155, 0.685, 0.575), 180, 360, A, 0.088)
        line([(0.315, 0.365), (0.315, 0.470)], A, 0.088)
        line([(0.685, 0.365), (0.685, 0.470)], A, 0.088)
        d.rounded_rectangle([P(0.205, 0.435), P(0.795, 0.860)],
                            radius=int(round(0.10 * f)), fill=A)
        ell(0.5, 0.630, 0.068, 0.068, DK)
        poly([(0.5, 0.648), (0.454, 0.790), (0.546, 0.790)], DK)
    elif kind == "bird":
        d.chord([P(0.200, 0.315), P(0.745, 0.860)], 0, 360, fill=A)
        d.chord([P(0.500, 0.205), P(0.790, 0.495)], 0, 360, fill=A)
        poly([(0.740, 0.325), (0.900, 0.380), (0.740, 0.435)], A)
        poly([(0.205, 0.470), (0.075, 0.360), (0.120, 0.560), (0.245, 0.610)], A)
        poly([(0.400, 0.460), (0.620, 0.570), (0.400, 0.680)], DK)
    elif kind == "plane":
        poly([(0.855, 0.170), (0.135, 0.480), (0.415, 0.555), (0.490, 0.840)], A)
        poly([(0.415, 0.555), (0.545, 0.445), (0.590, 0.495), (0.490, 0.615)], DK)
        poly([(0.135, 0.480), (0.415, 0.555), (0.360, 0.600)], DK)
    elif kind == "layers":
        ys = [0.305, 0.500, 0.695]
        for y in ys:
            poly([(0.50, y - 0.115), (0.815, y), (0.50, y + 0.115), (0.185, y)], A)
        for y in ys[:2]:
            line([(0.185, y + 0.115), (0.50, y + 0.230), (0.815, y + 0.115)],
                 mix(A, DK, 0.30), 0.020)
    elif kind == "router":
        for a in (45, 135, 225, 315):
            x = 0.5 + 0.290 * math.cos(math.radians(a))
            y = 0.5 + 0.290 * math.sin(math.radians(a))
            line([(0.5, 0.5), (x, y)], A, 0.055)
            ell(x, y, 0.088, 0.088, A)
        ell(0.5, 0.5, 0.135, 0.135, A)
        ell(0.5, 0.5, 0.060, 0.060, DK)


def render(key, size):
    name, accent, dark, kind = SPECS[key]
    img = tile(size, accent, dark)
    d = ImageDraw.Draw(img)
    glyph(d, size, kind, hx(accent), hx(dark))
    return img


if __name__ == "__main__":
    if len(sys.argv) > 1:
        key = sys.argv[1]
        render(key, 512).save(f"/tmp/iconlab/{key}.png")
        print("preview ->", f"/tmp/iconlab/{key}.png")
    else:
        print("Palette:")
        for k, v in SPECS.items():
            print(f"  {k:10s} {v[1]}  {v[0]}")
