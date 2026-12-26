# Copyright (c) 2024 PaddlePaddle Authors. All Rights Reserved.
# Licensed under Apache-2.0; see LICENSE-PixText for the license text.
"""Local PP-OCRv6 small: DB quadrilaterals and Chinese CTC recognition.

Pre/postprocessing follows PaddlePaddle/PaddleX@2528f2202d38959521b4a962d8756400d91c72a1,
paddlex/inference/models/text_{detection,recognition}/processors.py (Apache-2.0).
The ONNX sessions and alphabet come exclusively from the host's checked local files.
"""

import math
import os

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image
import yaml


def _detect_input(image):
    height, width = image.shape[:2]
    # Keep small lettering legible without allocating a full 4K feature pyramid.
    scale = min(1536 / max(width, height), max(1, 736 / min(width, height)))
    size = tuple(32 * max(1, round(n * scale / 32)) for n in (width, height))
    resized = cv2.resize(image, size).astype(np.float32)
    resized /= 255
    resized -= np.array([0.485, 0.456, 0.406], np.float32)
    resized /= np.array([0.229, 0.224, 0.225], np.float32)
    return np.ascontiguousarray(resized.transpose(2, 0, 1)[None])


def _boxes(probability, size):
    height, width = probability.shape
    contours, _ = cv2.findContours(
        (probability > 0.2).astype(np.uint8), cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE
    )
    boxes = []
    for contour in contours[:3000]:
        center, (w, h), angle = cv2.minAreaRect(contour)
        if min(w, h) < 3:
            continue
        rect = np.rint(cv2.boxPoints((center, (w, h), angle))).astype(np.int32)
        x, y = np.maximum(rect.min(axis=0), 0)
        right, bottom = np.minimum(rect.max(axis=0) + 1, (width, height))
        mask = np.zeros((bottom - y, right - x), np.uint8)
        cv2.fillConvexPoly(mask, rect - (x, y), 1)
        if cv2.mean(probability[y:bottom, x:right], mask)[0] < 0.45:
            continue
        # DB's A * 1.4 / perimeter offset on each side of a rotated rectangle.
        grow = 1.4 * w * h / (w + h)
        if min(w, h) + grow < 5:
            continue
        points = cv2.boxPoints((center, (w + grow, h + grow), angle))
        points /= (width, height)
        np.clip(points, 0, 1, out=points)
        box = [*points.min(axis=0).tolist(), *points.max(axis=0).tolist()]
        if box[2] <= box[0] or box[3] <= box[1]:
            continue
        points *= size
        # Order by the two vertical sides, then top-to-bottom within each side.
        left, right = np.split(points[points[:, 0].argsort()], 2)
        tl, bl = left[left[:, 1].argsort()]
        tr, br = right[right[:, 1].argsort()]
        quad = np.stack((tl, tr, br, bl))
        if cv2.isContourConvex(quad):
            boxes.append((box, quad))
    boxes.sort(key=lambda pair: pair[0][1])
    # A baseline can drift a few pixels across the same row. Sort its words by x.
    start = 0
    while start < len(boxes):
        _, top, _, bottom = boxes[start][0]
        stop = start + 1
        while stop < len(boxes) and boxes[stop][0][1] < (top + bottom) / 2:
            stop += 1
        boxes[start:stop] = sorted(boxes[start:stop], key=lambda pair: pair[0][0])
        start = stop
    return boxes[:256], len(boxes) > 256 or len(contours) > 3000


def _recognize_input(image, quad):
    tl, tr, br, bl = quad
    width = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
    height = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
    if height >= 1.5 * width:
        quad = np.stack((tr, br, bl, tl))
        width, height = height, width
    # Rectify directly at recognition resolution, even for extreme aspect ratios.
    pixels = max(1, min(3200, math.ceil(48 * width / height)))
    target = np.array([[0, 0], [pixels, 0], [pixels, 48], [0, 48]], np.float32)
    transform = cv2.getPerspectiveTransform(quad, target)
    crop = cv2.warpPerspective(
        image, transform, (pixels, 48), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
    )
    batch = np.zeros((1, 3, 48, max(pixels, 320)), np.float32)
    region = batch[0, :, :, :pixels]
    region[:] = crop.transpose(2, 0, 1)
    region /= 127.5
    region -= 1
    return batch


def decode_ctc(probabilities, alphabet):
    ids = probabilities.argmax(axis=1)
    keep = ids != 0
    keep[1:] &= ids[1:] != ids[:-1]
    text = ''.join(alphabet[index] for index in ids[keep]).strip()
    if not text:
        return '', 0.0
    confidence = float(probabilities[np.flatnonzero(keep), ids[keep]].mean())
    if not math.isfinite(confidence):
        raise ValueError('Invalid CTC probabilities')
    return text, min(1.0, max(0.0, confidence))


class Scanner:
    def __init__(self, paths):
        with open(paths['dict'], 'rb') as stream:
            alphabet = yaml.safe_load(stream)['PostProcess']['character_dict']
        self.alphabet = ['', *alphabet, ' ']
        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.log_severity_level = 3
        cv2.setNumThreads(1)
        self.detector, self.reader = (
            ort.InferenceSession(paths[key], options, providers=['CPUExecutionProvider'])
            for key in ('det', 'rec')
        )
        if self.reader.get_outputs()[0].shape[-1] != len(self.alphabet):
            raise ValueError('Mismatched CTC vocabulary')

    def scan(self, image):
        # Hidden RGB in transparent pixels must not count as verified text.
        if image.mode == 'RGBA':
            visible = Image.new('RGB', image.size, 'white')
            visible.paste(image, mask=image.getchannel('A'))
            image = visible
        bgr = cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR)
        probability = self.detector.run(None, {'x': _detect_input(bgr)})[0][0, 0]
        boxes, truncated = _boxes(probability, image.size)
        lines = []
        for box, quad in boxes:
            scores = self.reader.run(None, {'x': _recognize_input(bgr, quad)})[0][0]
            text, score = decode_ctc(scores, self.alphabet)
            if not text:
                continue
            if len(text.encode('utf-16-le')) > 1024:
                truncated = True
                continue
            lines.append({'box': box, 'text': text, 'score': score})
        return lines, truncated
