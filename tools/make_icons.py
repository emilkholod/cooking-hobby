#!/usr/bin/env python3
"""Draw the site icons (a plate on a green square) as PNG and SVG, stdlib only.

Usage: python3 tools/make_icons.py  — writes icons/*.png and icons/icon.svg.
"""

import math
import struct
import zlib
from pathlib import Path

ICONS = Path(__file__).resolve().parent.parent / 'icons'
GREEN = (47, 111, 62)
WHITE = (255, 255, 255)
RIM = (214, 230, 218)


def pixel(x: float, y: float, size: int) -> tuple[int, int, int]:
    """Colour of one pixel: green background, white plate with a pale rim."""
    c = size / 2
    r = math.hypot(x - c, y - c) / size
    if r < 0.30:
        return WHITE
    if r < 0.34:
        return RIM
    if r < 0.38:
        return WHITE
    return GREEN


def png(size: int) -> bytes:
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            row.extend(pixel(x + 0.5, y + 0.5, size))
        rows.append(bytes(row))
    raw = zlib.compress(b''.join(rows), 9)

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))

    header = struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', raw) + chunk(b'IEND', b'')


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" rx="18" fill="#2f6f3e"/>
<circle cx="50" cy="50" r="38" fill="#ffffff"/>
<circle cx="50" cy="50" r="32" fill="none" stroke="#d6e6da" stroke-width="4"/>
</svg>
"""


def main() -> None:
    ICONS.mkdir(exist_ok=True)
    for name, size in (('apple-touch-icon.png', 180), ('icon-192.png', 192), ('icon-512.png', 512)):
        (ICONS / name).write_bytes(png(size))
    (ICONS / 'icon.svg').write_text(SVG, encoding='utf-8')
    print('icons written to', ICONS)


if __name__ == '__main__':
    main()
