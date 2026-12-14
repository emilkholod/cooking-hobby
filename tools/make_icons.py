#!/usr/bin/env python3
"""Draw the site icons (a white fork and knife on a green square) as PNG and SVG, stdlib only.

Usage: python3 tools/make_icons.py  — writes icons/*.png and icons/icon.svg.

The shapes are described once, in a 100 × 100 box, and both the SVG and the
PNG rasteriser read that description, so the two can never drift apart. The
drawing stays inside a circle of radius 40 around the centre, the safe zone of
a maskable icon, so Android and iOS can crop the corners freely.
"""

import struct
import zlib
from pathlib import Path
from typing import NamedTuple

ICONS = Path(__file__).resolve().parent.parent / 'icons'
GREEN = (47, 111, 62)
WHITE = (255, 255, 255)
SUPERSAMPLE = 4  # samples per pixel side, for smooth edges


class Box(NamedTuple):
    """A rectangle with rounded corners, in 100 × 100 icon units."""

    x: float
    y: float
    w: float
    h: float
    r: float


class Blade(NamedTuple):
    """A knife blade: straight spine on the left, a quarter-ellipse tip on the right."""

    x: float  # spine
    top: float  # tip of the blade
    shoulder: float  # where the curve meets the straight edge
    bottom: float
    w: float


FORK = [
    Box(30, 20, 3, 22, 1.5),  # tines
    Box(36.5, 20, 3, 22, 1.5),
    Box(43, 20, 3, 22, 1.5),
    Box(30, 38, 16, 9, 4),  # bridge under the tines
    Box(35.5, 44, 5, 8, 2),  # neck
    Box(35, 46, 6, 34, 3),  # handle
]
KNIFE_BLADE = Blade(59.5, 18, 32, 53, 7.5)
KNIFE_HANDLE = Box(59, 51, 8, 29, 3.5)
BOXES = FORK + [KNIFE_HANDLE]


def in_box(px: float, py: float, b: Box) -> bool:
    """Whether a point lies inside a rounded rectangle."""
    if not (b.x <= px <= b.x + b.w and b.y <= py <= b.y + b.h):
        return False
    cx = min(max(px, b.x + b.r), b.x + b.w - b.r)
    cy = min(max(py, b.y + b.r), b.y + b.h - b.r)
    return (px - cx) ** 2 + (py - cy) ** 2 <= b.r ** 2


def in_blade(px: float, py: float, b: Blade) -> bool:
    """Whether a point lies inside the blade: a rectangle under a quarter ellipse."""
    if not (b.x <= px <= b.x + b.w and b.top <= py <= b.bottom):
        return False
    if py >= b.shoulder:
        return True
    return ((px - b.x) / b.w) ** 2 + ((py - b.shoulder) / (b.shoulder - b.top)) ** 2 <= 1


def inked(px: float, py: float) -> bool:
    return in_blade(px, py, KNIFE_BLADE) or any(in_box(px, py, b) for b in BOXES)


def png(size: int) -> bytes:
    """Rasterise the icon at the given size; edge pixels blend by coverage."""
    step = 100 / size / SUPERSAMPLE
    total = SUPERSAMPLE * SUPERSAMPLE
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            hits = 0
            for sy in range(SUPERSAMPLE):
                for sx in range(SUPERSAMPLE):
                    px = (x * SUPERSAMPLE + sx + 0.5) * step
                    py = (y * SUPERSAMPLE + sy + 0.5) * step
                    hits += inked(px, py)
            a = hits / total
            row.extend(round(g + (w - g) * a) for g, w in zip(GREEN, WHITE))
        rows.append(bytes(row))
    raw = zlib.compress(b''.join(rows), 9)

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))

    header = struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', raw) + chunk(b'IEND', b'')


def svg() -> str:
    """The same drawing as SVG, used as the browser tab icon."""
    b = KNIFE_BLADE
    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
        '<rect width="100" height="100" rx="18" fill="#2f6f3e"/>',
        '<g fill="#ffffff">',
    ]
    for box in BOXES:
        parts.append(f'<rect x="{box.x:g}" y="{box.y:g}" width="{box.w:g}" height="{box.h:g}" rx="{box.r:g}"/>')
    parts.append(
        f'<path d="M{b.x:g} {b.bottom:g}V{b.top:g}'
        f'A{b.w:g} {b.shoulder - b.top:g} 0 0 1 {b.x + b.w:g} {b.shoulder:g}V{b.bottom:g}Z"/>'
    )
    parts += ['</g>', '</svg>', '']
    return '\n'.join(parts)


def main() -> None:
    ICONS.mkdir(exist_ok=True)
    for name, size in (('apple-touch-icon.png', 180), ('icon-192.png', 192), ('icon-512.png', 512)):
        (ICONS / name).write_bytes(png(size))
    (ICONS / 'icon.svg').write_text(svg(), encoding='utf-8')
    print('icons written to', ICONS)


if __name__ == '__main__':
    main()
