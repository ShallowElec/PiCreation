"""TPS-Inbetween inference, adapted from Tian-one/tps-inbetween (see NOTICE-tween)."""

from collections import OrderedDict
from functools import lru_cache

import torch
from torch import nn
from torch.nn import functional as F


@lru_cache(maxsize=5)  # The page and four fixed feature pyramid levels, shared by every frame.
def _grid(h, w, device):
    x = torch.linspace(0, 1, w, device=device).expand(h, w)
    y = torch.linspace(0, 1, h, device=device)[:, None].expand(h, w)
    return torch.stack((x, y), -1)


def _radial(query, centers):
    distances = torch.cdist(query, centers, compute_mode='donot_use_mm_for_euclid_dist')
    return distances.square().mul_(distances.add_(1e-6).log_())


def displacement(source, target, grid):
    """Fit the inverse TPS map at the destination landmarks, in unit coordinates."""
    n = len(target)
    polynomial = F.pad(target, (1, 0), value=1)
    if n < 3 or torch.linalg.matrix_rank(polynomial) < 3:
        # The published network uses IFNet alone when a spline cannot be fit.
        return torch.zeros_like(grid)
    system = target.new_zeros((n + 3, n + 3))
    system[:n, :n] = _radial(target, target)
    system[:n, n:] = polynomial
    system[n:, :n] = polynomial.T
    coeff = torch.linalg.solve(system, F.pad(source - target, (0, 0, 0, 3)))
    # Bound the radial basis workspace rather than materializing H × W × matches.
    output = torch.empty_like(grid).view(-1, 2)
    step = (4 * 1024 * 1024) // n
    for offset, query in enumerate(grid.view(-1, 2).split(step)):
        part = output[offset * step:offset * step + len(query)]
        torch.mm(_radial(query, target), coeff[:n], out=part)
        part.addmm_(query, coeff[n + 1:]).add_(coeff[n])
    return output.view_as(grid)


def coarse_frames(first, last, pairs, count):
    """Warp each endpoint to each requested instant, excluding both endpoints."""
    grid = _grid(*first.shape[-2:], first.device)
    a, b = pairs
    backward = displacement(a, b, grid)
    forward = displacement(b, a, grid)
    for index in range(1, count + 1):
        t = index / (count + 1)
        motion = t * backward - (1 - t) * forward
        shifts = (t * motion, (t - 1) * motion)
        coarse = tuple(F.grid_sample(image, (grid + shift)[None] * 2 - 1,
                                     padding_mode='border', align_corners=False)
                       for image, shift in zip((first, last), shifts))
        # The checkpoint's context and residual branches consume packed xy pairs
        # reinterpreted as two planes, not a permutation of the last axis.
        yield t, coarse, tuple(shift.view(1, 2, *grid.shape[:2]) for shift in shifts)


def _warp(image, pixels):
    h, w = image.shape[-2:]
    uv = _grid(h, w, image.device) + pixels.movedim(1, -1) / pixels.new_tensor((w - 1, h - 1))
    return F.grid_sample(image, uv * 2 - 1, padding_mode='border', align_corners=True)


def _resize(data, factor):
    return F.interpolate(data, scale_factor=factor, mode='bilinear', align_corners=False)


def _conv(inputs, outputs, stride=1):
    return nn.Sequential(nn.Conv2d(inputs, outputs, 3, stride, 1), nn.PReLU(outputs))


def _down(inputs, outputs):
    return nn.Sequential(OrderedDict(conv1=_conv(inputs, outputs, 2), conv2=_conv(outputs, outputs)))


def _up(inputs, outputs):
    return nn.Sequential(nn.ConvTranspose2d(inputs, outputs, 4, 2, 1), nn.PReLU(outputs))


class FlowBlock(nn.Module):
    def __init__(self, inputs, width):
        super().__init__()
        self.conv0 = nn.Sequential(_conv(inputs, width // 2, 2), _conv(width // 2, width, 2))
        self.convblock = nn.Sequential(*(_conv(width, width) for _ in range(8)))
        self.lastconv = nn.ConvTranspose2d(width, 5, 4, 2, 1)

    def forward(self, x, scale, flow=None):
        if scale != 1:
            x = _resize(x, 1 / scale)
        if flow is not None:
            small = _resize(flow, 1 / scale) / scale if scale != 1 else flow
            x = torch.cat((x, small), 1)
        x = self.conv0(x)
        update = _resize(self.lastconv(self.convblock(x) + x), 2 * scale)
        return update[:, :4] * (2 * scale), update[:, 4:]


class IFNet(nn.Module):
    """Only the three flow estimators feed TPS-Inbetween, not RIFE's teacher or RGB synthesis head."""

    def __init__(self):
        super().__init__()
        self.block0 = FlowBlock(6, 240)
        self.block1 = FlowBlock(17, 150)
        self.block2 = FlowBlock(17, 90)

    def forward(self, first, last):
        a, b = (image.expand(-1, 3, -1, -1) for image in (first, last))
        flow, mask = self.block0(torch.cat((a, b), 1), 4)
        for block, scale in ((self.block1, 2), (self.block2, 1)):
            planes = (a, b, _warp(first, flow[:, :2]).expand_as(a), _warp(last, flow[:, 2:]).expand_as(b), mask)
            delta, gate = block(torch.cat(planes, 1), scale, flow)
            flow = flow + delta
            mask = mask + gate
        return flow.chunk(2, dim=1), mask.sigmoid()


class Context(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv1 = _down(1, 16)
        self.conv2 = _down(16, 32)
        self.conv3 = _down(32, 64)
        self.conv4 = _down(64, 128)

    def forward(self, image, flow):
        features = []
        for block in (self.conv1, self.conv2, self.conv3, self.conv4):
            image = block(image)
            flow = _resize(flow, 0.5) * 0.5
            features.append(_warp(image, flow))
        return features


class Refinement(nn.Module):
    def __init__(self):
        super().__init__()
        self.down0 = _down(9, 32)
        self.down1 = _down(64, 64)
        self.down2 = _down(128, 128)
        self.down3 = _down(256, 256)
        self.up0 = _up(512, 128)
        self.up1 = _up(256, 64)
        self.up2 = _up(128, 32)
        self.up3 = _up(64, 16)
        self.conv = nn.Conv2d(16, 1, 3, padding=1)

    def forward(self, features, left, right):
        half = self.down0(features)
        quarter = self.down1(torch.cat((half, left[0], right[0]), 1))
        eighth = self.down2(torch.cat((quarter, left[1], right[1]), 1))
        x = self.down3(torch.cat((eighth, left[2], right[2]), 1))
        x = self.up0(torch.cat((x, left[3], right[3]), 1))
        x = self.up1(torch.cat((x, eighth), 1))
        x = self.up2(torch.cat((x, quarter), 1))
        x = self.up3(torch.cat((x, half), 1))
        return self.conv(x).sigmoid() * 2 - 1


class TPSInbetween(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = Context()
        self.IFNet = IFNet()
        self.unet = Refinement()

    def _frame(self, first, last, t, coarse, shifts):
        flow, mask = self.IFNet(*coarse)
        fine = tuple(_warp(x, d) for x, d in zip(coarse, flow))
        context = (self.encoder(x, d) for x, d in zip((first, last), shifts))
        inputs = (first, last, *fine, shifts[0] + flow[0], shifts[1] + flow[1], mask)
        residual = self.unet(torch.cat(inputs, 1), *context)
        return (torch.lerp(fine[0], fine[1], t) + residual).clamp_(0, 1)

    def forward(self, first, last, pairs, count):
        for step in coarse_frames(first, last, pairs, count):
            yield self._frame(first, last, *step)
