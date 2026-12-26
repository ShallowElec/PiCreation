"""GlueStick point + junction correspondences for TPS-Inbetween (see NOTICE-tween)."""

from collections import OrderedDict
from typing import NamedTuple

import cv2
import numpy as np
import torch
from torch import nn
from torch.nn import functional as F


class SuperPoint(nn.Module):
    """DeTone et al., CVPRW 2018: stride-eight encoder, cell logits and local descriptors."""

    def __init__(self):
        super().__init__()
        previous = 1
        for level, width in enumerate((64, 64, 128, 128), 1):
            self.add_module(f'conv{level}a', nn.Conv2d(previous, width, 3, padding=1))
            self.add_module(f'conv{level}b', nn.Conv2d(width, width, 3, padding=1))
            previous = width
        for head, outputs in [('P', 65), ('D', 256)]:
            self.add_module(f'conv{head}a', nn.Conv2d(previous, 256, 3, padding=1))
            self.add_module(f'conv{head}b', nn.Conv2d(256, outputs, 1))

    def _features(self, image):
        x = image
        for level in range(1, 5):
            if level > 1:
                x = F.max_pool2d(x, 2)
            for suffix in ('a', 'b'):
                x = getattr(self, f'conv{level}{suffix}')(x).relu_()
        logits = self.convPb(self.convPa(x).relu_())
        descriptors = self.convDb(self.convDa(x).relu_())
        return F.pixel_shuffle(logits.softmax(1)[:, :64], 8), F.normalize(descriptors, dim=1)

    def forward(self, image):
        # Preserve the native pixel lattice. A stride-aligned 48px halo covers
        # the receptive field without retaining full-resolution 64-channel maps.
        h, w = image.shape[-2:]
        side = 768
        if max(h, w) <= side:
            return self._features(image)
        heat = image.new_empty((1, 1, h, w))
        dense = image.new_empty((1, 256, h // 8, w // 8))
        for y in range(0, h, side):
            for x in range(0, w, side):
                top, left = max(0, y - 48), max(0, x - 48)
                a, b = y - top, x - left
                rows, cols = min(side, h - y), min(side, w - x)
                scores, desc = self._features(image[..., top:y + rows + 48, left:x + cols + 48])
                heat[..., y:y + rows, x:x + cols] = scores[..., a:a + rows, b:b + cols]
                dense[..., y // 8:(y + rows) // 8, x // 8:(x + cols) // 8] = desc[
                    ..., a // 8:(a + rows) // 8, b // 8:(b + cols) // 8]
        return heat, dense


def _peaks(heat, height, width):
    def neighborhood(x):
        return F.max_pool2d(x, 9, stride=1, padding=4)

    peaks = heat == neighborhood(heat)
    for _ in range(2):
        blocked = neighborhood(peaks.float()).bool()
        remaining = heat.masked_fill(blocked, 0)
        peaks |= ~blocked & (remaining == neighborhood(remaining))
    keep = (peaks & (heat > 0.005))[0, 0, 4:height - 4, 4:width - 4]
    y, x = (axis + 4 for axis in keep.nonzero(as_tuple=True))
    scores = heat[0, 0, y, x]
    if len(scores) > 1000:
        scores, indices = scores.topk(1000)
        x, y = x[indices], y[indices]
    return torch.stack((x, y), dim=1).float(), scores


def _segments(gray):
    # OpenCV's LSD with false-alarm scores avoids building a native pytlsd extension.
    for scale in (0.3, 0.4, 0.5, 0.7, 0.8, 1.0):
        detector = cv2.createLineSegmentDetector(cv2.LSD_REFINE_ADV, scale)
        segments, _, _, nfa = detector.detect(gray)
        if segments is not None and len(segments) >= 300:
            break
    if segments is None:
        return np.empty((0, 2), np.float32), np.empty(0, np.float32)
    lines = segments.reshape(-1, 2, 2)
    lengths = np.linalg.norm(lines[:, 1] - lines[:, 0], axis=1)
    scores = nfa.ravel() * np.sqrt(lengths)
    usable = np.flatnonzero(lengths >= 15)
    best = usable[np.argsort(-scores[usable])[:300]]
    scores = scores[best].astype(np.float32)
    return lines[best].reshape(-1, 2), scores / (scores.max(initial=0) + 1e-8)


def junctions(endpoints, scores):
    """Connected components within three pixels (DBSCAN with min_samples=1)."""
    close = np.square(endpoints[:, None] - endpoints[None, :]).sum(-1) <= 9
    labels = np.arange(len(endpoints))
    for i, j in zip(*np.triu(close, 1).nonzero()):
        if labels[i] != labels[j]:
            labels[labels == labels[j]] = labels[i]
    _, indices, counts = np.unique(labels, return_inverse=True, return_counts=True)
    totals = np.zeros((len(counts), 3), dtype=np.float32)
    np.add.at(totals[:, :2], indices, endpoints)
    np.add.at(totals[:, 2], indices, scores.repeat(2))
    totals /= counts[:, None]
    return totals[:, :2], totals[:, 2], indices


class Wireframe(NamedTuple):
    points: torch.Tensor
    scores: torch.Tensor
    descriptors: torch.Tensor
    indices: torch.Tensor
    line_scores: torch.Tensor


def wireframe(extractor, image, gray):
    heat, dense = extractor(image)
    points, scores = _peaks(heat, *gray.shape)
    endpoints, strengths = _segments(gray)
    if len(endpoints):
        far = (torch.cdist(points, image.new_tensor(endpoints)) >= 4).all(dim=1)
        points, scores = points[far], scores[far]
    nodes, confidence, indices = junctions(endpoints, strengths)
    points = torch.cat((image.new_tensor(nodes), points))
    scores = torch.cat((image.new_tensor(confidence), scores))
    h, w = image.shape[-2:]
    grid = (points - 3.5) * 2 / image.new_tensor((w - 4.5, h - 4.5)) - 1
    desc = F.grid_sample(dense, grid[None, None], align_corners=True).squeeze(2)
    return Wireframe(points, scores, F.normalize(desc, dim=1),
                     torch.as_tensor(indices, device=image.device, dtype=torch.long), image.new_tensor(strengths))


def _mlp(*channels):
    layers = []
    for i, width in enumerate(channels[1:]):
        layers.append(nn.Conv1d(channels[i], width, 1))
        if i < len(channels) - 2:
            layers.extend((nn.BatchNorm1d(width), nn.ReLU()))
    return nn.Sequential(*layers)


class Attention(nn.Module):
    def __init__(self):
        super().__init__()
        self.proj = nn.ModuleList(nn.Conv1d(256, 256, 1) for _ in range(3))
        self.merge = nn.Conv1d(256, 256, 1)

    def forward(self, query, source):
        # GlueStick interleaves the four heads in the channel dimension.
        heads = (layer(x).view(1, 64, 4, -1).permute(0, 2, 3, 1)
                 for layer, x in zip(self.proj, (query, source, source)))
        attended = F.scaled_dot_product_attention(*heads)
        return self.merge(attended.permute(0, 3, 1, 2).reshape(1, 256, -1))


class PointUpdate(nn.Module):
    def __init__(self):
        super().__init__()
        self.attn = Attention()
        self.mlp = _mlp(512, 512, 256)

    def forward(self, points, source):
        message = self.attn(points, source)
        return points + self.mlp(torch.cat((points, message), dim=1))


class LineUpdate(nn.Module):
    def __init__(self):
        super().__init__()
        self.mlp = _mlp(768, 512, 256)

    def forward(self, points, encoding, indices):
        ends = points[:, :, indices]
        opposite = ends.view(1, 256, -1, 2).flip(-1).flatten(2)
        messages = self.mlp(torch.cat((ends, opposite, encoding), dim=1))
        update = torch.zeros_like(points)
        update.scatter_reduce_(2, indices.expand_as(messages), messages, 'mean', include_self=False)
        return points + update


class Graph(nn.Module):
    def __init__(self):
        super().__init__()
        self.layers = nn.ModuleList(nn.Sequential(OrderedDict(update=PointUpdate())) for _ in range(18))
        self.line_layers = nn.ModuleList(LineUpdate() for _ in range(9))

    def forward(self, left, right, line_a, line_b):
        for i, line_layer in enumerate(self.line_layers):
            local = self.layers[2 * i].update
            cross = self.layers[2 * i + 1].update
            left, right = local(left, left), local(right, right)
            if line_a is not None and line_b is not None:
                left, right = line_layer(left, *line_a), line_layer(right, *line_b)
            left, right = cross(left, right), cross(right, left)
        return left, right


class GlueStick(nn.Module):
    def __init__(self):
        super().__init__()
        self.kenc = nn.Sequential(OrderedDict(encoder=_mlp(3, 32, 64, 128, 256, 256)))
        self.lenc = nn.Sequential(OrderedDict(encoder=_mlp(5, 32, 64, 128, 256, 256)))
        self.gnn = Graph()
        self.final_proj = nn.Conv1d(256, 256, 1)
        self.bin_score = nn.Parameter(torch.empty(()))

    def _encode(self, view, size):
        xy = (view.points - size / 2) / (0.7 * size.max())
        points = view.descriptors + self.kenc(torch.cat((xy.T, view.scores[None]))[None])
        if not len(view.indices):
            return points, None
        ends = xy[view.indices]
        directions = ends.view(-1, 2, 2).flip(1).reshape(-1, 2) - ends
        features = torch.cat((ends.T, directions.T, view.line_scores.repeat(2)[None]))
        return points, (self.lenc(features[None]), view.indices)

    def forward(self, first, last, size):
        left, line_a = self._encode(first, size)
        right, line_b = self._encode(last, size)
        left, right = self.gnn(left, right, line_a, line_b)
        scores = self.final_proj(left)[0].T @ self.final_proj(right)[0] / 16
        n, m = scores.shape
        row = torch.cat((scores, self.bin_score.expand(n, 1)), 1).log_softmax(1)[:, :-1]
        col = torch.cat((scores, self.bin_score.expand(1, m)), 0).log_softmax(0)[:-1]
        joint = (row + col) * 0.5
        confidence, best = joint.max(1)
        mutual = joint.argmax(0)[best] == torch.arange(n, device=scores.device)
        valid = mutual & (confidence.exp() > 0.2)
        return first.points[valid] / size, last.points[best[valid]] / size
