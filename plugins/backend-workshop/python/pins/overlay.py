"""Render only the visible pins, in the full-resolution frame's coordinate system."""

import math

import cv2
import numpy as np
from PIL import Image, ImageDraw


COLORS = ('#fff0be', '#7addff', '#ffa896', '#9de9a6', '#dbacff', '#ff9ac6', '#73e8db', '#ffbd73')


def clockwise(points):
    # Screen y increases downwards. All four turns must agree, not only the signed area.
    edges = [(u - x, v - y) for (x, y), (u, v) in zip(points, points[1:] + points[:1])]
    return all(x * v > y * u for (x, y), (u, v) in zip(edges, edges[1:] + edges[:1]))


def texture(image, opacity):
    rgba = image.convert('RGBA')
    if opacity < 1:
        rgba.putalpha(rgba.getchannel('A').point(lambda alpha: round(alpha * opacity)))
    # Interpolate premultiplied colour, or even fully transparent texels tint the edges.
    return rgba.convert('RGBa')


def composite(rgb, pins, spec, sticker=None):
    h, w = rgb.shape[:2]
    if spec['mode'] == 'points':
        radius = max(3, round(min(w, h) * 0.009))
        alpha = round(255 * spec['opacity'])
        for i, (x, y, visible) in enumerate(pins):
            if not visible:
                continue
            cx, cy = round(x * (w - 1)), round(y * (h - 1))
            left, top = max(0, cx - radius), max(0, cy - radius)
            area = rgb[top:cy + radius + 1, left:cx + radius + 1]
            marker = Image.fromarray(area)
            ImageDraw.Draw(marker, 'RGBA').circle((cx - left, cy - top), radius, fill=COLORS[i] + f'{alpha:02x}',
                                                  outline=(24, 24, 24, alpha), width=max(1, radius // 4))
            area[:] = np.asarray(marker)
        return rgb

    if not all(visible for _, _, visible in pins):
        return rgb
    corners = [(x * w, y * h) for x, y, _ in pins]
    if spec['mode'] == 'stamp':
        x, y = corners[0]
        dx = max(0.5, w * spec['size'] / 2)
        dy = max(0.5, dx * sticker.height / sticker.width)
        corners = [(x - dx, y - dy), (x + dx, y - dy), (x + dx, y + dy), (x - dx, y + dy)]
    elif not clockwise(corners):
        return rgb

    # Clip the destination, not the texture. Even a very tall stamp needs at most one frame of space.
    xs, ys = zip(*corners)
    left, top = max(0, math.floor(min(xs))), max(0, math.floor(min(ys)))
    right, bottom = min(w, math.ceil(max(xs))), min(h, math.ceil(max(ys)))
    quad = np.float32([(x - left, y - top) for x, y in corners])
    sw, sh = sticker.size
    inverse = cv2.getPerspectiveTransform(quad, np.float32([(0, 0), (sw, 0), (sw, sh), (0, sh)]))
    if not inverse[2, 2] or not np.isfinite(inverse).all():
        return rgb
    layer = sticker.transform((right - left, bottom - top), Image.Transform.PERSPECTIVE,
                              (inverse / inverse[2, 2]).ravel()[:8], Image.Resampling.BILINEAR).convert('RGBA')
    area = rgb[top:bottom, left:right]
    canvas = Image.fromarray(area)
    canvas.paste(layer, (0, 0), layer)
    area[:] = np.asarray(canvas)
    return rgb
