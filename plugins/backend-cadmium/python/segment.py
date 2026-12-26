# Copyright 2026 Latent Space Labs. Apache-2.0; see ../LICENSE and ../NOTICE.
# Adapted from Cadmium's segment/tiled.rs and segmentation/trapped_ball for
# one CPU tile at a time, global connected components and 16-bit region IDs.
import cv2
import numpy as np
from PIL import Image, ImageChops, ImageOps


def ink_layer(image):
    alpha = image.getchannel('A')
    if alpha.getextrema()[0] == 255:
        # Recover the original stroke coverage from a line flattened onto white.
        r, g, b, _ = image.split()
        white = ImageChops.darker(ImageChops.darker(r, g), b)
        alpha = ImageOps.invert(white)
        divisor = np.maximum(np.asarray(alpha), 1)
        channels = []
        for pixels in (r, g, b):
            strength = np.asarray(ImageChops.subtract(pixels, white), dtype=np.uint16)
            channels.append(Image.fromarray((strength * 255 // divisor).astype(np.uint8)))
        image.paste(Image.merge('RGBA', (*channels, alpha)))
    alpha = alpha.point([0 if i < 12 else i for i in range(256)])
    if not alpha.getbbox():
        raise SystemExit(7)
    image.putalpha(alpha)
    return np.asarray(alpha)


def crop(alpha):
    x, y, w, h = cv2.boundingRect(alpha)
    height, width = alpha.shape
    top, left = (y - 11 if y > 10 else y), (x - 11 if x > 10 else x)
    bottom = y + h + (11 if y + h < height - 10 else 0)
    right = x + w + (11 if x + w < width - 10 else 0)
    return np.s_[top:bottom, left:right]


def binarize(alpha):
    return cv2.adaptiveThreshold(255 - alpha, 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY, 51, 2)


def close_gaps(session, alpha, space):
    # The upstream overlap-tile window selects only the central 256 pixels.
    # At the outer edge the first 128 pixels replicate, the rest pad with 0.
    padded = np.pad(alpha, 128, mode='edge')
    padded[:2, :] = padded[-2:, :] = 255
    padded[:, :2] = padded[:, -2:] = 255
    height, width = alpha.shape
    rows, cols = range(0, height, 256), range(0, width, 256)
    total = len(rows) * len(cols)
    tile = np.empty((512, 512), np.uint8)
    for i, y in enumerate(rows):
        for j, x in enumerate(cols):
            block = padded[y:y + 512, x:x + 512]
            tile.fill(0)
            tile[:block.shape[0], :block.shape[1]] = block
            udf, = session.run(['udf_normalized'], {'tiles': tile[None, None].astype(np.float32) / 255})
            boundary = binarize(tile)
            boundary[udf[0, 0] * 10 < 1] = 0
            dest = space[y:y + 256, x:x + 256]
            dest[:] = boundary[128:128 + dest.shape[0], 128:128 + dest.shape[1]]
            print('tile', i * len(cols) + j + 1, total)


def trapped_ball(space):
    # The 4-connected components of the eroded space are all possible ball
    # floods for this radius. Dilate their IDs back together, not one full
    # image per seed. Reserve 0 for ink until thinning has assigned every pixel.
    labels = np.zeros(space.shape, np.uint16)
    count = 0
    cross = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))
    for radius in (2, 1, 0):
        ball = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (radius * 2 + 1,) * 2)
        n, regions = cv2.connectedComponents(cv2.erode(space, ball) if radius else space, connectivity=4)
        if n == 1:
            continue
        if radius:
            regions = cv2.dilate(regions.astype(np.float32), ball).astype(np.int32)
            regions[space == 0] = 0
        areas = np.bincount(regions.ravel(), minlength=n)
        areas[0] = 0
        keep = areas >= 10
        if radius == 2:
            keep &= areas == areas.max()
        elif count:
            # Thin slivers at the edges of larger floods aren't new regions.
            touching = np.unique(regions[cv2.dilate(labels, cross) != 0])
            keep[touching[areas[touching] < 100]] = False
        size = int(keep.sum())
        if count + size > 512:
            raise SystemExit(8)
        lookup = np.zeros(n, np.uint16)
        lookup[keep] = np.arange(count + 1, count + size + 1)
        labels += lookup[regions]
        count += size
        space[labels != 0] = 0
    if not count:
        raise SystemExit(7)
    # Extend colors underneath the strokes; the original line layer is overlaid
    # after matching. Morphological growth can't change already filled pixels.
    empty = labels == 0
    while empty.any():
        grown = cv2.dilate(labels, cross)
        np.copyto(labels, grown, where=empty)
        empty = labels == 0
    labels -= 1
    return labels, count


def segment(image, gap):
    alpha = ink_layer(image)
    bounds = crop(alpha)
    space = binarize(alpha)
    if gap is not None:
        close_gaps(gap, alpha[bounds], space[bounds])
    ink = space == 0
    labels, count = trapped_ball(space)
    return labels, count, ink, bounds


def reference_colors(image, labels, count, ink):
    # Ignore the line itself. A mostly transparent region is a transparent
    # swatch, not the hidden RGB beneath its alpha. Compute modes in one pass
    # over (id, packed RGB) rather than rescanning the image for each label.
    rgba = np.asarray(image)
    inside = ~ink
    totals = np.bincount(labels[inside], minlength=count)
    inside &= rgba[:, :, 3] != 0
    ids = labels[inside]
    visible = np.bincount(ids, minlength=count)
    if not np.any(visible * 2 >= np.maximum(totals, 1)):
        raise SystemExit(9)
    keys = ids.astype(np.uint64) << 24
    for i in range(3):
        keys |= rgba[:, :, i][inside].astype(np.uint64) << (16 - 8 * i)
    keys, frequencies = np.unique(keys, return_counts=True)
    groups = keys >> 24
    starts = np.flatnonzero(np.diff(groups, prepend=np.uint64(512)))
    colors = np.zeros((count, 4), np.uint8)
    for start, stop in zip(starts, [*starts[1:], len(keys)]):
        slot = int(groups[start])
        if visible[slot] * 2 >= totals[slot]:
            rgb = int(keys[start + frequencies[start:stop].argmax()])
            colors[slot] = (rgb >> 16 & 255, rgb >> 8 & 255, rgb & 255, 255)
    return colors


def render(line, labels, ink, colors, corrections, frame):
    for point in corrections:
        if point['index'] != frame:
            continue
        x = min(int(point['x'] * line.width), line.width - 1)
        y = min(int(point['y'] * line.height), line.height - 1)
        if ink[y, x]:
            raise SystemExit(10)
        colors[labels[y, x]] = (*bytes.fromhex(point['color'][1:]), 255)
    return Image.alpha_composite(Image.fromarray(colors[labels]), line)
