"""CPU inference graph for the JKLinenet v1 checkpoint. See NOTICE-ink."""

import math

import torch
from torch import nn
from torch.nn import functional as F


def _conv(src, dst, stride=1):
    return nn.Conv2d(src, dst, 3, stride, padding=1, bias=False)


def _up(x, size):
    return F.interpolate(x, size=size, mode="bilinear", align_corners=False)


class ResBlock(nn.Module):
    def __init__(self, channels):
        super().__init__()
        groups = {24: 4, 48: 8, 128: 16}[channels]
        self.conv1 = _conv(channels, channels)
        self.gn1 = nn.GroupNorm(groups, channels)
        self.conv2 = _conv(channels, channels)
        self.gn2 = nn.GroupNorm(groups, channels)

    def forward(self, x):
        h = F.silu(self.gn1(self.conv1(x)), inplace=True)
        return F.silu(x + self.gn2(self.conv2(h)), inplace=True)


class DWConvNeXtBlock(nn.Module):
    def __init__(self, channels, kernel=7):
        super().__init__()
        self.dwconv = nn.Conv2d(channels, channels, kernel, padding=kernel // 2, groups=channels)
        self.norm = nn.GroupNorm(1, channels)
        self.pwconv1 = nn.Conv2d(channels, 2 * channels, 1)
        self.pwconv2 = nn.Conv2d(2 * channels, channels, 1)

    def forward(self, x):
        h = self.norm(self.dwconv(x))
        return x + self.pwconv2(F.gelu(self.pwconv1(h)))


class HighResBackbone(nn.Module):
    def __init__(self):
        super().__init__()
        self.stem = nn.Sequential(_conv(3, 24), nn.GroupNorm(4, 24), nn.SiLU(inplace=True))
        self.stage1 = nn.Sequential(ResBlock(24), ResBlock(24))
        self.down12 = _conv(24, 48, 2)
        self.stage2 = nn.Sequential(ResBlock(48), ResBlock(48))
        self.down24 = _conv(48, 128, 2)
        self.stage3 = nn.Sequential(*(ResBlock(128) for _ in range(8)))

    def forward(self, x):
        c1 = self.stage1(self.stem(x))
        c2 = self.stage2(self.down12(c1))
        return c1, c2, self.stage3(self.down24(c2))


class CropSemanticStream(nn.Module):
    def __init__(self):
        super().__init__()
        self.stem = nn.Sequential(
            _conv(3, 48, 2), nn.GroupNorm(8, 48), nn.GELU(),
            _conv(48, 96, 2), nn.GroupNorm(16, 96), nn.GELU(),
        )
        self.s1 = nn.Sequential(*(DWConvNeXtBlock(96) for _ in range(2)))
        self.down12 = nn.Sequential(_conv(96, 192, 2), nn.GroupNorm(16, 192))
        self.s2 = nn.Sequential(*(DWConvNeXtBlock(192) for _ in range(4)))
        self.down23 = nn.Sequential(_conv(192, 320, 2), nn.GroupNorm(16, 320))
        self.s3 = nn.Sequential(*(DWConvNeXtBlock(320) for _ in range(8)))
        self.lat3 = nn.Conv2d(320, 128, 1)
        self.lat2 = nn.Conv2d(192, 128, 1)
        self.smooth2 = nn.Conv2d(128, 128, 3, padding=1)
        self.lat1 = nn.Conv2d(96, 128, 1)
        self.smooth1 = nn.Conv2d(128, 128, 3, padding=1)
        self.out_norm = nn.GroupNorm(16, 128, affine=False)

    def forward(self, x):
        f1 = self.s1(self.stem(x))
        f2 = self.s2(self.down12(f1))
        f3 = self.s3(self.down23(f2))
        p2 = self.smooth2(_up(self.lat3(f3), f2.shape[-2:]) + self.lat2(f2))
        return self.out_norm(self.smooth1(_up(p2, f1.shape[-2:]) + self.lat1(f1)))


def _roi_axis(start, end):
    # Aligned RoIAlign on the 40x40 page map, averaged in 16 bins per axis.
    # Separating the bilinear weights avoids a huge grid on tiny padded inputs.
    span = (end - start) / 16
    count = math.ceil(span)
    base = start - 0.5 + torch.arange(16, dtype=torch.float32)[:, None] * span
    sample = base + (torch.arange(count, dtype=torch.float32) + 0.5) * span / count
    valid = (sample >= -1) & (sample <= 40)
    sample.clamp_(0, 39)
    left = sample.long()
    frac = sample - left
    weights = torch.zeros(16, 40)
    weights.scatter_add_(1, left, valid * (1 - frac))
    weights.scatter_add_(1, (left + 1).clamp_max_(39), valid * frac)
    return weights.div_(count)


class PageSemanticStream(nn.Module):
    def __init__(self):
        super().__init__()
        self.s1 = nn.Sequential(_conv(3, 32, 2), nn.GroupNorm(4, 32), nn.GELU())
        self.s2 = nn.Sequential(
            _conv(32, 64, 2), nn.GroupNorm(8, 64), DWConvNeXtBlock(64, 5), DWConvNeXtBlock(64, 5),
        )
        self.s3 = nn.Sequential(
            _conv(64, 128, 2), nn.GroupNorm(16, 128), *(DWConvNeXtBlock(128, 5) for _ in range(4)),
        )
        self.proj = nn.Conv2d(128, 128, 1)
        self.out_norm = nn.GroupNorm(16, 128, affine=False)

    def encode_page(self, page):
        return self.proj(self.s3(self.s2(self.s1(page))))

    def forward(self, features, roi):
        x1, y1, x2, y2 = roi
        pooled = _roi_axis(y1, y2) @ features @ _roi_axis(x1, x2).T
        return self.out_norm(_up(pooled, (128, 128)))


class PSLFiLM(nn.Module):
    def __init__(self):
        super().__init__()
        self.prior_stem = nn.Sequential(
            _conv(128, 128, 2), nn.GroupNorm(16, 128), nn.SiLU(inplace=True), ResBlock(128),
        )
        self.style_prior_emb = nn.Linear(1, 128)
        self.style_film_emb = nn.Linear(1, 64)
        self.prior_head = nn.Conv2d(128, 32, 1)
        self.film_net = nn.Sequential(_conv(16, 64), nn.GroupNorm(8, 64), nn.SiLU(inplace=True))
        self.film_out = nn.Conv2d(64, 256, 1)

    def forward(self, fused, style):
        prior = self.prior_stem(fused) + self.style_prior_emb(style)[:, :, None, None]
        mu = self.prior_head(prior)[:, :16]
        film = self.film_net(_up(mu, fused.shape[-2:])) + self.style_film_emb(style)[:, :, None, None]
        gamma, beta = self.film_out(film).chunk(2, dim=1)
        return fused * (1 + torch.tanh(gamma)) + beta


class SharedDecoder(nn.Module):
    def __init__(self):
        super().__init__()
        self.rgb_stem = nn.Sequential(_conv(3, 16), nn.GroupNorm(4, 16), nn.SiLU(inplace=True))
        self.up2_conv = nn.Sequential(_conv(176, 48), nn.GroupNorm(8, 48), nn.SiLU(inplace=True), ResBlock(48))
        self.up1_conv = nn.Sequential(_conv(88, 24), nn.GroupNorm(4, 24), nn.SiLU(inplace=True), ResBlock(24))
        self.head = nn.Conv2d(24, 1, 1)

    def forward(self, x, c1, c2, fused):
        half = self.up2_conv(torch.cat((_up(fused, c2.shape[-2:]), c2), dim=1))
        full = torch.cat((_up(half, c1.shape[-2:]), c1, self.rgb_stem(x)), dim=1)
        return self.head(self.up1_conv(full))


class JKLinenet(nn.Module):
    def __init__(self):
        super().__init__()
        self.e_hr = HighResBackbone()
        self.e_sem_crop = CropSemanticStream()
        self.e_sem_page = PageSemanticStream()
        self.fusion = nn.Module()
        self.fusion.alpha_crop = nn.Parameter(torch.empty(()))
        self.fusion.alpha_page = nn.Parameter(torch.empty(()))
        self.psl_film = PSLFiLM()
        self.decoder = SharedDecoder()

    def forward(self, x, page, roi, style):
        c1, c2, c4 = self.e_hr(x)
        fused = c4 + self.fusion.alpha_crop * self.e_sem_crop(x)
        fused += self.fusion.alpha_page * self.e_sem_page(page, roi)
        return self.decoder(x, c1, c2, self.psl_film(fused, style))
