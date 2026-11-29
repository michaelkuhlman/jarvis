"""Draws the Jarvis arc-reactor icon (original artwork) and writes jarvis.ico + jarvis.png."""
import math
import os

from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
S = 1024  # draw big, downsample for crisp edges
C = S / 2
CYAN = (79, 216, 255)
HI = (174, 241, 255)


def ring(d, r, w, color):
    d.ellipse([C - r, C - r, C + r, C + r], outline=color, width=w)


def arc(d, r, w, a0, a1, color):
    d.arc([C - r, C - r, C + r, C + r], a0, a1, fill=color, width=w)


base = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(base)
# dark disc with a subtle edge
d.ellipse([C - 500, C - 500, C + 500, C + 500], fill=(4, 14, 26, 255))
ring(d, 500, 10, (30, 90, 120, 255))

glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
g = ImageDraw.Draw(glow)
# tick ring
for i in range(60):
    a = i / 60 * 2 * math.pi
    long = i % 5 == 0
    r1, r0 = 455, 455 - (46 if long else 22)
    g.line([C + math.cos(a) * r0, C + math.sin(a) * r0, C + math.cos(a) * r1, C + math.sin(a) * r1],
           fill=CYAN + (255 if long else 150,), width=12 if long else 7)
# segmented arcs
for a0, a1 in ((-80, -10), (10, 80), (100, 170), (190, 260)):
    arc(g, 385, 34, a0, a1, CYAN + (255,))
# coil segments
for i in range(10):
    a0 = i * 36 + 4
    a1 = (i + 1) * 36 - 4
    for r in range(205, 300, 6):
        arc(g, r, 7, a0, a1, CYAN + (int(110 + (r - 205) * 0.9),))
    arc(g, 300, 9, a0, a1, HI + (255,))
    arc(g, 205, 9, a0, a1, HI + (255,))
# inner ring + core
ring(g, 178, 22, HI + (255,))
for r, a in ((150, 70), (125, 130), (100, 200), (72, 255)):
    g.ellipse([C - r, C - r, C + r, C + r], fill=(200, 248, 255, a))
g.ellipse([C - 46, C - 46, C + 46, C + 46], fill=(255, 255, 255, 255))

blur = glow.filter(ImageFilter.GaussianBlur(28))
img = Image.alpha_composite(base, blur)
img = Image.alpha_composite(img, glow)

png = img.resize((256, 256), Image.LANCZOS)
# phone home-screen icons: opaque square (iOS fills transparency with black anyway)
REMOTE = os.path.join(os.path.dirname(HERE), "app", "remote")
os.makedirs(REMOTE, exist_ok=True)
for size in (512, 192, 180):
    sq = Image.new("RGBA", (S, S), (2, 6, 12, 255))
    inner = img.resize((int(S * 0.84), int(S * 0.84)), Image.LANCZOS)
    sq.alpha_composite(inner, (int(S * 0.08), int(S * 0.08)))
    sq.convert("RGB").resize((size, size), Image.LANCZOS).save(os.path.join(REMOTE, f"icon-{size}.png"))
png.save(os.path.join(HERE, "jarvis.png"))
png.save(os.path.join(HERE, "jarvis.ico"), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("ok")
