# Copyright 2026 Latent Space Labs. Apache-2.0; see ../LICENSE and ../NOTICE.
# CPU adaptation of serving/onnx/export_ant_v2.py::build_feed and the Cadmium
# sidecar tokenizer. Stock VTracer traces a lossless segment-color encoding
# instead of requiring the CUDA pipeline's Linux-only 'seg' extension wheel.
import re
from xml.etree import ElementTree

import cv2
import numpy as np
import vtracer


TRACER = vtracer.Config(
    clustering='color-cluster', hierarchical='cutout', mode='spline',
    filter_speckle=0, color_precision=8, layer_difference=0, corner_threshold=60,
    length_threshold=4.0, max_iterations=10, splice_threshold=10,
    simplify=2.0, path_precision=0, optimize=0,
)
# Separate neighboring labels by at least 32 in one channel so that the
# color-cluster mode cannot merge two distinct segments during tracing.
CODES = np.array([[(i >> 6) * 32, (i >> 3 & 7) * 32, (i & 7) * 32, 255] for i in range(512)], np.uint8)
SLOTS = {bytes(code[:3]).hex(): slot for slot, code in enumerate(CODES)}


def vectorize(labels, count):
    h, w = labels.shape
    svg = TRACER.convert_pixels(CODES[labels].tobytes(), w, h)
    paths = [[] for _ in range(count)]
    for path in ElementTree.fromstring(svg):
        slot = SLOTS[path.attrib['fill'][1:].lower()]
        # Clusters belonging to the same segment (e.g. an island after
        # resizing) share one command stream, including all of their holes.
        commands = paths[slot]
        px = py = 0
        for op, values in re.findall(r'([A-Za-z])([^A-Za-z]*)', path.attrib['d']):
            if op == 'Z':
                continue
            coords = [float(x) for x in re.findall(r'-?\d+(?:\.\d+)?', values)]
            if op == 'M':
                commands.append([*coords, 0, 0, 0, 0])
            elif op == 'C':
                commands.append(coords)
            elif op == 'L':
                # Encode a straight edge as the equivalent cubic Bézier.
                x, y = coords
                commands.append([(2 * px + x) / 3, (2 * py + y) / 3, (px + 2 * x) / 3, (py + 2 * y) / 3, x, y])
            else:
                raise ValueError('Unexpected spline command')
            px, py = coords[-2:]
    result = []
    scale = np.array([w, h] * 3, np.float32)
    for commands in paths:
        if not commands:
            raise SystemExit(8)
        if len(commands) > 256:
            commands = [commands[i * len(commands) // 256] for i in range(256)]
        result.append(np.asarray(commands, np.float32) / scale)
    return result


def pack(paths):
    # Greedily share each row across consecutive segments, masking out any
    # attention across their boundaries. The graph scatters commands to slots.
    lengths = np.array([len(path) for path in paths], np.int64)
    width = int(lengths.max())
    row = pos = 0
    offsets = []
    for size in lengths:
        if pos + size > width:
            row, pos = row + 1, 0
        offsets.append((row, slice(pos, pos + size)))
        pos += size
    packed = np.full((row + 1, width, 6), -100, np.float32)
    attention = np.zeros((row + 1, width, width), bool)
    for path, (i, run) in zip(paths, offsets):
        packed[i, run] = path
        attention[i, run, run] = True
    return {
        'svg_packed_nopad': packed,
        'svg_attn_nopad': attention,
        'svg_flat_idx': np.flatnonzero(packed[:, :, 0] != -100).astype(np.int64, copy=False),
        'svg_cmd_slot_idx': np.repeat(np.arange(len(paths), dtype=np.int64), lengths),
        'svg_slot_counts': lengths.astype(np.float32),
    }


def resized_segments(labels, size, count):
    small = cv2.resize(labels, size, interpolation=cv2.INTER_NEAREST_EXACT)
    areas = np.bincount(small.ravel(), minlength=count)
    # A small eye or highlight can disappear at 1024. Retain one representative
    # pixel so region IDs still correspond to the original full-size image.
    for slot in np.flatnonzero(areas == 0):
        ys, xs = np.nonzero(labels == slot)
        if not len(xs):
            raise SystemExit(8)
        y, x = int(ys.mean() * size[1] / labels.shape[0]), int(xs.mean() * size[0] / labels.shape[1])
        if areas[small[y, x]] < 2:
            raise SystemExit(8)
        areas[small[y, x]] -= 1
        small[y, x] = slot
        areas[slot] = 1
    return small


def tokenize(image, labels, count, bounds):
    crop = labels[bounds]
    h, w = crop.shape
    scale = 1024 / max(w, h)
    width, height = max(1, int(w * scale)), max(1, int(h * scale))
    size = (width, height)
    small = resized_segments(crop, size, count)
    tokens = pack(vectorize(small, count))
    top, left = (1024 - height) // 2, (1024 - width) // 2
    center = np.s_[top:top + height, left:left + width]
    seg = np.full((1024, 1024), -100, np.int32)
    seg[center] = small
    # NEAREST_EXACT downscaling by two selects the odd pixel of each pair.
    tokens['seg_lowres'] = seg[None, None, 1::2, 1::2].astype(np.int64)
    line = np.zeros((1024, 1024, 4), np.uint8)
    pixels = cv2.resize(np.asarray(image)[bounds], size, interpolation=cv2.INTER_NEAREST_EXACT)
    line[center] = cv2.cvtColor(pixels, cv2.COLOR_RGBA2BGRA)
    tokens['line_image'] = np.ascontiguousarray(line.transpose(2, 0, 1)[None], dtype=np.float32)
    background = (line[:, :, 3] == 0) | (line[:, :, :3].min(axis=2) > 0)
    if background.all():
        # Cadmium's CUDA distance-transform sentinel is a vertical ramp.
        sdf = np.broadcast_to(np.linspace(0, 1, 1024, dtype=np.float32)[:, None], background.shape).copy()
    else:
        sdf = cv2.distanceTransform(background.astype(np.uint8), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
        maximum = sdf.max()
        if not maximum:
            raise SystemExit(7)
        sdf /= maximum
    tokens['sdf'] = sdf[None, None]
    return tokens


def match(session, reference, target, colors):
    # Equal RGBA swatches share a palette ID, assigned in first-seen order.
    palette = {}
    ids = [palette.setdefault(tuple(c), len(palette)) for c in colors]
    size = len(target['svg_slot_counts'])
    length = len(colors) + size
    feed = {f'{side}_{key}': array for side, tokens in [('ref', reference), ('target', target)] for key, array in tokens.items()}
    feed.update(
        ref_colors=colors[None].astype(np.int64),
        ref_color_ids=np.array([ids], dtype=np.int64),
        target_colors=np.full((1, size, 4), -100, np.int64),
        target_color_ids=np.full((1, size), -100, np.int64),
        packed_gather_idx=np.arange(length, dtype=np.int64),
        packed_attn_mask=np.ones((1, length), bool),
    )
    logits, = session.run(['packed_logits'], feed)
    if logits.shape != (1, length, 512) or not np.isfinite(logits).all():
        raise ValueError('Invalid Cadmium logits')
    # Only swatches present on the active reference can be assigned.
    best = logits[0, len(colors):, :len(palette)].argmax(axis=1)
    return np.asarray(list(palette), dtype=np.uint8)[best]
