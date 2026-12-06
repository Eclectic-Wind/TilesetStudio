"""Pixel-art line-art guide matching Tileset Studio's isometric projection (js/proj.js).

The app's tilt is the camera elevation t, not the line angle: canvas = (ox + X - Y, oy + sin(t)(X + Y) - Z),
so a 32 px world tile is a 64 x 64*sin(t) diamond. Tilt 30 gives the clean 2:1 (26.565 deg line) look.

    python tools/iso-guide.py <tilt> [size] [out_dir]
"""
import math, struct, sys, zlib

tilt = float(sys.argv[1]) if len(sys.argv) > 1 else 26
S = int(sys.argv[2]) if len(sys.argv) > 2 else 1024
out = sys.argv[3] if len(sys.argv) > 3 else "assets/guidelines"
k = round(math.sin(math.radians(tilt)) * 1e12) / 1e12   # same rounding as the app
OX, OY = round(S / 2), 0                                 # Proj.defaultOrigin
TILE, MAJOR = 32, 4

VERT, MINOR, MAJ, AXIS = (200, 205, 220, 255), (150, 185, 230, 255), (60, 110, 200, 255), (230, 70, 70, 255)

def build(bg):
    px = bytearray(bytes(bg) * (S * S))
    def put(x, y, c):
        if 0 <= x < S and 0 <= y < S: px[(y * S + x) * 4:(y * S + x) * 4 + 4] = bytes(c)
    for x in range(0, S, TILE):                          # height guides through the tile corners
        if (x - OX) % TILE == 0:
            for y in range(0, S, 2): put(x, y, VERT)
    for x in range(S):
        u = x + 0.5 - OX                                 # X - Y at this column's centre
        # line X = c (Y varies): y = k(2c - u);  line Y = c: y = k(2c + u).  c = n * TILE.
        for sign in (-1, 1):
            n0 = math.floor((sign * u) / (2 * TILE)) - 1
            n = n0
            while True:
                y = math.floor(k * (2 * n * TILE - sign * u) + 1e-9)
                if y >= S: break
                if y >= 0:
                    put(x, y, MAJ if n % MAJOR == 0 else MINOR)
                n += 1
    for y in range(0, S, 2): put(OX - 1, y, AXIS); put(OX, y, AXIS)
    return px

def png(path, px):
    raw = b"".join(b"\x00" + bytes(px[y * S * 4:(y + 1) * S * 4]) for y in range(S))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", S, S, 8, 6, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw, 9)) + ch(b"IEND", b""))

name = f"{out}/iso-tilt{tilt:g}-guide-{S}"
png(name + ".png", build((255, 255, 255, 255)))
png(name + "-transparent.png", build((0, 0, 0, 0)))
print(name, "k =", k, "diamond = 64 x", round(64 * k, 2))
