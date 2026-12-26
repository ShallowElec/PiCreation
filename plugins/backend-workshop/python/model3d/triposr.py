"""Inference-only adaptation of the released TripoSR network. See NOTICE-model3d."""

import numpy as np
import torch
import torch.nn.functional as F
from diffusers.models.attention import BasicTransformerBlock
from torch import nn
from transformers import ViTConfig, ViTModel

from worker import progress


class Backbone(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.GroupNorm(32, 1024, eps=1e-6)
        self.proj_in = nn.Linear(1024, 1024)
        self.transformer_blocks = nn.ModuleList(
            BasicTransformerBlock(1024, 16, 64, cross_attention_dim=768) for _ in range(16)
        )
        self.proj_out = nn.Linear(1024, 1024)

    def forward(self, tokens, image):
        x = self.proj_in(self.norm(tokens).transpose(1, 2))
        for block in self.transformer_blocks:
            x = block(x, encoder_hidden_states=image)
        return self.proj_out(x).transpose(1, 2) + tokens


class TripoSR(nn.Module):
    """The fixed release config and original state-dict names, including DINO ViT-B/16."""

    def __init__(self):
        super().__init__()
        self.image_tokenizer = nn.ModuleDict({'model': ViTModel(ViTConfig())})
        self.tokenizer = nn.ParameterDict({'embeddings': torch.empty(3, 1024, 32, 32)})
        self.backbone = Backbone()
        self.post_processor = nn.ModuleDict({'upsample': nn.ConvTranspose2d(1024, 40, 2, stride=2)})
        layers = []
        for i in range(9):
            layers.extend((nn.Linear(120 if i == 0 else 64, 64), nn.SiLU(inplace=True)))
        layers.append(nn.Linear(64, 4))
        self.decoder = nn.ModuleDict({'layers': nn.Sequential(*layers)})

    def forward(self, image):
        local = self.image_tokenizer['model'](image, interpolate_pos_encoding=True).last_hidden_state
        planes = self.tokenizer['embeddings']
        tokens = planes.transpose(0, 1).reshape(1, 1024, -1)
        features = self.backbone(tokens, local).reshape(1024, 3, 32, 32).transpose(0, 1)
        return Field(self.post_processor['upsample'](features), self.decoder['layers'])


class Field:
    """Only the three feature planes and small NeRF decoder survive image encoding."""

    def __init__(self, planes, decoder):
        self.planes = planes
        self.decoder = decoder

    def _query(self, points):
        # Work in grid coordinates: TripoSR's [-0.87, 0.87] box divided by its radius.
        xy_xz_yz = torch.stack((points[:, :2], points[:, ::2], points[:, 1:]))
        features = F.grid_sample(self.planes, xy_xz_yz[:, None], mode='bilinear', align_corners=False)
        return self.decoder(features.reshape(120, -1).T)

    def density(self, resolution):
        # At 256³ a single tensor of all concatenated features would exceed 7 GiB.
        axis = torch.linspace(-1, 1, resolution, device=self.planes.device)
        grid = self.planes.new_empty((resolution,) * 3)
        step = 65536 // (resolution * resolution)
        for start in range(0, resolution, step):
            end = min(start + step, resolution)
            xyz = torch.meshgrid(axis[start:end], axis, axis, indexing='ij')
            raw = self._query(torch.stack(xyz, dim=-1).view(-1, 3))[:, 0]
            grid[start:end] = (raw - 1).exp().view(end - start, resolution, resolution)
            progress(0.30 + 0.36 * end / resolution)
        return grid.cpu().numpy()

    def color(self, points):
        rgb = np.empty_like(points, dtype=np.float32, order='C')
        for start in range(0, len(points), 65536):
            batch = slice(start, start + 65536)
            xyz = torch.from_numpy(points[batch]).to(self.planes.device)
            rgb[batch] = self._query(xyz)[:, 1:].sigmoid().cpu().numpy()
        return rgb
