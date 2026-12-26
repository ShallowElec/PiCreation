# Copyright 2026 PixText Authors. Apache-2.0; see LICENSE-PixText.
# Adapted from ATH-MaaS/PixText@3ba8100171ab54ce26271590332ddb5481664d7b
# src/pixtext/{pipeline,preprocessing}: local checked files, normalized input
# boxes, optional licensed primary font, original alpha and protected retries.

from dataclasses import dataclass
import hashlib
import math

import cv2
from fontTools.ttLib import TTFont
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from safetensors.torch import load_file
import torch
import torch.nn.functional as F

from meanflow import GroupJiT, PATCH, probe_attention


def probe():
    torch.set_num_threads(min(4, torch.get_num_threads()))
    cv2.setNumThreads(1)
    return probe_attention()


def load_model(path):
    with torch.device('meta'):
        model = GroupJiT()
    model.load_state_dict(load_file(path, device='cpu'), strict=True, assign=True)
    return model.eval().requires_grad_(False).to('cuda', torch.bfloat16)


def _round_patch(length):
    return PATCH * max(1, math.floor(length / PATCH + 0.5))


def _align(start, end, extent):
    first, last = math.floor(start), math.ceil(end)
    length = (last - first + PATCH - 1) // PATCH * PATCH
    center = math.floor((start + end - length) / 2 + 0.5)
    origin = min(max(center, 0, last - length), first, extent - length)
    return origin, origin + length


def _project(bounds, source, target):
    x0, y0, x1, y1 = bounds
    w, h = target
    return (
        math.floor(x0 * w / source[0]), math.floor(y0 * h / source[1]),
        math.ceil(x1 * w / source[0]), math.ceil(y1 * h / source[1]),
    )


@dataclass(frozen=True)
class Region:
    bounds: tuple
    crop: tuple
    footprint: tuple

    @classmethod
    def plan(cls, box, original, reference):
        w, h = reference
        x0, y0, x1, y1 = box
        if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
            raise ValueError('Invalid selection')
        bounds = x0 * w, y0 * h, x1 * w, y1 * h
        left, right = _align(bounds[0], bounds[2], w)
        top, bottom = _align(bounds[1], bounds[3], h)
        crop = left, top, right, bottom
        return cls(bounds, crop, _project(crop, reference, original))


_SHAPING = {'features': ['locl'], 'language': 'zh-CN'}


def _ink(font, text):
    mask, (x, y) = font.getmask2(text, mode='L', **_SHAPING)
    bounds = mask.getbbox()
    if bounds is None:
        raise ValueError('No visible glyph')
    left, top, right, bottom = bounds
    return left + x, top + y, right + x, bottom + y


def _glyph(face, text, region):
    x0, y0, x1, y1 = region.bounds
    left, top, right, bottom = region.crop
    width, height = (x1 - x0) * 0.85, (y1 - y0) * 0.85
    a, b, c, d = _ink(face, text)
    size = max(1, math.floor(128 * min(width / (c - a), height / (d - b))))
    # A very small punctuation mark may require an enormous nominal em size.
    size = min(8192, size)
    while True:
        font = face.font_variant(size=size)
        a, b, c, d = _ink(font, text)
        if c - a <= width and d - b <= height:
            break
        size -= 1
        if not size:
            raise ValueError('Selection too small for glyph')
    while size < 8192:
        larger = face.font_variant(size=size + 1)
        aa, bb, cc, dd = _ink(larger, text)
        if cc - aa > width or dd - bb > height:
            break
        size += 1
        font, a, b, c, d = larger, aa, bb, cc, dd
    xy = ((x0 + x1 - a - c) / 2 - left, (y0 + y1 - b - d) / 2 - top)
    canvas = Image.new('L', (right - left, bottom - top))
    ImageDraw.Draw(canvas).text(xy, text, fill=255, font=font, **_SHAPING)
    if canvas.getbbox() is None:
        raise ValueError('Empty glyph')
    return torch.from_numpy(np.array(canvas, dtype=np.float32)).unsqueeze(0).div_(255)


def render_glyphs(paths, edits, regions):
    glyphs = [None] * len(edits)
    for key in ('font', 'fallback'):
        if key not in paths or all(g is not None for g in glyphs):
            continue
        with TTFont(paths[key], lazy=True) as font:
            cmap = font.getBestCmap()
        face = ImageFont.truetype(paths[key], size=128, layout_engine=ImageFont.Layout.RAQM)
        for i, edit in enumerate(edits):
            text = edit['text']
            if glyphs[i] is None and all(ord(c) in cmap for c in text):
                glyphs[i] = _glyph(face, text, regions[i])
    if any(g is None for g in glyphs):
        raise ValueError('No verified font covers the whole target')
    return glyphs


def _condition(image, reference, regions, seed):
    # Both blur operators are applied in the release RNG order. Only the
    # original text boxes (not the larger patch crops) are degraded.
    rng = torch.Generator().manual_seed(seed)
    rng.manual_seed(torch.randint(0, 2**63 - 1, (), generator=rng).item())
    count = torch.randint(2, 3, (), generator=rng).item()
    operators = torch.randperm(count, generator=rng).tolist()
    severities = (torch.rand(count, generator=rng) * 0.3 + 0.7).tolist()
    h, w = image.shape[:2]
    blurred = image
    for op, severity in zip(operators, severities, strict=True):
        scale = min(h, w) * (0.005 + 0.025 * severity)
        if op == 0:
            r = math.ceil(scale)
            axes = np.arange(-r, r + 1, dtype=np.float32) ** 2
            disc = (axes[:, None] + axes <= r * r).astype(np.float32)
            kernel = cv2.GaussianBlur(disc / disc.sum(), (3, 3), 0.1 + 0.4 * severity)
            blurred = cv2.filter2D(blurred, -1, kernel / kernel.sum())
        else:
            side = 2 * math.ceil(3 * scale) + 1
            blurred = cv2.GaussianBlur(blurred, (side, side), scale)
    for region in regions:
        x0, y0, x1, y1 = region.bounds
        bounds = math.floor(x0), math.floor(y0), math.ceil(x1), math.ceil(y1)
        left, top, right, bottom = _project(bounds, reference, (w, h))
        image[top:bottom, left:right] = blurred[top:bottom, left:right]
    return torch.from_numpy(image).permute(2, 0, 1).float().div_(127.5).sub_(1)


def _resize(image, size):
    if image.shape[-2:] == (size[1], size[0]):
        return image
    return F.interpolate(
        image[None].float(), size=size[::-1], mode='bicubic', align_corners=False, antialias=True
    )[0]


def _rgb(image):
    if image.is_floating_point():
        image = image.round().clamp_(0, 255).byte()
    return image.permute(1, 2, 0).contiguous().numpy()


class Editor:
    def __init__(self, paths, size, edits, model, flex):
        self.model = model
        self.flex = flex
        self.reference = tuple(_round_patch(n) for n in size)
        scale = min(1, 1024 / math.sqrt(math.prod(self.reference)))
        self.main_size = tuple(_round_patch(n * scale) for n in self.reference)
        self.regions = [Region.plan(edit['box'], size, self.reference) for edit in edits]
        self.glyphs = render_glyphs(paths, edits, self.regions)

    @torch.inference_mode()
    def edit(self, image, pending, seed, progress):
        regions = [self.regions[i] for i in pending]
        glyphs = [self.glyphs[i] for i in pending]
        weight = next(self.model.parameters())
        if weight.is_cuda:
            tokens = (math.prod(self.main_size) + 2 * sum(g.numel() for g in glyphs)) // PATCH**2
            # Leave space for QKV, FP32 RoPE workspaces, modulation and SwiGLU.
            if tokens * 96 * 1024 > torch.cuda.mem_get_info()[0]:
                raise MemoryError('Reduce selected area')
        seed = int.from_bytes(hashlib.sha256(f'{seed}\0image:0'.encode()).digest()[:8], 'big')
        seed &= 2**63 - 1
        reference = _resize(torch.from_numpy(np.array(image))[:, :, :3].permute(2, 0, 1), self.reference)
        plane = _rgb(reference)
        main = plane.copy() if self.reference == self.main_size else _rgb(_resize(reference, self.main_size))
        del reference
        condition = _condition(main, self.reference, regions, seed)
        generated = self.model.sample(
            condition.to(weight), self.reference, [r.crop for r in regions], glyphs,
            seed, self.flex, progress,
        )
        for region, item in zip(regions, generated, strict=True):
            left, top, right, bottom = region.crop
            plane[top:bottom, left:right] = _rgb(item.float().add_(1).mul_(127.5).cpu())
        restored = Image.fromarray(plane)
        if image.size != self.reference:
            restored = restored.resize(image.size, Image.Resampling.LANCZOS)
        mask = Image.new('L', image.size)
        for region in regions:
            mask.paste(255, region.footprint)
        # A failed neighbour can have an overlapping aligned crop. Keep every
        # already verified footprint intact even across repeated joint passes.
        for index, region in enumerate(self.regions):
            if index not in pending:
                mask.paste(0, region.footprint)
        result = image.copy()
        result.paste(restored, mask=mask)
        if image.mode == 'RGBA':
            result.putalpha(image.getchannel('A'))
        return result
