"""Whole-body ONNX preprocessing and One-to-All pose conditioning (Apache-2.0).

Adapted from IDEA-Research/DWPose (Copyright (c) OpenMMLab. All rights reserved.)
and ssj9596/One-to-All-Animation. See NOTICE. Work in pixel coordinates so limb
lengths do not depend on the orientation of the output.
"""

from colorsys import hsv_to_rgb
import math

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps


# Parent before child; the order is also the trained pose palette.
BONES = ((1, 2), (1, 5), (2, 3), (3, 4), (5, 6), (6, 7), (1, 8), (8, 9), (9, 10),
         (1, 11), (11, 12), (12, 13), (1, 0), (0, 14), (14, 16), (0, 15), (15, 17))
BODY = [0, 0, 6, 8, 10, 5, 7, 9, 12, 14, 16, 11, 13, 15, 2, 1, 4, 3]
HANDS = ((86, 7), (107, 4))
THRESHOLD = 0.3


def character(path, width, height):
    try:
        with Image.open(path, formats=["PNG", "JPEG", "WEBP"]) as source:
            if max(source.size) > 8192 or source.width * source.height > 4096**2:
                raise SystemExit(2)
            fitted = ImageOps.contain(ImageOps.exif_transpose(source).convert("RGBA"), (width, height))
            image = Image.new("RGB", fitted.size, "white")
            image.paste(fitted, mask=fitted.getchannel("A"))
    except (OSError, Image.DecompressionBombError, ValueError):
        raise SystemExit(2) from None
    # Fit without cropping feet or stretching a character to match the donor.
    dx, dy = width - image.width, height - image.height
    return cv2.copyMakeBorder(np.asarray(image), dy // 2, dy - dy // 2, dx // 2, dx - dx // 2, cv2.BORDER_REPLICATE)


class WholeBody:
    def __init__(self, files):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4
        providers = ["CPUExecutionProvider"]
        self.detector = ort.InferenceSession(files["detector"], options, providers=providers)
        self.pose = ort.InferenceSession(files["pose"], options, providers=providers)
        grids = []
        for stride in (8, 16, 32):
            side = 640 // stride
            y, x = np.mgrid[:side, :side]
            grids.append(np.stack((x, y, np.full_like(x, stride)), axis=-1).reshape(-1, 3))
        self.grid = np.concatenate(grids).astype(np.float32)

    def person(self, bgr):
        height, width = bgr.shape[:2]
        ratio = 640 / max(width, height)
        resized = cv2.resize(bgr, (int(width * ratio), int(height * ratio)))
        padded = np.full((640, 640, 3), 114, np.uint8)
        padded[:resized.shape[0], :resized.shape[1]] = resized
        frame = cv2.dnn.blobFromImage(padded)
        rows = self.detector.run(None, {self.detector.get_inputs()[0].name: frame})[0][0]
        scores = rows[:, 4] * rows[:, 5]  # objectness times the COCO person score
        keep = scores > THRESHOLD
        if not keep.any():
            return None
        grid = self.grid[keep]
        factor = grid[:, 2:] / ratio
        size = np.exp(rows[keep, 2:4]) * factor
        centers = (rows[keep, :2] + grid[:, :2]) * factor
        boxes = np.column_stack((centers - size / 2, size))
        selected = cv2.dnn.NMSBoxes(boxes.tolist(), scores[keep].tolist(), THRESHOLD, 0.45)
        if len(selected) != 1:
            raise ValueError("expected one person")
        return centers[selected[0]], size[selected[0]]

    def __call__(self, frame, reference=False):
        try:
            person = self.person(frame)
        except ValueError:
            raise SystemExit(3 if reference else 4) from None
        if person is None:
            if not reference:
                return None
            # DWPose's whole-frame crop also works for drawings that YOLOX did not label as people.
            size = np.array(frame.shape[1::-1])
            center = size / 2
        else:
            center, size = person
        scale = max(size[0] / 288, size[1] / 384) * 1.25
        transform = np.array([[1 / scale, 0, 144 - center[0] / scale], [0, 1 / scale, 192 - center[1] / scale]])
        crop = cv2.warpAffine(frame, transform, (288, 384))
        rgb = cv2.cvtColor(crop, cv2.COLOR_BGR2RGB).astype(np.float32)
        rgb -= (123.675, 116.28, 103.53)
        rgb /= (58.395, 57.12, 57.375)
        x, y = self.pose.run(None, {self.pose.get_inputs()[0].name: cv2.dnn.blobFromImage(rgb)})
        coords = np.stack((x[0].argmax(-1), y[0].argmax(-1)), axis=-1)
        coords = center + (coords / 2 - (144, 192)) * scale
        scores = np.minimum(x[0].max(-1), y[0].max(-1)).clip(0, 1)
        whole = np.column_stack((coords, scores)).astype(np.float32)
        # COCO-WholeBody: 17 body, six feet, 68 face and 42 hands. Insert the shoulder midpoint.
        result = np.concatenate((whole[BODY], whole[23:]))
        result[1] = (result[2] + result[5]) / 2
        result[1, 2] = min(result[2, 2], result[5, 2])
        return result


def align(reference, poses, width, height):
    """Retarget each articulated segment once per clip, keeping camera and root motion."""
    visible = poses[:, :, 2] >= THRESHOLD
    valid = np.all(visible[:, [1, 8, 11]], axis=1)
    usable = np.flatnonzero(valid)
    if (len(usable) < 0.75 * len(poses) or np.diff(np.r_[-1, usable, len(poses)]).max() > 5
            or not np.all(visible[:, 2:14].any(axis=0))):
        raise SystemExit(4)
    # Bridge short detection gaps only. A lost actor or ambiguous scene is an error, not a frozen video.
    for i in range(poses.shape[1]):
        seen = np.flatnonzero(visible[:, i])
        if len(seen) and len(seen) < len(poses):
            for axis in (0, 1):
                poses[:, i, axis] = np.interp(np.arange(len(poses)), seen, poses[seen, i, axis])
            poses[~valid, i, 2] = np.interp(np.flatnonzero(~valid), seen, poses[seen, i, 2])
    body = poses[:, :, :2]
    ref = reference[:, :2]
    torso = np.linalg.norm(body[:, 1] - body[:, [8, 11]].mean(1), axis=1)
    factor = np.linalg.norm(ref[1] - ref[[8, 11]].mean(0)) / max(1, np.median(torso[valid]))
    moved = np.empty_like(body)
    moved[:, 1] = ref[1] + (body[:, 1] - body[usable[0], 1]) * factor
    ratios = {}
    for parent, child in BONES:
        delta = body[:, child] - body[:, parent]
        lengths = np.linalg.norm(delta[visible[:, child] & visible[:, parent]], axis=1)
        ratio = factor
        if len(lengths) and min(reference[child, 2], reference[parent, 2]) >= THRESHOLD:
            ratio = np.linalg.norm(ref[child] - ref[parent]) / max(1, np.percentile(lengths, 70))
        ratios[child] = np.clip(ratio, factor * 0.5, factor * 1.6)
        moved[:, child] = moved[:, parent] + delta * ratios[child]
    for start, count, anchor in ((18, 68, 0), (86, 21, 7), (107, 21, 4)):
        delta = body[:, start:start + count] - body[:, anchor:anchor + 1]
        moved[:, start:start + count] = moved[:, anchor:anchor + 1] + delta * ratios[anchor]
    # One framing correction for the whole clip avoids pumping or clipping outstretched limbs.
    points = moved[poses[:, :, 2] >= THRESHOLD]
    lo, hi = points.min(0), points.max(0)
    extent = np.array([width, height])
    scale = min(1, np.min((extent - 16) / np.maximum(hi - lo, 1)))
    offset = np.clip(ref[1] * (1 - scale), 8 - lo * scale, extent - 8 - hi * scale)
    body[:] = moved * scale + offset
    return poses


def extract(files, image, path, frames):
    height, width = image.shape[:2]
    detect = WholeBody(files)
    reference = detect(cv2.cvtColor(image, cv2.COLOR_RGB2BGR), reference=True)
    if (reference[1:14, 2] < THRESHOLD).any():
        raise SystemExit(3)
    poses = np.zeros((frames, *reference.shape), dtype=np.float32)
    with path.open("rb") as source:
        for i in range(frames):
            data = source.read(image.size)
            if len(data) != image.size:
                raise SystemExit(9)
            pose = detect(np.frombuffer(data, dtype=np.uint8).reshape(image.shape))
            if pose is not None:
                poses[i] = pose
            if i % 4 == 0 or i + 1 == frames:
                print("pose", i + 1, frames)
    return reference, align(reference, poses, width, height)


def color(index, total, confidence):
    return tuple(int(255 * confidence * c) for c in hsv_to_rgb(index / total, 1, 1))


def draw(pose, width, height, reference=False):
    """RGB control image, with the reference's face removed and the donor's landmarks faded."""
    canvas = np.zeros((height * 2, width * 2, 3), dtype=np.uint8)
    xy, scores = (pose[:, :2] * 2).astype(np.int32), pose[:, 2]
    for i, (a, b) in enumerate(BONES):
        if min(scores[a], scores[b]) < THRESHOLD:
            continue
        delta = xy[b] - xy[a]
        angle = round(math.degrees(math.atan2(delta[1], delta[0])))
        axes = (int(np.linalg.norm(delta) / 2), 3)
        cv2.ellipse(canvas, tuple((xy[a] + xy[b]) // 2), axes, angle, 0, 360, color(i, 18, 0.6 * scores[a] * scores[b]), -1)
    for i in range(18):
        if scores[i] >= THRESHOLD:
            cv2.circle(canvas, tuple(xy[i]), 4, color(i, 18, scores[i]), -1)
    for start, _ in HANDS:
        for i in range(20):
            a, b = start + (i if i % 4 else 0), start + i + 1
            if min(scores[a], scores[b]) >= THRESHOLD:
                cv2.line(canvas, tuple(xy[a]), tuple(xy[b]), color(i, 20, scores[a] * scores[b]), 3)
        for j in range(start, start + 21):
            if scores[j] >= THRESHOLD:
                cv2.circle(canvas, tuple(xy[j]), 2, (0, 0, int(255 * scores[j])), -1)
    if not reference:
        for i in range(17, 68):
            if not 27 <= i < 36 and scores[18 + i] >= THRESHOLD:
                cv2.circle(canvas, tuple(xy[18 + i]), 2, (int(89 * scores[18 + i]),) * 3, -1)
    return cv2.resize(canvas, (width, height), interpolation=cv2.INTER_AREA)
