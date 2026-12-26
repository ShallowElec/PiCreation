# Copyright 2026 PixText Authors. Apache-2.0; see LICENSE-PixText.
# Adapted from ATH-MaaS/PixText@3ba8100171ab54ce26271590332ddb5481664d7b
# src/pixtext/{modeling,sampling}: single-group MeanFlow inference only, with
# contiguous RGB branches, shared condition vectors and a native SDPA path.

from collections import OrderedDict
import math
import sys

import torch
from torch import nn
import torch.nn.functional as F


PATCH = 16
HEAD = 80


def patchify(image):
    channels, height, width = image.shape
    grid = image.reshape(channels, height // PATCH, PATCH, width // PATCH, PATCH)
    return grid.permute(1, 3, 0, 2, 4).reshape(-1, channels * PATCH**2)


def unpatchify(patches, width, height):
    grid = patches.reshape(height // PATCH, width // PATCH, 3, PATCH, PATCH)
    return grid.permute(2, 0, 3, 1, 4).reshape(3, height, width)


def grouped_attention(q, k, v, main, counts):
    """Factor the released block mask into dense SDPA calls without a T² mask."""
    rgb = main + sum(counts)
    if rgb == q.shape[-2]:
        return F.scaled_dot_product_attention(q, k, v)
    # Main reads all RGB. Each item also reads its glyph. Each glyph reads
    # just itself and its item. In particular, other items' glyphs are hidden.
    context = slice(0, rgb)
    outputs = [F.scaled_dot_product_attention(q[:, :, :main], k[:, :, context], v[:, :, context])]
    glyphs = []
    start = main
    for size in counts:
        item = slice(start, start + size)
        glyph = slice(rgb + start - main, rgb + start - main + size)
        for result, rows, first in ((outputs, item, context), (glyphs, glyph, item)):
            keys = torch.cat((k[:, :, first], k[:, :, glyph]), dim=2)
            values = torch.cat((v[:, :, first], v[:, :, glyph]), dim=2)
            result.append(F.scaled_dot_product_attention(q[:, :, rows], keys, values))
        start += size
    return torch.cat(outputs + glyphs, dim=2)


def attention_plan(main, counts, device, flex):
    if flex is None:
        return lambda q, k, v: grouped_attention(q, k, v, main, counts)
    from torch.nn.attention.flex_attention import create_block_mask

    # Positive slots identify items; their paired glyphs have negative slots.
    items = torch.cat([
        torch.full((size,), i, device=device) for i, size in enumerate(counts, start=1)
    ])
    slots = torch.cat((items.new_zeros(main), items, -items))
    n = len(slots)

    def allowed(batch, head, q, k):
        a, b = slots[q.clamp(max=n - 1)], slots[k.clamp(max=n - 1)]
        return (q < n) & (k < n) & (((a >= 0) & (b >= 0)) | (a.abs() == b.abs()))

    mask = create_block_mask(allowed, None, None, n, n, device=str(device))
    return lambda q, k, v: flex(
        q, k, v, block_mask=mask, kernel_options={'FORCE_USE_FLEX_ATTENTION': True}
    )


@torch.inference_mode()
def probe_attention():
    if not torch.cuda.is_available() or torch.cuda.get_device_capability()[0] < 8:
        raise RuntimeError('Native CUDA BF16 is required')
    # Test the actual 80-wide BF16 heads, two differently-sized edits and a
    # partial block. Not all CUDA builds ship a working Triton toolchain.
    q = torch.zeros((1, 16, 138, HEAD), dtype=torch.bfloat16, device='cuda')
    k = torch.zeros_like(q)
    v = torch.arange(138, device='cuda', dtype=q.dtype)[None, None, :, None].expand_as(q).contiguous()
    expected = grouped_attention(q, k, v, 128, (2, 3))
    if not torch.isfinite(expected).all() or expected[0, 0, 0, 0].item() != 66:
        raise RuntimeError('Invalid CUDA attention result')
    if sys.platform == 'linux':
        try:
            from torch.nn.attention.flex_attention import flex_attention
            flex = torch.compile(flex_attention, dynamic=True)
            plan = attention_plan(128, (2, 3), q.device, flex)
            if torch.allclose(plan(q, k, v), expected, atol=0.5, rtol=0.01):
                return flex
        except torch.OutOfMemoryError:
            raise
        except (ImportError, RuntimeError, TypeError, ValueError, AssertionError):
            # Use the same routed attention with the already-tested native kernels.
            pass
    return None


def positions(reference, size, device, crop=None):
    width, height = size
    x = torch.arange(width // PATCH, dtype=torch.float32, device=device) + 0.5
    y = torch.arange(height // PATCH, dtype=torch.float32, device=device) + 0.5
    if crop is None:
        x /= width / reference[0]
        y /= height / reference[1]
    else:
        x += crop[0] / PATCH
        y += crop[1] / PATCH
    y, x = torch.meshgrid(y - reference[1] / 32, x - reference[0] / 32, indexing='ij')
    role = torch.full_like(x, float(crop is not None))
    return torch.stack((role, y, x), dim=-1).reshape(-1, 3)


def rotary_factors(coords, dtype):
    angles = []
    for axis, dim in enumerate((12, 34, 34)):
        frequency = 1.0 / 10000 ** (torch.arange(0, dim, 2, dtype=torch.float32) / dim)
        angles.append(coords[:, axis, None] * frequency.to(coords.device, dtype).float())
    angles = torch.cat(angles, dim=1)
    return angles.cos(), angles.sin()


def rotate(x, cosine, sine):
    a, b = x.float().reshape(*x.shape[:-1], HEAD // 2, 2).unbind(-1)
    return torch.stack((a * cosine - b * sine, a * sine + b * cosine), -1).flatten(-2).to(x.dtype)


class Norm(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))

    def forward(self, x):
        values = x.float()
        scale = torch.rsqrt(values.square().mean(dim=-1, keepdim=True) + 1e-6)
        return (values * scale * self.weight.float()).to(x.dtype)


class Attention(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.qkv = nn.Linear(dim, 3 * dim)
        self.q_norm = Norm(HEAD)
        self.k_norm = Norm(HEAD)
        self.proj = nn.Linear(dim, dim)

    def forward(self, x, factors, attend):
        q, k, v = self.qkv(x).reshape(len(x), 3, -1, HEAD).permute(1, 2, 0, 3).unbind()
        q = rotate(self.q_norm(q), *factors)
        k = rotate(self.k_norm(k), *factors)
        attended = attend(q[None], k[None], v[None])
        return self.proj(attended.transpose(1, 2).reshape_as(x))


class SwiGLU(nn.Module):
    def __init__(self, dim):
        super().__init__()
        hidden = 8 * dim // 3
        self.w12 = nn.Linear(dim, 2 * hidden)
        self.w3 = nn.Linear(hidden, dim)

    def forward(self, x):
        left, right = self.w12(x).chunk(2, dim=-1)
        return self.w3(F.silu(left) * right)


class Block(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.norm1 = Norm(dim)
        self.attn = Attention(dim)
        self.norm2 = Norm(dim)
        self.mlp = SwiGLU(dim)
        self.adaLN_modulation = nn.Sequential(nn.SiLU(), nn.Linear(dim, 6 * dim))

    def forward(self, x, condition, roles, factors, attend):
        params = self.adaLN_modulation(condition).index_select(0, roles)
        shift, scale, gate, shift2, scale2, gate2 = params.chunk(6, dim=-1)
        x = x + gate * self.attn(self.norm1(x) * (1 + scale) + shift, factors, attend)
        return x + gate2 * self.mlp(self.norm2(x) * (1 + scale2) + shift2)


class Output(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.norm_final = Norm(dim)
        self.adaLN_modulation = nn.Sequential(nn.SiLU(), nn.Linear(dim, 2 * dim))
        self.linear = nn.Linear(dim, 3 * PATCH**2)

    def forward(self, x, condition):
        shift, scale = self.adaLN_modulation(condition).chunk(2, dim=-1)
        return self.linear(self.norm_final(x) * (1 + scale) + shift)


class GroupJiT(nn.Module):
    def __init__(self, heads=16, depth=32):
        super().__init__()
        dim = heads * HEAD
        self.patch_projection = nn.Sequential(OrderedDict(proj=nn.Linear(3 * PATCH**2, dim)))
        self.glyph_projection = nn.Sequential(OrderedDict(proj=nn.Linear(PATCH**2, dim)))

        def embedder():
            mlp = nn.Sequential(nn.Linear(256, dim), nn.SiLU(), nn.Linear(dim, dim))
            return nn.Sequential(OrderedDict(mlp=mlp))

        self.timestep_embedder = embedder()
        self.interval_embedder = embedder()
        self.blocks = nn.ModuleList(Block(dim) for _ in range(depth))
        self.final_layer = Output(dim)

    def forward(self, tokens, condition, roles, factors, attend, items):
        for block in self.blocks:
            tokens = block(tokens, condition, roles, factors, attend)
        return self.final_layer(tokens[items], condition[1])

    @torch.inference_mode()
    def sample(self, main, reference, crops, glyphs, seed, flex, progress):
        device, dtype = main.device, main.dtype
        rng = torch.Generator(device=device).manual_seed(seed)
        sizes = [(x1 - x0, y1 - y0) for x0, y0, x1, y1 in crops]
        counts = [w * h // PATCH**2 for w, h in sizes]
        noise = torch.cat([
            patchify(torch.randn((3, h, w), dtype=dtype, device=device, generator=rng))
            for w, h in sizes
        ])
        context = self.patch_projection(patchify(main))
        glyph = self.glyph_projection(torch.cat([patchify(g) for g in glyphs]).to(device, dtype))
        items = slice(len(context), len(context) + len(noise))
        roles = torch.zeros(items.stop + len(glyph), device=device, dtype=torch.long)
        roles[items] = 1
        main_pos = positions(reference, (main.shape[2], main.shape[1]), device)
        item_pos = torch.cat([
            positions(reference, size, device, crop) for size, crop in zip(sizes, crops, strict=True)
        ])
        glyph_pos = item_pos.clone()
        glyph_pos[:, 0] = 2
        factors = rotary_factors(torch.cat((main_pos, item_pos, glyph_pos)), dtype)
        rgb_factors = tuple(factor[:items.stop] for factor in factors)
        # Avoid allocating the experimental block-mask builder's quadratic
        # workspace for very large selections; use equivalent routed SDPA.
        attend = attention_plan(len(context), counts, device, flex if len(roles) <= 8192 else None)
        times = torch.tensor([1, 0, 0.25, 0.5, 0.75], device=device)
        frequencies = torch.exp(-math.log(10000) * torch.arange(128, dtype=torch.float32) / 128)
        phase = times[:, None] * frequencies.to(device)
        features = torch.cat((phase.cos(), phase.sin()), dim=-1).to(dtype)
        embeddings = self.timestep_embedder(features)
        intervals = self.interval_embedder(features[1:3])
        embeddings[1:] += intervals[1] - intervals[0]
        for step in range(4):
            progress(step / 4)
            condition = torch.stack((embeddings[0], embeddings[step + 1]))
            targets = self.patch_projection(noise)
            prediction = self(torch.cat((context, targets, glyph)), condition, roles, factors, attend, items)
            if step:
                # Guidance applies on the open interval (0.1, 1.0). The
                # unconditional branch omits glyph tokens, not zero-valued ink.
                uncond = self(
                    torch.cat((context, targets)), condition, roles[:items.stop], rgb_factors,
                    F.scaled_dot_product_attention, items,
                )
                prediction = uncond + 3.3 * (prediction - uncond)
            velocity = (prediction - noise) / (1 - step / 4)
            noise = noise + 0.25 * velocity
        if not torch.isfinite(noise).all():
            raise FloatingPointError('Non-finite MeanFlow output')
        progress(1)
        return [
            unpatchify(part, w, h)
            for part, (w, h) in zip(noise.split(counts), sizes, strict=True)
        ]
