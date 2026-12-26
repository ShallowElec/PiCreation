# Copyright 2025 Tomoyuki Suzuki. Licensed under Apache-2.0; see ../LICENSE.
# Adapted from CyberAgentAILab/LayerD@21aef937a0371614adb4d961f52d02409cb8ecc7,
# src/layerd/models/{layerd,helpers}.py. Work on local component windows, not one
# full-canvas mask per letter, and bound the palette search's scratch space.
import math

import cv2
import numpy as np


def components(mask, border):
    height, width = mask.shape
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
    for label in range(1, count):
        x, y, w, h, area = map(int, stats[label])
        pad = border(area)
        box = (slice(max(0, y - pad), min(height, y + h + pad)), slice(max(0, x - pad), min(width, x + w + pad)))
        yield box, labels[box] == label, area


def palette(rgb, mask, limit, min_flat):
    """A few colours explaining 99% of the flat pixels and 85% of the whole region."""
    area = mask.sum()
    flat = mask & (cv2.Sobel(rgb, cv2.CV_16S, 1, 0) == 0).all(axis=-1)
    flat &= (cv2.Sobel(rgb, cv2.CV_16S, 0, 1) == 0).all(axis=-1)
    if flat.sum() <= min_flat * area:
        return []
    # Count a whole RGB triple as one value, rather than sorting three channels per pixel.
    colors, counts = np.unique(rgb[flat].view('V3'), return_counts=True)
    if len(colors) > 1000:
        return []
    order = counts.argsort()[::-1]
    size = np.searchsorted(counts[order].cumsum(), counts.sum() * 0.99) + 1
    if size > limit:
        return []
    colors = colors[order[:size]].view(np.uint8).reshape(-1, 3)
    pixels = rgb[mask]
    if sum(np.count_nonzero((pixels == c).all(axis=-1)) for c in colors) < 0.85 * area:
        return []
    return colors


def flat_foregrounds(image, hard, kernel):
    """Find the flat parts of each letter or shape that belong predominantly to it."""
    for box, cc, area in components(hard, lambda _: max(kernel.shape) + 1):
        rgb = image[box]
        accepted = []
        for color in palette(rgb, cc, 2, 0.2):
            matches = (rgb == color).all(axis=-1)
            count, labels, stats, _ = cv2.connectedComponentsWithStats(matches.astype(np.uint8))
            overlap = np.bincount(labels[cc], minlength=count) > stats[:, cv2.CC_STAT_AREA] * 0.5
            overlap[0] = False
            if overlap.any():
                accepted.append((color, overlap[labels]))
        if not accepted:
            continue
        side = max(1, int(math.sqrt(area) * 0.1))
        inner = cv2.erode(cc.astype(np.uint8), np.ones((side, side), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
        yield box, cc, inner.astype(bool), accepted


def dilate(mask, kernel):
    return cv2.dilate(mask.astype(np.uint8), kernel).astype(bool)


def removal_mask(image, hard, kernel):
    remove = hard.copy()
    for box, cc, inner, colors in flat_foregrounds(image, hard, kernel):
        remove[box][cc] = inner[cc]
        for _, match in colors:
            remove[box] |= match
    return dilate(remove, kernel)


def refine_background(bg, removed):
    """Snap a LaMa-filled flat region back to the palette of its immediate surroundings."""
    def border(area):
        return max(5, int(math.sqrt(area) * 0.2))

    for box, cc, area in components(removed, border):
        side = border(area)
        outer = dilate(cc, np.ones((side, side), np.uint8)) & ~cc
        if not outer.any():
            continue
        colors = palette(bg[box], outer, 10, 0.0)
        if not len(colors):
            continue
        if len(colors) == 1:
            bg[box][cc] = colors[0]
            continue
        lab = cv2.cvtColor(colors[None], cv2.COLOR_RGB2LAB).astype(np.float32)
        pixels = bg[box][cc]
        for start in range(0, len(pixels), 65536):
            part = pixels[start:start + 65536]
            distance = cv2.cvtColor(part[:, None], cv2.COLOR_RGB2LAB) - lab
            distance[:, :, 0] *= 2
            part[:] = colors[np.argmin((distance * distance).sum(axis=2), axis=1)]
        bg[box][cc] = pixels


def foreground(image, bg, alpha, hard, kernel):
    # Unblend only mixed pixels. LayerD treats anything above 0.95 as a pure foreground colour.
    rgb = image.copy()
    mixed = (alpha > 0) & (alpha < 0.95)
    opacity = alpha[mixed, None]
    rgb[mixed] = np.clip((image[mixed] - bg[mixed] * (1 - opacity)) / opacity, 0, 255).astype(np.uint8)
    for box, cc, inner, colors in flat_foregrounds(image, hard, kernel):
        # Refine antialiased edges by projecting the original colour onto the background-to-swatch line.
        # Do not recolour the boundary where multiple swatches would explain the same pixel.
        edge = ((alpha[box] == 0) | (cc & ~inner))
        estimates = []
        overlaps = np.zeros_like(cc, dtype=np.uint8)
        for color, match in colors:
            at = edge & dilate(match, kernel)
            back = bg[box][at].astype(np.float32)
            delta = color - back
            denominator = (delta * delta).sum(axis=1)
            numerator = (delta * (image[box][at] - back)).sum(axis=1)
            values = np.divide(numerator, denominator, out=np.zeros_like(numerator), where=denominator > 0)
            estimated = np.zeros_like(cc, dtype=np.float32)
            estimated[at] = values.clip(0, 1)
            overlaps += estimated > 0
            estimates.append((color, estimated))
        for color, estimated in estimates:
            apply = (overlaps == 1) & (estimated > 0)
            alpha[box][apply] = np.maximum(alpha[box][apply], estimated[apply])
            rgb[box][apply] = color
    return rgb
