# Copyright (c) 2025 ByteDance Ltd. and/or its affiliates
# Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
# Apache-2.0; see ../LICENSE and ../NOTICE for the upstream revision and changes.
"""DA3 Small, first-reference unconditioned inference. No Hub, model code or pickle loading."""

import torch
import torch.nn as nn
import torch.nn.functional as F
from safetensors import safe_open


def positions(rows, cols, views):
    # Local attention uses (row, column); global attention distinguishes only camera vs patch.
    grid = torch.cartesian_prod(torch.arange(rows), torch.arange(cols)) + 1
    angles = []
    frequencies = 100 ** (-torch.arange(16) / 16)
    for coordinates, repeats in ((grid, 1), (torch.ones_like(grid), views)):
        coords = F.pad(coordinates, (0, 0, 1, 0))
        if repeats > 1:
            coords = coords.repeat(repeats, 1)
        phase = coords[..., None] * frequencies
        angles.append((phase.cos(), phase.sin()))
    return angles


def rotate(x, cos, sin):
    # Each 64-wide head holds two axes, each with sixteen pairs of real and imaginary components.
    a, b = x.unflatten(-1, (2, 2, 16)).unbind(-2)
    return torch.stack((a * cos - b * sin, a * sin + b * cos), -2).flatten(-3)


class Attention(nn.Module):
    def __init__(self, spatial):
        super().__init__()
        self.qkv = nn.Linear(384, 1152)
        self.proj = nn.Linear(384, 384)
        if spatial:
            self.q_norm = nn.LayerNorm(64)
            self.k_norm = nn.LayerNorm(64)

    def forward(self, x, angles):
        q, k, v = self.qkv(x).unflatten(-1, (3, 6, 64)).permute(2, 0, 3, 1, 4)
        if angles is not None:
            q = rotate(self.q_norm(q), *angles)
            k = rotate(self.k_norm(k), *angles)
        # Bound the score matrix even if a CPU has no fused attention kernel. Every query sees every key.
        if q.shape[-2] > 2048:
            out = torch.cat([F.scaled_dot_product_attention(part, k, v) for part in q.split(1024, -2)], -2)
        else:
            out = F.scaled_dot_product_attention(q, k, v)
        return self.proj(out.transpose(1, 2).reshape_as(x))


class Block(nn.Module):
    def __init__(self, spatial):
        super().__init__()
        self.attn = Attention(spatial)
        self.norm1 = nn.LayerNorm(384, eps=1e-6)
        self.norm2 = nn.LayerNorm(384, eps=1e-6)
        self.ls1 = nn.ParameterDict({'gamma': torch.ones(384)})
        self.ls2 = nn.ParameterDict({'gamma': torch.ones(384)})
        self.mlp = nn.ModuleDict({'fc1': nn.Linear(384, 1536), 'fc2': nn.Linear(1536, 384)})

    def forward(self, x, angles):
        x = x + self.ls1.gamma * self.attn(self.norm1(x), angles)
        return x + self.ls2.gamma * self.mlp.fc2(F.gelu(self.mlp.fc1(self.norm2(x))))


class Encoder(nn.Module):
    def __init__(self):
        super().__init__()
        self.patch_embed = nn.ModuleDict({'proj': nn.Conv2d(3, 384, 14, stride=14)})
        self.cls_token = nn.Parameter(torch.zeros(1, 1, 384))
        self.pos_embed = nn.Parameter(torch.zeros(1, 1370, 384))
        self.camera_token = nn.Parameter(torch.zeros(1, 2, 384))
        self.norm = nn.LayerNorm(384)
        self.blocks = nn.ModuleList(Block(i >= 4) for i in range(12))

    def forward(self, images):
        patches = self.patch_embed.proj(images)
        views, _, rows, cols = patches.shape
        # DINO's learned 37×37 position table and historical interpolation offset.
        table = self.pos_embed[:, 1:].transpose(1, 2).reshape(1, 384, 37, 37)
        if (rows, cols) != (37, 37):
            table = F.interpolate(table, scale_factor=((rows + 0.1) / 37, (cols + 0.1) / 37), mode='bicubic')
        cls = self.cls_token + self.pos_embed[:, :1]
        x = torch.cat((cls.expand(views, -1, -1), (patches + table).flatten(2).transpose(1, 2)), 1)
        local, joint = positions(rows, cols, views)
        features = []
        for index, block in enumerate(self.blocks):
            if index == 4:
                x[0, 0] = self.camera_token[0, 0]
                x[1:, 0] = self.camera_token[0, 1]
            if index >= 5 and index % 2:
                # Alternate single-view and joint attention. Camera features bypass final layer norm.
                previous = x
                x = block(x.reshape(1, -1, 384), joint).reshape_as(x)
                features.append(torch.cat((previous[:, 1:], self.norm(x[:, 1:])), -1))
            else:
                x = block(x, local if index >= 4 else None)
        return features, torch.cat((previous[:, 0], x[:, 0]), -1)


def add_position(x, aspect):
    # The two sinusoidal grids are separable. Add each by broadcasting instead of building a full H×W×C grid.
    _, channels, h, w = x.shape
    omega = 100 ** (-torch.arange(channels // 4) / (channels // 4))
    span = (1 + aspect**2) ** -0.5
    for half, size, extent, axis in ((x[:, :channels // 2], w, aspect * span, 1), (x[:, channels // 2:], h, span, 2)):
        edge = extent * (size - 1) / size
        phase = omega[:, None] * torch.linspace(-edge, edge, size)
        half.add_(torch.cat((phase.sin(), phase.cos())).unsqueeze(axis), alpha=0.1)
    return x


class Residual(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv1 = nn.Conv2d(64, 64, 3, padding=1)
        self.conv2 = nn.Conv2d(64, 64, 3, padding=1)

    def forward(self, x):
        return x + self.conv2(F.relu(self.conv1(F.relu(x))))


class Fusion(nn.Module):
    def __init__(self, lateral):
        super().__init__()
        if lateral:
            self.resConfUnit1 = Residual()
        self.resConfUnit2 = Residual()
        self.out_conv = nn.Conv2d(64, 64, 1)

    def forward(self, level, deeper, size):
        x = level if deeper is None else deeper + self.resConfUnit1(level)
        return self.out_conv(F.interpolate(self.resConfUnit2(x), size=size, mode='bilinear', align_corners=True))


class Depth(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.LayerNorm(768)
        channels = [48, 96, 192, 384]
        self.projects = nn.ModuleList(nn.Conv2d(768, c, 1) for c in channels)
        self.resize_layers = nn.ModuleList([
            nn.ConvTranspose2d(48, 48, 4, stride=4), nn.ConvTranspose2d(96, 96, 2, stride=2),
            nn.Identity(), nn.Conv2d(384, 384, 3, stride=2, padding=1),
        ])
        self.scratch = nn.ModuleDict()
        for i, c in enumerate(channels, 1):
            self.scratch[f'layer{i}_rn'] = nn.Conv2d(c, 64, 3, padding=1, bias=False)
            self.scratch[f'refinenet{i}'] = Fusion(i != 4)
        self.scratch.output_conv1 = nn.Conv2d(64, 32, 3, padding=1)
        self.scratch.output_conv2 = nn.Sequential(nn.Conv2d(32, 32, 3, padding=1), nn.ReLU(), nn.Conv2d(32, 2, 1))

    def forward(self, features, h, w):
        # Decode one view at a time. Only the encoder couples the views.
        rows, cols = h // 14, w // 14
        fused = None
        for i in range(3, -1, -1):
            tokens = self.norm(features[i]).transpose(1, 2).reshape(1, 768, rows, cols)
            level = self.resize_layers[i](add_position(self.projects[i](tokens), w / h))
            level = self.scratch[f'layer{i+1}_rn'](level)
            scale = 8 >> i
            fused = self.scratch[f'refinenet{i+1}'](level, fused, (rows * scale, cols * scale))
        pixels = F.interpolate(self.scratch.output_conv1(fused), size=(h, w), mode='bilinear', align_corners=True)
        result = self.scratch.output_conv2(add_position(pixels, w / h)).exp_()
        result[:, 1].add_(1)
        return result[0]


class Small(nn.Module):
    def __init__(self):
        super().__init__()
        self.backbone = nn.ModuleDict({'pretrained': Encoder()})
        self.head = Depth()
        self.cam_dec = nn.ModuleDict({
            'backbone': nn.Sequential(nn.Linear(768, 768), nn.ReLU(), nn.Linear(768, 768), nn.ReLU()),
            'fc_t': nn.Linear(768, 3), 'fc_qvec': nn.Linear(768, 4), 'fc_fov': nn.Sequential(nn.Linear(768, 2), nn.ReLU()),
        })

    @torch.inference_mode()
    def forward(self, rgb):
        x = torch.from_numpy(rgb).permute(0, 3, 1, 2).float().div_(255)
        x.sub_(torch.tensor([0.485, 0.456, 0.406])[:, None, None]).div_(torch.tensor([0.229, 0.224, 0.225])[:, None, None])
        features, camera = self.backbone.pretrained(x)
        hidden = self.cam_dec.backbone(camera)
        pose = torch.cat([self.cam_dec.fc_t(hidden), self.cam_dec.fc_qvec(hidden), self.cam_dec.fc_fov(hidden)], -1)
        maps = torch.stack([self.head([f[i:i+1] for f in features], *x.shape[-2:]) for i in range(len(rgb))])
        return maps[:, 0].numpy(), maps[:, 1].numpy(), pose.numpy()


def load(path):
    # Strictly load every parameter of the inference paths, never materializing cam_enc or the auxiliary ray head.
    with torch.device('meta'):
        model = Small()
    with safe_open(path, framework='pt', device='cpu') as weights:
        state = {key: weights.get_tensor('model.' + key) for key in model.state_dict()}
    model.load_state_dict(state, assign=True)
    return model.eval()
