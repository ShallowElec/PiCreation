"""Inference-only One-to-All 1.3B-v2 transformer, adapted from ssj9596/One-to-All-Animation.

Copyright 2025 The Wan Team and The HuggingFace Team. All rights reserved.
Copyright 2024 The HuggingFace Team. All rights reserved. Apache-2.0; see NOTICE.

Unlike ordinary Wan, v2 has an image prefix, a separate 2D reference attention
at every layer and two pose injections. The module names match the original
checkpoint, so loading can be strict. Each forward processes one video.
"""

from functools import partial

import torch
from torch import nn
from torch.nn import functional as F
from diffusers.models.attention import FeedForward
from diffusers.models.embeddings import PixArtAlphaTextProjection, TimestepEmbedding, Timesteps


class CausalConv(nn.Module):
    def __init__(self, inputs, outputs, stride=1):
        super().__init__()
        self.conv = nn.Conv3d(inputs, outputs, 3, stride=stride)

    def forward(self, x):
        return self.conv(F.pad(x, (1, 1, 1, 1, 2, 0), mode="replicate"))


class Residual(nn.Module):
    def __init__(self, conv):
        super().__init__()
        self.norm1 = nn.GroupNorm(4, 16, eps=1e-6)
        self.norm2 = nn.GroupNorm(4, 16, eps=1e-6)
        self.conv1 = conv(16, 16)
        self.conv2 = conv(16, 16)

    def forward(self, x):
        y = self.conv1(F.silu(self.norm1(x), inplace=True))
        return x + self.conv2(F.silu(self.norm2(y), inplace=True))


class HintEncoder(nn.Module):
    """Image latent + mask: 2D with no compression. Pose RGB: causal 4x16x16 compression."""

    def __init__(self, pose, dim):
        super().__init__()
        conv = CausalConv if pose else partial(nn.Conv2d, kernel_size=3, padding=1)
        self.conv_in = conv(3 if pose else 32, 16)
        self.down_blocks = nn.ModuleList()
        for i in range(4 if pose else 3):
            block = nn.Module()
            block.resnets = nn.Sequential(Residual(conv))
            if pose:
                down = nn.Module()
                down.conv = CausalConv(16, 16, stride=(2 if i in (1, 2) else 1, 2, 2))
                block.downsamplers = nn.ModuleList([down])
            self.down_blocks.append(block)
        self.conv_out = conv(16, dim if pose else 16)

    def forward(self, x):
        x = self.conv_in(x)
        for block in self.down_blocks:
            x = block.resnets(x)
            if hasattr(block, "downsamplers"):
                x = block.downsamplers[0].conv(x)
        return self.conv_out(x)


def rotations(frames, height, width, device):
    # Each 128-wide head has 44 temporal, 42 vertical and 42 horizontal channels.
    def axis(n, pairs):
        phase = torch.outer(torch.arange(n, device=device), 10000 ** (-torch.arange(pairs, device=device) / pairs))
        return torch.polar(torch.ones_like(phase), phase)

    t, y, x = axis(frames, 22), axis(height, 21), axis(width, 21)
    spatial = torch.cat((y[:, None].expand(-1, width, -1), x[None].expand(height, -1, -1)), -1).flatten(0, 1)
    return torch.cat((t[:, None].expand(-1, height * width, -1), spatial.expand(frames, -1, -1)), -1)


def rotate(q, angles):
    # A single time slice (t=0) broadcasts to every query frame for image attention.
    pairs = torch.view_as_complex(q.float().unflatten(-1, (-1, 2)))
    rotated = pairs.unflatten(-2, (-1, angles.shape[1])) * angles
    return torch.view_as_real(rotated).flatten(-2).flatten(-3, -2).type_as(q)


class Attention(nn.Module):
    def __init__(self, dim, reference=False):
        super().__init__()
        self.to_q = nn.Linear(dim, dim)
        self.to_k = nn.Linear(dim, dim)
        self.to_v = nn.Linear(dim, dim)
        self.norm_q = nn.RMSNorm(dim, eps=1e-6)
        self.norm_k = nn.RMSNorm(dim, eps=1e-6)
        self.to_out = nn.Sequential(nn.Linear(dim, dim))
        if reference:
            self.add_k_proj = nn.Linear(dim, dim)
            self.add_v_proj = nn.Linear(dim, dim)
            self.norm_added_k = nn.RMSNorm(dim, eps=1e-6)

    def forward(self, x, angles=None, reference=None, text=None):
        def heads(values):
            return values.reshape(1, -1, x.shape[-1] // 128, 128).transpose(1, 2)

        context = x if text is None else text
        q = heads(self.norm_q(self.to_q(x)))
        k = heads(self.norm_k(self.to_k(context)))
        v = heads(self.to_v(context))
        if angles is None:
            result = F.scaled_dot_product_attention(q, k, v)
        else:
            result = F.scaled_dot_product_attention(rotate(q, angles), rotate(k, angles), v)
        if reference is not None:
            rk = heads(self.norm_added_k(self.add_k_proj(reference)))
            rv = heads(self.add_v_proj(reference))
            result += F.scaled_dot_product_attention(rotate(q, angles[:1]), rotate(rk, angles[:1]), rv)
        return self.to_out(result.transpose(1, 2).reshape_as(x))


def normalized(x, shift, scale):
    return (F.layer_norm(x.float(), x.shape[-1:], eps=1e-6) * (1 + scale) + shift).type_as(x)


class Block(nn.Module):
    def __init__(self, dim, ff, main=False):
        super().__init__()
        self.attn1 = Attention(dim, reference=main)
        if main:
            self.norm2 = nn.LayerNorm(dim, eps=1e-6)
            self.attn2 = Attention(dim)
        self.ffn = FeedForward(dim, inner_dim=ff, activation_fn="gelu-approximate")
        self.scale_shift_table = nn.Parameter(torch.randn(1, 6, dim) / dim**0.5)

    def forward(self, x, time, angles, reference=None, text=None):
        shift, scale, gate, shift_ff, scale_ff, gate_ff = (self.scale_shift_table + time).chunk(6, 1)
        attention = self.attn1(normalized(x, shift, scale), angles, reference)
        x = (x.float() + gate * attention).type_as(x)
        if text is not None:
            norm = F.layer_norm(x.float(), x.shape[-1:], self.norm2.weight.float(), self.norm2.bias.float(), 1e-6)
            x = x + self.attn2(norm.type_as(x), text=text)
        return (x.float() + gate_ff * self.ffn(normalized(x, shift_ff, scale_ff))).type_as(x)


class Time(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.timesteps_proj = Timesteps(256, flip_sin_to_cos=True, downscale_freq_shift=0)
        self.time_embedder = TimestepEmbedding(256, dim)
        self.time_proj = nn.Linear(dim, 6 * dim)

    def forward(self, t):
        embedded = self.time_embedder(self.timesteps_proj(t).type_as(self.time_proj.weight))
        return embedded[:, None], self.time_proj(F.silu(embedded)).unflatten(1, (6, -1)).float()


def patch(inputs, dim):
    return nn.Conv3d(inputs, dim, kernel_size=(1, 2, 2), stride=(1, 2, 2))


def tokens(features):
    return features[0].flatten(2).permute(1, 2, 0)


class Reference(nn.Module):
    def __init__(self, dim, ff):
        super().__init__()
        self.patch_embedding = patch(32, dim)
        self.condition_embedder = Time(dim)
        self.blocks = nn.ModuleList(Block(dim, ff) for _ in range(14))
        self.ref_blocks = nn.ModuleList(nn.Linear(dim, dim) for _ in range(15))

    def forward(self, x, t, angles):
        _, time = self.condition_embedder(t)
        states = [self.ref_blocks[0](x)]
        for i, block in enumerate(self.blocks):
            x = block(x, time, angles[:1])
            states.append(self.ref_blocks[i + 1](x))
        return states


class OneToAll(nn.Module):
    def __init__(self, dim=1536, ff=8960):
        super().__init__()
        self.patch_embedding = patch(16, dim)
        self.condition_embedder = Time(dim)
        self.condition_embedder.text_embedder = PixArtAlphaTextProjection(4096, dim)
        self.blocks = nn.ModuleList(Block(dim, ff, main=True) for _ in range(30))
        self.scale_shift_table = nn.Parameter(torch.randn(1, 2, dim) / dim**0.5)
        self.proj_out = nn.Linear(dim, 64)
        self.input_hint_block = HintEncoder(True, dim)
        self.image_to_cond = HintEncoder(False, dim)
        self.controlnet = nn.Module()
        self.controlnet.blocks = nn.ModuleList(Block(dim, ff) for _ in range(2))
        self.controlnet_zero = nn.ModuleList(nn.Linear(dim, dim) for _ in range(2))
        self.refextractor = Reference(dim, ff)

    def image(self, latent):
        prefix = self.image_to_cond(latent.squeeze(2)).unsqueeze(2)
        return tokens(self.patch_embedding(prefix)), tokens(self.refextractor.patch_embedding(latent))

    def forward(self, latent, t, text, image, blank, hint, angles, overlap):
        # The five previously generated frames encode to two immutable tokens in time.
        # They follow (not replace) the image prefix. Only that pair gets timestep zero.
        times = t.reshape(1)
        if overlap:
            times = torch.cat((times, t.new_zeros(2), times.expand(latent.shape[2] - 2)))
        embedded, time = self.condition_embedder(times)
        shift, scale = (self.scale_shift_table + embedded).chunk(2, 1)
        video = tokens(self.patch_embedding(latent))
        height, width = latent.shape[-2:]

        def predict(prefix, references, prompt, pose):
            x = torch.cat((prefix, video))
            for i, block in enumerate(self.blocks):
                if pose is not None and i == 1:
                    pose = x + pose
                x = block(x, time, angles, references[i // 2], prompt)
                if pose is not None and i in (1, 2):
                    pose = self.controlnet.blocks[i - 1](pose, time, angles)
                    x = x + self.controlnet_zero[i - 1](pose)
            result = self.proj_out(normalized(x, shift, scale)[1:])
            patches = result.reshape(-1, height // 2, width // 2, 2, 2, 16)
            return patches.permute(5, 0, 1, 3, 2, 4).reshape_as(latent)

        # Upstream case 2: pose CFG 1.5, reference CFG 2.5. Control scale is zero
        # for unconditional prediction; both blank-image passes share a reference.
        refs = self.refextractor(blank[1], t.reshape(1), angles)
        uncond = predict(blank[0], refs, text[1], None)
        motion = predict(blank[0], refs, text[0], hint)
        refs = self.refextractor(image[1], t.reshape(1), angles)
        full = predict(image[0], refs, text[0], hint)
        return uncond + 1.5 * (motion - uncond) + 2.5 * (full - motion)
